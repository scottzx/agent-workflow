/** Main-agent tools backed by standard A2A, with a durable completion inbox. */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { CancelTaskRequest, GetTaskRequest, Role, SendMessageRequest, Task } from '@a2a-js/sdk';
import { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory, type Client } from '@a2a-js/sdk/client';
import { reportAndHoldRegistration, reportToAgent } from '@1agents/dreammate-node/client';
import { z } from 'zod';
import type { DelegationRecord, SessionTrajectory } from '@1agents/session-reader';
import type { LifecycleMode } from '@1agents/dreammate-network';
import { FileA2AStore } from './store.js';
import { createGatewayStorage, type GatewayStorage, type GatewayWrapperState, type ColdLedgerJobInfo } from './gateway-storage.js';
import {
  computeHideSessionJobIds, computeRestoreSessionJobIds, isLocalDshOrigin, isLoopbackEndpointUrl, scanDshSessionDirs,
  type SessionArchiveContext, type SessionArchiveJob, type SessionArchiveScanStats,
} from './session-archive-scanner.js';
import { attachMethodReturns, CASE_RETURNS, STEP_RETURNS } from './method-returns.js';
import { A2ADispatchRejectedError, type A2AAcpOptions, type A2AOptionCatalog, type A2AOptionMode, type A2ASelectedOptions } from './types.js';
import { A2AAutomation, automationConfigSchema, createAutomationServer } from './automation.js';
import { sessionHostSchema } from './session-hosts.js';
import { formatSessionMessageMetadata, messagePreview, isReservedMessageId, RESERVED_MESSAGE_ID_PREFIXES, SessionDelivery, sessionBindSchema, sessionCapabilityDeclareSchema, sessionCapabilityGetSchema, sessionCapabilityRoleKindSchema, sessionOriginSchema, sessionSendSchema, sessionMessageSchema, sessionResolveSchema, sessionHostMigrateSchema, type SessionCapabilityRoleKind } from './session-delivery.js';
import {
  LOGICAL_SESSION_KINDS, LogicalSessionError, backfillA2ALogicalSessions, backfillLogicalSessions,
  ensureA2AWorkerLogicalSession, ensureBoundLogicalSession, ensureObservedOriginLogicalSession,
  listLogicalSessions, logicalRecordFor, logicalSessionSchema, rebuildShellIndex, registerLogicalSession,
  resolveLogicalSession, retiredShell, sessionLogicalGetSchema, sessionLogicalListSchema,
  sessionLogicalRegisterSchema, sessionLogicalResolveSchema, switchLogicalShellOnRotate, validateRotateLogicalShell,
  type LogicalBackfillA2AEntry, type LogicalBackfillBinding, type LogicalBackfillRotation, type LogicalSessionKind,
  type LogicalSessionProjection, type LogicalSessionRecord,
} from './logical-session.js';
import { messageCorrelationSchema, normalizeCorrelation, SESSION_DELIVERY_MODES, type MessageCorrelation } from './session-hosts.js';
import { artifactLinks, attemptFailureNoticeResult, buildAttemptFailureContext, formatNotice, formatNoticeSummary, formatProcessRequestNotice, formatProcessRequestSummary, formatSubscriberNotice, formatSubscriberNoticeSummary, formatTodoSnapshotBlock, type RemoteAgentNotice, type SubscriberNotice } from './notices.js';
import { generateResultBrief } from '../execution/result-brief.js';
import { detectStandaloneProviderErrorText } from '../execution/turn-anomaly.js';
import {
  classifyTurnCompletionAttribution,
  completionPolicyPatchSchema,
  decideCompletionAction,
  resolveCompletionPolicy,
  type CompletionPolicyPatch,
} from '../execution/completion-policy.js';
import { explicitSubmitPayloadSchema } from '../execution/explicit-submit.js';
import { roleSkillProfileSchema } from '../roles/skills.js';
import type { StepSubmitMode } from '../execution/step-orchestration.js';
import { materializeSubscription, notificationListSchema, notificationSubscribeSchema, notificationSubscriptionSchema, notificationUnsubscribeSchema, notifySubscriptionInputSchema, subscriberMessageId, subscriberTargetKey, type NotificationSubscription, type NotifySubscriptionInput } from './notifications.js';
import { a2aModelCatalogSchema } from './model-catalog.js';
import {
  a2aOptionCatalogSchema,
  classifyUnknownPresetError,
  DEFAULT_OPTION_CATALOG_CACHE_TTL_MS,
  DEFAULT_OPTION_CATALOG_TIMEOUT_MS,
  DispatchPreflightError,
  OptionCatalogCache,
  optionCatalogCacheKey,
  validateDispatchOptionsAgainstCatalog,
  type OptionCatalogLookupResult,
} from './dispatch-preflight.js';
import { a2aPreflightInputSchema, a2aPreflightRequirementsSchema, a2aPreflightReportSchema, validateReadOnlyPaths } from './preflight.js';
import { a2aResultContractSchema, sanitizeFailureReason, type A2AResultContract, type A2AResultMetadata } from './result-metadata.js';
import { ARTIFACT_CONTENT_LIMIT } from './artifact-content.js';
import { deliveryInstructions, deliveryModeSchema, resolveDefaultJobDirectory, snapshotInstructions, spaceInstructions, submitModeInstructions, type DeliveryMode } from './job-directory.js';
import { WORKBENCH_UI_PATH, WorkbenchUi } from './workbench-ui.js';
import { notifyDesktop } from './desktop-notify.js';
import { noticeErrorSummary, readableErrorDigest, safeErrorCode, safeErrorSummary, safeErrorText, type SafeErrorSummary } from '../safe-error-summary.js';
import { isAcpAgentPreset, legacyLifecycle, normalizeLifecycle, oneShotShouldClose, contextAllowsClose, CONTEXT_TERMINAL_STATES, type CloseReason, type SessionLifecycle, sessionLifecycleSchema } from './session-lifecycle.js';
import { CapacityGovernor, type CapacityInspection } from '../capacity.js';
import { CapacityQueue } from '../capacity-queue.js';
import { TargetDirectory, TARGET_METHODS, type ExecutionTargetSnapshot } from '../execution/targets.js';
import { ProjectRoleDiscovery, DISCOVERY_METHODS, projectDiscoveryConfigSchema } from '../execution/project-discovery.js';
import { ExemplarStore, EXEMPLAR_METHODS, exemplarConfigSchema, loadInProcessTrajectory, sanitizeDelegations, type GateEvidenceCaptureContext, type JobLookupContext } from '../execution/exemplar.js';
import {
  buildGateEvidencePacket, formatGateEvidenceMarkdown,
  type GateEvidenceFacts, type GateEvidencePacket,
} from '../execution/gate-evidence.js';
import { deliveryProgress, deliveryException } from '../execution/delivery-progress.js';
import {
  ATOMIC_TASK_ID_PATTERN, ATOMIC_TASK_RECEIPT_FILE, atomicTaskFreezeSchema, atomicTaskInstructions,
  collectAtomicTaskReceipt, deriveAtomicTaskAllowedOutputRoots, loadAtomicTaskSpec,
  resolveAtomicTaskOutcome, runAtomicTaskScriptGate,
  type AtomicTaskFreeze, type AtomicTaskOutcome, type AtomicTaskReceipt,
} from '../execution/atomic-task.js';
import { JobLedger, latestTimestampMs, stepFlowIsTerminal, type AttemptMetrics, type AttemptRoutingRecord, type BusinessAcceptance, type LedgerState, type ExecutionStatus, type LedgerPrepareInput, type LedgerObservation, type LedgerEvent, type LedgerJob, type LedgerJobView, type LedgerAttempt, type RequestRecord } from '../execution/ledger.js';
import { invokeTicket, reopenForContinue, TicketError, TICKET_METHODS, type Ticket } from '../execution/ticket.js';
import {
  assertReviewerBindAuthorized, assertTicketSubmitGatewayAllowed, ledgerKey, latestExecutionSubmission,
  projectTicketSubmission, reviewerSessionBindSchema, reviewerSessionGetSchema, splitGatewayTicketParams,
  submissionEcho, submissionFanoutEventKey, submissionUpdatePayload, ticketSubmissionGetSchema,
  TicketSubmissionError, type ExecutionTicketSubmission, type ReviewerSessionBinding,
} from './ticket-submission-gateway.js';
import {
  aggregateSessionSpectrum, causedByInputSchema, compareTraceSummaryRecency, makeEdgeId,
  projectTraceTopology as projectTraceTopologyView, RoutingReturnTracker,
  sanitizeTopologyEdge, summarizeSessionSpectrum, summarizeTraceTopology, TelemetryEdgeStore, telemetryTraceIdSchema,
  type CausedByInput, type SessionSpectrumInput, type TelemetryEdgeFilter, type TopologyEdge, type TopologyEdgeKind,
  type TraceSummary, type TraceTopologyProjection,
} from '../execution/topology-telemetry.js';
import { projectDelegationMirror } from '../execution/delegation-mirror.js';
import {
  buildSessionTimeline, isValidSessionId, readDshSessionMetadata, resolveCanonicalWorkspace,
  sessionMetadataIsCached,
  type SessionTimeline, type SessionTimelineGate, type SessionTimelineMetadata, type TimelineBranchKind,
  type TimelineFailureReason, type TimelineGateKind, type TimelineGateStatus, type TimelineJobInput,
  type TimelineMessageInput,
} from '../execution/session-timeline.js';
import { continueByConvention, decideHandoff, HANDOFF_METHODS, invokeHandoff, offerConvention, proposeByFact, type Handoff, type HandoffSnapshot } from '../execution/handoff.js';
import {
  bareSessionId, buildSessionHandoffPacket, formatSessionHandoffMarkdown, resolveSessionHandoffId,
  sessionIdCandidates, SESSION_HANDOFF_MAX_JOBS, SESSION_HANDOFF_MAX_TURNS, SESSION_HANDOFF_MIN_JOBS,
  SESSION_HANDOFF_MIN_TURNS,
  type SessionHandoffApprovalFacts, type SessionHandoffApprovalItem, type SessionHandoffInboxMessage,
  type SessionHandoffJobFacts, type SessionHandoffPacket,
} from '../execution/session-handoff.js';
import { rolePublicationDirectory } from '../execution/spaces.js';
import { caseOpenSchema, CaseError, openCase, projectCase, requireCase, type CaseRecord } from '../execution/cases.js';
import { exportCaseGraphToTrialWorkflow } from '../execution/case-workflow-export.js';
import {
  appendCaseNode, caseAutonomyModeSchema, caseGraphFor, caseRiskLevelSchema, caseRouteActionSchema,
  createCaseRouteProposal, decideCaseRouteProposal, CaseDagError,
  type CaseDagNode, type CaseGraphState, type CaseRouteProposal,
} from '../execution/case-dag.js';
import { factRecordSchema, factSatisfied, receiptRecordSchema, recordFact, recordReceipt } from '../execution/externals.js';
import { SnapshotError, SnapshotStore } from '../execution/snapshots.js';
import { decideHumanReview, HumanReviewError, humanReviewDecisionSchema } from '../execution/human-review.js';
import { answerProcessRequest, createProcessRequest, expireProcessRequest, processRequestAnswerSchema, processRequestCreateSchema, processRequestSchema, ProcessRequestError, projectProcessRequest, QUESTION_REQUIRES_PERSON, sameProcessRequest, type ProcessRequest } from '../execution/process-request.js';
import { answerPreviewFromAnswer } from '../execution/process-answer-view.js';
import { redactPermissionAudit } from '../execution/permission-facts.js';
import { declaredReadOnlyPaths, evaluateReadOnlyPermission, type ReadOnlyPolicyConfig } from '../execution/readonly-policy.js';

/** How long a policy decision stays resolvable for its waiting caller. */
const AUTO_DECISION_TTL_MS = 5 * 60 * 1000;
/** Upper bound on remembered policy decisions (oldest are evicted first). */
const AUTO_DECISION_LIMIT = 256;
import { chatItems, pageChat } from '../execution/workbench-chat.js';
import { listWorkbenchTasksFromSource, listScopedWorkbenchTasksFromSource, filterWorkbenchSummariesFromSource, listWorkbenchAgentsFromSource, projectWorkbenchTask, resolveActiveStepIndex, listWorkbenchTodos, getWorkbenchTodo,
  WORKBENCH_TODO_LIMIT_MAX, type AcpTaskSummary, type WorkbenchListQuery, type WorkbenchTodoQuery } from '../execution/workbench.js';
// S1 (a2a side): the read-only derived Todo relation projection. ONE derivation per request, shared by
// the A2A Todo API and the workbench routes; it is never authoritative and never gate eligible.
import { deriveTodoRelationProjection, derivedRowKey, type TodoDerivedRelationRow, type TodoDerivedRelationScope } from './todo-relation-view.js';
import { WORKBENCH_EVENTS_PATH, WORKBENCH_EVENT_PREVIEW_MAX_CHARS, WorkbenchEventHub } from './workbench-events.js';
import { RoomError, RoomService, roomCreateSchema, roomHistorySchema, roomMembersSchema, roomPostSchema, type RoomWake } from './rooms.js';
import { isPmError, PM_SCOPE_METHODS, pmErrorHttpStatus, PmGateway, resolveWorktreeOriginalCwdFromMappings, todoPrProjectionKey, type WorkerPmInfo } from './pm-gateway.js';
import { classifyProbeError, redactForLog } from './safe-diagnostics.js';
import { branchIsMerged, createManagedWorktree, disallowedDirtyFiles, fastForwardManagedWorktree, inspectManagedWorktree, removeManagedWorktree, worktreeIsolationRecordSchema, type WorktreeIsolationRecord } from '../execution/worktree-isolation.js';
import { DEFAULT_ARCHIVE_AFTER_MS, DEFAULT_DEVICE_ID, DEFAULT_SENTINEL_HITS, DEFAULT_SENTINEL_WINDOW_MS, canonicalWorkspacePath, decideWorkspace, emptyWorkspaceActivity, projectWorkspaceActivity, observeWorkspaceDispatch, WORKSPACE_DECISION_CHOICES, type WorkspaceActivitySettings, type WorkspaceActivityState, type WorkspaceDecision } from '../execution/workspace-activity.js';
import { DEFAULT_DOWNGRADE_AFTER_FIRST_PASS, emptyTaskHealth, observeTaskHealth, projectBirth, type TaskHealthState } from '../execution/workspace-memory.js';
import { projectWorkbenchCase, projectWorkbenchCaseList } from '../execution/case-view.js';
import { projectApprovals } from '../execution/approvals-view.js';
import { discoverProjectRoots, readRoleRsi, RoleRsiError } from '../execution/role-rsi.js';
import {
  discoverWorkflowRoots, listWorkflows, readWorkflow, readWorkflowSource, WorkflowError, WorkflowVersionStore, inlineWorkflowDigest,
} from '../execution/workflows.js';
import { AgentRegistry, AgentRegistryError, readDevelopment, type DevelopmentAdmission } from '../execution/agent-registry.js';
import { agentNamePattern, listAgentFiles } from '../execution/agent-files.js';
import { createPptDeliveryRun, recoverPptDeliveryRun, assertPptDeliveryRecoverable, advancePptDelivery, pptDeliveryInputSchema, pptDeliveryPolicySchema, pptDeliveryRecoveryInputSchema,
  scriptDirectory, scriptRevisionName, type PptDeliveryRun, type PptDeliveryChild, type PptDeliveryChildRequest, type PptDeliveryRecoveryInput } from '../execution/ppt-delivery.js';
import { advanceReportReview, createReportReviewRun, reportBindingDigest, reportRevision, reportReviewInputSchema, reportReviewPolicySchema, type ReportReviewRun } from '../execution/report-review.js';
import {
  ASYNC_TODO_EVENT_JOB_PREFIX, AsyncTodoError, asyncTodoBoardJobId, asyncTodoQuietAnchor, buildTodoSnapshot, clipCodePoints, computeTodoCandidateSignature,
  isAsyncTodoJob, todoDispatchInputOf, todoItemInputSchema, todoJobFactsOf, todoLifecycleSchema, todoLiveLifecycle, todoNudgeDedupeKey, todoSnapshotReadiness,
  todoWaveDedupeKey, todoWaveMembers, todoWaveTerminalStatus, asyncTodoNudgeMessageId, asyncTodoWaveMessageId, validateTodoGoal,
  type AsyncTodoBoard, type TodoItem, type TodoItemInput, type TodoItemView, type TodoPrSummary, type TodoSnapshot, type TodoUpdateItemInput,
} from '../execution/async-todo.js';
import type { AsyncTodoQueueReviewResult } from '../execution/ledger.js';
import {
  canConvergeAwaitingOptionsSubmissionUnknown,
} from '../execution/execution-projection.js';
import {
  heartbeatMessageId, heartbeatWindowDedupeKey, resolveHeartbeatPort,
  type AsyncTodoHeartbeatConfig, type HeartbeatLedgerPort, type HeartbeatNudgeOutcome,
} from './async-todo-heartbeat.js';
import {
  compileAsyncTodosToStepWorkflow, normalizeQueueTodoInputs, prefreezeAtomicTaskPackages,
  type CompiledAsyncTodoQueue,
} from '../execution/async-todo-compiler.js';
import {
  advanceStepJob, decideStepApproval, prepareStepWorkflow, recoverBlockedStep, rollbackStepTo, runDefaultScriptGate, normalizeSafeHttpUrl,
  type StepDriverAdapter, type StepRoleTurnInput, type StepRoleTurnResult, type StepScriptGateInput, type StepScriptGateResult,
  type ScriptCheckRunnerResult, type StepDecision, type StepRecovery,
} from '../execution/step-driver.js';
import { StepOrchestrationError, type FrozenStepArtifact, type StepDecider } from '../execution/step-orchestration.js';
import { createChecklistScriptRunner } from '../execution/step-script-runner.js';

import { assertSafeRoleId, assetLifecycleSchema, computeAcceptanceLock, formatSkillPointerHeader, materializeSkillPack,
  resolveSkillPackGraph, roleAssetLifecycleDirectory, verifyRoleFormalLifecycle, type AcceptanceLock, type MountedSkill,
  type SkillPackGraph } from '../roles/index.js';
import { enqueueAcceptedProposal, isSafeBacklogRoleId } from '../rsi/backlog.js';
import {
  assertCrossModelFamily,
  classifyFallbackTrigger,
  DEFAULT_MAX_FALLBACK_DURATION_MS,
  endpointKey,
  extractModelFamily,
  FALLBACK_TRIGGER_KINDS,
  normalizeRoleRouting,
  routingEndpointSchema,
  routingSlotV2Schema,
  selectDispatchCandidate,
  type FallbackTriggerKind,
  type RoutingEndpoint,
  type RoutingSlotV2,
} from '../roles/routing.js';
export type { RemoteAgentNotice } from './notices.js';

const string = z.string().trim().min(1).max(512);
/** A reasoning effort id from the host model catalog; opaque but bounded. */
const reasoningSchema = z.string().trim().min(1).max(64);
/**
 * How many task rows a `snapshot` frame may carry. It matches the REST page size, so the first
 * frame is exactly what one `GET /workbench/tasks` page would return.
 */
const WORKBENCH_EVENT_SNAPSHOT_TASK_LIMIT = 200;
const endpoint = z.string().url().refine(value => {
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
}, 'Expected an HTTP(S) URL without embedded credentials');
const configSchema = z.object({
  stateDirectory: string,
  /**
   * Storage engine for the gateway state. Since PR-C4 the default is the unified `gateway.sqlite`
   * (the `'sqlite'` backend): one database holds the gateway wrapper state, the {@link JobLedger} hot
   * state and the `SessionDelivery` queues, and a one-time import migrates an existing JSON state
   * directory (which is left byte-for-byte read-only). The historical JSON files remain a first-class
   * option: `storageBackend: 'json'` (or the `A2A_GATEWAY_STORAGE=json` env override) is the escape
   * hatch / rollback path and behaves exactly as before. `a2a storage export-json` reconstructs those
   * files from a database. Selecting `'json'` never loads `node:sqlite` (no `ExperimentalWarning`).
   */
  storageBackend: z.enum(['json', 'sqlite']).default('sqlite'),
  port: z.number().int().min(0).max(65535).default(36814),
  remotes: z.record(string, z.object({ url: endpoint, token: string }).strict()),
  callback: z.object({ host: string, port: z.number().int().min(0).max(65535), url: endpoint, token: string }).strict().optional(),
  notificationTargets: z.record(string, z.object({ url: endpoint, token: string }).strict()).default({}),
  sessionHosts: z.record(string, sessionHostSchema).default({}),
  /** Optional root for managed isolation worktrees; defaults to <stateDirectory>/isolation-worktrees. */
  worktreeRoot: z.string().trim().min(1).refine(value => path.isAbsolute(value), 'worktreeRoot must be absolute').optional(),
  /** Caller-supplied activity hints. Resident cwds are not a roster; SuperAgent remains the source of truth. */
  workspaceActivity: z.object({
    deviceId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/).default(DEFAULT_DEVICE_ID),
    archiveAfterMs: z.number().int().positive().max(366 * 24 * 60 * 60 * 1000).default(DEFAULT_ARCHIVE_AFTER_MS),
    sentinelWindowMs: z.number().int().positive().max(366 * 24 * 60 * 60 * 1000).default(DEFAULT_SENTINEL_WINDOW_MS),
    sentinelHits: z.number().int().min(2).max(50).default(DEFAULT_SENTINEL_HITS),
    residentCwds: z.array(z.string().min(1).max(4096)).max(200).default([]),
  }).strict().optional(),
  /** Threshold for the downgrade suggestion. 1acp never changes the model or task.json itself. */
  taskHealth: z.object({ downgradeAfterFirstPass: z.number().int().min(2).max(100).default(DEFAULT_DOWNGRADE_AFTER_FIRST_PASS) }).strict().optional(),
  /** Environment variable holding the SuperAgent-only token required by the HTTP capability-declare channel. */
  superagentCapabilityTokenEnv: z.string().trim().min(1).default('ONEAGENTS_SUPERAGENT_TOKEN'),
  automation: automationConfigSchema.optional(),
  projectDiscovery: projectDiscoveryConfigSchema.optional(),
  exemplar: exemplarConfigSchema.optional(),
  pollIntervalMs: z.number().int().min(50).max(60_000).default(3000),
  /**
   * Hard upper bound for ONE phase of `reconcile()`. A phase that never settles is abandoned after this
   * window (the work itself is not killable, but the round stops waiting for it) so a stuck probe, refresh
   * or cancellation can never pin `this.reconciling` and starve the notification/delivery phases behind it.
   * The physical session-archive scan gets `Math.max(this, 60_000)` because it walks real directories.
   */
  reconcilePhaseTimeoutMs: z.number().int().min(50).max(10 * 60_000).default(30_000),
  /**
   * Hard upper bound for ONE job's remote pull inside `refresh()`: the transport handshake plus `getTask`.
   *
   * Deliberately independent of `reconcilePhaseTimeoutMs`. A single dead remote could otherwise burn the whole
   * `refreshJobs` phase budget and starve its sibling jobs, while the pull itself stayed pending forever: the
   * `this.refreshing` entry would keep handing the same zombie promise to every later round (the 324-timeout
   * incident), and a hung `createFromUrl` would poison every later request to that remote. On expiry the pull is
   * aborted at the socket, a still-unresolved client promise is evicted, and the job backs off as `failed`.
   */
  refreshTimeoutMs: z.number().int().min(50).max(10 * 60_000).default(15_000),
  /** Per-request HTTP transport timeout for remote A2A client calls (default 10s; tests may inject a shorter bound). */
  clientTimeoutMs: z.number().int().min(100).max(10 * 60_000).default(10_000),
  /** Short TTL in-memory cache for remote option-catalog preflight validation (0 disables caching). */
  optionCatalogCacheTtlMs: z.number().int().min(0).max(10 * 60_000).default(DEFAULT_OPTION_CATALOG_CACHE_TTL_MS),
  /** Per-request timeout for remote option-catalog preflight queries before safely degrading. */
  optionCatalogTimeoutMs: z.number().int().min(50).max(60_000).default(DEFAULT_OPTION_CATALOG_TIMEOUT_MS),
  /**
   * Staleness threshold for the `/health` reconcile watchdog. Omitted, it derives from the poll cadence:
   * `Math.max(60_000, pollIntervalMs * 10)`. Exceeding it while a round is in flight (or after the last
   * completed round) reports `reconcile.status: "degraded"` instead of a silent `ok`.
   */
  reconcileStallThresholdMs: z.number().int().min(1_000).max(24 * 60 * 60_000).optional(),
  /** Upper bound for the in-memory exponential backoff applied to a stuck or failing non-terminal job. */
  refreshMaxBackoffMs: z.number().int().min(50).max(24 * 60 * 60_000).default(5 * 60_000),
  /**
   * Recovery policy for cached read-only probe failures. A single transient 5s timeout otherwise
   * parks a target as unavailable for up to 10 minutes (exponential failure backoff), so every
   * dispatch in that window blind-collides with the cache. A rate-limited forced re-probe before
   * the first dispatch resolves this without letting a storm of retries hammer a dead host.
   */
  probeRecovery: z.object({
    enabled: z.boolean().default(true),
    /** Minimum wall-clock gap between two forced re-probes of the same target (single-flight is separate). */
    minIntervalMs: z.number().int().min(100).max(10 * 60_000).default(10_000),
    /** Operator knob to cap the failure TTL; the default keeps the historical 10-minute behaviour. */
    maxFailureTtlMs: z.number().int().min(1_000).max(600_000).default(600_000),
  }).strict().default({ enabled: true, minIntervalMs: 10_000, maxFailureTtlMs: 600_000 }),
  /**
   * Safety window after which a `submission_unknown` attempt that never obtained ANY remote task reference
   * (no `taskId`/`flowRunId`/`runId`) and has no local wrapper/PPT/report run is converged to a deterministic
   * terminal `known_not_submitted` + `failed`, so a zombie unknown can leave the active view and be archived.
   * Default 24h. Only positive integers are accepted; tests may inject a small value to exercise the window.
   * A dispatch-time ambiguity (`markUnknown`) is still fail-closed: it is never downgraded before this window,
   * and an attempt carrying a remote reference is never converged at all.
   */
  unknownConvergenceTimeoutMs: z.number().int().positive().default(24 * 60 * 60 * 1000),
  /**
   * Minimal observability: after a step's `passedAt`, warn (once per attempt) when the job has folded
   * terminal but no owner notice exists yet. This is the silent-emission safety net for the
   * "wrapper terminal before step passed" race (a real incident waited 9h44m for an explicit query).
   * Configurable so tests can shrink the window; a non-positive value disables the check.
   */
  stepNoticeMissingAlertMs: z.number().int().min(0).max(24 * 60 * 60 * 1000).default(5 * 60 * 1000),
  pptDelivery: pptDeliveryPolicySchema.optional(),
  reportReview: reportReviewPolicySchema.optional(),
  /**
   * Optional host-provided deterministic runner for step `script` gates. When a step declares named checks
   * beyond the built-in `required_artifacts`, the default gate refuses to pass unless such a runner executes
   * them. Injected via config so a host/test can run real custom script checks.
   */
  stepScriptRunner: z.custom<(checks: string[], input: StepScriptGateInput) => ScriptCheckRunnerResult | Promise<ScriptCheckRunnerResult>>().optional(),
  workbench: z.object({ /** Omit on a trusted network: the page opens without login and the API needs no bearer. */ token: string.optional(), reviewerId: string.default('local-owner'), reviewerName: string.optional(),
    /** Who may decide each gate. A gate with nobody named falls back to the reviewer. */
    gateReviewers: z.object({ handoff: string.optional(), publish: string.optional(), acceptance: string.optional() }).strict().optional(),
    publicBaseUrl: endpoint.optional(),
    /** Shared with a host that serves this page itself (DSH). Over the bearer API, only its relayed page requests may publish or decide reviews. */
    pageRelaySecret: z.string().min(32).optional(),
    allowedOrigins: z.array(string).optional(),
    requireTodoForDispatch: z.boolean().optional(),
    /** How long a question, plan or tool approval waits for a person. The ACP bridge's ACP_INTERACTION_TIMEOUT_MS must be at least as long. */
    requestTimeoutMinutes: z.number().int().min(1).max(24 * 60).default(5),
    /** Show a macOS notification when a request starts waiting. */
    desktopNotifications: z.boolean().default(false),
    /** Push a steer wakeup to the bound origin session when a child task opens a process request. */
    notifyOriginOnProcessRequest: z.boolean().default(true),
    /** Project whose `.1agents/roles` the RSI panel reads. Omitted, the gateway walks up from its state directory and the process cwd. */
    projectRoot: z.string().min(1).refine(value => path.isAbsolute(value) && !value.includes('\0'), 'projectRoot must be an absolute path').optional() }).strict().optional(),
  /** Same-machine ACP ledger. Omitted callers do not read the default home directory. */
  capacityDirectory: z.string().min(1).optional(),
  /** P3 idle close for persistent ACP sessions. idleTtlSeconds on a job overrides persistentIdleTtlSeconds. */
  /** Retention days for active gateway state. Terminal tasks and completed records whose last activity is older than this are archived. Default 1 day. */
  coldRetentionDays: z.number().int().min(1).max(365).default(1),
  /**
   * SQLite mode: once per `intervalMs`, physically scan the DSH session trees and hide tasks whose own DSH
   * session has been moved to `sessionsArchiveDir`, restoring cold tasks whose session is live again. When
   * `enabled` is false it is off. `sessionsDir`/`sessionsArchiveDir` are absolute paths; a library/test
   * caller that omits `sessionsDir` never causes the scanner to read the host's real `~/.dsh/sessions`
   * (the same safety convention as `capacityDirectory`). The `acp-service a2a gateway` daemon fills them in.
   */
  sessionArchiveScan: z.object({
    enabled: z.boolean().default(true),
    sessionsDir: z.string().min(1).refine(value => path.isAbsolute(value) && !value.includes('\0'), 'sessionsDir must be an absolute path').optional(),
    sessionsArchiveDir: z.string().min(1).refine(value => path.isAbsolute(value) && !value.includes('\0'), 'sessionsArchiveDir must be an absolute path').optional(),
    intervalMs: z.number().int().min(1000).max(30 * 24 * 60 * 60 * 1000).default(24 * 60 * 60 * 1000),
  }).strict().optional(),
  /**
   * PR-T5/T10: optional override for where the read-only coordinator-session timeline route looks for
   * session journals.
   *
   * When omitted, `@1agents/session-reader` performs its all-host search (DSH hot store, DSH cold
   * archive, Claude Code, Codex, Antigravity, Grok). An explicit `sessionsDir` (config or a test)
   * restricts lookup to that single DSH root so tests never touch the host's real journals.
   */
  sessionTimeline: z.object({
    sessionsDir: z.string().min(1).refine(value => path.isAbsolute(value) && !value.includes('\0'), 'sessionsDir must be an absolute path').optional(),
    /** Hard cap on the decompressed journal this route will parse; a larger file is reported, not read. */
    maxBytes: z.number().int().min(1024).max(256 * 1024 * 1024).default(64 * 1024 * 1024),
  }).strict().optional(),
  sessionLifecycle: z.object({
    persistentIdleTtlSeconds: z.number().int().min(0).max(30 * 24 * 60 * 60).default(600),
    idleScanIntervalMs: z.number().int().min(50).max(10 * 60_000).default(60_000),
    inputRequiredAlertSeconds: z.number().int().min(1).max(30 * 24 * 60 * 60).default(2 * 60 * 60),
    /** remote_agent_close mode "delete" is refused unless this is set. Delete cannot be undone. */
    allowDelete: z.boolean().default(false),
  }).strict().default({ persistentIdleTtlSeconds: 600, idleScanIntervalMs: 60_000, inputRequiredAlertSeconds: 2 * 60 * 60, allowDelete: false }),
}).strict().superRefine((config, ctx) => {
  const machineTokens = [...Object.values(config.remotes).map(remote => remote.token), config.callback?.token,
    ...Object.values(config.notificationTargets).map(target => target.token), config.automation?.token];
  if (config.workbench?.token && machineTokens.includes(config.workbench.token)) {
    ctx.addIssue({ code: 'custom', path: ['workbench', 'token'], message: 'Workbench requires a separate credential from agent remotes' });
  }
  for (const [id, schedule] of Object.entries(config.automation?.schedules ?? {})) {
    if (!Object.hasOwn(config.remotes, schedule.remote)) ctx.addIssue({ code: 'custom', path: ['automation', 'schedules', id, 'remote'], message: 'Unknown automation remote' });
    if (schedule.notificationTarget && !Object.hasOwn(config.notificationTargets, schedule.notificationTarget)) ctx.addIssue({ code: 'custom', path: ['automation', 'schedules', id, 'notificationTarget'], message: 'Unknown automation notificationTarget' });
  }
});
export type A2AGatewayConfig = z.input<typeof configSchema>;
type Config = z.output<typeof configSchema>;

const originFields = { originSessionId: string };
/**
 * `?todoIds=a,b,c` — the HTTP query string carries a comma separated id list, because
 * `Object.fromEntries(url.searchParams)` keeps only the LAST value of a repeated key. An empty list is
 * a legitimate filter (it selects nothing), so it is NOT folded into `undefined`.
 */
function parseTodoIdList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return value.split(',').map(item => item.trim()).filter(item => item.length > 0);
}
/** Who acted: a person, or a coach agent naming its session. A person also carries the reviewer's id. */
const actorSchema = z.object({ kind: z.enum(['person', 'coach']), id: string.optional(), agent: string.optional(), sessionId: string.optional(),
  via: z.enum(['page', 'relay']).optional() }).strict();
const taskFields = { ...originFields, remote: string, taskId: string };
const prompt = z.string().min(1).max(256 * 1024).refine(value => Boolean(value.trim()), 'Prompt must contain text');
const notifySessionsSchema = z.array(notifySubscriptionInputSchema).max(32).optional();
// `readOnlyPaths` is an accepted host-preflight requirement, but the PUBLIC `/manifest` argument schemas
// must stay byte-identical (a hard published-byte budget). The exposed variants omit it; the open
// `input` record of `execution_submit`/`execution_continue` is where a caller actually declares it.
const exposedPreflightRequirementsSchema = a2aPreflightRequirementsSchema.omit({ readOnlyPaths: true });
const exposedPreflightInputSchema = a2aPreflightInputSchema.omit({ readOnlyPaths: true });
const spawnSchema = z.object({ ...originFields, remote: string, prompt,
  cwd: string.refine(value => path.posix.isAbsolute(value), 'cwd must be an absolute remote path'),
  agentPreset: string.optional(), notificationTarget: string.optional(), title: string.optional(),
  roleId: string.optional(),
  preflight: exposedPreflightRequirementsSchema.optional(), resultContract: a2aResultContractSchema.optional(),
  deliveryMode: deliveryModeSchema.optional(),
  clientRequestId: string.optional(), lifecycle: sessionLifecycleSchema.optional(),
  provider: string.optional(), model: string.optional(), reasoning: reasoningSchema.optional(), initiatedBy: actorSchema.optional(),
  notifySessions: notifySessionsSchema,
}).strict();
const preflightSchema = exposedPreflightInputSchema.extend({ ...originFields, remote: string }).strict();
const modelCatalogQuerySchema = z.object({ ...originFields, remote: string }).strict();
const taskSchema = z.object(taskFields).strict();
const messageSchema = z.object({ ...taskFields, prompt, initiatedBy: actorSchema.optional(), clientRequestId: string.optional(), roleId: string.optional(), preflight: exposedPreflightRequirementsSchema.optional(), resultContract: a2aResultContractSchema.optional(), lifecycle: sessionLifecycleSchema.optional(), autoResume: z.boolean().optional(), provider: string.optional(), model: string.optional(), reasoning: reasoningSchema.optional(), deliveryMode: deliveryModeSchema.optional() }).strict();
const closeSchema = z.object({ ...originFields, remote: string, taskId: string.optional(), contextId: string.optional(), sessionId: string.optional(), mode: z.enum(['close', 'delete']).optional(), force: z.boolean().optional(), clientRequestId: string.optional() }).strict();
const sessionsSchema = z.object({}).strict();
const inboxSchema = z.object(originFields).strict();
const ackSchema = z.object({ ...originFields, noticeId: string }).strict();
/** Cross-session message: the sender must name itself; routing metadata stays in the gateway ledger. */
const sessionDeliveryModeSchema = z.enum(SESSION_DELIVERY_MODES);
const publicSessionMessageId = z.string().trim().min(1).max(512).refine(value => !/[\u0000-\u001f\u007f]/.test(value), 'message ids must not contain control characters');
const sessionMessageSendSchema = z.object({
  fromSessionId: publicSessionMessageId,
  fromHost: publicSessionMessageId.optional(),
  toSessionId: publicSessionMessageId,
  toHost: publicSessionMessageId.optional(),
  messageId: publicSessionMessageId.optional(),
  text: z.string().min(1).max(256 * 1024).refine(value => Boolean(value.trim()), 'message text must contain text'),
  mode: sessionDeliveryModeSchema.optional(),
  summary: z.string().trim().min(1).max(240).optional(),
  /** Advisory reply expectation carried to the recipient and inbox statistics. */
  expectsReply: z.boolean().optional(),
  /** Optional L0 `MessageCorrelation` tags carried to the DSH host envelope; unknown keys are rejected. */
  correlation: messageCorrelationSchema.optional(),
  /**
   * PR-T1 gateway-side causal tags. They are parsed and STRIPPED at the gateway boundary — they never
   * reach `session-delivery` or the L0 host envelope, and `messageCorrelationSchema` stays untouched.
   */
  traceId: telemetryTraceIdSchema.optional(),
  causedBy: causedByInputSchema.optional(),
}).strict();
const sessionMessageReplySchema = z.object({
  fromSessionId: publicSessionMessageId,
  fromHost: publicSessionMessageId.optional(),
  replyToMessageId: publicSessionMessageId,
  messageId: publicSessionMessageId.optional(),
  text: z.string().min(1).max(256 * 1024).refine(value => Boolean(value.trim()), 'message text must contain text'),
  mode: sessionDeliveryModeSchema.optional(),
  summary: z.string().trim().min(1).max(240).optional(),
  expectsReply: z.boolean().optional(),
}).strict();
const sessionMessageInboxSchema = z.object({
  sessionId: publicSessionMessageId,
  host: publicSessionMessageId.optional(),
  direction: z.enum(['all', 'sent', 'received']).optional(),
  pendingOnly: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional(),
  offset: z.number().int().min(0).optional(),
}).strict();
// `projectRoot` is an explicit scope, so an empty string must be refused rather than silently
// degrading to the gateway's multi-root discovery (see `workflowRoots`'s isolated branch).
const workflowProjectRoot = z.string().trim().min(1).optional();
const workflowListSchema = z.object({ originSessionId: string.optional(), projectRoot: workflowProjectRoot }).strict();
const workflowGetSchema = z.object({ originSessionId: string.optional(), projectRoot: workflowProjectRoot, workflowId: string }).strict();
/** Promote accepts the legacy evidence line and the flywheel's clean-context reproduction evidence. */
const workflowPromoteSchema = z.object({ evidence: z.string().trim().max(2000).optional(),
  reproduceEvidence: z.string().trim().max(4000).optional() }).strict();
/** Rollback moves the formal pointer to a stored snapshot; the reason is mandatory audit text. */
const workflowRollbackSchema = z.object({ targetDigest: z.string().regex(/^[a-f0-9]{64}$/), reason: z.string().trim().min(1).max(2000) }).strict();
const executionSubmitSchema = z.object({ ...originFields, targetId: string, input: z.record(z.string(), z.unknown()),
  clientRequestId: string.optional(), title: string.optional(), parentJobRef: z.object({ sourceId: string, jobId: string }).strict().optional(),
  parentAttemptId: string.optional(), purpose: string.optional(), resultRevision: string.optional(), caseId: string.optional(),
  caseGoal: z.string().trim().min(1).max(4000).optional(), handoffId: string.optional(),
  replacesJobRef: z.object({ sourceId: string, jobId: string }).strict().optional(), initiatedBy: actorSchema.optional(),
  notifySessions: notifySessionsSchema }).strict();
const executionJobSchema = z.object({ ...originFields, jobId: string }).strict();
/** `execution_get` may also project the read-only L0 delegation mirror; it stays opt-in so the default view is unchanged. */
const executionGetSchema = executionJobSchema.extend({ includeDelegationMirror: z.boolean().optional() }).strict();

/**
 * Courtesy window for repeated single-task reads on the external `/invoke` route.
 *
 * Agents that poll `task(action="query")` are asking the same A2A job again and again while the
 * gateway already reconciles it in the background and delivers a terminal notice. A query by the
 * same caller for the same job inside this window is answered from the ledger snapshot (no remote
 * pull) and carries a friendly `pollingReminder`; the first query and any query after the window
 * keep the original refresh behaviour.
 *
 * This guard belongs to the external `/invoke` route (which `task(action="query")` uses), NOT to
 * in-process `gateway.invoke(...)` calls. Orchestration callers that need the old on-demand refresh
 * semantics on that route — the `acp-service rsi` CLI and internal batch/review reads of the task
 * tools — send {@link EXECUTION_QUERY_POLLING_BYPASS_HEADER} explicitly.
 */
export const EXECUTION_QUERY_POLLING_WINDOW_MS = 30_000;
export const EXECUTION_QUERY_POLLING_BYPASS_HEADER = 'x-1agents-query-fresh';
export const EXECUTION_QUERY_POLLING_MESSAGE =
  'A2A 任务可以异步执行，不阻塞调用方；任务完成或需要你处理时系统会主动提醒，无需反复查询。' +
  '本次查询距上次不足 30 秒，已直接返回当前账本状态（后台 reconcile 会持续刷新）。';
/** Additive, optional field on an `execution_get` view; present only when the query was short-circuited. */
export interface ExecutionQueryPollingReminder {
  throttled: true;
  windowMs: number;
  retryAfterMs: number;
  message: string;
}
const executionCancelSchema = executionJobSchema.extend({ cascade: z.boolean().optional() }).strict();
const executionListSchema = z.object({ ...originFields, targetId: string.optional(), executionStatus: string.optional(),
  limit: z.number().int().min(1).max(200).default(50), offset: z.number().int().min(0).default(0) }).strict();
const executionContinueSchema = executionJobSchema.extend({ input: z.record(z.string(), z.unknown()), clientRequestId: string.optional(), initiatedBy: actorSchema.optional(), deliveryMode: deliveryModeSchema.optional() }).strict();
const isolationCleanupSchema = executionJobSchema.extend({ force: z.boolean().optional(), note: z.string().trim().max(2000).optional() }).strict();
/** A preview link is only ever an absolute http(s) URL: no `javascript:` / `data:` / `file:` can ride the schema. */
// S5: the schema both rejects an unsafe URL and stores the normalised `href` (control chars, userinfo, >2048
// bytes and every non-http(s) scheme are refused by the shared `normalizeSafeHttpUrl`).
const safeArtifactUrl = z.string().max(2048)
  .superRefine((value, ctx) => {
    if (normalizeSafeHttpUrl(value) === undefined) ctx.addIssue({ code: 'custom', message: 'url must be an absolute http(s) URL without credentials or control characters' });
  })
  .transform(value => normalizeSafeHttpUrl(value)!);
export const frozenArtifactSchema = z.object({ path: string, digest: string, size: z.number().int().nonnegative().optional(), mediaType: string.optional(),
  url: safeArtifactUrl.optional() }).strict();
/** RPC schemas for the three step-gate actions. Each is `type: "object"` for the node registration contract. */
const stepDecideSchema = z.object({ ...originFields, jobId: string, stepId: string,
  decision: z.enum(['approve', 'request_changes', 'cancel']), decidedBy: actorSchema,
  resultRevision: string.optional(), resultDigest: string.optional(), note: z.string().trim().max(4000).optional() }).strict();
const stepRecoverSchema = z.object({ ...originFields, jobId: string, stepId: string,
  action: z.enum(['retry', 'reset_session', 'takeover_pass']), decidedBy: actorSchema,
  role: z.enum(['executor', 'checker', 'evaluator']).optional(), resultRevision: string.optional(), resultDigest: string.optional(),
  frozenArtifacts: z.array(frozenArtifactSchema).max(200).optional(), note: z.string().trim().max(4000).optional() }).strict();
const stepRollbackSchema = z.object({ ...originFields, jobId: string, stepId: string, decidedBy: actorSchema, note: z.string().trim().max(4000).optional() }).strict();
/**
 * Workbench page schemas for step decisions / recoveries. Same shape as the RPC schemas but with a
 * `.superRefine` so a semantically incomplete body (approve without a bound candidate, request_changes
 * without a note, takeover_pass without a candidate/artifact) fails as a `z.ZodError` → HTTP 400 before it
 * can reach the state machine as a bare error. The RPC schemas stay plain objects so their JSON-Schema
 * registration (`z.toJSONSchema`, used by the DreamMate node) stays representable.
 */
const workbenchStepDecideSchema = z.object({ decision: z.enum(['approve', 'request_changes', 'cancel']),
  resultRevision: string.optional(), resultDigest: string.optional(), note: z.string().trim().max(4000).optional() }).strict()
  .superRefine((value, ctx) => {
    if (value.decision === 'approve') {
      if (!value.resultRevision?.trim()) ctx.addIssue({ code: 'custom', message: 'approve requires resultRevision and resultDigest', path: ['resultRevision'] });
      if (!value.resultDigest?.trim()) ctx.addIssue({ code: 'custom', message: 'approve requires resultRevision and resultDigest', path: ['resultDigest'] });
    }
    if (value.decision === 'request_changes' && !value.note?.trim()) {
      ctx.addIssue({ code: 'custom', message: 'request_changes requires a non-empty note', path: ['note'] });
    }
  });
const workbenchStepRecoverSchema = z.object({ action: z.enum(['retry', 'reset_session', 'takeover_pass']),
  role: z.enum(['executor', 'checker', 'evaluator']).optional(), resultRevision: string.optional(), resultDigest: string.optional(),
  frozenArtifacts: z.array(frozenArtifactSchema).max(200).optional(), note: z.string().trim().max(4000).optional() }).strict()
  .superRefine((value, ctx) => {
    if (value.action === 'takeover_pass') {
      if (!value.resultRevision?.trim()) ctx.addIssue({ code: 'custom', message: 'takeover_pass requires resultRevision and resultDigest', path: ['resultRevision'] });
      if (!value.resultDigest?.trim()) ctx.addIssue({ code: 'custom', message: 'takeover_pass requires resultRevision and resultDigest', path: ['resultDigest'] });
      if (!value.frozenArtifacts?.length) ctx.addIssue({ code: 'custom', message: 'takeover_pass requires frozenArtifacts', path: ['frozenArtifacts'] });
    }
  });
/** Parameter-validation messages the step drivers throw — a bad request (400), never a missing route (404). */
const STEP_REQUEST_PARAM_ERROR = /requires resultRevision and resultDigest|requires a non-empty note|requires frozenArtifacts/;
const executionEventsSchema = z.object({ ...originFields, jobId: string.optional(), afterSequence: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(500).default(100) }).strict();
const executionReviewSchema = executionJobSchema.extend({ attemptId: string, resultRevision: string, resultDigest: string,
  reviewStatus: z.enum(['pending', 'accepted', 'changes_requested']), note: string.optional(), decidedBy: actorSchema }).strict();
// -------------------------------------------------------------------------------------------------
// Async Todo private RPCs (PR-C, §6.1). They are dispatched ONLY by their own `invokeMethod()` branches:
// none of them is added to REMOTE_AGENT_METHODS / capabilities / the manifest, so the published byte
// budget cannot move by a single byte (A36).
// -------------------------------------------------------------------------------------------------
/** `stepWorkflowSchema` caps one step goal at 4000 characters; the supplement must fit inside that. */
const STEP_GOAL_MAX_CODEPOINTS = 4000;
const asyncTodoItemId = z.string().trim().min(1).max(512);
/** `async_todo_upsert`: 1..50 items of the `todo_update` union (goal edits and `{todoId, delete:true}`). */
const asyncTodoUpsertSchema = z.object({ ...originFields,
  items: z.array(z.unknown()).min(1).max(50),
  expectedBoardRevision: z.number().int().min(0).optional(),
  clientRequestId: string.optional(),
  /** Optional cwd used to normalize local `#N` `issueId` refs when the session has no `homeCwd`. */
  cwd: z.string().trim().min(1).max(4096).optional(),
  /** Optional audit identity; it may name a coach, never a person (§6.1 permission column). */
  decidedBy: actorSchema.optional(),
}).strict();
/**
 * `async_todo_watchdog_configure`: independent gateway RPC for the opt-in session heartbeat.
 *
 * Omitting `heartbeat` is a READ of the current config; `{ enabled: false }` disables it. No field is
 * added to any todo tool or to `session_bind`, and the method is NOT published in the manifest (it is
 * a private `/invoke` RPC exactly like the other `async_todo_*` methods).
 */
const asyncHeartbeatConfigSchema = z.object({
  enabled: z.boolean(),
  quietGraceMs: z.number().int().min(30_000).max(24 * 60 * 60 * 1000).optional(),
  maxNudges: z.number().int().min(0).max(10).optional(),
  intervalMs: z.number().int().min(30_000).max(24 * 60 * 60 * 1000).optional(),
}).strict();
const asyncTodoWatchdogConfigureSchema = z.object({ ...originFields,
  heartbeat: asyncHeartbeatConfigSchema.optional(),
  expectedBoardRevision: z.number().int().min(0).optional(),
  expectedWindowStart: string.optional(),
  clientRequestId: string.optional(),
  decidedBy: actorSchema.optional(),
}).strict();
const asyncTodoListSchema = z.object({ ...originFields,
  lifecycle: z.enum(['active', 'parked_waiting', 'blocked_human', 'terminal']).optional(),
  caseId: asyncTodoItemId.optional(),
  /** S1: expand one root's derived component only (read-only, never authoritative). */
  rootTodoId: asyncTodoItemId.optional(),
  /** S1: explicit todo id filter, applied after the scope/case/root filtering. */
  todoIds: z.array(asyncTodoItemId).max(500).optional(),
  /** S1: depth cap of a root expansion; only effective together with `rootTodoId`. */
  maxDepth: z.number().int().min(0).max(64).optional(),
  includePredecessors: z.boolean().optional(),
  includePrs: z.boolean().default(true),
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().min(0).default(0),
}).strict();
const asyncTodoGetSchema = z.object({ ...originFields, todoId: asyncTodoItemId,
  /** S1: the case scope of the derived projection. */
  caseId: asyncTodoItemId.optional(),
  /** S1: expand one root's derived component only (read-only, never authoritative). */
  rootTodoId: asyncTodoItemId.optional(),
  /** S1: depth cap of a root expansion; only effective together with `rootTodoId`. */
  maxDepth: z.number().int().min(0).max(64).optional(),
}).strict();
const asyncTodoDeleteSchema = z.object({ ...originFields, todoId: asyncTodoItemId,
  expectedBoardRevision: z.number().int().min(0).optional() }).strict();
/**
 * `async_todo_dispatch` has exactly four mutually exclusive shapes, checked in one refinement so the
 * caller gets a 400 before any target resolution could create a Job:
 *   - `todoId`      an existing board todo (single, horizontal);
 *   - `todo`        one inline todo (single, horizontal, requires an explicit stable `todoId`);
 *   - `todos`       2..50 inline todos (vertical queue);
 *   - `todoIds`     2..50 existing board todos (vertical queue).
 */
const optionModeSchema = z.enum(['select', 'last']);
const acpOptionItemSchema = z.object({
  id: z.string().trim().min(1).max(128),
  value: z.string().trim().min(1).max(256),
}).strict();
const selectedOptionsSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('standard'),
    confirmDefault: z.literal(true).optional(),
    provider: z.string().trim().min(1).max(256).optional(),
    model: z.string().trim().min(1).max(512).optional(),
    reasoning: z.string().trim().min(1).max(64).optional(),
  }).strict().superRefine((v, ctx) => {
    if (v.confirmDefault && (v.provider !== undefined || v.model !== undefined || v.reasoning !== undefined)) {
      ctx.addIssue({ code: 'custom', message: 'confirmDefault cannot be combined with provider/model/reasoning', path: ['confirmDefault'] });
    }
    if ((v.provider === undefined) !== (v.model === undefined)) {
      ctx.addIssue({ code: 'custom', message: 'provider and model must be passed together', path: ['provider'] });
    }
    if (v.reasoning !== undefined && (v.provider === undefined || v.model === undefined)) {
      ctx.addIssue({ code: 'custom', message: 'reasoning requires provider and model', path: ['reasoning'] });
    }
  }),
  z.object({
    kind: z.literal('acp'),
    confirmDefault: z.literal(true).optional(),
    modeId: z.string().trim().min(1).max(128).optional(),
    options: z.array(acpOptionItemSchema).max(32).optional(),
  }).strict().superRefine((v, ctx) => {
    if (v.confirmDefault && (v.modeId !== undefined || (v.options && v.options.length > 0))) {
      ctx.addIssue({ code: 'custom', message: 'confirmDefault cannot be combined with modeId/options', path: ['confirmDefault'] });
    }
  }),
]);

function takeOptionSelectionInput(input: Record<string, unknown>): {
  optionMode?: A2AOptionMode;
  selectedOptions?: A2ASelectedOptions;
  rest: Record<string, unknown>;
} {
  const rest: Record<string, unknown> = { ...input };
  const rawMode = rest.optionMode;
  const rawSelected = rest.selectedOptions;
  delete rest.optionMode;
  delete rest.selectedOptions;
  const optionMode = rawMode === undefined ? undefined : optionModeSchema.parse(rawMode);
  const selectedOptions = rawSelected === undefined ? undefined : selectedOptionsSchema.parse(rawSelected) as A2ASelectedOptions;
  if (optionMode === 'select' && selectedOptions !== undefined) {
    throw new Error('optionMode="select" cannot be combined with selectedOptions');
  }
  return { ...(optionMode ? { optionMode } : {}), ...(selectedOptions ? { selectedOptions } : {}), rest };
}

function formatOptionSelectionView(catalog: A2AOptionCatalog, jobId: string): Record<string, unknown> {
  const hint = `请确认当前默认配置或选择新参数，然后调用 task(action="continue", jobId="${jobId}", selectedOptions=...) 正式启动异步执行（省略 selectedOptions 等价于确认当前默认配置）。`;
  if (catalog.kind === 'standard') {
    return {
      kind: 'standard',
      preset: catalog.preset,
      current: catalog.default,
      available: { default: catalog.default, groups: catalog.groups },
      hint,
    };
  }
  return {
    kind: 'acp',
    preset: catalog.preset,
    agent: catalog.agent,
    current: catalog.current,
    available: {
      ...(catalog.modes?.length ? { modes: catalog.modes } : {}),
      configOptions: catalog.configOptions,
    },
    hint,
  };
}

const asyncTodoDispatchSchema = z.object({ ...originFields,
  todoId: asyncTodoItemId.optional(),
  todo: todoItemInputSchema.optional(),
  todos: z.array(todoItemInputSchema).min(2).max(50).optional(),
  todoIds: z.array(asyncTodoItemId).min(2).max(50).optional(),
  targetId: string,
  cwd: z.string().trim().max(4096).optional(),
  agentPreset: z.string().trim().max(512).optional(),
  optionMode: optionModeSchema.optional(),
  selectedOptions: selectedOptionsSchema.optional(),
  sandboxMode: z.enum(['read-only']).optional(),
  isolation: z.literal('worktree').optional(),
  isolationMerge: z.enum(['ff-only']).optional(),
  readOnlyPaths: z.array(z.string()).max(64).optional(),
  deliveryMode: deliveryModeSchema.optional(),
  routingRoleId: z.string().trim().max(512).optional(),
  routingSlot: z.enum(['worker', 'reviewer']).optional(),
  peerJobId: z.string().trim().max(512).optional(),
  title: z.string().trim().max(512).optional(),
  purpose: z.string().trim().max(512).optional(),
  /** Only the INLINE `todo` form may carry it; a board todo already froze its own atomic task id. */
  atomicTaskId: z.string().trim().max(512).optional(),
  replacesJobId: z.string().trim().max(512).optional(),
  expectedBoardRevision: z.number().int().min(0).optional(),
  expectedTodoRevision: z.number().int().min(0).optional(),
  /**
   * §6.2: optional batch-level context. The instruction of a Todo dispatch is each item's `goal`; this is
   * a supplement that is appended to every compiled step goal (≤4000 code points, so it can never crowd
   * out the per-step contract).
   */
  prompt: z.string().trim().max(4000).optional(),
  clientRequestId: string.optional(),
  initiatedBy: actorSchema.optional(),
  /** Read-only subscribers of the new job; validated and attached by `submitExecution` itself. */
  notifySessions: notifySessionsSchema,
}).strict().superRefine((value, ctx) => {
  const shapes = [value.todoId, value.todo, value.todos, value.todoIds].filter(shape => shape !== undefined).length;
  if (shapes !== 1) {
    ctx.addIssue({ code: 'custom', message: 'async_todo_dispatch accepts exactly one of todoId, todo, todos, todoIds', path: ['todoId'] });
  }
  if (value.expectedTodoRevision !== undefined && (value.todo !== undefined || value.todos !== undefined || value.todoIds !== undefined)) {
    ctx.addIssue({ code: 'custom', message: 'expectedTodoRevision is only meaningful when dispatching one existing todoId', path: ['expectedTodoRevision'] });
  }
  if (value.isolationMerge !== undefined && value.isolation === undefined) {
    ctx.addIssue({ code: 'custom', message: 'isolationMerge requires isolation="worktree"', path: ['isolationMerge'] });
  }
});
/** `async_todo_review`: one coach verdict on one item of one job. */
const asyncTodoReviewSchema = z.object({ ...originFields,
  todoId: asyncTodoItemId,
  jobId: string,
  reviewStatus: z.enum(['accepted', 'changes_requested']),
  note: string.optional(),
  attemptId: string.optional(),
  resultRevision: string.optional(),
  resultDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  decidedBy: actorSchema.optional(),
}).strict();
const workbenchContinueSchema = z.object({ prompt: string }).strict();
const workbenchAcceptSchema = z.object({ note: string.optional() }).strict();
const executionUnwatchSchema = executionJobSchema.extend({ reason: string }).strict();
const caseGetSchema = z.object({ originSessionId: string, caseId: string }).strict();
const caseGraphGetSchema = caseGetSchema;
const caseWorkflowExportSchema = z.object({ workflowId: z.string(),
  name: z.string().trim().min(1).max(200).optional(), description: z.string().max(2000).optional() }).strict();
const caseGraphExportWorkflowSchema = caseGetSchema.extend(caseWorkflowExportSchema.shape).strict();
const caseNodeAppendSchema = z.object({
  ...originFields, caseId: string, nodeId: string.optional(), fromNodeId: string.optional(),
  dependsOn: z.array(string).max(200).optional(), action: caseRouteActionSchema,
  sessionSlot: z.string().trim().min(1).max(128).optional(), returnToSlot: z.string().trim().min(1).max(128).optional(),
  targetId: string.optional(), roleId: string.optional(), jobId: string.optional(), replacesJobId: string.optional(),
  title: z.string().trim().min(1).max(200).optional(), brief: z.string().trim().min(1).max(4000),
  autonomy: caseAutonomyModeSchema.optional(), hasAutoGate: z.boolean().optional(), riskLevel: caseRiskLevelSchema.optional(),
  cycleKey: z.string().trim().min(1).max(128).optional(), dispatch: z.boolean().optional(),
  input: z.record(z.string(), z.unknown()).optional(), clientRequestId: string.optional(), initiatedBy: actorSchema.optional(),
}).strict();
const caseRouteProposeSchema = z.object({
  ...originFields, caseId: string, fromNodeId: string, action: caseRouteActionSchema,
  sessionSlot: z.string().trim().min(1).max(128).optional(), returnToSlot: z.string().trim().min(1).max(128).optional(),
  targetId: string.optional(), roleId: string.optional(), title: z.string().trim().min(1).max(200).optional(),
  brief: z.string().trim().min(1).max(4000), requestedAutonomy: caseAutonomyModeSchema.optional(), riskLevel: caseRiskLevelSchema.optional(),
}).strict();
const caseRouteDecideSchema = z.object({
  ...originFields, caseId: string, proposalId: string, decision: z.enum(['approve', 'reject']), decidedBy: actorSchema,
  note: z.string().trim().max(4000).optional(), briefOverride: z.string().trim().min(1).max(4000).optional(),
  dispatch: z.boolean().optional(), input: z.record(z.string(), z.unknown()).optional(), clientRequestId: string.optional(),
}).strict();
/** Page/relay decisions never accept an actor claim; the gateway injects the configured reviewer. */
const workbenchCaseRouteDecideSchema = z.object({
  decision: z.enum(['approve', 'reject']), note: z.string().trim().max(4000).optional(),
  briefOverride: z.string().trim().min(1).max(4000).optional(), dispatch: z.boolean().optional(),
  input: z.record(z.string(), z.unknown()).optional(), clientRequestId: string.optional(),
}).strict();
/** The coach answers an executor's process request: the same answer as the workbench page, naming who decided and why. */
const processAnswerSchema = executionJobSchema.extend({ requestId: string, clientRequestId: string,
  outcome: z.enum(['accepted', 'cancelled', 'approved', 'rejected', 'abandoned']), answers: processRequestAnswerSchema.shape.answers, note: string.optional(), stopTask: z.literal(true).optional(),
  expectedAttemptId: string.optional(), expectedRound: z.number().int().min(1).optional(),
  decidedBy: actorSchema.optional() }).strict();
const executionPendingApprovalsSchema = z.object({
  originSessionId: string.optional(),
  jobId: string.optional(),
  includeResolved: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).default(50),
}).strict();
/**
 * `input.lifecycleMode` is a gateway-side governance parameter, never a dispatch parameter.
 * It is validated here with the L0-derived `assetLifecycleSchema` (no third copy of the vocabulary),
 * removed from `input` so it can never reach a host's strict `metadata.1agents` whitelist, and only
 * re-appears as `targetSnapshot.lifecycleMode` and `DelegationMirror.lifecycle_mode`.
 * An unparseable value fails closed, before anything is prepared.
 */
function takeLifecycleModeInput(input: Record<string, unknown>): { mode?: LifecycleMode; rest: Record<string, unknown> } {
  if (input.lifecycleMode === undefined) return { rest: input };
  const parsed = assetLifecycleSchema.safeParse(input.lifecycleMode);
  if (!parsed.success) {
    const received = JSON.stringify(input.lifecycleMode) ?? String(input.lifecycleMode);
    throw new Error(`input.lifecycleMode must be "trial" or "formal" (got ${received})`);
  }
  const { lifecycleMode: _notForwarded, ...rest } = input;
  return { mode: parsed.data, rest };
}

/**
 * `input.sandboxMode` is the caller's own request for a host-enforced read-only sandbox. Like
 * `input.lifecycleMode` it is a gateway-side dispatch constraint: it is validated here (only the ONE
 * narrowing value exists), stripped from the forwarded input so an older host never sees it, and
 * re-applied as `metadata['1agents'].sandboxMode` by `sendWithRoute`. Any other value fails closed
 * BEFORE `ledger.prepare`, so a widening request can never leave an orphan attempt.
 */
function takeSandboxModeInput(input: Record<string, unknown>): { rest: Record<string, unknown>; sandboxMode?: 'read-only' } {
  if (input.sandboxMode === undefined) return { rest: input };
  if (input.sandboxMode !== 'read-only') {
    const received = JSON.stringify(input.sandboxMode) ?? String(input.sandboxMode);
    throw new Error(`input.sandboxMode must be "read-only" (got ${received}); the sandbox can only be narrowed`);
  }
  const { sandboxMode: _notForwarded, ...rest } = input;
  return { rest, sandboxMode: 'read-only' };
}

/**
 * `input.atomicTaskId` names a Stage-1 task package at `<cwd>/.1agents/tasks/<id>/task.json`.
 * The id is syntax-checked here and the package itself is loaded by the caller BEFORE `ledger.prepare`.
 *
 * `input.atomicTask` is the FREEZE the gateway itself wrote into the ledger input. It is an INTERNAL
 * channel only: EVERY caller-supplied `input.atomicTask` is refused unconditionally — on
 * `execution_submit` because it would be a forged contract, and on `execution_continue` because the
 * inherited freeze travels through `options.inheritedAtomicTask`, never through caller input. That is
 * what keeps a continue round from replacing (or inventing) the package it was dispatched with.
 * Neither field is ever dispatched.
 */
function takeAtomicTaskInput(input: Record<string, unknown>): { rest: Record<string, unknown>; atomicTaskId?: string } {
  if (Object.prototype.hasOwnProperty.call(input, 'atomicTask')) {
    throw new Error('input.atomicTask is a gateway-frozen contract and must not be supplied by the caller');
  }
  const atomicTaskId = input.atomicTaskId;
  if (atomicTaskId === undefined) return { rest: input };
  if (typeof atomicTaskId !== 'string' || !ATOMIC_TASK_ID_PATTERN.test(atomicTaskId.trim())) {
    throw new Error(`input.atomicTaskId must match ${ATOMIC_TASK_ID_PATTERN} (got ${JSON.stringify(atomicTaskId)})`);
  }
  const { atomicTaskId: _id, ...rest } = input;
  return { rest, atomicTaskId: atomicTaskId.trim() };
}

/**
 * `input.readOnlyPaths` is a caller's request to give the task READ-ONLY access to extra host paths.
 * It is validated here (a non-empty absolute array, each entry canonicalised and cleared against the
 * sensitive-path blacklist by {@link validateReadOnlyPaths}) BEFORE `ledger.prepare`, so an invalid or
 * sensitive entry leaves ZERO orphan attempts. The list is stripped from the forwarded input and
 * re-applied as `metadata['1agents'].preflight.readOnlyPaths` by `sendWithRoute`, so the host grants it
 * `ro` only and a task can never widen itself to a write through this field.
 */
async function takeReadOnlyPathsInput(input: Record<string, unknown>): Promise<{
  rest: Record<string, unknown>; readOnlyPaths?: string[];
}> {
  if (input.readOnlyPaths === undefined) return { rest: input };
  const readOnlyPaths = await validateReadOnlyPaths(input.readOnlyPaths);
  const { readOnlyPaths: _paths, ...rest } = input;
  return { rest, readOnlyPaths };
}

/**
 * Strip optional `submitMode` and `completionPolicy` control fields from `input.input` before
 * `ledger.prepare` so invalid values fail closed with zero orphan attempts and unknown keys never
 * travel to execution hosts.
 */
function takeCompletionControlInput(input: Record<string, unknown>): {
  rest: Record<string, unknown>;
  submitMode?: StepSubmitMode;
  completionPolicy?: CompletionPolicyPatch;
} {
  if (input.submitMode === undefined && input.completionPolicy === undefined) return { rest: input };
  const { submitMode: rawMode, completionPolicy: rawPolicy, ...rest } = input;
  const submitMode = rawMode === undefined
    ? undefined
    : z.enum(['turn_end', 'explicit_submit', 'ticket_submit']).parse(rawMode);
  const completionPolicy = rawPolicy === undefined
    ? undefined
    : completionPolicyPatchSchema.parse(rawPolicy);
  return { rest, ...(submitMode ? { submitMode } : {}), ...(completionPolicy ? { completionPolicy } : {}) };
}

/**
 * Split the FROZEN atomic task out of a *stored* attempt input (trusted ledger bytes) before it is
 * merged with caller input. Only this internal path may name `atomicTask`; a stored value that no
 * longer validates is refused instead of silently continuing without the frozen gate.
 */
function takeStoredAtomicTask(input: Record<string, unknown>): {
  rest: Record<string, unknown>; atomicTask?: AtomicTaskFreeze;
} {
  if (input.atomicTask === undefined) return { rest: input };
  const parsed = atomicTaskFreezeSchema.safeParse(input.atomicTask);
  if (!parsed.success) throw new Error('The stored atomic task freeze is invalid; refusing to continue this job');
  const { atomicTask: _frozen, ...rest } = input;
  return { rest, atomicTask: parsed.data };
}

/**
 * A continue round can only INHERIT the contract it was dispatched under. Checked at the
 * `execution_continue` entry, BEFORE the merge with `attempt.input`, so a forged copy can never be
 * re-merged into the next attempt: naming `atomicTask` is refused outright, and `atomicTaskId` may
 * only repeat the frozen id (a non-atomic job can never be upgraded into an atomic task).
 */
function assertContinueAtomicTaskInput(callerInput: Record<string, unknown>, inherited: AtomicTaskFreeze | undefined): void {
  if (Object.prototype.hasOwnProperty.call(callerInput, 'atomicTask')) {
    throw new Error('input.atomicTask is a gateway-frozen contract and must not be supplied on execution_continue');
  }
  const requested = callerInput.atomicTaskId;
  if (requested === undefined) return;
  if (!inherited) {
    throw new Error('input.atomicTaskId cannot be introduced on execution_continue: the job was not dispatched as an atomic task');
  }
  const normalized = typeof requested === 'string' ? requested.trim() : requested;
  if (normalized !== inherited.spec.id) {
    throw new Error(`input.atomicTaskId "${String(requested)}" does not match the frozen atomic task "${inherited.spec.id}"`);
  }
}

/** The four fields only the gateway may write into a step workflow (§5.2 item 4). */
const GATEWAY_OWNED_STEP_FIELDS = ['atomicTask', 'atomicTaskFreeze', 'scriptGate', 'atomicTaskId'] as const;

/**
 * Reject EVERY caller-supplied gateway-owned atomic field, wherever it hides. `atomicTaskId` is allowed
 * only on the Todo path (the compiler writes it); on a raw `stepWorkflow` the caller may never name the
 * frozen contract at all. A caller trying to smuggle a freeze into `steps[]` gets a 400 and zero jobs.
 */
function assertNoCallerAtomicContract(workflow: unknown): void {
  const visit = (node: unknown, label: string): void => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    const record = node as Record<string, unknown>;
    for (const field of GATEWAY_OWNED_STEP_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(record, field)) continue;
      throw new Error(`input.stepWorkflow${label}.${field} is a gateway-frozen atomic task contract and must not be supplied by the caller`);
    }
    if (Array.isArray(record.steps)) record.steps.forEach((step, index) => visit(step, `${label}.steps[${index}]`));
  };
  visit(workflow, '');
}

/** Declarative isolation is gateway policy: validate and strip it before any host-facing input is built. */
function takeWorktreeIsolationInput(input: Record<string, unknown>): {
  rest: Record<string, unknown>; isolation?: 'worktree'; isolationMerge?: 'ff-only';
} {
  const { isolation, isolationMerge, ...rest } = input;
  if (isolation !== undefined && isolation !== 'worktree') throw new Error('input.isolation must be "worktree" when present');
  if (isolationMerge !== undefined && isolationMerge !== 'ff-only') throw new Error('input.isolationMerge must be "ff-only" when present');
  if (isolationMerge !== undefined && isolation === undefined) throw new Error('input.isolationMerge requires input.isolation="worktree"');
  return { rest, ...(isolation !== undefined ? { isolation } : {}), ...(isolationMerge !== undefined ? { isolationMerge } : {}) };
}

/**
 * Split a v2 step workflow (and its prompt runtime) out of `input.input` before dispatch, so the whole
 * workflow and any later step's instructions are NEVER forwarded to the remote executor — only the Step-1
 * progressive-disclosure prompt is. The caller validates + turns it into that prompt before `ledger.prepare`.
 */
function takeStepWorkflowInput(input: Record<string, unknown>): {
  rest: Record<string, unknown>; workflow?: unknown; runtime?: { roleDir?: string; cwd?: string; basePrompt?: string };
} {
  if (input.stepWorkflow === undefined) return { rest: input };
  // §5.2 item 4 / A9: the atomic contract is a GATEWAY-FROZEN fact. A caller-supplied freeze — hidden
  // at the top level or inside ANY `steps[]` entry — is refused outright (400), never stripped, so a
  // forged `scriptGate` can never reach the ledger as if the gateway had measured it.
  assertNoCallerAtomicContract(input.stepWorkflow);
  const { stepWorkflow, stepRuntime, ...rest } = input;
  const runtime = stepRuntime && typeof stepRuntime === 'object' && !Array.isArray(stepRuntime)
    ? stepRuntime as { roleDir?: string; cwd?: string; basePrompt?: string } : undefined;
  return { rest, workflow: stepWorkflow, ...(runtime ? { runtime } : {}) };
}

/**
 * Split a first-class workflow reference (`workflowId`, optional `workflowDigest`) out of `input.input`.
 * Like the step workflow, it is a gateway-side instruction: the resolved workflow body is frozen into
 * the ledger and never forwarded to the remote executor.
 */
function takeWorkflowIdInput(input: Record<string, unknown>): { rest: Record<string, unknown>; workflowId?: string; workflowDigest?: string } {
  const workflowId = input.workflowId;
  const workflowDigest = input.workflowDigest;
  if (workflowId === undefined && workflowDigest === undefined) return { rest: input };
  if (workflowId !== undefined && (typeof workflowId !== 'string' || !workflowId.trim())) throw new Error('input.workflowId must be a nonempty string');
  // A digest alone asserts nothing: it is an integrity check ON a named workflow. Refusing it here keeps
  // the promise that a bad request never reaches `ledger.prepare` (zero orphan jobs).
  if (workflowDigest !== undefined && workflowId === undefined) throw new Error('input.workflowDigest requires input.workflowId');
  if (workflowDigest !== undefined && (typeof workflowDigest !== 'string' || !/^[a-f0-9]{64}$/.test(workflowDigest))) {
    throw new Error('input.workflowDigest must be a SHA-256 hex digest');
  }
  const { workflowId: _id, workflowDigest: _digest, ...rest } = input;
  return { rest, ...(typeof workflowId === 'string' ? { workflowId } : {}), ...(typeof workflowDigest === 'string' ? { workflowDigest } : {}) };
}

/**
 * Publish the Case RPC shape without repeating size-only Zod annotations for every string/array field.
 * The original strict schemas still enforce all lengths and record-key rules at the invoke boundary.
 */
function caseMethodParameters(schema: z.ZodType): Record<string, unknown> {
  const compact = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    for (const key of ['minLength', 'maxLength', 'maxItems', 'propertyNames']) delete record[key];
    if (Array.isArray(record.enum)) delete record.type;
    if (record.additionalProperties && typeof record.additionalProperties === 'object'
      && !Array.isArray(record.additionalProperties) && Object.keys(record.additionalProperties).length === 0) {
      delete record.additionalProperties;
    }
    for (const child of Object.values(record)) compact(child);
  };
  const parameters = z.toJSONSchema(schema) as Record<string, unknown>;
  compact(parameters);
  return parameters;
}

const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PROJECTION_INPUT_LIMIT = 256 * 1024;
const skillPackInputSchema = z.object({
  skills: z.array(z.string().regex(SKILL_NAME_PATTERN)).min(1).max(1000),
  sourceDirs: z.array(z.string().trim().min(1).max(4096).refine(value => !value.includes('\0'), 'sourceDirs cannot contain NUL')).min(1).max(32).optional(),
}).strict();
const acceptanceInputSchema = z.object({
  checklistRef: z.string().trim().min(1).max(4096).optional(),
  rubricRef: z.string().trim().min(1).max(4096).optional(),
}).strict();

function assertProjectionInputBytes(value: unknown, label: string): void {
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > PROJECTION_INPUT_LIMIT) {
    throw new Error(`${label} must not exceed ${PROJECTION_INPUT_LIMIT} bytes`);
  }
}

/** Gateway-only projection inputs: validate and strip them before target/host dispatch. */
function takeSkillPackInput(input: Record<string, unknown>): { rest: Record<string, unknown>; skillPack?: z.output<typeof skillPackInputSchema> } {
  if (input.skillPack === undefined) return { rest: input };
  const skillPack = skillPackInputSchema.parse(input.skillPack);
  assertProjectionInputBytes(skillPack, 'input.skillPack');
  const { skillPack: _notForwarded, ...rest } = input;
  return { rest, skillPack };
}

function takeAcceptanceInput(input: Record<string, unknown>): { rest: Record<string, unknown>; acceptance?: z.output<typeof acceptanceInputSchema> } {
  if (input.acceptance === undefined) return { rest: input };
  const acceptance = acceptanceInputSchema.parse(input.acceptance);
  assertProjectionInputBytes(acceptance, 'input.acceptance');
  const { acceptance: _notForwarded, ...rest } = input;
  return { rest, acceptance };
}

/**
 * PR-T1: split the gateway-private causal tags out of `input.input` before ANY other validation, so a
 * malformed `traceId`/`causedBy` fails closed BEFORE `ledger.prepare` (zero orphan jobs) and the tags
 * are never forwarded to the remote host or persisted into the attempt's forwarded input.
 */
function takeTelemetryInput(input: Record<string, unknown>): { rest: Record<string, unknown>; traceId?: string; causedBy?: CausedByInput } {
  if (input.traceId === undefined && input.causedBy === undefined) return { rest: input };
  const { traceId, causedBy, ...rest } = input;
  const parsedTrace = traceId === undefined ? undefined : telemetryTraceIdSchema.parse(traceId);
  const parsedCausedBy = causedBy === undefined ? undefined : causedByInputSchema.parse(causedBy);
  return { rest, ...(parsedTrace !== undefined ? { traceId: parsedTrace } : {}),
    ...(parsedCausedBy !== undefined ? { causedBy: parsedCausedBy } : {}) };
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** A canonical spelling of a path: `realpath` when it exists, otherwise a lexical `resolve`. */
function canonicalPathSafe(value: string): string {
  try { return realpathSync(value); } catch { return path.resolve(value); }
}

/**
 * Whether two host paths denote the SAME location. The previous round records the HOST-reported
 * (canonical) `cwd`, while a continue resolves the caller's own spelling, so a symlinked/relative
 * equivalent — or one side being absent — must not be mistaken for a changed cwd.
 */
function sameCanonicalPath(a: string | undefined, b: string | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === '' || b === '') return false;
  return canonicalPathSafe(a) === canonicalPathSafe(b);
}

/**
 * A stable key for a worker-tree SOURCE path, for deduplicating `mergedWorktreeCount`.
 *
 * The point is that two distinct worktrees folding into one main workspace must count as TWO, while
 * two spellings of the SAME worktree (`<root>///x` vs `<root>/x`) must count as ONE. We normalize
 * trailing separators (keeping the filesystem root `/` intact) and let the OS path normalization handle
 * `.`/`..`; we do NOT realpath here because a DELETED historical worktree has no target to resolve.
 */
function normalizedWorktreeKey(cwd: string): string {
  if (typeof cwd !== 'string' || cwd.length === 0) return cwd;
  const normalized = path.normalize(cwd);
  let value = normalized.length > 1 ? normalized.replace(/[\\/]+$/, '') : normalized;
  return value;
}

/** Realpath admission must precede every projection write, not just the later host preflight. */
async function admittedCwd(cwd: string, allowedDirectories?: readonly string[]): Promise<string> {
  const cwdReal = await realpath(path.resolve(cwd));
  if (!(await stat(cwdReal)).isDirectory()) throw new Error('Execution cwd must point to a directory');
  if (!allowedDirectories?.length) return cwdReal;
  const allowedReal: string[] = [];
  for (const directory of allowedDirectories) {
    const real = await realpath(path.resolve(directory)).catch(() => { throw new Error(`Allowed root must already exist and be a directory: ${directory}`); });
    if (!await stat(real).then(info => info.isDirectory()).catch(() => false)) throw new Error(`Allowed root must already exist and be a directory: ${directory}`);
    allowedReal.push(real);
  }
  if (!allowedReal.some(root => isPathInside(root, cwdReal))) {
    throw new Error('Execution cwd is outside allowedDirectories after realpath resolution (including symlink escapes)');
  }
  return cwdReal;
}

function sameAcceptanceRefs(left: AcceptanceLock, right: Pick<AcceptanceLock, 'checklistRef' | 'rubricRef'>): boolean {
  return left.checklistRef === right.checklistRef && left.rubricRef === right.rubricRef;
}

function sameAcceptanceLock(left: AcceptanceLock, right: AcceptanceLock): boolean {
  return left.checklistRef === right.checklistRef && left.checklistDigest === right.checklistDigest
    && left.rubricRef === right.rubricRef && left.rubricDigest === right.rubricDigest;
}

const sessionAliasRegisterSchema = z.object({
  originSessionId: string,
  aliases: z.array(string).min(1).max(32),
  agent: string.optional(),
}).strict();
const sessionAliasResolveSchema = z.object({
  sessionId: string,
}).strict();

/**
 * Compatibility alias used by the unified coordinator MCP and the DSH coordinator:
 * `approval(action="decide_proposal")` / `coordinator-tools.ts` send `decidedBy`, not the canonical
 * `by`. The gateway owns the alias so both callers share the same fail-closed actor check instead
 * of each transport silently translating an agent claim into a person decision.
 */
const ticketProposalDecideActorSchema = z.object({
  kind: z.enum(['coach', 'person']), agent: string.optional(), sessionId: string.optional(),
  via: z.enum(['page', 'relay']).optional(),
}).strict();
const ticketProposalDecideSchema = z.object({
  originSessionId: string, jobId: string, proposalId: string,
  state: z.enum(['accepted', 'rejected', 'done']),
  note: z.string().trim().max(2000).optional(),
  decidedBy: ticketProposalDecideActorSchema,
  expectedAttemptId: string.optional(),
  // The MCP/coordinator tool schemas allow 0. Accept it here too and reject it as a stale round
  // in the domain check below, so a tool/schema mismatch never becomes a Zod 400 with a different
  // contract than the agent-facing tool advertised.
  expectedRound: z.number().int().min(0).optional(),
}).strict();

const EXECUTION_METHODS = attachMethodReturns({
  ...TARGET_METHODS,
  ...DISCOVERY_METHODS,
  ...EXEMPLAR_METHODS,
  execution_submit: { description: '向已登记目标提交任务；派发前持久保存jobId/attemptId和幂等请求。固定角色不接受cwd/preset覆盖。临时报告可用input.reportReview:{fileName}，机器文件检查与人工最终通过后父任务才完成。支持 input.routingSlot("worker"|"reviewer") 与 input.routingRoleId（或 roleId）自动读取 .1agents/roles/<roleId>/routing.json v2（或显式 input.routingFallback），并在派单边界自动回退及按 input.peerJobId 校验异模型族硬约束。可选 caseGoal 在全部预检通过后幂等开户并自动绑定 caseId（与显式 caseId 的 goal 冲突会 fail-closed）。可选 notifySessions 登记该任务或所属 case 的只读订阅。可选 input.lifecycleMode("trial"|"formal") 仅网关治理、不转发宿主；formal 须经 formal 快照核验，否则 fail-closed。', parameters: z.toJSONSchema(executionSubmitSchema) },
  execution_continue: { description: '同任务显式继续或返工，新建执行轮次；旧终态不重新打开，受理未知/关闭时禁止新派发。沿用既有 lifecycleMode，传入不同档位会被拒绝（跨档位须用 replacesJobRef 开新任务）。PPT仅重试验收用input:{recoveryMode:"review_only",reviewTargetId,sourceSnapshotDirectory?}，复用冻结成稿，不派制作。', parameters: z.toJSONSchema(executionContinueSchema) },
  execution_cancel: { description: '持久关闭任务并取消执行；PPT交付默认级联全部子任务，通用任务可显式cascade=true。未知受理或失联保留未决状态，确认全部停止后才完成关闭。', parameters: z.toJSONSchema(executionCancelSchema) },
  execution_get: { description: '读取任务、执行轮次、父子关系、交付阶段进度、已有产物及关闭回执；查询进度不唤醒主会话。在途/未决历史单列。includeDelegationMirror=true 时额外返回只读的 L0 DelegationMirror 投影（delegationMirror），不写入执行账本。', parameters: z.toJSONSchema(executionGetSchema) },
  execution_list: { description: '按来源范围、目标与状态分页列出统一任务。', parameters: z.toJSONSchema(executionListSchema) },
  execution_events: { description: '读取本来源范围内持久任务事件，不派单。', parameters: z.toJSONSchema(executionEventsSchema) },
  workflow_list: { description: '列出一等资产工作流（.1agents/workflows/<workflowId>.json）：摘要、关键控制节点统计、版本生命周期状态与关联任务数。只读，不派单、不改文件。可选 projectRoot 是精确的项目根作用域（必须是非空字符串）：只扫描 `<projectRoot>/.1agents/workflows`，不向上遍历祖先目录，也不混入网关自己的多根发现；省略时才做默认多根发现。空串或纯空白会被拒绝（400）。', parameters: z.toJSONSchema(workflowListSchema),
    returns: { type: 'object', additionalProperties: true, properties: {}, description: 'workflows / errors / roots' } },
  workflow_get: { description: '按 workflowId 读取单个一等工作流的完整定义、摘要、版本历史与关联的近期任务。只读；不存在返回 404。可选 projectRoot 与 workflow_list 同口径：非空字符串表示精确项目根作用域，只在 `<projectRoot>/.1agents/workflows` 内查找、不向上遍历祖先目录；传了但该根下没有这个 workflowId 时返回 404。', parameters: z.toJSONSchema(workflowGetSchema),
    returns: { type: 'object', additionalProperties: true, properties: {}, description: 'workflow / relatedJobs' } },
  step_decide: { description: '多步任务：对处于 awaiting_approval 的步骤做人工裁决（approve 批准并推进 / request_changes 退修并局部打回 / cancel 中止）。RPC 不可自称 person：人必须在工作台页面（decideWorkbenchStep）裁决；教练经 /invoke 只能以 coach 身份记录。持久决策返回前落盘。', parameters: z.toJSONSchema(stepDecideSchema), returns: STEP_RETURNS.step_decide },
  step_recover: { description: '多步任务：对 blocked 步骤做三种恢复动作之一（retry 原会话重试 / reset_session 仅重置断连的那条伴生会话 / takeover_pass 人工接管放行）。RPC 不可自称 person；人经工作台页面（recoverWorkbenchStep）执行。', parameters: z.toJSONSchema(stepRecoverSchema, { io: 'input' }), returns: STEP_RETURNS.step_recover },
  step_rollback: { description: '多步任务：回退到指定步骤并重锁后续步骤。回退仅限认证工作台页面（rollbackWorkbenchStep）以 person 身份执行；/invoke 一律 fail-closed 拒绝。', parameters: z.toJSONSchema(stepRollbackSchema), returns: STEP_RETURNS.step_rollback },
  execution_review: { description: '保存绑定当前执行轮次、结果版本和hash的业务接受/退回；decidedBy 必填，写明是人还是教练；不等于通知ack。', parameters: z.toJSONSchema(executionReviewSchema) },
  execution_rewatch: { description: '发起方重新等待任务当前这一轮，撤销 execution_unwatch 的记录。', parameters: z.toJSONSchema(executionJobSchema) },
  execution_unwatch: { description: '发起方不再等待任务当前这一轮（等待超时，或自己出错），reason 写原因。执行轮次本身不变；工作台把它列为异常，可以之后重新查询执行宿主。', parameters: z.toJSONSchema(executionUnwatchSchema) },
  execution_process_requests: { description: '读取任务上的过程请求（执行者的工具审批、提问、计划），含已回答的和谁回答的。', parameters: z.toJSONSchema(executionJobSchema) },
  execution_process_answer: { description: '回答任务上的一条过程请求，和工作台页面同一记录；decidedBy 写明是人还是教练（教练写明所在的智能体会话），note 写理由。', parameters: z.toJSONSchema(processAnswerSchema) },
  execution_pending_approvals: { description: '跨任务汇总当前待审批的 A2A 过程请求（工具权限/计划/提问）、待裁决的任务单改进提议与活跃任务单；支持按 originSessionId 或 jobId 过滤。', parameters: z.toJSONSchema(executionPendingApprovalsSchema) },
  execution_inbox: { description: '读取领域交付任务的完成/需决策通知；旧A2A收件箱保持原合同。', parameters: z.toJSONSchema(inboxSchema) },
  execution_ack: { description: '确认已处理领域交付通知，不修改业务验收或执行状态。', parameters: z.toJSONSchema(ackSchema) },
  case_open: { description: 'Open or reopen a case.', parameters: caseMethodParameters(caseOpenSchema.extend({ notifySessions: notifySessionsSchema }).strict()), returns: CASE_RETURNS.case_open },
  case_get: { description: 'Read one case.', parameters: caseMethodParameters(caseGetSchema) },
  case_graph_get: { description: 'Read runtime DAG.', parameters: caseMethodParameters(caseGraphGetSchema), returns: CASE_RETURNS.case_graph_get },
  case_graph_export_workflow: { description: 'Preview a human-gated trial workflow from passed nodes; read-only.', parameters: caseMethodParameters(caseGraphExportWorkflowSchema), returns: CASE_RETURNS.case_graph_export_workflow },
  case_node_append: { description: 'Append node or route proposal.', parameters: caseMethodParameters(caseNodeAppendSchema), returns: CASE_RETURNS.case_node_append },
  case_route_propose: { description: 'Propose a route.', parameters: caseMethodParameters(caseRouteProposeSchema), returns: CASE_RETURNS.case_route_propose },
  case_route_decide: { description: 'Coach route decision; people use the workbench.', parameters: caseMethodParameters(caseRouteDecideSchema), returns: CASE_RETURNS.case_route_decide },
  ticket_proposal_decide: { description: '教练：coordinator MCP/DSH 的 ticket_proposal 兼容别名；decidedBy 必须是 coach，可用 expectedAttemptId/expectedRound 做乐观锁；person 身份只能走工作台页面。', parameters: z.toJSONSchema(ticketProposalDecideSchema) },
  ...TICKET_METHODS,
  ...HANDOFF_METHODS,
});

export const REMOTE_AGENT_METHODS = attachMethodReturns({
  ...EXECUTION_METHODS,
  remote_agent_preflight: { description: '在执行宿主检查真实 cwd、任务可写目录和指定运行时依赖，不创建会话、不调用模型。ok=false 时修复检查项后再派单；spawn 的 preflight 还会在受理前重检。', parameters: z.toJSONSchema(preflightSchema) },
  remote_agent_model_catalog: { description: '读取执行宿主 standard 预设当前可选的 provider 与 model，含默认路由和 routing group。不创建会话、不调用模型。填 remote_agent_spawn 或 remote_agent_message 时，provider 用 groups[].id，model 用其中的 models[].id。', parameters: z.toJSONSchema(modelCatalogQuerySchema) },
  remote_agent_spawn: { description: '在配置的远端 DSH 工作目录中派发独立任务，立即返回 taskId。prompt 必须包含完整上下文。cwd 是远端绝对路径；每次 spawn 创建新会话。完成事件进入 originSessionId 的持久收件箱。可选 lifecycle 省略时为 one-shot：完成、失败或取消后普通关闭进程，之后 message 用 session/load 接回；runtime 仍是 persistent。需要进程常驻等追问时显式传 mode persistent。provider 与 model 只用于 standard 等非 oneagents-acp-* 预设，须一起传；宿主模型目录里没有时任务失败，不退回默认模型；省略时用 DSH 当时的默认模型。可选 notifySessions 为该任务登记只读订阅。', parameters: z.toJSONSchema(spawnSchema) },
  remote_agent_get: { description: '查询当前主会话派发的远端任务。离线时返回缓存与 stale 标记，离线不等于任务失败。进程名额排队时 state 仍是 submitted，并带 capacity 的队列位置和已等时长，以及 taskSlot 与 processSlot。', parameters: z.toJSONSchema(taskSchema) },
  remote_agent_cancel: { description: '取消指定远端任务，只取消这项任务自己的执行。不能释放已经完成的会话进程；释放进程用 remote_agent_close。', parameters: z.toJSONSchema(taskSchema) },
  remote_agent_message: { description: '向同一个远端 DSH 会话发送后续指令，返回新 taskId，复用 contextId 与 cwd。未传 lifecycle 时沿用原会话策略。已关闭会话默认接回，任务上返回 resumed: true；historyReplayed 只说明宿主是否把历史重新推给了它的客户端，不影响接回本身。autoResume 为 false 时不向远端发送，返回 SESSION_CLOSED。未传 provider 与 model 时沿用该会话已选模型；传了就在本轮前切换，规则同 spawn。', parameters: z.toJSONSchema(messageSchema) },
  remote_agent_close: { description: '关闭该主会话派出的远端 ACP 进程并保留会话记录与绑定。taskId、contextId、sessionId 三选一。进行中返回 SESSION_BUSY；force 为 true 时先取消再关闭。宿主未实现时返回 UNSUPPORTED，且不把任务记成已关闭。standard 不发送 session/close。mode 为 delete 时还删除 ACP 会话记录，之后不能接回；仅在网关配置 sessionLifecycle.allowDelete 时接受，否则返回 DELETE_DISABLED，不删除 DSH 会话历史。', parameters: z.toJSONSchema(closeSchema) },
  remote_agent_sessions: { description: '按 prewarm、job、user-opened 和未标注列出本机进程租约，并给出 taskSlot 与 processSlot。只读，不关闭、不补标已经在跑的进程。', parameters: z.toJSONSchema(sessionsSchema) },
  remote_agent_list: { description: '列出当前主会话派发的远端任务。', parameters: z.toJSONSchema(inboxSchema) },
  remote_agent_inbox: { description: '读取当前主会话未确认的完成或需要输入通知。读取不删除；处理后调用 remote_agent_ack。', parameters: z.toJSONSchema(inboxSchema) },
  remote_agent_ack: { description: '确认主会话已处理指定通知。noticeId 稳定，重复确认安全。', parameters: z.toJSONSchema(ackSchema) },
  session_bind: { description: '将主会话绑定到配置的 Codex 或 DSH 宿主及其已有会话 ID。同一归属不可静默换目标；在派任务前绑定可自动接收其完成通知。', parameters: z.toJSONSchema(sessionBindSchema) },
  session_send: { description: '向已绑定的主会话可靠投递消息。messageId 是稳定幂等键；立即返回持久投递回执，通过 session_delivery_get 查询。accepted 仅表示宿主已接收入队。', parameters: z.toJSONSchema(sessionSendSchema) },
  session_message_send: { description: '留言：带 msg_id、回复要求；发件人/宿主/threadId 后台保存，回复时解析。', parameters: caseMethodParameters(sessionMessageSendSchema) },
  session_message_reply: { description: '按消息 ID 回复：校验接收方，解析发件人/宿主/threadId；拒绝目标参数，支持 expectsReply。', parameters: caseMethodParameters(sessionMessageReplySchema) },
  session_message_inbox: { description: '查询线程；pendingOnly 仅看需回复且未获回复的消息。', parameters: caseMethodParameters(sessionMessageInboxSchema) },
  session_delivery_get: { description: '查询本主会话的消息投递状态。unknown 必须先核实宿主是否已接收，不能盲目重发。', parameters: z.toJSONSchema(sessionMessageSchema) },
  session_delivery_resolve: { description: '核实 unknown 或处理 rejected 投递并记录依据。accepted=true 表示已确认入队；false 仅用于已证实未入队且已处理阻碍后释放重试。note 必填，不等于任务业务处理确认。', parameters: z.toJSONSchema(sessionResolveSchema) },
  session_binding_get: { description: '只读查询主会话是否已绑定宿主，以及该归属的投递计数和是否阻塞。不返回宿主凭据、hostFingerprint 或消息正文。unknown 或 rejected 大于 0 时 blocked 为 true。', parameters: z.toJSONSchema(sessionOriginSchema) },
  session_alias_register: { description: '在网关侧登记底层代理/ACP 会话 ID 到宿主规范主会话 ID（如 DSH sessionId）的别名映射；后续调用方误传底层原生会话 ID 作为 originSessionId 时，网关会自动归一到规范主会话 ID。', parameters: z.toJSONSchema(sessionAliasRegisterSchema) },
  session_alias_resolve: { description: '只读解析任意会话 ID 是否命中网关侧别名映射，返回规范 originSessionId。', parameters: z.toJSONSchema(sessionAliasResolveSchema) },
  notification_subscribe: { description: '为主归属登记一个任务级或 case 级只读订阅。省略 events 时按角色给默认事件：coordinator 含进度/终态/交接，downstream 含终态/交接，observer 仅终态；process_request 必须显式列入。默认 mode 为 queue。默认不推送给主归属会话自身；如需让主归属（originSessionId 绑定的会话）也收到自己任务的订阅推送，显式设置 includeOwner: true。同一归属不可把 originSessionId 改成数组。', parameters: z.toJSONSchema(notificationSubscribeSchema) },
  notification_unsubscribe: { description: '按 subscriptionId 取消本主归属的一条订阅。不影响主归属绑定，也不删除已经入队的通知。', parameters: z.toJSONSchema(notificationUnsubscribeSchema) },
  notification_subscriptions: { description: '只读列出本主归属的订阅。可按 jobId 或 caseId 过滤。不返回宿主凭据或消息正文。', parameters: z.toJSONSchema(notificationListSchema) },
});

interface Job {
  remote: string;
  remoteEndpoint?: string;
  originSessionId: string;
  taskId: string;
  contextId: string;
  cwd: string;
  agentPreset?: string;
  title?: string;
  notificationTarget?: string;
  task: unknown;
  checkedAt: string;
  stale?: boolean;
  ledgerJobId?: string;
  attemptId?: string;
  sessionId?: string;
  lifecycle?: SessionLifecycle;
  sessionState?: 'attached' | 'busy' | 'idle' | 'closing' | 'closed' | 'stale' | 'deleted';
  closedAt?: string;
  closeReason?: CloseReason;
  processReleased?: true | 'pending';
  /** Resolved for this round. A later continue or message inherits it when the caller does not say otherwise. */
  deliveryMode?: DeliveryMode;
  /** Actual selected route & fallback trail recorded at dispatch acceptance. */
  routing?: AttemptRoutingRecord;
  /** True when this round paused after prepare() in TASK_STATE_INPUT_REQUIRED awaiting option confirmation. */
  awaitingOptions?: boolean;
  /**
   * The gateway's OWN measured `AtomicTaskReceipt` for a task whose script gate froze as
   * `runnableAtSubmit: true`. Stored in gateway state (JSON `gateway.json` / SQLite `a2a_jobs`), which
   * the worker cannot write, so it is the sole authority for that round's gate verdict. Persisting it
   * also makes a restart idempotent: the gate is never measured twice.
   */
  gatewayAtomicTaskReceipt?: AtomicTaskReceipt;
}

export class WorkbenchArtifactError extends Error {
  constructor(readonly status: 404 | 409 | 413 | 502, readonly code: string) { super(code); }
}

export class RemoteAgentError extends Error {
  constructor(readonly code: 'SESSION_NOT_FOUND' | 'SESSION_DELETED' | 'SESSION_CLOSED' | 'SESSION_BUSY' | 'SESSION_CONFLICT' | 'SESSION_ATTACH_IN_PROGRESS' | 'UNSUPPORTED' | 'REMOTE_UNAVAILABLE' | 'DELETE_DISABLED', message: string) {
    super(message);
    this.name = 'RemoteAgentError';
  }
}
interface NoticeRecord { notice: RemoteAgentNotice; target?: string; acknowledged?: boolean; delivered?: boolean; sessionDeliveryId?: string }
interface ExecutionNotice { noticeId: string; messageId: string; originSessionId: string; jobId: string; attemptId: string;
  executionStatus: string; resultSummary: string; resultBrief?: string; artifactLinks: any[]; createdAt: string; processedAt?: string; text: string }
interface ExecutionCancellation { jobId: string; attemptId: string; originSessionId: string; cascade: boolean; reason?: string;
  requestedAt: string; checkedAt?: string; completedAt?: string; status: 'pending' | 'blocked' | 'completed';
  targets: { jobId: string; attemptId: string; executionStatus: string; submissionStatus: string }[]; diagnostics: string[] }
interface State { version: 1 | 2; jobs: Job[]; notices: NoticeRecord[]; ledger?: LedgerState; executionNotices?: ExecutionNotice[]; executionCancellations?: Record<string, ExecutionCancellation>; pptDeliveries?: any; reportReviews?: Record<string, ReportReviewRun>; processRequests?: ProcessRequest[];
  /** Read-only subscribers. Absent on gateway files written before multi-session notifications. */
  subscriptions?: NotificationSubscription[];
  reviewerSessionBindings?: Record<string, ReviewerSessionBinding>;
  /** A shared space or role directory the host refused for a job; the task ran without it. */
  artifactSpaceRefusals?: Record<string, { at: string; path: string; reason: string }>;
  /** Declarative git-worktree isolations, keyed by opaque token. Private gateway state, never /manifest. */
  worktreeIsolations?: Record<string, WorktreeIsolationRecord>;
  /** Dispatch hits and persistent residency decisions. Not a resident roster. */
  workspaceActivity?: WorkspaceActivityState;
  /** Atomic-task gate streaks. Suggestions only; never a model or task.json mutation. */
  taskHealth?: TaskHealthState;
  /** Gateway-side alias map from native/ACP session IDs (e.g. PI_SESSION_ID) to canonical host originSessionId. */
  sessionAliases?: Record<string, SessionAliasRecord>;
  /** Acyclic PM session rotation records keyed by retired `fromOriginSessionId`. Private gateway state, never /manifest. */
  sessionRotations?: Record<string, SessionRotationRecord>;
  /** Unified logical-session records keyed by `logicalSessionId`. Private gateway state, never /manifest. */
  logicalSessions?: Record<string, LogicalSessionRecord>;
  /** Reverse index mapping logical/physical shell IDs to `logicalSessionId`. Private gateway state, never /manifest. */
  sessionShellIndex?: Record<string, string>;
  /** Per-origin-session saved option preferences for unified two-step optionMode="last". */
  sessionOptionPreferences?: Record<string, SessionOptionPreference>;
}
interface SessionAliasRecord { originSessionId: string; agent?: string; updatedAt: string }
interface SessionOptionPreference { kind: 'standard' | 'acp'; selectedOptions: A2ASelectedOptions; updatedAt: string }
export type SessionRotationReasonCode =
  | 'INVALID_PARAMS'
  | 'FORBIDDEN'
  | 'TARGET_NOT_BOUND'
  | 'TARGET_NOT_EMPTY'
  | 'ALREADY_ROTATED'
  | 'ROTATION_CYCLE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'SESSION_ROTATED_OUT';
export class SessionRotationError extends Error {
  constructor(
    readonly code: 'invalid' | 'forbidden' | 'not_found' | 'conflict',
    readonly reasonCode: SessionRotationReasonCode,
    message: string,
  ) {
    super(message);
    this.name = 'SessionRotationError';
  }
}
const MAX_SESSION_ROTATION_DEPTH = 32;
const sessionRotationReceiptSchema = z.object({
  rotationId: z.string().min(1),
  fromOriginSessionId: z.string().min(1),
  toOriginSessionId: z.string().min(1),
  host: z.string().min(1),
  rotatedAt: z.string().min(1),
  reason: z.string().optional(),
  migrated: z.object({
    jobs: z.array(z.string()),
    todos: z.number().int().nonnegative(),
    processRequests: z.number().int().nonnegative(),
    executionNotices: z.number().int().nonnegative(),
    remoteNotices: z.number().int().nonnegative(),
    subscriptions: z.number().int().nonnegative(),
    reviewerBindings: z.number().int().nonnegative(),
    cases: z.number().int().nonnegative(),
    heartbeatMigrated: z.boolean(),
  }).strict(),
  successionDepth: z.number().int().positive(),
}).strict();
export type SessionRotationReceipt = z.infer<typeof sessionRotationReceiptSchema>;
const sessionRotationRecordSchema = z.object({
  rotationId: z.string().min(1),
  fromOriginSessionId: z.string().min(1),
  toOriginSessionId: z.string().min(1),
  host: z.string().min(1),
  clientRequestId: z.string().min(1),
  requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  rotatedAt: z.string().min(1),
  reason: z.string().optional(),
  receipt: sessionRotationReceiptSchema,
}).strict();
type SessionRotationRecord = z.infer<typeof sessionRotationRecordSchema>;
const sessionRotateSchema = z.object({
  fromOriginSessionId: z.string().trim().min(1).max(512),
  toOriginSessionId: z.string().trim().min(1).max(512),
  host: z.string().trim().min(1).max(128),
  clientRequestId: z.string().trim().min(1).max(512),
  reason: z.string().trim().max(1000).optional(),
}).strict();
const ROTATION_GUARDED_METHODS = new Set([
  'execution_submit',
  'execution_continue',
  'execution_review',
  'execution_cancel',
  'execution_process_answer',
  'async_todo_upsert',
  'async_todo_delete',
  'async_todo_dispatch',
  'async_todo_review',
  'ticket_proposal_decide',
  'remote_agent_spawn',
  'remote_agent_message',
  'handoff_propose',
  'handoff_decide',
  'case_open',
  'case_node_append',
  'case_route_propose',
  'case_route_decide',
]);
const terminal = CONTEXT_TERMINAL_STATES;
/**
 * The ledger word for one wire task state. `wakePolicy` (§4.2) is expressed in ledger terms
 * (`failed` / `canceled` / `unknown`), so a notice path that only holds the wire state must translate
 * before it decides anything — never compare the two vocabularies directly.
 */
function ledgerStatusOfWireState(state: string): string {
  if (state === 'TASK_STATE_COMPLETED') return 'completed';
  if (state === 'TASK_STATE_CANCELED') return 'canceled';
  if (state === 'TASK_STATE_REJECTED') return 'rejected';
  if (state === 'TASK_STATE_FAILED') return 'failed';
  return 'unknown';
}
/** Terminal ledger execution statuses (the wire `TASK_STATE_*` set above is for wrapper tasks). */
const ledgerTerminalStatuses = new Set<ExecutionStatus>(['completed', 'failed', 'canceled', 'rejected']);
/**
 * The compact fact set a `task_updated` frame describes. Two writes with the same signature are
 * indistinguishable to a reader, so a heartbeat/timestamp-only mutation publishes nothing.
 */
function taskUpdateSignature(job: LedgerJob, attempt: LedgerAttempt | undefined,
  acceptance: BusinessAcceptance | undefined, receipt: AtomicTaskReceipt | undefined): string {
  const steps = job.steps?.map(step => `${step.stepId}:${step.status}:${step.resultRevision ?? ''}`).join(',') ?? '';
  return [job.executionStatus, job.currentAttemptId, job.title ?? '', job.resultRevision ?? '',
    attempt?.executionStatus ?? '', attempt?.submissionStatus ?? '', attempt?.phase ?? '',
    attempt?.result?.observedAt ?? '', attempt?.result?.resultDigest ?? '', String(attempt?.result?.resultSummary?.length ?? 0),
    acceptance?.reviewStatus ?? '', acceptance?.recordedAt ?? '',
    receipt ? `${receipt.atomicTaskId}:${receipt.ok}` : '', steps].join('\u0000');
}
/**
 * A `process_request` detail is person-facing approval context, so it is trimmed to one line AND
 * stripped of the common credential shapes before it ever enters an SSE frame.
 */
function redactEventText(value: string, max = 240): string {
  const redacted = value
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})/g, '[redacted]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{8,})/g, '[redacted]')
    .replace(/\b(xox[baprs]-[A-Za-z0-9-]{8,})/g, '[redacted]')
    .replace(/\b(AKIA[0-9A-Z]{12,})/g, '[redacted]')
    .replace(/\b(eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g, '[redacted]');
  const single = redacted.replace(/\s+/g, ' ').trim();
  return single.length <= max ? single : `${single.slice(0, max - 1)}…`;
}
/** One line, bounded: a result preview is a hint that the result changed, never the result text. */
function workbenchPreview(value: string): string {
  const single = value.replace(/\s+/g, ' ').trim();
  return single.length <= WORKBENCH_EVENT_PREVIEW_MAX_CHARS
    ? single
    : `${single.slice(0, WORKBENCH_EVENT_PREVIEW_MAX_CHARS - 1)}…`;
}
/** P0.5: how far a process request bubbles up, and how deep a parent may aggregate. Also the cycle guard. */
const PROCESS_REQUEST_MAX_DELEGATION_HOPS = 16;
const actionable = new Set([...terminal, 'TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_AUTH_REQUIRED']);
const wire = (task: Task): Record<string, any> => Task.toJSON(task) as Record<string, any>;
const taskState = (job: Job): string => wire(Task.fromJSON(job.task)).status?.state ?? 'TASK_STATE_UNSPECIFIED';
const resultText = (task: Task): string => task.artifacts.flatMap(artifact => artifact.parts
  .filter(part => part.content?.$case === 'text').map(part => part.content!.value)).join('\n') ||
  task.status?.message?.parts.filter(part => part.content?.$case === 'text').map(part => part.content!.value).join('\n') || '';
/** A task that did not complete, and whose cause the gateway may report. */
const failedStates = new Set(['TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED']);
/**
 * The failure facts of a remote task: its structured error, or a degraded
 * summary of the status text it published instead. A task that did not fail
 * has no failure facts, whatever its metadata claims.
 */
function failureOf(task: Task): SafeErrorSummary | undefined {
  if (!failedStates.has(wire(task).status?.state ?? '')) return undefined;
  const meta = task.metadata?.['1agents'] as { error?: unknown; result?: { validation?: { status?: unknown; code?: unknown } } } | undefined;
  const validationCode = meta?.result?.validation?.status === 'failed'
    ? safeErrorCode(meta.result.validation.code) : undefined;
  const structured = safeErrorSummary(meta?.error);
  if (structured) {
    if (!structured.code && validationCode) {
      return safeErrorSummary({ ...structured, code: validationCode }) ?? structured;
    }
    return structured;
  }
  const text = safeErrorText(task.status?.message?.parts.filter(part => part.content?.$case === 'text')
    .map(part => part.content!.value).join(' '));
  if (!text && !validationCode) return undefined;
  return safeErrorSummary({
    category: 'unknown',
    message: text,
    retryable: false,
    ...(validationCode ? { code: validationCode } : {}),
  });
}

/**
 * The ONLY diagnostics that may converge a zombie `submission_unknown` immediately: the structured,
 * self-certifying prefix `dispatch()` writes when NO hop was ever in doubt. The prefix names the routing
 * code, so the claim is falsifiable from the stored record itself.
 *
 * Pre-PR code also wrote the bare text "All routing primary and fallback candidates have been exhausted"
 * after a real transport ambiguity (the trailing failure message of the last hop, with no prefix at all),
 * so that text proves nothing about the earlier hops. Such records are NOT matched here and must wait out
 * `unknownConvergenceTimeoutMs` like every other unprovable record; see `convergeZombieUnknownAttempts()`.
 */
const DETERMINISTIC_ROUTING_EXHAUSTION_PATTERNS = [
  /^Routing candidates exhausted \((?:NO_ELIGIBLE_FALLBACK|SAME_MODEL_FAMILY)\):/,
] as const;
/**
 * Transport/network signatures that mean a request MAY have reached the remote: never converge on these.
 * Fail-closed by design: waiting out `unknownConvergenceTimeoutMs` is always safe, while treating a
 * potentially accepted send as never sent would release it for a duplicate re-send.
 */
const AMBIGUOUS_TRANSPORT_SIGNATURE = [
  /Ambiguous dispatch outcome/i,
  /\btimeout\b/i, /\btimed out\b/i, /\bETIMEDOUT\b/, /\bECONNRESET\b/, /\bECONNREFUSED\b/,
  /\bsocket hang up\b/i, /\bnetwork\b/i, /\bfetch failed\b/i, /\bHTTP[ _-]?5\d\d\b/i, /\bhttp_5xx\b/i,
  /\bdisconnect(?:ed|ion)?\b/i, /\boutcome unknown\b/i, /\baborted due to timeout\b/i,
] as const;

/**
 * Whether a stored diagnostic is a SELF-CERTIFIED deterministic routing exhaustion (not a transport
 * ambiguity). Only the structured `Routing candidates exhausted (<CODE>):` prefix counts; bare historical
 * texts such as "All routing primary and fallback candidates have been exhausted" do not, because the
 * pre-PR writer could produce them after an ambiguous hop and they therefore cannot exclude a re-send.
 * The exhaustion match is taken from the failure message (before our appended `Fallback trail:`), while
 * the ambiguity signature is checked across the WHOLE diagnostic: a trail hop labelled `timeout`/`http_5xx`
 * may have reached the remote, so it must fall back to the time window instead of immediate convergence.
 */
function isDeterministicRoutingExhaustion(diagnostic: string | undefined): boolean {
  if (!diagnostic) return false;
  const failure = diagnostic.split(' Fallback trail:')[0]!;
  if (!DETERMINISTIC_ROUTING_EXHAUSTION_PATTERNS.some(pattern => pattern.test(failure))) return false;
  return !AMBIGUOUS_TRANSPORT_SIGNATURE.some(pattern => pattern.test(diagnostic));
}

function atomicJson(file: string, value: unknown): void {
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, file);
  const dir = openSync(path.dirname(file), 'r');
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

function requestedDeliveryMode(field: unknown, declared: DeliveryMode | undefined, inherited?: DeliveryMode): DeliveryMode {
  if (field === undefined && declared === undefined) return inherited ?? 'artifacts';
  if (field !== undefined && declared !== undefined && field !== declared) {
    throw new Error('deliveryMode does not match resultContract.deliveryMode');
  }
  return deliveryModeSchema.parse(field ?? declared);
}

/** Beyond this size the cold archive is read on demand instead of pinning a full parsed copy in memory. */
const ARCHIVE_CACHE_MAX_BYTES = 8 * 1024 * 1024;
/** Short window within which repeated save() calls collapse into one atomic write (well under 500 ms). */
const SAVE_COALESCE_MS = 200;
/** One `reconcile()` phase may warn at most this often, so a permanently failing phase cannot flood the log. */
const RECONCILE_ERROR_LOG_INTERVAL_MS = 60_000;
/** Raised by the per-phase watchdog; the phase's own work is left running, only the wait is abandoned. */
class ReconcilePhaseTimeout extends Error {
  constructor(readonly phase: string, readonly timeoutMs: number) {
    super(`reconcile phase ${phase} did not settle within ${timeoutMs}ms`);
    this.name = 'ReconcilePhaseTimeout';
  }
}
/**
 * `reconcile()` rounds in a row ONE phase may time out before `/health` reports `degraded`.
 *
 * A single abandoned phase is a blip; the same phase hitting its watchdog round after round (the 324-timeout
 * incident) means the work is hung, even though every round still "completes" and so never looks stalled.
 */
const RECONCILE_DEGRADED_CONSECUTIVE_TIMEOUTS = 3;

/** Raised when ONE job's remote pull exceeds `refreshTimeoutMs`; unlike a phase, that pull is actively aborted. */
class RefreshTimeoutError extends Error {
  constructor(readonly remote: string, readonly taskId: string, readonly timeoutMs: number) {
    super(`refresh for ${remote}/${taskId} did not settle within ${timeoutMs}ms`);
    this.name = 'RefreshTimeoutError';
  }
}

export class RemoteAgentGateway {
  readonly config: Config;
  readonly automation?: A2AAutomation;
  readonly sessions: SessionDelivery;
  /** Step 2: durable small rooms. Private RPC/workbench surface; deliberately absent from the manifest. */
  readonly rooms: RoomService;
  readonly targets: TargetDirectory;
  readonly agents: AgentRegistry;
  readonly projectDiscovery?: ProjectRoleDiscovery;
  readonly exemplars: ExemplarStore;
  readonly ledger: JobLedger;
  private readonly lease: FileA2AStore;
  /** In-memory set of `${originSessionId}\0${noticeId}` already synced to `sessions.acknowledgeNotice` in this process. */
  private readonly syncedAcknowledgedNotices = new Set<string>();
  private readonly stateFile: string;
  private readonly archiveFile: string;
  /** The small companion to the (potentially tens-of-MB) cold archive: just archived idempotency keys. */
  private readonly archivedRequestsFile: string;
  /** Parsed cold archive cached by file identity (mtime+size) so repeated misses never re-parse a multi-MB file. */
  private archiveCache?: { mtimeMs: number; size: number; data: any };
  /** O(1) index of archived idempotency keys, so a brand-new submit's replay never re-parses the big archive. */
  private archivedRequestsIndex: Record<string, RequestRecord> = {};
  private lastArchivedAt = Number.NEGATIVE_INFINITY;
  /** When the physical DSH session-archive scan last ran (0 = never, so the first reconcile scans immediately). */
  private lastSessionArchiveScanAt = 0;
  /** Serializes {@link scanArchivedSessions} so a slow scan can never overlap itself. */
  private sessionArchiveScanInFlight?: Promise<SessionArchiveScanStats>;
  private readonly snapshots: SnapshotStore;
  private readonly state: State;
  private readonly clients = new Map<string, Promise<Client>>();
  /** Short-TTL in-memory cache for remote option-catalog lookups used by dispatch/continue preflight. */
  private readonly optionCatalogCache: OptionCatalogCache;
  private readonly probeCards = new Map<string, { until: number; result: Promise<unknown> }>();
  private readonly probeFailures = new Map<string, number>();
  /** Rate limit for dispatch-time forced re-probes of cached-unavailable targets (see `probeRecovery`). */
  private readonly probeRecoveryLastAt = new Map<string, number>();
  /** Single-flight: concurrent dispatches against one cached-failure target share one re-probe. */
  private readonly probeRecoveryInFlight = new Map<string, Promise<void>>();
  /** In-memory exponential backoff for non-terminal jobs that keep failing or stay stuck without progress. */
  private readonly refreshBackoff = new Map<string, { failures: number; nextAt: number; stuckSince?: number }>();
  /** Last external `/invoke` read time per caller+job; bounds the courtesy polling window only. */
  private readonly executionQuerySeenAt = new Map<string, number>();
  private readonly refreshing = new Map<string, Promise<'progress' | 'unchanged' | 'failed'>>();
  private readonly delivering = new Set<string>();
  private readonly controllers = new Set<AbortController>();
  private readonly operations = new Set<Promise<unknown>>();
  private readonly advancingDeliveries = new Map<string, Promise<void>>();
  private readonly canceling = new Map<string, Promise<void>>();
  private readonly closingSessions = new Map<string, Promise<void>>();
  private readonly automaticCloseStopped = new Set<string>();
  /** In-flight policy decisions that deliberately skipped the pending-card queue. Never persisted as a pending request. */
  private readonly autoDecisions = new Map<string, { request: ProcessRequest; expiresAt: number }>();
  private readonly now: () => number;
  /**
   * Optional, injectable observer for a rejected `/invoke` (P1). It is handed the SAME redacted audit
   * record the gateway logs, never the raw params/prompt/header, so a unit test can assert on it without
   * the gateway exposing anything sensitive. Default: no-op.
   */
  readonly onInvokeRejected?: (audit: {
    status: 400; method: string; originSessionId?: string; kind: string;
    issues?: { path: string; code: string }[];
    summary?: string;
  }) => void;
  private idleScannedAt = Number.NEGATIVE_INFINITY;
  /** taskId and status timestamp of INPUT_REQUIRED turns already warned about. */
  private readonly inputRequiredAlerts = new Map<string, { sessionId?: string; contextId: string; since: string }>();
  /** Attempt ids whose "step passed but no terminal notice" warning has already been logged (noise suppression). */
  private readonly stepNoticeMissingAlerts = new Set<string>();
  private closeFailures = 0;
  /**
   * Automatic-close bookkeeping per context: the job-state signature, the last warn time, and the
   * per-reason backoff and failure count.
   *
   * In-memory on purpose, like {@link refreshBackoff}: it is transient retry state, not a ledger fact.
   * A context whose job states change gets a fresh signature, so the next round re-evaluates instead
   * of waiting out a backoff that belonged to the old situation.
   */
  private readonly contextCloseState = new Map<string, {
    signature: string;
    lastWarnAt: number;
    reasons: Map<CloseReason, { attempts: number; nextAt: number; counted: boolean }>;
  }>();
  /** Closes deferred because the context still had a live job. Visible instead of silently swallowed. */
  private busyCloseDefers = 0;
  /** At most one close warning per context per minute: a stuck context cannot flood the log. */
  private readonly closeWarnIntervalMs = 60_000;
  private reconciling?: Promise<void>;
  /** Watchdog bookkeeping for the background main loop; all times are `this.now()` milliseconds. */
  private reconcileStartedAt?: number;
  private lastReconcileCompletedAt?: string;
  private lastReconcileDurationMs?: number;
  private lastReconcileError?: { phase: string; message: string; at: string };
  private reconcileTimeouts = 0;
  private reconcileFailures = 0;
  /** Consecutive watchdog hits per phase; cleared the moment that phase settles again (see `runReconcilePhase`). */
  private readonly consecutivePhaseTimeouts = new Map<string, number>();
  /** Last throttled warn per phase, so one permanently broken phase cannot flood the log. */
  private readonly reconcileErrorLoggedAt = new Map<string, number>();
  private workbenchQueue: Promise<void> = Promise.resolve();
  /**
   * Step-1 read-only SSE event centre (`GET /workbench/events`). It is owned by the gateway process,
   * so every ledger mutation and every process-request write can publish a compact frame without an
   * extra poll. `serveA2AGateway` closes it as part of its own shutdown.
   */
  readonly workbenchEvents: WorkbenchEventHub;
  /** Highest ledger event sequence already turned into a `task_updated` frame. */
  private lastPublishedSequence = 0;
  /** Last published signature per job, so a timing-only mutation publishes nothing. */
  private readonly taskUpdateSignatures = new Map<string, string>();
  /** Immutable, digest-anchored workflow version history; the formal pointer is a person's decision only. */
  private readonly workflowVersions: WorkflowVersionStore;
  /** Hierarchical PM scope/issue/PR service mounted on `<stateDirectory>/pm-index.sqlite`. */
  readonly pm: PmGateway;
  private readonly timer: NodeJS.Timeout;
  private closed = false;
  private readonly finalizingIsolations = new Set<string>();
  /** Coalesced-write bookkeeping: `dirty` means an atomic write is pending; the timer batches saves. */
  private dirty = false;
  private flushTimer?: NodeJS.Timeout;
  /** Storage backend abstraction: the historical JSON files by default, or the unified gateway.sqlite. */
  private readonly storage: GatewayStorage;
  /** In SQLite mode the ledger's hot state loaded from `gateway.sqlite`; unused for JSON. */
  private readonly initialLedgerState?: LedgerState;
  /** PR-T1: append-only topology edge sink (JSONL by default, the SQLite table when that backend is on). */
  private readonly telemetry: TelemetryEdgeStore;
  /** PR-T1: bounded "notice came back, not yet re-dispatched" window that makes the router loop visible. */
  private readonly routingReturns = new RoutingReturnTracker();
  /** PR-T17: short-lived, revision-keyed cache + in-flight coalescing shared by `/traces` and `/sessions`. */
  private readonly telemetryPageCache = new Map<string, { expiresAt: number; value: TelemetryProjectionPage }>();
  private readonly telemetryPageInFlight = new Map<string, Promise<TelemetryProjectionPage>>();
  /**
   * PR-T17: monotonic revision counter bumped by EVERY accepted edge append (see the constructor,
   * where it wraps `telemetry.append` itself) so a direct store write cannot leave the page cache
   * serving a projection built from an edge set the caller has already changed.
   */
  private telemetryEdgeEpoch = 0;
  /**
   * PR-T17: bumped by the hot-record moves that bypass `ledger.mutate` — cold archiving, session-archive
   * hiding and rehydration. Those add or remove jobs/attempts WITHOUT recording a job event, so
   * `nextSequence`/`events.length` alone would not see them and the page cache would keep listing a job
   * that has just been archived (or miss one that has just been restored).
   */
  private telemetryLedgerEpoch = 0;
  private readonly startedAtMs: number;
  private readonly attemptFailedBackfillLimit: number;
  private readonly preExistingFailedCurrentAttempts = new Set<string>();
  constructor(input: A2AGatewayConfig, options: { now?: () => number;
    /** SSE hub tuning for `GET /workbench/events`; production uses the documented defaults. */
    workbenchEvents?: { bufferSize?: number; maxStreams?: number; heartbeatMs?: number };
    /** Step 2 room debounce; tests set 0, production uses 2,000 ms. */
    roomDebounceMs?: number;
    /** Max historical failed-attempt backfill notices emitted per `reconcile()` tick (default 5). */
    attemptFailedBackfillLimit?: number;
    onInvokeRejected?: (audit: { status: 400; method: string; originSessionId?: string; kind: string; issues?: { path: string; code: string }[]; summary?: string }) => void } = {}) {
    this.config = configSchema.parse(input);
    this.now = options.now ?? Date.now;
    this.optionCatalogCache = new OptionCatalogCache({ ttlMs: this.config.optionCatalogCacheTtlMs, now: this.now });
    this.startedAtMs = this.now();
    this.attemptFailedBackfillLimit = Math.max(1, Math.floor(options.attemptFailedBackfillLimit ?? 5));
    this.workbenchEvents = new WorkbenchEventHub({ ...(options.workbenchEvents ?? {}), now: this.now });
    if (options.onInvokeRejected) this.onInvokeRejected = options.onInvokeRejected;
    if (!path.isAbsolute(this.config.stateDirectory)) throw new Error('stateDirectory must be absolute');
    mkdirSync(this.config.stateDirectory, { recursive: true, mode: 0o700 });
    // Reuse the A2A store's tested single-owner lease, in a separate empty
    // directory: local restarts must never mark remote executions failed.
    this.lease = new FileA2AStore(path.join(this.config.stateDirectory, 'lease'));
    this.stateFile = path.join(this.config.stateDirectory, 'gateway.json');
    this.archiveFile = path.join(this.config.stateDirectory, 'gateway-archive.json');
    this.archivedRequestsFile = path.join(this.config.stateDirectory, 'gateway-archived-requests.json');
    this.snapshots = new SnapshotStore(path.join(this.config.stateDirectory, 'handoff-snapshots'));
    this.workflowVersions = WorkflowVersionStore.forStateDirectory(this.config.stateDirectory);
    // Resolve the effective backend: an explicit config value wins; otherwise an A2A_GATEWAY_STORAGE
    // environment override may select 'json' | 'sqlite'. The default (no explicit value, no env) is 'sqlite'.
    const explicitBackend = (input as { storageBackend?: unknown }).storageBackend;
    const envBackend = process.env.A2A_GATEWAY_STORAGE;
    const storageKind = explicitBackend === undefined && (envBackend === 'json' || envBackend === 'sqlite')
      ? envBackend : this.config.storageBackend;
    try {
      this.storage = createGatewayStorage({ kind: storageKind, stateDirectory: this.config.stateDirectory });
    } catch (error) { this.lease.close(); throw error; }
    try {
      const loaded = this.loadInitialState();
      this.state = loaded.state;
      this.initialLedgerState = loaded.ledger;
    } catch (error) { this.storage.close(); this.lease.close(); throw error; }
    try {
      // Default backend is 'sqlite'; the JSON store is only used when explicitly configured (or via the
      // A2A_GATEWAY_STORAGE=json escape hatch). In SQLite mode SessionDelivery shares gateway.sqlite.
      this.sessions = this.storage.kind === 'sqlite'
        ? new SessionDelivery(this.config.stateDirectory, this.config.sessionHosts, { storageBackend: 'sqlite', db: this.storage.db! })
        : new SessionDelivery(this.config.stateDirectory, this.config.sessionHosts, { storageBackend: 'json' });
      // S1: mark the unified DB as owning the session queues only AFTER SessionDelivery has been
      // constructed successfully, so a failed session-store start never leaves a bogus session_present marker.
      if (this.storage.kind === 'sqlite') this.storage.markSessionUnified?.();
      this.targets = new TargetDirectory(this.config.stateDirectory, this.config.remotes);
      this.targets.ensureLegacyRemotes();
      this.agents = new AgentRegistry(this.config.stateDirectory);
      this.exemplars = new ExemplarStore({ stateDirectory: this.config.stateDirectory, config: this.config.exemplar });
      // PR-T1: telemetry shares the unified database when SQLite is the backend; otherwise it is a
      // separate append-only JSONL file. Either way it never participates in `storage.healthy`.
      this.telemetry = new TelemetryEdgeStore({
        stateDirectory: this.config.stateDirectory,
        ...(this.storage.kind === 'sqlite' && this.storage.appendTelemetryEdge && this.storage.queryTelemetryEdges
          ? { sqliteStore: { appendEdge: (edge: TopologyEdge) => this.storage.appendTelemetryEdge!(edge),
            queryEdges: (filter?: TelemetryEdgeFilter) => this.storage.queryTelemetryEdges!(filter) } }
          : {}),
      });
      // PR-T17: the edge epoch must count EVERY append, not only the ones this class routes through
      // `recordEdge`. Tests and in-process tooling call `gateway.telemetry.append(...)` directly, and a
      // cache keyed on the ledger alone would then keep serving a page projected from the old edge set.
      // Wrapping the store's own method is the only place that cannot be bypassed.
      const appendEdge = this.telemetry.append.bind(this.telemetry);
      this.telemetry.append = (edge: Parameters<TelemetryEdgeStore['append']>[0]): boolean => {
        const written = appendEdge(edge);
        // A duplicate `edgeId` changes nothing, so it must not move the revision.
        if (written) this.telemetryEdgeEpoch += 1;
        return written;
      };
      // The delivery pump reports the exact instant a batch became `accepted`, which is the only honest
      // source for `noticeDeliveredAt` (a later poll would measure the poll, not the delivery).
      this.sessions.setOnEntriesAccepted(entries => this.recordNoticeDeliveries(entries));
      const ledgerBackend = this.storage.ledgerBackend;
      const initialLedgerState = this.storage.kind === 'sqlite' ? this.initialLedgerState : this.state.ledger;
      this.ledger = new JobLedger(initialLedgerState, next => {
        // JSON mode: route ledger mutations through the same coalesced writer as the rest of gateway.json.
        // SQLite mode: the backend already persisted the delta; only the in-memory mirror needs updating.
        this.state.version = 2;
        if (this.storage.kind === 'json') { this.state.ledger = next; this.save(); }
      }, ledgerBackend, {
        // M2: the SSE publisher runs on BOTH backends (JSON persist and the SQLite transaction commit).
        // It is a post-commit observer: a rolled-back mutation never publishes, and an observer error can
        // never fail a ledger write (the ledger contains it).
        onCommit: state => this.publishTaskUpdates(state),
      });
      // Baseline: history that predates this process is not replayed as if it just happened; a fresh
      // client gets the snapshot instead.
      const initialEvents = initialLedgerState?.events ?? [];
      this.lastPublishedSequence = initialEvents.length ? initialEvents[initialEvents.length - 1]!.sequence : 0;
      if (this.storage.kind === 'json') {
        // Historical lookups (execution_get / remote_agent_get) pass through to terminal records moved cold.
        this.ledger.setArchivedLedgerSource(() => {
          const archive = this.readArchive();
          if (!archive) return undefined;
          return { jobs: archive.ledgerJobs ?? {}, attempts: archive.ledgerAttempts ?? {}, events: archive.ledgerEvents ?? {},
            requests: archive.ledgerRequests ?? {} };
        });
        // Load (or one-time rebuild) the O(1) archived-request index, then hand it to the ledger so a hot miss on
        // the submit path never re-parses the big archive. Only a real archived-key hit dereferences the archive.
        this.loadArchivedRequestsIndex();
        this.ledger.setArchivedRequestLookup(requestKey =>
          Object.hasOwn(this.archivedRequestsIndex, requestKey) ? this.archivedRequestsIndex[requestKey] : undefined);
      }
      this.ledger.recoverAfterRestart();
      this.ledger.migrateLegacy(this.state.jobs.filter(job => !job.ledgerJobId).map(job => ({ ...job,
        executionStatus: this.standardState(taskState(job)), providerState: taskState(job), createdAt: null,
        sessionId: Task.fromJSON(job.task).metadata?.['1agents']?.sessionId,
        resultSummary: resultText(Task.fromJSON(job.task)), artifactLinks: artifactLinks(Task.fromJSON(job.task)),
        targetSnapshot: this.legacySnapshot(job) })));
      for (const job of this.state.jobs) {
        const migrated = this.ledger.findByBackend(job.originSessionId, { remote: job.remote, taskId: job.taskId });
        if (!job.ledgerJobId && migrated) { job.ledgerJobId = migrated.job.jobId; job.attemptId = migrated.attempt.attemptId; }
        // Upgrade cached completed results without contacting the host, dispatching work or creating notices.
        if (job.attemptId && taskState(job) === 'TASK_STATE_COMPLETED') {
          const attempt = this.ledger.getAttempt(job.attemptId);
          if (!attempt.result?.resultRevision || !attempt.result.resultDigest) this.ledger.observe(job.attemptId,
            { ...this.resultObservation(Task.fromJSON(job.task)), checkedAt: job.checkedAt, stale: job.stale ?? false });
        }
      }
      if (this.storage.kind === 'json') this.state.ledger = this.ledger.snapshot();
      this.state.version = 2;
      this.state.executionNotices ??= [];
      this.state.reportReviews ??= {};
      this.state.executionCancellations ??= {};
      this.state.pptDeliveries ??= { version: 1, runs: {} };
      if (this.state.processRequests !== undefined && !Array.isArray(this.state.processRequests)) throw new Error('Invalid gateway state');
      this.state.processRequests = z.array(processRequestSchema).parse(this.state.processRequests ?? []);
      if (this.state.subscriptions !== undefined && !Array.isArray(this.state.subscriptions)) throw new Error('Invalid gateway state');
      this.state.subscriptions = z.array(notificationSubscriptionSchema).parse(this.state.subscriptions ?? []);
      for (const run of Object.values(this.state.pptDeliveries.runs) as PptDeliveryRun[]) {
        const attempt = this.ledger.getAttempt(run.attemptId);
        if (attempt.submissionStatus === 'prepared') this.ledger.markDispatching(attempt.attemptId);
        if (this.ledger.getAttempt(attempt.attemptId).submissionStatus !== 'accepted') {
          // The durable local run is positive admission evidence, never a remote retry.
          this.ledger.accept(attempt.attemptId, { provider: 'resident_role', runId: attempt.attemptId },
            { executionStatus: run.executionStatus, phase: run.phase });
        }
      }
      this.reconcileStaleInFlightAttempts();
      this.backfillLogicalSessions(false);
      this.save();
      this.flush();
      const startupLedger = this.ledger.readonlyState();
      for (const job of Object.values(startupLedger.jobs)) {
        if (!job.steps?.length || ledgerTerminalStatuses.has(job.executionStatus)) continue;
        const current = startupLedger.attempts[job.currentAttemptId];
        if (current && ['failed', 'rejected'].includes(current.executionStatus)) {
          this.preExistingFailedCurrentAttempts.add(`${job.jobId}:${current.attemptId}`);
        }
      }
      // SQLite mode retires the wall-clock cold archive entirely (it hid live parent/child sessions after a
      // day); only the JSON backend keeps the historical startup archive. SQLite uses the physical DSH
      // session-archive scan instead, driven from `reconcile()`.
      if (this.storage.kind === 'json') { this.archiveColdState(); this.flush(); }
      if (this.config.automation) this.automation = new A2AAutomation(this, this.config.automation);
      if (this.config.projectDiscovery) {
        this.projectDiscovery = new ProjectRoleDiscovery({ stateDirectory: path.join(this.config.stateDirectory, 'project-discovery'), config: this.config.projectDiscovery });
        this.projectDiscovery.start();
      }
    }
    catch (error) { void this.projectDiscovery?.close().catch(() => {}); try { this.storage.close(); } catch { /* best effort */ } this.lease.close(); throw error; }
    this.rooms = new RoomService({ directory: this.config.stateDirectory, now: this.now,
      ...(options.roomDebounceMs !== undefined ? { debounceMs: options.roomDebounceMs } : {}),
      onWake: wakes => this.deliverRoomWakes(wakes) });
    this.pm = new PmGateway({
      stateDirectory: this.config.stateDirectory,
      now: () => new Date(this.now()),
      getWorktreeMappings: () => Object.values(this.state.worktreeIsolations ?? {}),
      resolveWorktreeOriginalCwd: cwd => resolveWorktreeOriginalCwdFromMappings(
        cwd,
        Object.values(this.state.worktreeIsolations ?? {}),
      ),
    });
    this.timer = setInterval(() => {
      // Never silently swallow a failed round: `logReconcileError` is throttled per phase, so a persistent
      // fault is visible in the log without writing one line per poll tick.
      void this.reconcile().catch(error => this.logReconcileError('reconcile', error instanceof Error ? error.message : String(error)));
    }, this.config.pollIntervalMs);
    this.timer.unref();
    void this.reconcile().catch(error => this.logReconcileError('reconcile', error instanceof Error ? error.message : String(error)));
    void this.recoverWorktreeIsolations().catch(error => this.logReconcileError('worktree-isolation-recovery', error instanceof Error ? error.message : String(error)));
  }

  /** Load the initial in-memory state (hot only) from the configured backend with the historical validation. */
  private loadInitialState(): { state: State; ledger?: LedgerState } {
    if (this.storage.kind === 'sqlite') {
      const loaded = this.storage.loadHotState!();
      const state = loaded.state as unknown as State;
      this.validateState(state);
      return { state, ...(loaded.ledger ? { ledger: loaded.ledger } : {}) };
    }
    try {
      const state = JSON.parse(readFileSync(this.stateFile, 'utf8')) as State;
      this.validateState(state);
      return { state };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return { state: { version: 1, jobs: [], notices: [] } };
    }
  }

  private noteTaskHealth(attemptId: string, atomicTaskId: string, cwd: string, passed: boolean, jobId?: string): void {
    if (!attemptId || !atomicTaskId || !cwd) return;
    try {
      const observed = observeTaskHealth(this.state.taskHealth ?? emptyTaskHealth(), {
        attemptId, atomicTaskId, cwd, passed, at: new Date(this.now()).toISOString(),
        downgradeAfterFirstPass: this.config.taskHealth?.downgradeAfterFirstPass ?? DEFAULT_DOWNGRADE_AFTER_FIRST_PASS,
      });
      this.state.taskHealth = observed.state;
      this.save();
      if (!observed.suggestion) return;
      this.workbenchEvents.publish({
        name: 'task_health', jobId: jobId ?? attemptId, originSessionId: 'task-health',
        data: { suggestion: observed.suggestion, atomicTaskId, cwd: observed.record.cwd, firstPass: observed.record.firstPass,
          consecutiveFailures: observed.record.consecutiveFailures },
      });
    } catch (error) {
      this.logReconcileError('task-health', error instanceof Error ? error.message : String(error));
    }
  }

  /** Map a live or already-removed managed worktree back to the caller's business cwd. */
  private businessCwdOf(cwd: string): string {
    const resolved = path.resolve(cwd);
    for (const record of Object.values(this.state.worktreeIsolations ?? {})) {
      for (const candidate of [record.worktreePath, record.executionCwd]) {
        const root = path.resolve(candidate);
        if (resolved === root || resolved.startsWith(root + path.sep)) return record.originalCwd;
      }
    }
    return cwd;
  }

  workspaceBirthView(cwd: string, limit = 4) {
    const jobs: Array<{ jobId: string; cwd?: string; executionStatus: string; updatedAt?: string; title?: string; traceId?: string; resultDigest?: string; artifacts?: unknown[] }> = [];
    try {
      const ledger = this.ledger.readonlyState();
      for (const job of Object.values(ledger.jobs)) {
        const attempt = ledger.attempts[job.currentAttemptId];
        const snapshot = attempt?.targetSnapshot as { cwd?: unknown } | undefined;
        const input = attempt?.input as { cwd?: unknown } | undefined;
        const jobCwd = typeof snapshot?.cwd === 'string' ? this.businessCwdOf(snapshot.cwd) : typeof input?.cwd === 'string' ? this.businessCwdOf(input.cwd) : undefined;
        const artifacts = attempt?.result?.resultArtifacts ?? attempt?.result?.artifactLinks;
        jobs.push({
          jobId: job.jobId, executionStatus: job.executionStatus, ...(job.updatedAt ? { updatedAt: job.updatedAt } : {}),
          ...(jobCwd ? { cwd: jobCwd } : {}), ...(job.title ? { title: job.title } : {}), traceId: job.traceId ?? job.jobId,
          ...(attempt?.result?.resultDigest ? { resultDigest: attempt.result.resultDigest } : {}),
          ...(Array.isArray(artifacts) ? { artifacts } : {}),
        });
      }
    } catch { /* an unreadable ledger returns an empty birth view */ }
    return projectBirth({ cwd, limit, jobs });
  }

  workspaceTaskHealthView(query: { cwd?: string; atomicTaskId?: string } = {}) {
    const records = Object.values(this.state.taskHealth?.records ?? {}).filter(record => {
      if (query.atomicTaskId && record.atomicTaskId !== query.atomicTaskId) return false;
      if (query.cwd && record.cwd !== canonicalWorkspacePath(query.cwd)) return false;
      return true;
    });
    return { downgradeAfterFirstPass: this.config.taskHealth?.downgradeAfterFirstPass ?? DEFAULT_DOWNGRADE_AFTER_FIRST_PASS, records };
  }

  private workspaceSettings(): WorkspaceActivitySettings {
    const configured = this.config.workspaceActivity;
    return {
      deviceId: configured?.deviceId ?? DEFAULT_DEVICE_ID,
      archiveAfterMs: configured?.archiveAfterMs ?? DEFAULT_ARCHIVE_AFTER_MS,
      sentinelWindowMs: configured?.sentinelWindowMs ?? DEFAULT_SENTINEL_WINDOW_MS,
      sentinelHits: configured?.sentinelHits ?? DEFAULT_SENTINEL_HITS,
      residentCwds: [...new Set([...(configured?.residentCwds ?? []), ...this.sessions.residentHomeCwds()])],
    };
  }

  private noteWorkspaceDispatch(originSessionId: string, jobId: string, cwd: string): void {
    try {
      const current = this.state.workspaceActivity ?? emptyWorkspaceActivity();
      const observed = observeWorkspaceDispatch(current, this.workspaceSettings(), {
        cwd, jobId, at: new Date(this.now()).toISOString(), decisionId: `wsd-${randomUUID()}`,
      });
      this.state.workspaceActivity = observed.state;
      this.save();
      this.flush();
      const startupLedger = this.ledger.readonlyState();
      for (const job of Object.values(startupLedger.jobs)) {
        if (!job.steps?.length || ledgerTerminalStatuses.has(job.executionStatus)) continue;
        const current = startupLedger.attempts[job.currentAttemptId];
        if (current && ['failed', 'rejected'].includes(current.executionStatus)) {
          this.preExistingFailedCurrentAttempts.add(`${job.jobId}:${current.attemptId}`);
        }
      }
      if (!observed.opened) return;
      this.workbenchEvents.publish({
        name: 'workspace_decision', jobId: observed.opened.decisionId, originSessionId,
        data: { decisionId: observed.opened.decisionId, cwd: observed.opened.cwd, deviceId: observed.opened.deviceId,
          status: 'pending', choices: WORKSPACE_DECISION_CHOICES, triggerJobIds: observed.opened.triggerJobIds },
      });
    } catch (error) {
      this.logReconcileError('workspace-activity', error instanceof Error ? error.message : String(error));
    }
  }

  workspaceActivityView(query: { cwd?: string; residentCwds?: string[]; archiveAfterMs?: number } = {}) {
    const jobs: Array<{ cwd?: string; updatedAt?: string }> = [];
    try {
      const ledger = this.ledger.readonlyState();
      for (const job of Object.values(ledger.jobs)) {
        const attempt = ledger.attempts[job.currentAttemptId];
        const snapshot = attempt?.targetSnapshot as { cwd?: unknown } | undefined;
        const input = attempt?.input as { cwd?: unknown } | undefined;
        const cwd = typeof snapshot?.cwd === 'string' ? this.businessCwdOf(snapshot.cwd) : typeof input?.cwd === 'string' ? this.businessCwdOf(input.cwd) : undefined;
        jobs.push({ ...(cwd ? { cwd } : {}), updatedAt: job.updatedAt });
      }
    } catch { /* an unreadable ledger projects no activity rather than failing the page */ }
    return projectWorkspaceActivity({
      settings: this.workspaceSettings(), jobs, residentCwds: query.residentCwds ?? [], now: this.now(),
      ...(query.cwd ? { cwd: query.cwd } : {}), ...(query.archiveAfterMs !== undefined ? { archiveAfterMs: query.archiveAfterMs } : {}),
    });
  }

  workspaceDecisionsView(): { decisions: WorkspaceDecision[] } {
    return { decisions: structuredClone(this.state.workspaceActivity?.decisions ?? []) };
  }

  decideWorkspaceActivity(decisionId: string, body: unknown, via: 'page' | 'relay'): WorkspaceDecision {
    const input = z.object({
      choice: z.enum(WORKSPACE_DECISION_CHOICES),
      silenceMs: z.number().int().positive().optional(),
      note: z.string().trim().max(2000).optional(),
    }).strict().parse(body);
    const state = this.state.workspaceActivity ?? emptyWorkspaceActivity();
    const decision = decideWorkspace(state, {
      decisionId, choice: input.choice, ...(input.silenceMs !== undefined ? { silenceMs: input.silenceMs } : {}),
      ...(input.note ? { note: input.note } : {}), now: new Date(this.now()).toISOString(),
      decidedBy: { kind: 'person', id: this.config.workbench?.reviewerId ?? 'person', via },
    });
    this.state.workspaceActivity = state;
    this.save();
    this.flush();
    this.workbenchEvents.publish({
      name: 'workspace_decision', jobId: decision.decisionId, originSessionId: decision.decidedBy?.id ?? 'person',
      data: { decisionId: decision.decisionId, cwd: decision.cwd, deviceId: decision.deviceId, status: decision.status,
        choice: decision.choice, ...(decision.silenceUntil ? { silenceUntil: decision.silenceUntil } : {}) },
    });
    return structuredClone(decision);
  }

  private validateState(state: State): void {
    if (![1, 2].includes(state.version) || !Array.isArray(state.jobs) || !Array.isArray(state.notices)) throw new Error('Invalid gateway state');
    if (state.worktreeIsolations !== undefined) {
      state.worktreeIsolations = z.record(z.string(), worktreeIsolationRecordSchema).parse(state.worktreeIsolations);
    }
    if (state.sessionRotations !== undefined) {
      state.sessionRotations = z.record(z.string(), sessionRotationRecordSchema).parse(state.sessionRotations);
    }
    if (state.logicalSessions !== undefined) {
      state.logicalSessions = z.record(z.string(), logicalSessionSchema).parse(state.logicalSessions);
    }
    if (state.sessionShellIndex !== undefined) {
      state.sessionShellIndex = z.record(z.string(), z.string()).parse(state.sessionShellIndex);
    }
    if (state.logicalSessions !== undefined && Object.keys(state.logicalSessions).length > 0) {
      state.sessionShellIndex = {
        ...rebuildShellIndex(state.logicalSessions),
        ...(state.sessionShellIndex ?? {}),
      };
    }
    if (state.taskHealth !== undefined) {
      state.taskHealth = z.object({
        records: z.record(z.string(), z.object({ atomicTaskId: z.string(), cwd: z.string(), key: z.string(), firstPass: z.number().int().nonnegative(), consecutiveFailures: z.number().int().nonnegative(), updatedAt: z.string() }).strict()),
        observedAttempts: z.record(z.string(), z.object({ passed: z.boolean() }).strict()),
      }).strict().parse(state.taskHealth);
    }
    if (state.workspaceActivity !== undefined) {
      state.workspaceActivity = z.object({
        hits: z.record(z.string(), z.array(z.object({ at: z.string(), jobId: z.string() }).strict())),
        decisions: z.array(z.object({
          decisionId: z.string(), deviceId: z.string(), cwd: z.string(), key: z.string(),
          status: z.enum(['pending', 'decided']), choice: z.enum(WORKSPACE_DECISION_CHOICES).optional(),
          silenceUntil: z.string().optional(), note: z.string().optional(), createdAt: z.string(), decidedAt: z.string().optional(),
          decidedBy: z.object({ kind: z.literal('person'), id: z.string(), via: z.enum(['page', 'relay']) }).strict().optional(),
          triggerJobIds: z.array(z.string()),
        }).strict()),
      }).strict().parse(state.workspaceActivity);
    }
    for (const job of state.jobs) {
      string.parse(job.originSessionId); string.parse(job.remote); string.parse(job.taskId);
      if (Task.fromJSON(job.task).id !== job.taskId) throw new Error('Invalid gateway task ID');
    }
  }

  private lookupJobForExemplar(originSessionId: string, jobId: string): JobLookupContext {
    const job = this.ledger.get(originSessionId, jobId);
    const attempt = job.attempts.find(item => item.attemptId === job.currentAttemptId) ?? job.attempts.at(-1);
    const rawJob = this.state.jobs.find(item => item.attemptId === attempt?.attemptId)
      ?? this.state.jobs.find(item => item.ledgerJobId === job.jobId);
    const snapCwd = typeof attempt?.targetSnapshot?.cwd === 'string' ? attempt.targetSnapshot.cwd : undefined;
    const inputObj = (attempt?.input && typeof attempt.input === 'object' ? attempt.input : undefined) as Record<string, unknown> | undefined;
    const inputCwd = typeof inputObj?.cwd === 'string' ? inputObj.cwd : undefined;
    const preflightObj = (inputObj?.preflight && typeof inputObj.preflight === 'object' ? inputObj.preflight : undefined) as Record<string, unknown> | undefined;
    const jobDirectory = typeof preflightObj?.jobDirectory === 'string'
      ? preflightObj.jobDirectory
      : (rawJob?.cwd ? resolveDefaultJobDirectory(rawJob.cwd, job.jobId) : undefined);
    const cwd = rawJob?.cwd ?? snapCwd ?? inputCwd;
    return { job, ...(cwd ? { cwd } : {}), ...(jobDirectory ? { jobDirectory } : {}) };
  }

  // -----------------------------------------------------------------------------------------------
  // PR-D1: read-only dual-source evidence (redacted trajectory + authoritative gate facts).
  //
  // Everything below READS. No ledger mutation, no `flush()`, no telemetry append, no model call: the
  // same facts always project the same packet, which is what makes the frozen copy replayable.
  // -----------------------------------------------------------------------------------------------

  /**
   * The jobs a gate-evidence packet should cover, plus how many the scan cap itself dropped.
   *
   * `job` scope is the root job plus its causal neighbourhood (same `traceId`, anything that replaced
   * it, and every delegation the trajectory named). `session` scope is every job whose
   * `originSessionId` — or whose executor `backendRunRef.sessionId` — is one of the session's own
   * spellings, matched through the PR-T19 normalization set so `session-<uuid>` and `<uuid>` agree.
   *
   * CR-S1: `scanTruncatedJobs` reports the rows `GATE_EVIDENCE_MAX_SCANNED_JOBS` dropped, so the packet
   * can state the TRUE scope instead of only what this bounded scan materialized.
   */
  private gateEvidenceJobsFor(input: {
    kind: 'job' | 'session';
    jobId?: string;
    sessionId?: string;
    delegationJobIds?: ReadonlySet<string>;
  }): { jobs: LedgerJobView[]; scanTruncatedJobs: number } {
    let state: LedgerState;
    try { state = this.ledger.readonlyState(); } catch { return { jobs: [], scanTruncatedJobs: 0 }; }
    const allJobs = state.jobs;
    const selected = new Set<string>();
    if (input.kind === 'job') {
      const root = input.jobId ? allJobs[input.jobId] : undefined;
      if (!root) return { jobs: [], scanTruncatedJobs: 0 };
      const rootTrace = root.traceId ?? root.jobId;
      selected.add(root.jobId);
      for (const job of Object.values(allJobs)) {
        if ((job.traceId ?? job.jobId) === rootTrace) selected.add(job.jobId);
        // A rework job names the job it replaces; keep the superseded round in view.
        if (job.replacesJobRef?.jobId === root.jobId) selected.add(job.jobId);
      }
      const replaced = root.replacesJobRef?.jobId;
      if (replaced && allJobs[replaced]) selected.add(replaced);
    } else {
      const candidates = new Set(sessionIdCandidates(input.sessionId ?? ''));
      if (candidates.size > 0) {
        const attemptsByJob = new Map<string, string[]>();
        for (const attempt of Object.values(state.attempts)) {
          const sessionId = attempt.backendRunRef?.sessionId;
          if (typeof sessionId !== 'string' || !sessionId) continue;
          const bucket = attemptsByJob.get(attempt.jobId) ?? [];
          bucket.push(sessionId);
          attemptsByJob.set(attempt.jobId, bucket);
        }
        for (const job of Object.values(allJobs)) {
          if (candidates.has(job.originSessionId)
            || (attemptsByJob.get(job.jobId) ?? []).some(id => candidates.has(id))) {
            selected.add(job.jobId);
          }
        }
      }
    }
    // A delegation the trajectory recorded is evidence even when the session match missed it.
    for (const jobId of input.delegationJobIds ?? []) if (allJobs[jobId]) selected.add(jobId);
    const scanned = [...selected]
      .map(jobId => allJobs[jobId]!)
      .sort((a, b) => (a.updatedAt === b.updatedAt ? (a.jobId < b.jobId ? -1 : 1) : (a.updatedAt < b.updatedAt ? 1 : -1)))
      .slice(0, GATE_EVIDENCE_MAX_SCANNED_JOBS);
    const views: LedgerJobView[] = [];
    let unmaterialized = 0;
    for (const job of scanned) {
      try { views.push(this.ledger.get(job.originSessionId, job.jobId)); } catch {
        // CR-R2 S1: a cold or foreign row is not evidence, but it IS still in scope. Counting it as
        // truncated keeps `jobs.length + truncatedJobs` equal to the real scoped count, which is what
        // `gate-evidence.ts` documents — silently dropping it would understate the scope.
        unmaterialized += 1;
      }
    }
    return {
      jobs: views,
      scanTruncatedJobs: Math.max(0, selected.size - scanned.length) + unmaterialized,
    };
  }

  /** Read the ledger + telemetry + tickets + approvals side of the dual-source join. */
  private gateEvidenceFacts(input: {
    scope: GateEvidenceFacts['scope'];
    jobId?: string;
    sessionId?: string;
    trajectoryDelegations?: DelegationRecord[];
  }): GateEvidenceFacts {
    const delegationJobIds = new Set(
      (input.trajectoryDelegations ?? [])
        .map(record => record.jobId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    );
    const { jobs, scanTruncatedJobs } = this.gateEvidenceJobsFor({
      kind: input.scope.kind,
      ...(input.jobId ? { jobId: input.jobId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      delegationJobIds,
    });
    const jobIds = new Set(jobs.map(job => job.jobId));
    // Edges are read PER TRACE (bounded) rather than by scanning the whole store into memory.
    const edges: TopologyEdge[] = [];
    const seenEdges = new Set<string>();
    for (const traceId of [...new Set(jobs.map(job => job.traceId ?? job.jobId))].sort().slice(0, GATE_EVIDENCE_MAX_TRACES)) {
      for (const edge of this.telemetry.query({ traceId })) {
        if (seenEdges.has(edge.edgeId)) continue;
        seenEdges.add(edge.edgeId);
        edges.push(edge);
      }
    }
    const tickets: Record<string, Ticket> = {};
    let stateTickets: Record<string, Ticket> | undefined;
    try { stateTickets = this.ledger.readonlyState().tickets; } catch { stateTickets = undefined; }
    for (const [jobId, ticket] of Object.entries(stateTickets ?? {})) {
      if (jobIds.has(jobId)) tickets[jobId] = ticket;
    }
    const sessionCandidates = new Set(input.sessionId ? sessionIdCandidates(input.sessionId) : []);
    const processRequests = (this.state.processRequests ?? []).filter(request =>
      jobIds.has(request.jobId) || (sessionCandidates.size > 0 && sessionCandidates.has(request.sessionId)));
    return {
      scope: input.scope,
      jobs,
      edges,
      tickets,
      processRequests,
      ...(scanTruncatedJobs > 0 ? { scanTruncatedJobs } : {}),
      ...(input.trajectoryDelegations && input.trajectoryDelegations.length > 0
        ? { trajectoryDelegations: input.trajectoryDelegations }
        : {}),
    };
  }

  /**
   * The `exemplar_capture` collector: freeze the gate facts that belong to the exemplar's own source.
   *
   * Returns `undefined` when the source has no ledger facts at all (nothing honest to freeze); the
   * store then records `gate_evidence_unavailable` and the pack is written exactly as before.
   */
  private collectExemplarGateEvidence(context: GateEvidenceCaptureContext): GateEvidencePacket | undefined {
    try {
      if (context.sourceKind === 'job') {
        if (!context.jobId) return undefined;
        const facts = this.gateEvidenceFacts({
          scope: { kind: 'job', rootJobId: context.jobId },
          jobId: context.jobId,
          ...(context.trajectoryDelegations ? { trajectoryDelegations: context.trajectoryDelegations } : {}),
        });
        if (facts.jobs.length === 0) return undefined;
        return buildGateEvidencePacket(facts);
      }
      if (!context.sessionId) return undefined;
      const facts = this.gateEvidenceFacts({
        scope: { kind: 'session', rootSessionId: context.sessionId },
        sessionId: context.sessionId,
        ...(context.trajectoryDelegations ? { trajectoryDelegations: context.trajectoryDelegations } : {}),
      });
      if (facts.jobs.length === 0 && facts.processRequests.length === 0) return undefined;
      return buildGateEvidencePacket(facts);
    } catch {
      // Fail-open: a gate read may never block freezing a useful exemplar.
      return undefined;
    }
  }

  /**
   * PR-D1: the read-only dual-source evidence of one session.
   *
   * Source one is the reader's redacted trajectory (in process, `@1agents/session-reader`); source two
   * is this gateway's authoritative ledger projection. The trajectory's own `delegations` are joined
   * 1:1 against the ledger so a caller can see what the transcript claimed versus what was recorded.
   *
   * Read-only by contract: no ledger write, no telemetry append, no `flush()`. Fail-open on the
   * trajectory side (a missing/oversized/corrupt journal answers `trajectoryUnavailableReason`), and
   * the gate side still answers from the ledger.
   */
  async workbenchSessionDistillEvidence(
    sessionId: string,
    options: { includeTrajectory?: boolean; trajectoryView?: 'brief' | 'full' } = {},
  ): Promise<SessionDistillEvidence> {
    const view = options.trajectoryView ?? 'brief';
    let trajectory: SessionTrajectory | undefined;
    let trajectoryUnavailableReason: string | undefined;
    if (options.includeTrajectory !== false) {
      const outcome = await loadInProcessTrajectory(sessionId, {
        view,
        maxChars: view === 'full' ? DISTILL_TRAJECTORY_FULL_MAX_CHARS : DISTILL_TRAJECTORY_BRIEF_MAX_CHARS,
        // Forward the directory ONLY when the operator configured one. Left unset, the reader performs
        // its own all-host + cold-archive search — a default DSH directory here would silently hide
        // every other host the reader supports (the PR-T10 invariant).
        ...(this.config.sessionTimeline?.sessionsDir
          ? { sessionsDirectory: this.config.sessionTimeline.sessionsDir }
          : {}),
      });
      if (outcome.status === 'captured') trajectory = outcome.trajectory;
      else trajectoryUnavailableReason = outcome.reason;
    }
    const facts = this.gateEvidenceFacts({
      scope: { kind: 'session', rootSessionId: sessionId },
      sessionId,
      ...(trajectory?.delegations ? { trajectoryDelegations: trajectory.delegations } : {}),
    });
    return {
      schemaVersion: 1,
      sessionId,
      ...(trajectory ? { trajectory: projectDistillTrajectory(trajectory) } : {}),
      ...(trajectoryUnavailableReason ? { trajectoryUnavailableReason } : {}),
      ...(options.includeTrajectory === false ? { trajectorySkipped: true as const } : {}),
      gateEvidence: buildGateEvidencePacket(facts),
    };
  }

  /**
   * Mark the state dirty and schedule one atomic write soon. Repeated saves within the same window (a poll
   * pass, a burst of callbacks) collapse into a single `JSON.stringify` + fsync, so a 14 MB ledger is not
   * rewritten many times per tick. Callers that must be durable before returning (dispatch acceptance, ack,
   * close/exit) call {@link flush} instead. Atomic rename + fsync semantics are unchanged; a crash can at most
   * lose the not-yet-written heartbeat/timestamp fields, never a committed business fact that was flushed.
   */
  private save(): void {
    this.dirty = true;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      try { this.flush(); } catch { /* storage unavailable: keep dirty, a later save() re-arms the timer */ }
    }, SAVE_COALESCE_MS);
    this.flushTimer.unref?.();
  }
  /** Write any pending state now (atomically) and cancel the batching timer. No-op when nothing changed. */
  flush(): void {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = undefined; }
    if (!this.dirty) return;
    if (this.storage.kind === 'sqlite') this.storage.persistGatewayState(this.state as unknown as GatewayWrapperState);
    else atomicJson(this.stateFile, this.state);
    // Clear only after a successful write so a failed write stays pending for the next attempt.
    this.dirty = false;
  }
  /** Fail-closed storage health for `/health`; false once an outermost SQL transaction failed. */
  get storageHealthy(): boolean { return this.storage.healthy; }

  // -----------------------------------------------------------------------------------------------
  // PR-T1: task topology & routing telemetry.
  //
  // Every helper below is fail-open by construction: telemetry records what already happened, so a
  // write failure must never abort a dispatch, a notice delivery or a review decision. Edges are built
  // from identifiers and clocks only — never from prompt text, tool arguments or credentials.
  // -----------------------------------------------------------------------------------------------

  /** Append one edge, isolated: a telemetry fault never propagates into the business path. */
  private recordEdge(edge: Parameters<TelemetryEdgeStore['append']>[0]): void {
    // The store's wrapped `append` owns the revision bump (it also covers direct callers), so this
    // helper must not bump a second time.
    try { this.telemetry.append(edge); } catch { /* TelemetryEdgeStore already swallows; belt and braces. */ }
  }

  /**
   * Build one sanitized edge. The identity parts make the `edgeId` deterministic, so recording the same
   * hop twice (a retried delivery, a repeated ack) yields one stored edge. Returns `undefined` instead of
   * throwing when the input cannot form a valid edge.
   */
  private edgeOf(kind: TopologyEdgeKind, confidence: 'explicit' | 'inferred', input: {
    traceId: string;
    fromSessionId?: string; fromJobId?: string; fromAttemptId?: string;
    toSessionId?: string; toJobId?: string; toAttemptId?: string;
    noticeId?: string; messageId?: string; handoffId?: string;
    latencyMs?: number; recordedAt?: string;
    identity?: Array<string | number | undefined | null>;
  }): TopologyEdge | undefined {
    try {
      const { identity, recordedAt, ...fields } = input;
      const edgeId = makeEdgeId(kind, confidence, input.traceId, ...(identity ?? [input.fromJobId, input.fromAttemptId,
        input.toJobId, input.toAttemptId, input.noticeId, input.messageId, input.handoffId]));
      return sanitizeTopologyEdge({ ...fields, kind, confidence, edgeId, recordedAt: recordedAt ?? new Date(this.now()).toISOString() });
    } catch { return undefined; }
  }

  /** The trace a job belongs to; jobs written before PR-T1 root their own trace. */
  private traceOfJob(jobId: string): string | undefined {
    try {
      const summary = this.ledger.getJobSummary(jobId);
      return summary ? summary.traceId ?? summary.jobId : undefined;
    } catch { return undefined; }
  }

  /** Session ids that actually executed one job (executor backend session first). */
  private executorSessionsOf(jobId: string): string[] {
    const sessions = new Set<string>();
    try {
      const job = this.ledger.readonlyState().jobs[jobId];
      const attempts = this.ledger.readonlyState().attempts;
      for (const attempt of Object.values(attempts)) {
        if (attempt.jobId !== jobId) continue;
        const session = attempt.backendRunRef?.sessionId ?? job?.sessions?.[attempt.sessionRole ?? 'executor']?.sessionId
          ?? job?.sessions?.executor?.sessionId;
        if (session) sessions.add(session);
      }
      if (job?.sessions?.executor?.sessionId) sessions.add(job.sessions.executor.sessionId);
    } catch { /* a read failure just means "no known executor session". */ }
    return [...sessions];
  }

  /**
   * Resolve a notice id to the task facts behind it, across both notice families. Used by the explicit
   * `causedBy.noticeIds` path and by delivery/ack telemetry.
   */
  private noticeFactsOf(noticeId: string): { jobId: string; attemptId: string; originSessionId: string;
    fromSessionId?: string; createdAt: string } | undefined {
    const execution = this.state.executionNotices?.find(notice => notice.noticeId === noticeId);
    if (execution) {
      // The executor session is what makes a `return_to_router` hop directional: without it the
      // `from` side of an execution-notice return would be unknown and the edge could not be built.
      const fromSessionId = this.ledger.findAttemptReadonly(execution.attemptId)?.backendRunRef?.sessionId
        ?? this.executorSessionsOf(execution.jobId)[0];
      return { jobId: execution.jobId, attemptId: execution.attemptId, originSessionId: execution.originSessionId,
        ...(fromSessionId ? { fromSessionId } : {}), createdAt: execution.createdAt };
    }
    const record = this.state.notices.find(item => item.notice.noticeId === noticeId);
    if (!record) return undefined;
    const wrapper = this.state.jobs.find(job => job.originSessionId === record.notice.originSessionId && job.taskId === record.notice.taskId);
    const attemptId = wrapper?.attemptId;
    const jobId = wrapper?.ledgerJobId;
    if (!attemptId || !jobId) return undefined;
    const attempt = this.ledger.findAttemptReadonly(attemptId);
    return { jobId, attemptId, originSessionId: record.notice.originSessionId,
      ...(attempt?.backendRunRef?.sessionId ? { fromSessionId: attempt.backendRunRef.sessionId } : {}),
      createdAt: record.notice.createdAt };
  }

  /**
   * A message was durably admitted to a host queue. Only the reserved task-notice namespaces matter
   * here: they are the return hop of a task back to its router.
   */
  private recordNoticeDeliveries(entries: readonly { originSessionId: string; messageId: string; updatedAt: string; fromSessionId?: string }[]): void {
    try {
      for (const entry of entries) {
        const noticeId = entry.messageId.startsWith('a2a-notice:') ? entry.messageId.slice('a2a-notice:'.length)
          : entry.messageId.startsWith('execution-notice:') ? entry.messageId.slice('execution-notice:'.length) : undefined;
        if (!noticeId) continue;
        const facts = this.noticeFactsOf(noticeId);
        if (!facts) continue;
        this.ledger.recordAttemptTiming(facts.attemptId, { noticeDeliveredAt: entry.updatedAt });
        const traceId = this.traceOfJob(facts.jobId) ?? facts.jobId;
        const createdMs = Date.parse(facts.createdAt), deliveredMs = Date.parse(entry.updatedAt);
        const edge = this.edgeOf('return_to_router', 'explicit', {
          traceId, fromJobId: facts.jobId, fromAttemptId: facts.attemptId,
          ...(facts.fromSessionId ? { fromSessionId: facts.fromSessionId } : {}),
          toSessionId: entry.originSessionId, noticeId,
          ...(Number.isFinite(createdMs) && Number.isFinite(deliveredMs) ? { latencyMs: Math.max(0, deliveredMs - createdMs) } : {}),
          identity: ['delivered', noticeId],
        });
        if (edge) this.recordEdge(edge);
        const caseId = this.caseOfJob(facts.jobId);
        this.routingReturns.recordReturn({ originSessionId: entry.originSessionId, traceId, jobId: facts.jobId,
          attemptId: facts.attemptId, noticeId, ...(facts.fromSessionId ? { fromSessionId: facts.fromSessionId } : {}),
          ...(caseId ? { caseId } : {}), deliveredAt: entry.updatedAt });
      }
    } catch { /* notice telemetry is best-effort; the durable notice itself is unaffected. */ }
  }

  /**
   * Record the acknowledgement half of a return hop: the trace clock gets `noticeAckedAt` once, the
   * return window re-anchors on the ack, and — if no delivery ever produced a `return_to_router` edge
   * (an inbox poll without a bound session) — that edge is back-filled. The deterministic `edgeId`
   * makes the back-fill a no-op when the delivery path already wrote it.
   */
  private recordNoticeAck(originSessionId: string, noticeId: string, ackedAt: string): void {
    try {
      const facts = this.noticeFactsOf(noticeId);
      if (!facts) return;
      this.ledger.recordAttemptTiming(facts.attemptId, { noticeAckedAt: ackedAt });
      const traceId = this.traceOfJob(facts.jobId) ?? facts.jobId;
      const createdMs = Date.parse(facts.createdAt), ackedMs = Date.parse(ackedAt);
      const edge = this.edgeOf('return_to_router', 'explicit', { traceId, fromJobId: facts.jobId, fromAttemptId: facts.attemptId,
        ...(facts.fromSessionId ? { fromSessionId: facts.fromSessionId } : {}), toSessionId: originSessionId, noticeId,
        ...(Number.isFinite(createdMs) && Number.isFinite(ackedMs) ? { latencyMs: Math.max(0, ackedMs - createdMs) } : {}),
        identity: ['delivered', noticeId] });
      if (edge) this.recordEdge(edge);
      const existing = this.routingReturns.peekNotice(originSessionId, noticeId);
      const caseId = this.caseOfJob(facts.jobId);
      this.routingReturns.recordReturn({ originSessionId, traceId, jobId: facts.jobId, attemptId: facts.attemptId, noticeId,
        ...(facts.fromSessionId ? { fromSessionId: facts.fromSessionId } : {}), ...(caseId ? { caseId } : {}),
        ...(existing?.deliveredAt ? { deliveredAt: existing.deliveredAt } : {}), ackedAt });
    } catch { /* ack telemetry is best-effort; the durable ack above already landed. */ }
  }

  /**
   * May `sessionId` name `jobId` as a causal upstream? Only the job's own origin session or a session
   * that actually executed one of its attempts may. Without this check any caller could forge a
   * `causedBy.jobId` and splice its task into — or pollute — another tenant's trace.
   */
  private canReferenceJob(sessionId: string, jobId: string): boolean {
    try {
      const summary = this.ledger.getJobSummary(jobId);
      if (!summary) return false;
      if (summary.originSessionId === sessionId) return true;
      return this.executorSessionsOf(jobId).includes(sessionId);
    } catch { return false; }
  }

  /**
   * The explicit half of the two-track attribution: turn `input.traceId` / `input.causedBy` plus the
   * caller-declared structural references into the edges a new attempt should carry. Purely read-only:
   * nothing is consumed here, so a later validation failure leaves the return window untouched.
   *
   * DIRECTION RULE (dispatch-side edges): every edge produced here describes "the submitting session
   * routed work out", so `fromSessionId` is the submitting session and `toSessionId` is deliberately
   * OMITTED. The destination session is resolved at projection time from the attempt that ends up
   * running the work (`attemptOwner.get(toAttemptId)`); writing `toSessionId = originSessionId` here
   * would wrongly claim the dispatcher is also the executor.
   */
  private resolveExplicitCausality(input: { originSessionId: string; traceId?: string; causedBy?: CausedByInput;
    parentJobRef?: { sourceId: string; jobId: string }; parentAttemptId?: string; peerJobId?: string; handoffId?: string;
    replacesJobRef?: { sourceId: string; jobId: string };
  }): { traceId?: string; edges: TopologyEdge[]; noticeIds: string[]; replacesHit: boolean;
    anchors: Array<{ jobId: string; attemptId?: string;
    fromSessionId?: string; noticeId?: string; anchorMs?: number; traceId?: string }> } {
    const edges: TopologyEdge[] = [];
    const noticeIds: string[] = [];
    /**
     * Whether `replacesJobRef` actually resolved to a task this session may reference. The caller needs
     * that distinction: a ref that resolved is an explicit cause and wins outright, while a ref that did
     * not (another tenant's task, or a task that does not exist) must NOT suppress the ordinary Case /
     * session / return-window plan — that fallback is what keeps a `caseId + replacesJobRef` dispatch
     * inside its own Case instead of silently rooting an unrelated new trace with zero edges.
     */
    let replacesHit = false;
    const anchors: Array<{ jobId: string; attemptId?: string; fromSessionId?: string; noticeId?: string; anchorMs?: number; traceId?: string }> = [];
    let traceId = input.traceId;
    const nowMs = this.now();
    const dispatcher = input.originSessionId;

    // 1) `causedBy.jobIds` / `causedBy.noticeIds`: the caller names its upstream task(s) explicitly.
    for (const jobId of input.causedBy?.jobIds ?? []) {
      // An id the caller may not reference (another tenant's job, or a job that does not exist) simply
      // resolves to nothing: it never fabricates an edge and never splices traces across origins.
      if (!this.canReferenceJob(dispatcher, jobId)) continue;
      const upstream = this.ledger.getJobSummary(jobId);
      if (!upstream) continue;
      const upstreamTrace = upstream.traceId ?? upstream.jobId;
      traceId ??= upstreamTrace;
      anchors.push({ jobId, attemptId: upstream.currentAttemptId, traceId: upstreamTrace });
      const edge = this.edgeOf('reroute', 'explicit', { traceId: upstreamTrace, fromJobId: jobId,
        fromAttemptId: upstream.currentAttemptId, fromSessionId: dispatcher,
        identity: ['causedBy-job', jobId] });
      if (edge) edges.push(edge);
    }
    for (const noticeId of input.causedBy?.noticeIds ?? []) {
      // The return tracker is already scoped by origin, so a hit there is inherently this tenant's.
      const known = this.routingReturns.peekNotice(dispatcher, noticeId);
      const facts = known ? undefined : this.noticeFactsOf(noticeId);
      // A raw notice lookup is global: refuse one that belongs to another origin's task.
      if (!known && facts && facts.originSessionId !== dispatcher) continue;
      const upstreamJobId = known?.jobId ?? facts?.jobId;
      const upstreamAttemptId = known?.attemptId ?? facts?.attemptId;
      if (!upstreamJobId || !upstreamAttemptId) continue;
      const upstreamTrace = known?.traceId ?? this.traceOfJob(upstreamJobId) ?? upstreamJobId;
      traceId ??= upstreamTrace;
      const anchorMs = known?.anchorMs ?? (facts ? Date.parse(facts.createdAt) : undefined);
      const upstreamSession = known?.fromSessionId ?? facts?.fromSessionId;
      noticeIds.push(noticeId);
      anchors.push({ jobId: upstreamJobId, attemptId: upstreamAttemptId, ...(upstreamSession ? { fromSessionId: upstreamSession } : {}),
        noticeId, ...(anchorMs !== undefined && Number.isFinite(anchorMs) ? { anchorMs } : {}), traceId: upstreamTrace });
      const edge = this.edgeOf('reroute', 'explicit', { traceId: upstreamTrace, fromJobId: upstreamJobId,
        fromAttemptId: upstreamAttemptId, fromSessionId: dispatcher, noticeId,
        ...(anchorMs !== undefined && Number.isFinite(anchorMs) ? { latencyMs: Math.max(0, nowMs - anchorMs) } : {}),
        identity: ['causedBy-notice', noticeId] });
      if (edge) edges.push(edge);
    }

    // 2) `parentJobRef`: a decomposition hop from the parent task into this new child.
    if (input.parentJobRef) {
      const parent = this.ledger.getJobSummary(input.parentJobRef.jobId);
      const parentTrace = parent?.traceId ?? input.parentJobRef.jobId;
      traceId ??= parentTrace;
      anchors.push({ jobId: input.parentJobRef.jobId, ...(input.parentAttemptId ? { attemptId: input.parentAttemptId } : {}), traceId: parentTrace });
      const edge = this.edgeOf('decompose', 'explicit', { traceId: parentTrace, fromJobId: input.parentJobRef.jobId,
        ...(input.parentAttemptId ? { fromAttemptId: input.parentAttemptId } : {}), fromSessionId: dispatcher,
        identity: ['parent', input.parentJobRef.jobId] });
      if (edge) edges.push(edge);
    }

    // 3) `peerJobId`: a review of another task's output.
    if (input.peerJobId && this.canReferenceJob(dispatcher, input.peerJobId)) {
      const peer = this.ledger.getJobSummary(input.peerJobId);
      if (peer && peer.originSessionId === dispatcher) {
        const peerTrace = peer.traceId ?? peer.jobId;
        traceId ??= peerTrace;
        anchors.push({ jobId: peer.jobId, attemptId: peer.currentAttemptId, traceId: peerTrace });
        const edge = this.edgeOf('review_of', 'explicit', { traceId: peerTrace, fromJobId: peer.jobId,
          fromAttemptId: peer.currentAttemptId, fromSessionId: dispatcher,
          identity: ['peer', peer.jobId] });
        if (edge) edges.push(edge);
      }
    }

    // 4) `handoffId`: an explicit baton pass. It is its own kind, so a handoff that also carries a
    //    parent ref keeps both meanings instead of silently collapsing one into the other.
    if (input.handoffId) {
      const handoff = (() => { try { return this.ledger.findHandoff(dispatcher, input.handoffId!); } catch { return undefined; } })();
      if (handoff) {
        const handoffTrace = this.traceOfJob(handoff.fromJobId) ?? handoff.fromJobId;
        traceId ??= handoffTrace;
        anchors.push({ jobId: handoff.fromJobId, attemptId: handoff.fromAttemptId, traceId: handoffTrace });
        const edge = this.edgeOf('handoff', 'explicit', { traceId: handoffTrace, fromJobId: handoff.fromJobId,
          fromAttemptId: handoff.fromAttemptId, fromSessionId: dispatcher, handoffId: input.handoffId,
          identity: ['handoff', input.handoffId] });
        if (edge) edges.push(edge);
      }
    }
    // 5) `replacesJobRef`: a cross-tier rework. The new task REPLACES an existing one, which is the
    //    strongest structural statement a caller can make about its upstream: the replaced task is
    //    literally what this one exists instead of. It therefore inherits that task's trace and records
    //    its own explicit hop, exactly like `parentJobRef` does for a decomposition.
    //
    //    Without this step the gateway treated the ref as an explicit cause for the "no inference"
    //    guard while resolving nothing from it, so a cross-tier rework arrived with `traceId` absent and
    //    zero in-edges: the replaced task and its replacement were two unrelated stories.
    if (input.replacesJobRef) {
      // Tenant isolation is the same rule as `causedBy.jobIds`: only the replaced task's own origin or a
      // session that really executed it may splice into its trace. The ledger itself is stricter still
      // (it re-checks the sourceId and origin scope in `prepare`), so this only decides telemetry.
      if (this.canReferenceJob(dispatcher, input.replacesJobRef.jobId)) {
        const replaced = this.ledger.getJobSummary(input.replacesJobRef.jobId);
        if (replaced) {
          const replacedTrace = replaced.traceId ?? replaced.jobId;
          traceId ??= replacedTrace;
          replacesHit = true;
          anchors.push({ jobId: replaced.jobId, attemptId: replaced.currentAttemptId, traceId: replacedTrace });
          const edge = this.edgeOf('reroute', 'explicit', { traceId: replacedTrace, fromJobId: replaced.jobId,
            fromAttemptId: replaced.currentAttemptId, fromSessionId: dispatcher,
            identity: ['replaces-job', replaced.jobId] });
          if (edge) edges.push(edge);
        }
      }
    }
    return { ...(traceId ? { traceId } : {}), edges, noticeIds, replacesHit, anchors };
  }

  /**
   * The inferred half: which task in this ledger most recently ran *as* `originSessionId`? A child
   * submitted by a session that a parent task dispatched to is a decomposition hop, derived from the
   * ledger alone — no extra caller input required.
   */
  private deriveSessionCausality(originSessionId: string, excludeJobId?: string): { jobId: string; attemptId: string;
    traceId: string; createdAt: string } | undefined {
    let best: { jobId: string; attemptId: string; traceId: string; createdAt: string } | undefined;
    try {
      const state = this.ledger.readonlyState();
      for (const attempt of Object.values(state.attempts)) {
        if (attempt.jobId === excludeJobId) continue;
        const job = state.jobs[attempt.jobId];
        if (!job) continue;
        const session = attempt.backendRunRef?.sessionId ?? job.sessions?.[attempt.sessionRole ?? 'executor']?.sessionId
          ?? job.sessions?.executor?.sessionId;
        if (session !== originSessionId) continue;
        const createdAt = attempt.createdAt ?? job.createdAt ?? job.updatedAt;
        if (!best || String(createdAt) > best.createdAt) {
          best = { jobId: job.jobId, attemptId: attempt.attemptId, traceId: job.traceId ?? job.jobId, createdAt: String(createdAt) };
        }
      }
    } catch { return undefined; }
    return best;
  }

  /**
   * The trace an explicit Case already owns: the trace of its FIRST root task, in creation order.
   *
   * A Case is one causal story, so every later task in it joins that story instead of inheriting
   * whatever the router happened to be doing a moment ago. A root task (no `parentJobRef`) wins over an
   * earlier-delegated one, because the root is what opened the Case. Returns `undefined` when the Case
   * has no job yet — the signal that this dispatch OPENS the Case and must therefore root a new trace.
   */
  private caseTraceAnchor(originSessionId: string, caseId: string): string | undefined {
    try {
      let root: LedgerJob | undefined, earliest: LedgerJob | undefined;
      for (const job of Object.values(this.ledger.readonlyState().jobs)) {
        if (job.originSessionId !== originSessionId || job.caseId !== caseId) continue;
        if (!earliest || String(job.createdAt ?? '') < String(earliest.createdAt ?? '')) earliest = job;
        if (job.parentJobRef) continue;
        if (!root || String(job.createdAt ?? '') < String(root.createdAt ?? '')) root = job;
      }
      const anchor = root ?? earliest;
      return anchor ? anchor.traceId ?? anchor.jobId : undefined;
    } catch { return undefined; }
  }

  /** The Case a job belongs to, read straight off the hot ledger without cloning it. */
  private caseOfJob(jobId: string): string | undefined {
    try { return this.ledger.readonlyState().jobs[jobId]?.caseId; } catch { return undefined; }
  }

  /**
   * Plan the causal identity and edges of a NEW task without mutating anything. PR-T14 records ONLY
   * deterministic causal facts — never guessed return-window splices. Order matters:
   *   1. explicit `causedBy` / `traceId` (the caller knows best),
   *   2. explicit structural refs (`parentJobRef`, `peerJobId`, `handoffId`, `replacesJobRef`),
   *   3. an explicit `caseId` (PR-T4): the Case owns one trace,
   *   4. session-derived decomposition (a task that literally ran as this origin session),
   *   5. otherwise this job roots a brand-new trace (`traceId = jobId`).
   * Nothing is consumed or written here: the caller commits only after `ledger.prepare` succeeded, so a
   * failed dispatch leaves state intact and produces no dangling edge.
   */
  private planDispatchCausality(input: { originSessionId: string; traceId?: string; causedBy?: CausedByInput;
    parentJobRef?: { sourceId: string; jobId: string }; parentAttemptId?: string; peerJobId?: string; handoffId?: string;
    caseId?: string; replacesJobRef?: { sourceId: string; jobId: string }; excludeJobId?: string; jobId?: string }): { traceId?: string; edges: TopologyEdge[]; consumeNoticeIds: string[] } {
    const explicit = this.resolveExplicitCausality(input);
    const edges = [...explicit.edges];
    const consumeNoticeIds = [...explicit.noticeIds];
    let traceId = explicit.traceId;
    const explicitHit = explicit.edges.length > 0 || Boolean(input.traceId) || explicit.replacesHit;
    if (!explicitHit) {
      const caseTrace = input.caseId === undefined ? undefined : this.caseTraceAnchor(input.originSessionId, input.caseId);
      if (input.caseId !== undefined && caseTrace === undefined) {
        return { edges, consumeNoticeIds };
      }
      if (caseTrace !== undefined) {
        traceId ??= caseTrace;
        const derived = this.deriveSessionCausality(input.originSessionId, input.excludeJobId ?? input.jobId);
        if (derived && derived.traceId === caseTrace) {
          const edge = this.edgeOf('decompose', 'explicit', { traceId: derived.traceId, fromJobId: derived.jobId,
            fromAttemptId: derived.attemptId, fromSessionId: input.originSessionId,
            identity: ['session', derived.attemptId] });
          if (edge) edges.push(edge);
        }
        return { ...(traceId ? { traceId } : {}), edges, consumeNoticeIds };
      }
      const derived = this.deriveSessionCausality(input.originSessionId, input.excludeJobId ?? input.jobId);
      if (derived) {
        traceId ??= derived.traceId;
        const edge = this.edgeOf('decompose', 'explicit', { traceId: derived.traceId, fromJobId: derived.jobId,
          fromAttemptId: derived.attemptId, fromSessionId: input.originSessionId,
          identity: ['session', derived.attemptId] });
        if (edge) edges.push(edge);
      }
    }
    return { ...(traceId ? { traceId } : {}), edges, consumeNoticeIds };
  }

  /** Record the planned edges and consume the return window — ONLY after a durable `ledger.prepare`. */
  private commitDispatchCausality(originSessionId: string, plan: { traceId?: string; edges: TopologyEdge[]; consumeNoticeIds: string[] },
    target: { jobId: string; attemptId: string }): void {
    try {
      for (const edge of plan.edges) {
        const bound = edge.toJobId === undefined && edge.toAttemptId === undefined
          ? { ...edge, toJobId: target.jobId, toAttemptId: target.attemptId } : edge;
        // The bound edge gets a fresh identity including the new task, so two children of one return
        // notice are two edges (a fan-out), not one de-duplicated hop.
        this.recordEdge(sanitizeTopologyEdge({ ...bound, edgeId: makeEdgeId(bound.edgeId, 'bound', target.jobId, target.attemptId) }));
      }
      if (plan.consumeNoticeIds.length) this.routingReturns.markConsumed(originSessionId, plan.consumeNoticeIds, this.now());
    } catch { /* telemetry must never fail a prepared dispatch. */ }
  }

  /** Read the cold archive through an mtime+size cache so misses never re-parse the whole multi-MB file. */
  private readArchive(): any | undefined {
    try {
      if (!existsSync(this.archiveFile)) { this.archiveCache = undefined; return undefined; }
      const stat = statSync(this.archiveFile);
      if (this.archiveCache && this.archiveCache.mtimeMs === stat.mtimeMs && this.archiveCache.size === stat.size) return this.archiveCache.data;
      const data = JSON.parse(readFileSync(this.archiveFile, 'utf8'));
      // A large archive must not pin a full parsed copy in memory: read it on demand and drop the cache.
      this.archiveCache = stat.size <= ARCHIVE_CACHE_MAX_BYTES ? { mtimeMs: stat.mtimeMs, size: stat.size, data } : undefined;
      return data;
    } catch { return undefined; }
  }
  /**
   * Load the tiny archived-request index. Prefer the dedicated small file (a few hundred KB); on an upgrade
   * where it does not exist yet, rebuild it exactly once from the big archive's `ledgerRequests` and persist it.
   * After this point the submit hot path never reads `gateway-archive.json` on a miss.
   */
  private loadArchivedRequestsIndex(): void {
    try {
      if (existsSync(this.archivedRequestsFile)) {
        const parsed = JSON.parse(readFileSync(this.archivedRequestsFile, 'utf8')) as { requests?: unknown };
        const requests = parsed?.requests;
        if (requests && typeof requests === 'object' && !Array.isArray(requests)) {
          this.archivedRequestsIndex = requests as Record<string, RequestRecord>;
          return;
        }
      }
    } catch { /* a corrupt/stale index falls back to a one-time rebuild from the archive below */ }
    try {
      if (!existsSync(this.archiveFile)) return;
      const requests = this.readArchive()?.ledgerRequests;
      if (requests && typeof requests === 'object' && !Array.isArray(requests)) {
        this.archivedRequestsIndex = requests as Record<string, RequestRecord>;
        try { this.writeArchivedRequestsIndex(this.archivedRequestsIndex); } catch { /* keep the in-memory index; retry on the next archive pass */ }
      }
    } catch { /* no index: replay simply misses archived keys until the next archive pass */ }
  }
  /** Atomically persist the archived-request index (independent of, and far smaller than, the big archive). */
  private writeArchivedRequestsIndex(index: Record<string, RequestRecord> = this.archivedRequestsIndex): void {
    atomicJson(this.archivedRequestsFile, { version: 1, requests: index, archivedAt: new Date(this.now()).toISOString() });
  }
  private standardState(value: string): ExecutionStatus {
    return ({ TASK_STATE_SUBMITTED: 'submitted', TASK_STATE_WORKING: 'working', TASK_STATE_INPUT_REQUIRED: 'input_required',
      TASK_STATE_AUTH_REQUIRED: 'auth_required', TASK_STATE_COMPLETED: 'completed', TASK_STATE_FAILED: 'failed',
      TASK_STATE_CANCELED: 'canceled', TASK_STATE_REJECTED: 'rejected' } as Record<string, ExecutionStatus>)[value] ?? 'unknown';
  }
  private legacySnapshot(job: Job) {
    try { return this.targetSnapshot(this.targets.resolve(`host:${job.remote}`, { cwd: job.cwd, prompt: 'Legacy task migration', ...(job.agentPreset ? { agentPreset: job.agentPreset } : {}) })); }
    catch { return { targetId: `host:${job.remote}`, provider: 'a2a', remote: job.remote, cwd: job.cwd, agentPreset: job.agentPreset, historicalConfigUnknown: true }; }
  }
  /** A continuation keeps the channel frozen on its current attempt. A new task is admitted from the registry. */
  private developmentFor(target: { targetId: string; kind: string; name: string; lifecycle?: 'trial' | 'formal' }, jobId?: string) {
    if (!jobId) return this.agents.admit(target);
    const summary = this.ledger.getJobSummary(jobId);
    const attempt = summary ? this.ledger.findAttemptReadonly(summary.currentAttemptId) : undefined;
    return readDevelopment(attempt?.targetSnapshot?.development);
  }
  /**
   * The lifecycle tier a job is already running under: an explicitly frozen `lifecycleMode` wins over
   * the development channel the target was admitted from. `execution_continue` reads it to refuse a
   * cross-tier reuse of the same `jobId`.
   */
  private attemptLifecycleMode(jobId: string): LifecycleMode | undefined {
    const summary = this.ledger.getJobSummary(jobId);
    const snapshot = summary ? this.ledger.findAttemptReadonly(summary.currentAttemptId)?.targetSnapshot as
      { lifecycleMode?: unknown; development?: unknown } | undefined : undefined;
    if (snapshot?.lifecycleMode === 'trial' || snapshot?.lifecycleMode === 'formal') return snapshot.lifecycleMode;
    const channel = readDevelopment(snapshot?.development)?.channel;
    return channel === 'trial' || channel === 'formal' ? channel : undefined;
  }
  /**
   * `formal` is a promise about somebody else's assets, so it is admitted only when the bytes prove it:
   * a `trial` channel is refused outright, a role that keeps an `asset-lifecycle.json` must prove every
   * formal snapshot on disk, and otherwise the target itself must already be published as formal.
   * Every refusal happens before `ledger.prepare`, so a refused mode never leaves an orphan attempt.
   */
  private async assertFormalLifecycleAdmissible(input: {
    resolved: ExecutionTargetSnapshot; development?: DevelopmentAdmission; declared: Record<string, unknown>;
  }): Promise<void> {
    if (input.development?.channel === 'trial') throw new Error('Formal lifecycleMode refused: target is in trial channel');
    // Verify the exact role that will actually execute on the host (same resolution as dispatch):
    // `routingRoleId` only selects routing.json and must never redirect formal verification onto
    // another role, and a non-`loadRole` binding.roleId is only a label, not an executed role.
    const boundRole = input.resolved.target.binding.loadRole ? input.resolved.target.binding.roleId : undefined;
    let explicitRole: string | undefined;
    if (input.resolved.target.kind === 'agent_host' && input.declared.roleId !== undefined) {
      if (typeof input.declared.roleId !== 'string' || !input.declared.roleId.trim()) {
        throw new Error('Formal lifecycleMode refused: input.roleId must be a non-empty string');
      }
      explicitRole = input.declared.roleId.trim();
    }
    const roleId = explicitRole ?? boundRole;
    if (roleId !== undefined && input.resolved.cwd) {
      assertSafeRoleId(roleId);
      const storeFile = path.join(roleAssetLifecycleDirectory(input.resolved.cwd, roleId), 'asset-lifecycle.json');
      if (existsSync(storeFile)) {
        const verified = await verifyRoleFormalLifecycle({ projectRoot: input.resolved.cwd, roleId });
        if (!verified.ok) {
          throw new Error(`Formal lifecycleMode refused: role ${roleId} has no verified formal lifecycle (${verified.reasons.join('; ')})`);
        }
        return;
      }
    }
    if (input.development?.channel === 'formal') return;
    throw new Error('Formal lifecycleMode requires a published formal target or a verified formal role snapshot');
  }
  private targetSnapshot(resolved: ExecutionTargetSnapshot) {
    return { targetId: resolved.target.targetId, targetKind: resolved.target.kind, targetName: resolved.target.name,
      configVersion: resolved.configVersion, connectionId: resolved.connection.connectionId,
      connectionVersion: resolved.connectionVersion, provider: resolved.target.binding.driver === 'ppt_delivery' ? 'resident_role' : 'a2a',
      ...(resolved.target.lifecycle ? { lifecycle: resolved.target.lifecycle } : {}),
      ...(resolved.target.domain ? { domain: resolved.target.domain } : {}),
      ...(resolved.target.tags?.length ? { tags: resolved.target.tags } : {}),
      roleId: resolved.target.binding.roleId, binding: resolved.target.binding, remote: resolved.remote, endpoint: resolved.endpoint, cwd: resolved.cwd,
      agentPreset: resolved.agentPreset, capabilities: resolved.target.capabilities };
  }
  /** Active, unexpired process requests waiting on the current round (empty once the round is terminal by default). */
  private activePendingProcessRequests(jobId: string, attemptId: string, executionStatus: string, now = Date.now(), respectTerminalStatus = true): ProcessRequest[] {
    if (respectTerminalStatus && ledgerTerminalStatuses.has(executionStatus as ExecutionStatus)) return [];
    return (this.state.processRequests ?? [])
      .filter(item => item.jobId === jobId && item.attemptId === attemptId)
      .map(item => projectProcessRequest(item, now))
      .filter(item => item.status === 'pending')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  /**
   * P0.5 — every attempt that really ran AS some session, indexed once. This is the same fact
   * `deriveSessionCausality` reads: the session a round was dispatched to (`backendRunRef.sessionId`,
   * then the companion-session map). Building it once keeps an ancestor walk or a subtree BFS O(jobs +
   * attempts) instead of O(jobs × attempts).
   */
  private sessionRunsBySession(state: LedgerState): Map<string, { jobId: string; attemptId: string; createdAt: string }[]> {
    const runs = new Map<string, { jobId: string; attemptId: string; createdAt: string }[]>();
    for (const attempt of Object.values(state.attempts)) {
      const job = state.jobs[attempt.jobId];
      if (!job) continue;
      const session = attempt.backendRunRef?.sessionId ?? job.sessions?.[attempt.sessionRole ?? 'executor']?.sessionId
        ?? job.sessions?.executor?.sessionId;
      if (!session) continue;
      const entry = { jobId: job.jobId, attemptId: attempt.attemptId,
        createdAt: String(attempt.createdAt ?? job.createdAt ?? job.updatedAt ?? '') };
      const bucket = runs.get(session);
      if (bucket) bucket.push(entry); else runs.set(session, [entry]);
    }
    return runs;
  }
  /**
   * P0.5 — the deterministic structural parent of one job, using exactly TWO edges:
   *
   *   1. a SAME-SOURCE `parentJobRef` (a ref naming another source is never followed, so a corrupt or
   *      hostile ref cannot leak another tenant's job into this subtree);
   *   2. the session-derived delegation hop: the most recent attempt that ran AS this job's
   *      `originSessionId` and started no later than this job. This is how a real multi-tenant chain
   *      looks — `parentJobRef` is deliberately restricted to one origin at prepare time, while a
   *      parent dispatches its child FROM the session it owns, so the child's origin session is the
   *      parent's executor session.
   *
   * A valid same-source `parentJobRef` wins; otherwise the session-derived parent is used.
   */
  private structuralParentOf(state: LedgerState, job: LedgerJob,
    runs: Map<string, { jobId: string; attemptId: string; createdAt: string }[]>): LedgerJob | undefined {
    const ref = job.parentJobRef;
    if (ref && ref.sourceId === state.sourceId) {
      const parent = state.jobs[ref.jobId];
      if (parent && parent.jobId !== job.jobId) return parent;
    }
    const boundary = String(job.createdAt ?? '');
    let best: { jobId: string; attemptId: string; createdAt: string } | undefined;
    for (const run of runs.get(job.originSessionId) ?? []) {
      if (run.jobId === job.jobId || run.createdAt > boundary) continue;
      if (!best || run.createdAt > best.createdAt || (run.createdAt === best.createdAt && run.attemptId > best.attemptId)) best = run;
    }
    return best ? state.jobs[best.jobId] : undefined;
  }
  /**
   * P0.5 — the ancestor chain of a job, nearest parent first. Follows both structural edges above.
   * Cycle-safe (`seen`) and depth-capped (`PROCESS_REQUEST_MAX_DELEGATION_HOPS`): a corrupt or
   * adversarial loop can never hang a request, and a missing parent ends the walk.
   */
  private ancestorJobsOf(jobId: string, prebuiltRuns?: Map<string, { jobId: string; attemptId: string; createdAt: string }[]>): LedgerJob[] {
    let state: LedgerState;
    try { state = this.ledger.readonlyState(); } catch { return []; }
    const first = state.jobs[jobId];
    if (!first) return [];
    const runs = prebuiltRuns ?? this.sessionRunsBySession(state);
    const chain: LedgerJob[] = [], seen = new Set<string>([jobId]);
    let current: LedgerJob | undefined = first;
    while (chain.length < PROCESS_REQUEST_MAX_DELEGATION_HOPS) {
      const parent: LedgerJob | undefined = current ? this.structuralParentOf(state, current, runs) : undefined;
      if (!parent || seen.has(parent.jobId)) break;
      seen.add(parent.jobId);
      chain.push(parent);
      current = parent;
    }
    return chain;
  }
  /**
   * P0.5 — every job hanging under `rootJobId` through EITHER structural edge: a same-source
   * `parentJobRef`, or a session-derived hop whose deterministic parent resolves to the current job.
   * One pass builds the child index, so a deep chain costs O(jobs + attempts) once, not O(depth·jobs).
   * Cycle-safe and depth-capped.
   */
  private descendantJobsOf(rootJobId: string): LedgerJob[] {
    let state: LedgerState;
    try { state = this.ledger.readonlyState(); } catch { return []; }
    const runs = this.sessionRunsBySession(state);
    const childrenOf = new Map<string, LedgerJob[]>();
    for (const job of Object.values(state.jobs)) {
      if (job.jobId === rootJobId) continue;
      const parent = this.structuralParentOf(state, job, runs);
      if (!parent) continue;
      const bucket = childrenOf.get(parent.jobId);
      if (bucket) bucket.push(job); else childrenOf.set(parent.jobId, [job]);
    }
    const found: LedgerJob[] = [], seen = new Set<string>([rootJobId]);
    let level = [rootJobId];
    for (let depth = 0; depth < PROCESS_REQUEST_MAX_DELEGATION_HOPS && level.length; depth++) {
      const next: string[] = [];
      for (const parentId of level) {
        for (const child of childrenOf.get(parentId) ?? []) {
          if (seen.has(child.jobId)) continue;
          seen.add(child.jobId);
          found.push(child);
          next.push(child.jobId);
        }
      }
      level = next;
    }
    return found;
  }
  /**
   * P0.5 — active pending requests on the task AND its whole delegation subtree, newest first. A leaf
   * `question` must reach the top-level parent, so it is never buried under a deep child session.
   */
  private subtreePendingProcessRequests(rootJobId: string, now = Date.now()): ProcessRequest[] {
    let jobs: LedgerState['jobs'];
    try { jobs = this.ledger.readonlyState().jobs; } catch { return []; }
    const scope = new Set<string>([rootJobId, ...this.descendantJobsOf(rootJobId).map(job => job.jobId)]);
    return (this.state.processRequests ?? [])
      .filter(item => scope.has(item.jobId))
      .map(item => projectProcessRequest(item, now))
      .filter(item => {
        if (item.status !== 'pending') return false;
        const owner = jobs[item.jobId];
        return Boolean(owner && owner.currentAttemptId === item.attemptId && !ledgerTerminalStatuses.has(owner.executionStatus));
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  /**
   * P0.5 — the task's own process requests plus those of every descendant job, newest first, one row per
   * `requestId`. Each row keeps its ORIGINAL `requestId` and names `sourceJobId`, so an external consumer
   * can POST `/workbench/tasks/:sourceJobId/process-requests/:requestId/answers` without guessing.
   */
  private processRequestsInSubtree(jobId: string): (ProcessRequest & { canAnswer: boolean; sourceJobId: string })[] {
    const rows = new Map<string, ProcessRequest & { canAnswer: boolean }>();
    // The workbench projection already answers for this job and its DIRECT children with the exact
    // `canAnswer` rule the page uses; deeper descendants are added below with the same rule.
    for (const request of this.workbenchTask(jobId).processRequests) rows.set(request.requestId, request);
    let jobs: LedgerState['jobs'];
    try { jobs = this.ledger.readonlyState().jobs; } catch { jobs = {}; }
    const descendants = new Set(this.descendantJobsOf(jobId).map(job => job.jobId));
    for (const request of this.state.processRequests ?? []) {
      if (rows.has(request.requestId) || !descendants.has(request.jobId)) continue;
      const owner = jobs[request.jobId];
      const projected = projectProcessRequest(request);
      rows.set(request.requestId, { ...projected,
        canAnswer: projected.status === 'pending' && Boolean(owner) && owner!.currentAttemptId === request.attemptId
          && !ledgerTerminalStatuses.has(owner!.executionStatus) });
    }
    return [...rows.values()]
      .map(request => ({ ...request, sourceJobId: request.jobId }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || (a.requestId < b.requestId ? -1 : a.requestId > b.requestId ? 1 : 0));
  }
  /**
   * The frozen atomic-task contract of one attempt, re-validated on every read: a dirty stored row must
   * never break a view or a notice. Only a job dispatched with `input.atomicTaskId` has one.
   */
  private atomicTaskFreezeOf(attemptId: string | undefined): AtomicTaskFreeze | undefined {
    if (!attemptId) return undefined;
    let input: unknown;
    try { input = this.ledger.getAttempt(attemptId).input; } catch { return undefined; }
    if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
    const parsed = atomicTaskFreezeSchema.safeParse((input as { atomicTask?: unknown }).atomicTask);
    return parsed.success ? parsed.data : undefined;
  }
  /** The default job directory of a wrapper job (`<cwd>/.1agents/jobs/<ledgerJobId>`). */
  private atomicJobDirectoryOf(job: { cwd?: string; ledgerJobId?: string }): string | undefined {
    return job.cwd && job.ledgerJobId ? resolveDefaultJobDirectory(job.cwd, job.ledgerJobId) : undefined;
  }
  /**
   * Resolve what this round may publish: the parsed receipt (if any) and the next steps derived from the
   * PRE-DISPATCH frozen spec, gated on `completed && receipt.ok`. `undefined` for a non-atomic job, so
   * every existing caller keeps its exact shape.
   */
  /**
   * Resolve what this round may publish.
   *
   * For a task whose gate froze as `runnableAtSubmit: true`, ONLY the gateway's own measured
   * `job.gatewayAtomicTaskReceipt` (stored in gateway state the worker cannot write) is authoritative —
   * a worker can never influence it through result metadata, the job-directory receipt file or its final
   * text, and an unmeasured round is fail-closed (`passed: false`, no disclosure). Every other atomic
   * task keeps the legacy three-channel `collectAtomicTaskReceipt` path.
   */
  private atomicTaskOutcomeOf(job: Job | undefined, executionStatus: string, task: Task | undefined): AtomicTaskOutcome | undefined {
    const frozen = this.atomicTaskFreezeOf(job?.attemptId);
    if (!frozen) return undefined;
    if (frozen.scriptGate?.runnableAtSubmit === true) {
      const receipt = job?.gatewayAtomicTaskReceipt;
      if (!receipt) {
        return { suggestedNextSteps: [], gate: { required: true, passed: false, reason: 'script gate not measured yet' } };
      }
      return resolveAtomicTaskOutcome(frozen, executionStatus, receipt);
    }
    const resultMetadata = task ? (task.metadata?.['1agents'] as { result?: unknown } | undefined)?.result : undefined;
    const jobDirectory = job ? this.atomicJobDirectoryOf(job) : undefined;
    const receipt = collectAtomicTaskReceipt({ metadata: resultMetadata, ...(jobDirectory ? { jobDirectory } : {}),
      resultText: task ? resultText(task) : '', atomicTaskId: frozen.spec.id });
    return resolveAtomicTaskOutcome(frozen, executionStatus, receipt);
  }
  /** In-flight gate measurements, keyed by attemptId, so one round measures the gate exactly once. */
  private readonly atomicGateInFlight = new Map<string, Promise<AtomicTaskReceipt>>();
  /**
   * Measure a runnable script gate ONCE per attempt and persist the authoritative receipt on the
   * gateway-owned wrapper job (`job.gatewayAtomicTaskReceipt`, in gateway state the worker cannot
   * write). Concurrent callers share one promise; a task with no runnable gate, a non-completed round or
   * an already-measured receipt is a no-op, so a restart never re-runs the script.
   */
  private async ensureAtomicTaskScriptGate(job: Job, task: Task): Promise<void> {
    if (!job.attemptId || job.gatewayAtomicTaskReceipt) return;
    if ((wire(task).status?.state ?? 'TASK_STATE_UNSPECIFIED') !== 'TASK_STATE_COMPLETED') return;
    const frozen = this.atomicTaskFreezeOf(job.attemptId);
    if (frozen?.scriptGate?.runnableAtSubmit !== true) return;
    const key = job.attemptId;
    const inFlight = this.atomicGateInFlight.get(key);
    if (inFlight) { await inFlight.catch(() => undefined); return; }
    const promise = this.measureAtomicTaskScriptGate(job, frozen);
    this.atomicGateInFlight.set(key, promise);
    try { await promise; } finally { this.atomicGateInFlight.delete(key); }
  }
  private async measureAtomicTaskScriptGate(job: Job, frozen: AtomicTaskFreeze): Promise<AtomicTaskReceipt> {
    let attemptInput: unknown, artifacts: unknown;
    try {
      const attempt = this.ledger.getAttempt(job.attemptId!);
      attemptInput = attempt.input;
      artifacts = attempt.result?.resultArtifacts;
    } catch { attemptInput = undefined; artifacts = undefined; }
    const jobDirectory = this.atomicJobDirectoryOf(job);
    let receipt: AtomicTaskReceipt;
    try {
      receipt = await runAtomicTaskScriptGate({
        frozenSpec: frozen,
        cwd: job.cwd ?? '',
        ...(jobDirectory !== undefined ? { jobDirectory } : {}),
        ...(attemptInput !== undefined ? { inputs: attemptInput } : {}),
        ...(artifacts !== undefined ? { artifacts } : {}),
        executionStatus: 'completed',
      });
    } catch (error) {
      receipt = { schemaVersion: 1 as const, atomicTaskId: frozen.spec.id, ok: false,
        checks: [{ id: 'gate', ok: false, detail: error instanceof Error ? error.message : 'gate runner failed' }] };
    }
    // The gateway-owned field is the ONLY authority for a runnable gate; persisting it also makes a
    // restart idempotent (the gate is never measured twice).
    job.gatewayAtomicTaskReceipt = receipt;
    this.save();
    if (job.attemptId) this.noteTaskHealth(job.attemptId, frozen.spec.id, job.cwd ?? '', receipt.ok, job.ledgerJobId);
    if (job.attemptId) this.publishTaskUpdateForAttempt(job.attemptId);
    // Best-effort informational copy for operators. It is NEVER read back for an authoritative decision.
    if (jobDirectory) {
      try {
        mkdirSync(jobDirectory, { recursive: true, mode: 0o700 });
        writeFileSync(path.join(jobDirectory, ATOMIC_TASK_RECEIPT_FILE), JSON.stringify(receipt, null, 2), { mode: 0o600 });
      } catch { /* best effort */ }
    }
    return receipt;
  }
  private findJobByClientRequestId(originSessionId: string, clientRequestId: string): { jobId: string; attemptId: string; operation: string; executionStatus?: string; submissionStatus?: string; awaitingOptions?: true } | undefined {
    for (const operation of ['submit', 'continue'] as const) {
      const hit = this.ledger.findJobAttemptByClientRequestId(originSessionId, clientRequestId, operation);
      if (hit) return { ...hit, operation };
    }
    const state = this.ledger.readonlyState();
    for (const attempt of Object.values(state.attempts)) {
      if (attempt.clientRequestId !== clientRequestId) continue;
      const job = state.jobs[attempt.jobId];
      if (job?.originSessionId !== originSessionId) continue;
      return { jobId: attempt.jobId, attemptId: attempt.attemptId, operation: attempt.operation, executionStatus: job.executionStatus, submissionStatus: attempt.submissionStatus };
    }
    return undefined;
  }

  private awaitingOptionsViewExtras(
    jobId: string,
    raw: Job | undefined,
    attempt: { attemptId?: string; executionStatus: string; submissionStatus?: string; backendRunRef?: LedgerAttempt['backendRunRef'] },
    jobExecutionStatus?: string,
  ) {
    const unknownAwaiting = attempt.submissionStatus === 'submission_unknown'
      && canConvergeAwaitingOptionsSubmissionUnknown({ submissionStatus: 'submission_unknown', backendRunRef: attempt.backendRunRef })
      && (jobExecutionStatus === 'input_required' || jobExecutionStatus === 'unknown' || attempt.executionStatus === 'unknown');
    const optionPending = Boolean(raw?.awaitingOptions) && (
      attempt.executionStatus === 'input_required'
      || attempt.executionStatus === 'submitted'
      || attempt.executionStatus === 'working'
    );
    if (!optionPending && !unknownAwaiting) return {};
    const resultMeta = raw?.task
      ? Task.fromJSON(raw.task).metadata?.['1agents']?.result as A2AResultMetadata | undefined
      : undefined;
    return {
      // Never surface an option-confirmation pause as `working`.
      ...(attempt.executionStatus === 'working' ? { executionStatus: 'input_required' as const } : {}),
      awaitingOptions: true as const,
      displayState: 'awaiting_options_confirmation' as const,
      ...(resultMeta?.optionCatalog ? { optionSelection: formatOptionSelectionView(resultMeta.optionCatalog, jobId) } : {}),
      nextStep: {
        action: 'continue' as const,
        jobId,
        ...(attempt.attemptId ? { attemptId: attempt.attemptId } : {}),
        required: 'selectedOptions' as const,
        hint: '任务停在选参确认：请 task(action="continue", jobId, selectedOptions=...) 正式启动；可省略 selectedOptions 表示确认当前默认配置。',
      },
    };
  }

  /**
   * Give a fast `returnImmediately: true` option probe a short bounded chance to surface its live catalog.
   * Never wait for a slow host: after `AWAITING_OPTIONS_PROBE_WINDOW_MS` the caller gets a truthful
   * `awaitingOptions:true` + `displayState:"awaiting_options_confirmation"` + continue nextStep hint.
   */
  private async awaitOptionCatalogBriefly(job: Job, jobId: string): Promise<void> {
    const deadline = this.now() + 1500;
    for (;;) {
      const view = this.ledgerView(job.originSessionId, jobId) as Record<string, unknown>;
      if (view.awaitingOptions === true && view.optionSelection) return;
      if (this.now() >= deadline) return;
      await this.refresh(job).catch(() => {});
      const settled = this.ledgerView(job.originSessionId, jobId) as Record<string, unknown>;
      if (settled.awaitingOptions === true && settled.optionSelection) return;
      if (this.now() >= deadline) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }

  private ledgerView(originSessionId: string, jobId: string, options?: { delegationMirror?: boolean }) {
    const view = this.ledger.get(originSessionId, jobId);
    const attempt = view.attempts.find(item => item.attemptId === view.currentAttemptId)!;
    const raw = this.state.jobs.find(item => item.attemptId === attempt.attemptId);
    const delivery = this.state.pptDeliveries?.runs[attempt.attemptId] as PptDeliveryRun | undefined;
    const report = this.state.reportReviews?.[attempt.attemptId];
    // P0.5: the top-level parent sees a pending question/permission from ANY depth of its delegation
    // subtree, not only its own round. A single-level task reads exactly what it did before.
    const pendingRequests = this.subtreePendingProcessRequests(view.jobId);
    const latestPending = pendingRequests[0];
    // SHOULD-1: `canAnswer` is about the OWNER of the pending request, not the task the reader asked
    // about. Read the owner's current attempt and terminal state exactly like `processRequestsInSubtree`,
    // so a deep child row is answerable here iff it is answerable on its own route.
    let ownerJob: LedgerJob | undefined;
    try { ownerJob = latestPending ? this.ledger.readonlyState().jobs[latestPending.jobId] : undefined; } catch { ownerJob = undefined; }
    // Only a job dispatched with `input.atomicTaskId` publishes these two keys; every other view is byte
    // for byte what it was before this feature existed.
    const atomicOutcome = this.atomicTaskOutcomeOf(raw, attempt.executionStatus,
      raw ? Task.fromJSON(raw.task) : undefined);
    const canAnswerLatest = Boolean(
      latestPending
      && latestPending.status === 'pending'
      && ownerJob
      && ownerJob.currentAttemptId === latestPending.attemptId
      && !ledgerTerminalStatuses.has(ownerJob.executionStatus),
    );
    return { ...view, ...(delivery ? { deliveryProgress: deliveryProgress(delivery) } : {}),
      ...(this.isolationViewForJob(jobId) ? { isolation: this.isolationViewForJob(jobId) } : {}),
      ...(this.state.artifactSpaceRefusals?.[jobId] ? { artifactSpaceRefusal: this.state.artifactSpaceRefusals[jobId] } : {}),
      ...(report ? { reportProgress: { stage: report.stage, phase: report.phase, reportPath: report.reportPath, fileCheck: report.fileCheck, humanReview: report.humanReviews.at(-1) } } : {}),
      ...(this.state.executionCancellations?.[attempt.attemptId] ? { cancellation: structuredClone(this.state.executionCancellations[attempt.attemptId]) } : {}), attemptId: attempt.attemptId, submissionStatus: attempt.submissionStatus,
      backendRunRef: attempt.backendRunRef, phase: attempt.phase, stale: attempt.stale,
      ...(attempt.routing ? { routing: structuredClone(attempt.routing) } : {}),
      resultSummary: view.result?.resultSummary, artifactLinks: view.result?.artifactLinks ?? [],
      ...(view.result?.resultBrief ? { resultBrief: view.result.resultBrief, resultBriefMeta: view.result.resultBriefMeta } : {}),
      resultDigest: view.result?.resultDigest, resultRevision: view.result?.resultRevision ?? view.resultRevision,
      pendingProcessRequestCount: pendingRequests.length,
      // `sourceJobId` names the task that really waits, so a top-level reader can answer on the child's
      // own route (`/workbench/tasks/:sourceJobId/process-requests/:requestId/answers`).
      ...(latestPending ? { pendingApprovalId: latestPending.requestId,
        pendingProcessRequest: { ...structuredClone(latestPending), canAnswer: canAnswerLatest, sourceJobId: latestPending.jobId } } : {}),
      ...(atomicOutcome?.atomicTaskReceipt ? { atomicTaskReceipt: atomicOutcome.atomicTaskReceipt } : {}),
      // The authoritative gate verdict travels with the view so a coordinator can see "required but not
      // passed" without re-deriving it from a worker-authored receipt.
      ...(atomicOutcome ? { atomicTaskGate: atomicOutcome.gate } : {}),
      ...(atomicOutcome ? { suggestedNextSteps: atomicOutcome.suggestedNextSteps } : {}),
      ...(options?.delegationMirror ? { delegationMirror: this.delegationMirrorOf(view, attempt, raw?.taskId, latestPending?.requestId) } : {}),
      ...(raw ? { remote: raw.remote, taskId: raw.taskId, contextId: raw.contextId,
        sessionId: Task.fromJSON(raw.task).metadata?.['1agents']?.sessionId,
        resultMetadata: Task.fromJSON(raw.task).metadata?.['1agents']?.result } : {}),
      ...this.awaitingOptionsViewExtras(jobId, raw, attempt, view.executionStatus) };
  }
  /** Complete Case Runtime DAG projection, enriched with live ledger/approval facts. */
  private caseGraphView(record: CaseRecord) {
    const graph = caseGraphFor(record);
    const jobs = new Map(Object.values(this.ledger.readonlyState().jobs)
      .filter(job => job.originSessionId === record.originSessionId && job.caseId === record.caseId)
      .map(job => [job.jobId, job]));
    const nodes = graph.nodeOrder.map(nodeId => {
      const node = graph.nodes[nodeId]!;
      const job = node.jobId ? this.ledger.get(record.originSessionId, node.jobId) : undefined;
      const attempt = job?.attempts.find(item => item.attemptId === job.currentAttemptId);
      const pendingApprovalId = job && attempt
        ? this.activePendingProcessRequests(job.jobId, attempt.attemptId, attempt.executionStatus)[0]?.requestId : undefined;
      return { ...node, executionStatus: job?.executionStatus ?? 'not_started',
        reviewStatus: job?.businessAcceptance?.reviewStatus ?? 'pending', pendingApprovalId: pendingApprovalId ?? null,
        ...(job ? { job } : {}) };
    }).map(({ job: _job, ...node }) => node);
    const events = this.ledger.readonlyState().events;
    let lastEventSeq = 0;
    for (const event of events) {
      const data = event.data && typeof event.data === 'object' ? event.data as { caseId?: unknown; originSessionId?: unknown } : undefined;
      const sameOriginCaseEvent = data?.originSessionId === record.originSessionId
        && (data.caseId === record.caseId || event.jobId === 'case:' + record.caseId);
      if ((jobs.has(event.jobId) || sameOriginCaseEvent) && event.sequence > lastEventSeq) lastEventSeq = event.sequence;
    }
    return {
      caseId: record.caseId, goal: record.goal, title: record.title, graphVersion: graph.graphVersion,
      lastEventSeq,
      activeNodeIds: graph.nodeOrder.filter(nodeId => ['pending', 'running', 'awaiting_route'].includes(graph.nodes[nodeId]!.status)),
      pendingRouteProposalCount: graph.proposals.filter(proposal => proposal.status === 'pending').length,
      externalRef: record.externalRef, mandateEnvelope: record.mandateEnvelope, maxCycles: graph.maxCycles,
      cycleCounts: graph.cycleCounts, sessionSlots: graph.sessionSlots, edges: graph.edges, proposals: graph.proposals, nodes,
    };
  }
  /** Resolve and validate the whole dispatch request BEFORE appending a node or preparing a job. */
  private validateCaseDispatch(originSessionId: string, record: CaseRecord, graph: CaseGraphState, node: CaseDagNode, input?: Record<string, unknown>): string {
    if (!node.targetId || input === undefined) throw new CaseDagError('invalid', 'dispatch requires targetId and input');
    if (node.action === 'continue') {
      const jobId = node.jobId ?? (node.sessionSlot ? graph.sessionSlots[node.sessionSlot]?.jobId : undefined);
      if (!jobId) throw new CaseDagError('invalid', 'continue dispatch requires a job bound to the node or session slot');
      const job = this.ledger.get(originSessionId, jobId);
      if (job.caseId !== record.caseId) throw new CaseDagError('invalid', 'Continue job does not belong to this case');
      if (node.targetId && node.targetId !== job.targetId) throw new CaseDagError('invalid', 'Continue target must match the bound job');
      this.targets.resolve(job.targetId, input);
      return jobId;
    }
    if (!record.mandateEnvelope?.allowedTargets || !record.mandateEnvelope.allowedTargets.includes(node.targetId)) {
      // Mandate scope is an authority boundary even for a manually approved dispatch.
      throw new CaseDagError('forbidden', 'Dispatch target is outside the case mandateEnvelope');
    }
    this.targets.resolve(node.targetId, input);
    return '';
  }
  private async dispatchCaseNode(originSessionId: string, caseId: string, node: CaseDagNode,
    input: Record<string, unknown>, clientRequestId?: string, initiatedBy?: z.output<typeof actorSchema>) {
    const submitted = node.action === 'continue'
      ? await this.invoke('execution_continue', { originSessionId, jobId: node.jobId, input, clientRequestId, initiatedBy })
      : await this.submitExecution({ originSessionId, caseId, targetId: node.targetId!, title: node.title ?? node.brief,
        input, clientRequestId, initiatedBy });
    const view = submitted as { jobId?: string; sessionId?: string; error?: unknown; executionStatus?: string };
    const terminalFailure = view.executionStatus && ['rejected', 'failed', 'canceled', 'unknown'].includes(view.executionStatus)
      ? view.executionStatus : undefined;
    const error = view.error !== undefined
      ? typeof view.error === 'string' ? view.error : view.error && typeof view.error === 'object'
        && typeof (view.error as { message?: unknown }).message === 'string' ? (view.error as { message: string }).message
        : JSON.stringify(view.error)
      : terminalFailure;
    return { ...(view.jobId ? { jobId: view.jobId } : {}), ...(view.sessionId ? { sessionId: view.sessionId } : {}),
      ...(error !== undefined ? { error } : {}) };
  }
  /** Bind only an accepted dispatch. Rejections, failures and exceptions leave a blocked diagnostic node. */
  private async dispatchAndBindCaseNode(originSessionId: string, caseId: string, node: CaseDagNode,
    input: Record<string, unknown>, clientRequestId?: string, initiatedBy?: z.output<typeof actorSchema>): Promise<{ record: CaseRecord; error?: string }> {
    let dispatched: Awaited<ReturnType<RemoteAgentGateway['dispatchCaseNode']>>;
    try { dispatched = await this.dispatchCaseNode(originSessionId, caseId, node, input, clientRequestId, initiatedBy); }
    catch (error) {
      return this.blockCaseNodeAfterDispatch(originSessionId, caseId, node.nodeId, node.sessionSlot,
        error instanceof Error ? error.message : 'Case dispatch failed');
    }
    if (dispatched.error !== undefined || !dispatched.jobId) {
      return this.blockCaseNodeAfterDispatch(originSessionId, caseId, node.nodeId, node.sessionSlot,
        dispatched.error ?? 'Case dispatch returned no jobId', dispatched.jobId);
    }
    const updated = this.ledger.updateCase(originSessionId, caseId, next => {
      const current = next.graph!.nodes[node.nodeId]!;
      current.jobId = dispatched.jobId; current.status = 'running'; current.updatedAt = new Date().toISOString();
      next.graph!.sessionSlots[node.sessionSlot] = { ...next.graph!.sessionSlots[node.sessionSlot], jobId: dispatched.jobId,
        ...(dispatched.sessionId ? { sessionId: dispatched.sessionId } : {}), updatedAt: current.updatedAt };
    }, { eventType: 'case.node_dispatched', data: { nodeId: node.nodeId, jobId: dispatched.jobId } });
    return { record: updated };
  }
  private blockCaseNodeAfterDispatch(originSessionId: string, caseId: string, nodeId: string, sessionSlot: string, error: string, failedJobId?: string) {
    const updated = this.ledger.updateCase(originSessionId, caseId, next => {
      const node = next.graph!.nodes[nodeId]!;
      node.status = 'blocked'; node.gateSummary = error; node.updatedAt = new Date().toISOString();
      // A failed job id is diagnostic-only in the ledger; never bind it to the node or reusable slot.
      // Dispatch never established a remote execution binding: keep the node/slot free of a jobId so a
      // retry cannot inherit a failed execution or pollute the reusable session slot.
      if (failedJobId && node.jobId === failedJobId) delete node.jobId;
      const binding = next.graph!.sessionSlots[sessionSlot];
      if (!binding?.jobId || binding.jobId === failedJobId) delete next.graph!.sessionSlots[sessionSlot];
    }, { eventType: 'case.node_dispatch_blocked', data: { nodeId, error } });
    return { record: updated, error };
  }
  /**
   * Reconcile Case DAG nodes bound to a job once that job reaches a terminal state. Passed nodes are
   * immutable once frozen; only currently `running` nodes transition to `passed` or `blocked`.
   */
  private reconcileCaseNodeForJob(originSessionId: string, jobId: string): void {
    const state = this.ledger.readonlyState();
    const hotJob = Object.hasOwn(state.jobs, jobId) ? state.jobs[jobId] : undefined;
    let executionStatus: ExecutionStatus, caseId: string, steps: LedgerJob['steps'];
    let hasPendingProcessRequest = false, reviewStatus: BusinessAcceptance['reviewStatus'] | undefined;
    if (hotJob) {
      // O(1) hot-state fast path: no ledger.get(), attempt/children scan or structuredClone on the
      // reconcile() tick. Non-terminal jobs are the common case and must not allocate a Job view.
      if (hotJob.originSessionId !== originSessionId || !hotJob.caseId) return;
      if (!ledgerTerminalStatuses.has(hotJob.executionStatus)) return;
      executionStatus = hotJob.executionStatus;
      caseId = hotJob.caseId;
      steps = hotJob.steps;
      if (executionStatus === 'completed') {
        if (steps?.length && steps.some(step => step.status !== 'passed')) return;
        const attempt = Object.hasOwn(state.attempts, hotJob.currentAttemptId) ? state.attempts[hotJob.currentAttemptId] : undefined;
        // A durable pending request still gates DAG convergence even if the attempt row has since folded.
        if (attempt && this.activePendingProcessRequests(jobId, attempt.attemptId, attempt.executionStatus, Date.now(), false).length > 0) return;
        // Match ledger.get()'s current-round acceptance projection without cloning the history.
        const history = Object.hasOwn(state.acceptances, jobId) ? state.acceptances[jobId]! : [];
        let acceptance: BusinessAcceptance | undefined;
        if (attempt?.executionStatus === 'completed' && attempt.result?.resultAvailable) {
          for (let index = history.length - 1; index >= 0; index -= 1) {
            const item = history[index]!;
            if (item.attemptId === attempt.attemptId && item.resultRevision === attempt.result.resultRevision
              && item.resultDigest === attempt.result.resultDigest) { acceptance = item; break; }
          }
        }
        // Async Todo v1 (§5.1 item 6): a vertical queue Case node converges to `passed` ONLY after the
        // aggregate delivery exists AND the unique whole-contract acceptance for THAT exact
        // attempt/revision/digest was written as `accepted`. The just-completed zero-review window, a
        // returned contract, and a `person` queue awaiting human final acceptance all stay `running`.
        if (hotJob.asyncTodoQueueId) {
          const binding = hotJob.queueDelivery;
          if (!binding || binding.businessAcceptanceRecorded !== true) return;
          if (!acceptance || acceptance.reviewStatus !== 'accepted'
            || acceptance.attemptId !== binding.attemptId || acceptance.resultRevision !== binding.resultRevision
            || acceptance.resultDigest !== binding.resultDigest) return;
        }
        if (acceptance?.reviewStatus === 'changes_requested') return;
        reviewStatus = acceptance?.reviewStatus;
      }
    } else {
      // Historical terminal jobs may live only in the cold SQLite partition/JSON archive. Keep the
      // original safe fallback so their bound Case nodes can still converge after restart/archive.
      let view: ReturnType<JobLedger['get']>;
      try { view = this.ledger.get(originSessionId, jobId); } catch { return; }
      if (!view.caseId) return;
      executionStatus = view.executionStatus;
      caseId = view.caseId;
      steps = view.steps;
      const attempt = view.attempts.find(item => item.attemptId === view.currentAttemptId);
      hasPendingProcessRequest = Boolean(attempt && this.activePendingProcessRequests(jobId, attempt.attemptId, attempt.executionStatus, Date.now(), false).length > 0);
      reviewStatus = view.businessAcceptance?.reviewStatus;
      // The cold/archived path applies the SAME queue convergence guard as the hot fast path — and only
      // for a COMPLETED queue. A cold `failed` / `canceled` / `rejected` queue job must still fall
      // through to the `blocked` convergence below instead of being parked in `running` forever (M1).
      if (executionStatus === 'completed' && view.asyncTodoQueueId) {
        const binding = view.queueDelivery;
        if (!binding || binding.businessAcceptanceRecorded !== true) return;
        if (reviewStatus !== 'accepted' || view.businessAcceptance?.attemptId !== binding.attemptId
          || view.businessAcceptance?.resultRevision !== binding.resultRevision
          || view.businessAcceptance?.resultDigest !== binding.resultDigest) return;
      }
    }
    if (executionStatus === 'completed' && (hasPendingProcessRequest || reviewStatus === 'changes_requested')) return;
    let record: CaseRecord;
    try { record = requireCase(this.ledger, originSessionId, caseId); } catch { return; }
    if (!record.graph) return;
    const runningNodeIds = record.graph.nodeOrder.filter(nodeId => {
      const node = record.graph!.nodes[nodeId];
      return node?.jobId === jobId && node.status === 'running';
    });
    if (!runningNodeIds.length) return;
    let targetStatus: 'passed' | 'blocked' | undefined;
    if (executionStatus === 'completed') {
      if (steps?.length && steps.some(step => step.status !== 'passed')) return;
      targetStatus = 'passed';
    } else if (executionStatus === 'failed' || executionStatus === 'canceled' || executionStatus === 'rejected') {
      targetStatus = 'blocked';
    } else return;
    const now = new Date().toISOString();
    this.ledger.updateCase(originSessionId, caseId, next => {
      for (const nodeId of runningNodeIds) {
        const node = next.graph?.nodes[nodeId];
        if (!node || node.status !== 'running' || node.jobId !== jobId) continue;
        // Unlike blockCaseNodeAfterDispatch(), this is a post-dispatch execution failure/cancel/rejection:
        // the job really entered the ledger. Keep its jobId on the node for audit, Workbench links and
        // deliberate manual re-dispatch; only a never-bound dispatch failure clears the node/slot jobId.
        node.status = targetStatus;
        if (targetStatus === 'blocked' && !node.gateSummary) node.gateSummary = executionStatus;
        node.updatedAt = now;
      }
    }, {
      eventType: targetStatus === 'passed' ? 'case.node_passed' : 'case.node_blocked',
      data: { nodeIds: runningNodeIds, jobId, executionStatus },
    });
  }
  /** One Case node's reconciliation failure must never abort the owner update or the rest of a tick. */
  private safeReconcileCaseNodeForJob(originSessionId: string, jobId: string): void {
    try { this.reconcileCaseNodeForJob(originSessionId, jobId); }
    catch (error) { console.error(`[a2a-gateway] case node reconcile failed for job ${jobId}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  /** Catch up any running Case DAG node whose bound job has already reached a terminal ledger state. */
  private reconcileCaseNodesForTerminalJobs(): void {
    if (!this.storage.healthy) return;
    const state = this.ledger.readonlyState();
    const cases = Object.values(state.cases ?? {});
    for (const record of cases) {
      if (!record.graph) continue;
      const seenJobs = new Set<string>();
      for (const nodeId of record.graph.nodeOrder) {
        const node = record.graph.nodes[nodeId];
        if (node?.status === 'running' && node.jobId && !seenJobs.has(node.jobId)) {
          seenJobs.add(node.jobId);
          const hotJob = Object.hasOwn(state.jobs, node.jobId) ? state.jobs[node.jobId] : undefined;
          if (hotJob && !ledgerTerminalStatuses.has(hotJob.executionStatus)) continue;
          this.safeReconcileCaseNodeForJob(record.originSessionId, node.jobId);
        }
      }
    }
  }
  /**
   * The read-only L0 `DelegationMirror` of one job. Purely derived: it reads the ledger, the job's ticket
   * and its pending process request, and never writes an execution fact back.
   */
  private delegationMirrorOf(view: ReturnType<JobLedger['get']>, attempt: ReturnType<JobLedger['get']>['attempts'][number], a2aTaskId: string | undefined, activePendingApprovalId?: string) {
    let ticket: Ticket | undefined;
    try { ticket = this.ledger.ticket(view.originSessionId, view.jobId); }
    catch (error) { if (!(error instanceof TicketError)) throw error; }
    const snapshot = attempt.targetSnapshot as { lifecycleMode?: unknown; development?: { channel?: unknown } } | undefined;
    const development = snapshot?.development;
    // An explicitly admitted `input.lifecycleMode` is the caller's own record; the development channel is
    // only the fallback for a target that was admitted from the agent registry.
    const lifecycleMode = snapshot?.lifecycleMode === 'trial' || snapshot?.lifecycleMode === 'formal' ? snapshot.lifecycleMode
      : development?.channel === 'trial' || development?.channel === 'formal' ? development.channel : undefined;
    const pendingApprovalId = activePendingApprovalId ?? this.activePendingProcessRequests(view.jobId, attempt.attemptId, attempt.executionStatus)[0]?.requestId;
    return projectDelegationMirror({
      job: view,
      attempt,
      ...(view.businessAcceptance ? { acceptance: view.businessAcceptance } : {}),
      ...(ticket ? { ticket } : {}),
      ...(pendingApprovalId ? { pendingApprovalId } : {}),
      ...(lifecycleMode ? { lifecycleMode } : {}),
      // The remote's own A2A task id travels as `a2a_task_id`; it is never the local Task id.
      ...(a2aTaskId ? { a2aTaskId } : {}),
      updatedAt: view.updatedAt,
    });
  }
  /**
   * Freeze the bytes a handoff talks about. The files are copied into the gateway's snapshot store and addressed
   * by their digest, so a later round of the source job cannot change what an accepted handoff points at.
   */
  private async freezeHandoff(handoff: Handoff): Promise<HandoffSnapshot[]> {
    if (handoff.snapshots) return handoff.snapshots;
    const attempt = this.ledger.getAttempt(handoff.fromAttemptId);
    const files: { digest: string; name: string; mediaType?: string; bytes: Buffer }[] = [];
    for (const raw of attempt.result?.resultArtifacts ?? []) {
      const artifact = raw as { path?: string; sha256?: string; size?: number; mediaType?: string };
      if (!artifact.sha256 || !artifact.path) continue;
      const bytes = await this.artifactBytes(handoff.fromJobId, artifact);
      files.push({ digest: artifact.sha256, name: path.basename(artifact.path),
        ...(artifact.mediaType ? { mediaType: artifact.mediaType } : {}), bytes });
    }
    const snapshots = await this.snapshots.freeze({ caseId: handoff.caseId, handoffId: handoff.handoffId, files });
    const origin = this.ledger.originOf(handoff.fromJobId);
    if (origin) this.ledger.commitHandoff(origin, { ...handoff, snapshots, updatedAt: new Date().toISOString() }, 'handoff.snapshots_frozen');
    return snapshots;
  }
  /** The verified bytes of one artifact: the local copy when it still matches, otherwise the host's own copy. */
  private async artifactBytes(jobId: string, artifact: { path?: string; sha256?: string; size?: number }): Promise<Buffer> {
    if (!artifact.path || !artifact.sha256) throw new Error('This artifact has no verified receipt');
    const local = await readFile(artifact.path).catch(() => undefined);
    if (local && createHash('sha256').update(local).digest('hex') === artifact.sha256) return local;
    return (await this.workbenchArtifact(jobId, artifact.sha256)).content;
  }
  /** Explicit host targets are checked immediately. An origin target may be bound later and is resolved at fan-out. */
  private assertSubscriberTarget(target: NotificationSubscription['target']): void {
    if (target.originSessionId) return;
    this.sessions.resolveTarget(target);
  }
  /**
   * Read-only check for a whole notifySessions batch. `pendingJob` / `pendingCase` means that id is about to be
   * created by this call, so it is not required to exist yet. Every other job or case must already belong to the origin.
   * Nothing here writes the ledger or the subscription list.
   */
  private validateSubscriptions(originSessionId: string, inputs: NotifySubscriptionInput[] | undefined, defaults: { scope: 'job' | 'case'; jobId?: string; caseId?: string; pendingJob?: boolean; pendingCase?: boolean }): void {
    if (!inputs?.length) return;
    for (const input of inputs) {
      const scope = input.scope ?? defaults.scope;
      const jobId = input.jobId ?? (scope === 'job' ? defaults.jobId : undefined);
      const caseId = input.caseId ?? defaults.caseId;
      const jobPending = scope === 'job' && !jobId && defaults.pendingJob === true;
      const casePending = scope === 'case' && defaults.pendingCase === true && (!caseId || caseId === defaults.caseId);
      if (scope === 'job' && !jobId && !jobPending) throw new Error('Job subscription requires jobId');
      if (scope === 'case' && !caseId && !casePending) throw new Error('Case subscription requires caseId');
      const draft = materializeSubscription(originSessionId, input, {
        scope, jobId: jobId ?? (jobPending ? 'pending-job' : undefined), caseId: caseId ?? (casePending ? 'pending-case' : undefined),
      });
      this.assertSubscriberTarget(draft.target);
      if (scope === 'job' && jobId) this.ledger.get(originSessionId, jobId);
      if (scope === 'case' && caseId && !casePending) requireCase(this.ledger, originSessionId, caseId);
    }
  }
  /** Materialize the whole batch first. A later invalid item cannot leave the earlier ones stored. */
  private attachSubscriptions(originSessionId: string, inputs: NotifySubscriptionInput[] | undefined, defaults: { scope: 'job' | 'case'; jobId?: string; caseId?: string }): void {
    if (!inputs?.length) return;
    const existing = this.state.subscriptions ?? [];
    const created: NotificationSubscription[] = [];
    for (const input of inputs) {
      const next = materializeSubscription(originSessionId, input, defaults);
      this.assertSubscriberTarget(next.target);
      if (next.scope === 'job' && next.jobId) this.ledger.get(originSessionId, next.jobId);
      if (next.scope === 'case' && next.caseId) requireCase(this.ledger, originSessionId, next.caseId);
      if (existing.some(item => item.subscriptionId === next.subscriptionId) || created.some(item => item.subscriptionId === next.subscriptionId)) continue;
      created.push(next);
    }
    if (!created.length) return;
    const previous = this.state.subscriptions;
    this.state.subscriptions = [...existing, ...created];
    // Force the write now: a coalesced save() never throws, so the rollback below was dead code. A failed
    // flush rolls memory back to `previous` and rethrows to the caller. We never touch `dirty` here — an
    // already-pending write (of unrelated dirty state) must stay pending.
    try { this.save(); this.flush(); } catch (error) { this.state.subscriptions = previous; throw error; }
  }
  private noteHandoffTaken(originSessionId: string, handoffId: string, childJobId: string): void {
    const taken = this.ledger.markHandoffTaken(originSessionId, handoffId, childJobId);
    this.fanoutSubscribers({
      originSessionId, jobId: taken.fromJobId, caseId: taken.caseId, purpose: taken.purpose, targetId: taken.toTargetId,
      event: 'handoff', eventKey: `handoff:taken:${taken.handoffId}`, status: 'taken', summary: taken.reason,
      handoff: { handoffId: taken.handoffId, status: 'taken', purpose: taken.purpose, toTargetId: taken.toTargetId, childJobId },
    });
  }
  /** Merge job and case subscriptions, skip the owner session, and isolate each target queue. */
  private fanoutTicketSubmissionUpdate(originSessionId: string, jobId: string, submission: ExecutionTicketSubmission,
    createdNewVersion: boolean, forced?: boolean): void {
    let view: ReturnType<JobLedger['get']>;
    try { view = this.ledger.get(originSessionId, jobId); }
    catch { return; }
    this.fanoutSubscribers({
      originSessionId, jobId, caseId: view.caseId, purpose: view.purpose, targetId: view.targetId, title: view.title,
      event: 'progress', eventKey: submissionFanoutEventKey(jobId, submission.revision),
      status: `ticket_submission:r${submission.revision}`,
      summary: `任务单提交 revision ${submission.revision}（round ${submission.round}）`,
      submissionUpdate: submissionUpdatePayload({ submission, createdNewVersion, forced }),
    });
  }
  /**
   * Gateway wrapper around execution `ticket_*`: strips gateway-only `questions`, forwards the P1-6 optional
   * submit fields to execution (single-A is the sole submission authority), and announces newly created
   * revisions through the existing subscription channel under the `submission_update` semantic label.
   */
  private invokeGatewayTicketMethod(method: string, params: unknown): Ticket & { submissionEcho?: ReturnType<typeof submissionEcho> } {
    const { executionParams, gateway } = splitGatewayTicketParams(params);
    if (method === 'ticket_submit') {
      const jobId = typeof executionParams.jobId === 'string' ? executionParams.jobId : '';
      if (!jobId) throw new Error('ticket_submit requires jobId');
      // The CLI names only the job; execution resolves that to the job's current attempt. The gateway's
      // submission wrapper needs the same resolution so its precheck/fan-out lookup addresses that attempt.
      const current = executionParams.via === 'cli' ? this.ledger.currentAttempt(jobId) : undefined;
      const attemptId = current?.attemptId ?? (typeof executionParams.attemptId === 'string' ? executionParams.attemptId : '');
      const sessionId = current ? current.sessionId : (typeof executionParams.sessionId === 'string' ? executionParams.sessionId : undefined);
      const origin = this.ledger.executorOrigin(jobId, attemptId, sessionId ?? '');
      const view = this.ledger.get(origin, jobId);
      const before = this.ledger.ticket(origin, jobId);
      assertTicketSubmitGatewayAllowed(view.executionStatus, before);
      // No gateway-owned digest/replay decision: execution single-A owns idempotency and revision creation.
      const ticketAfter = invokeTicket(this.ledger, method, executionParams, { rejectPersonRpc: true });
      const after = latestExecutionSubmission(ticketAfter);
      const beforeRevision = latestExecutionSubmission(before)?.revision ?? 0;
      const createdNewVersion = Boolean(after && after.revision > beforeRevision);
      if (after && createdNewVersion) {
        const forced = gateway.forceResubmit === true;
        this.fanoutTicketSubmissionUpdate(origin, jobId, after, true, forced);
        return { ...ticketAfter, submissionEcho: submissionEcho(after, true) };
      }
      return { ...ticketAfter, ...(after ? { submissionEcho: submissionEcho(after, false) } : {}) };
    }
    return invokeTicket(this.ledger, method, executionParams, { rejectPersonRpc: true });
  }
  private fanoutSubscribers(input: {
    originSessionId: string; jobId?: string; caseId?: string; purpose?: string; targetId?: string;
    event: SubscriberNotice['event']; eventKey: string; status: string; title?: string; summary?: string;
    artifacts?: SubscriberNotice['artifacts']; handoff?: SubscriberNotice['handoff']; processRequest?: SubscriberNotice['processRequest'];
    submissionUpdate?: SubscriberNotice['submissionUpdate'];
    error?: SubscriberNotice['error'];
    /** P0.5: names the task that opened the request when this copy is an ancestor bubble-up. */
    sourceJobId?: string;
  }, seen: Set<string> = new Set()): void {
    if (!this.sessions.healthy) return;
    const matches = (this.state.subscriptions ?? []).filter(sub => {
      // P0.5: the resolution event belongs to the same subscription family as the request it closes, so a
      // consumer that asked for `process_request` also receives `process_request_resolved` (and can clear
      // its card). The stored event vocabulary itself is unchanged.
      const subscribes = (sub.events as readonly string[]).includes(input.event)
        || (input.event === 'process_request_resolved' && sub.events.includes('process_request'));
      if (sub.originSessionId !== input.originSessionId || !subscribes) return false;
      const jobMatch = Boolean(input.jobId && sub.scope === 'job' && sub.jobId === input.jobId);
      const caseMatch = Boolean(input.caseId && sub.scope === 'case' && sub.caseId === input.caseId);
      if (!jobMatch && !caseMatch) return false;
      if (sub.filter?.purpose && sub.filter.purpose !== input.purpose) return false;
      if (sub.filter?.targetId && sub.filter.targetId !== input.targetId) return false;
      return true;
    });
    if (!matches.length) return;
    let owner: { host: string; sessionId: string } | undefined;
    try {
      const status = this.sessions.getBindingStatus(input.originSessionId);
      if (status.binding) owner = { host: status.binding.host,
        sessionId: this.sessions.normalizeSessionId(status.binding.host, status.binding.sessionId) };
    } catch { return; }
    for (const sub of matches) {
      try {
        const resolved = this.sessions.resolveTarget(sub.target);
        const key = `${resolved.host}\0${resolved.sessionId}`;
        // The owner session is skipped unless the subscription explicitly asked to include it.
        // Decide the skip BEFORE de-duplicating: an owner-target default subscription must not
        // mark the key as seen and swallow another `includeOwner: true` subscription to the same target.
        const isOwner = Boolean(owner && owner.host === resolved.host && owner.sessionId === resolved.sessionId);
        if (isOwner && !sub.includeOwner) continue;
        if (seen.has(key)) continue;
        seen.add(key);
        const notice: SubscriberNotice = {
          role: sub.role, event: input.event, originSessionId: input.originSessionId, status: input.status,
          ...(input.caseId ? { caseId: input.caseId } : {}), ...(input.jobId ? { jobId: input.jobId } : {}),
          ...(input.title ? { title: input.title } : {}), ...(input.summary ? { summary: input.summary } : {}),
          ...(input.artifacts?.length ? { artifacts: input.artifacts } : {}),
          ...(input.handoff ? { handoff: input.handoff } : {}),
          ...(input.processRequest ? { processRequest: input.processRequest } : {}),
          ...(input.sourceJobId ? { sourceJobId: input.sourceJobId } : {}),
          ...(input.submissionUpdate ? { submissionUpdate: input.submissionUpdate } : {}),
          ...(input.error ? { error: input.error } : {}),
        };
        this.sessions.enqueueTarget({
          targetKey: subscriberTargetKey(resolved.host, resolved.sessionId),
          host: resolved.host, sessionId: resolved.sessionId,
          messageId: subscriberMessageId(input.eventKey, resolved.host, resolved.sessionId),
          mode: sub.mode, notice: { form: 'notice', summary: formatSubscriberNoticeSummary(notice) },
          text: formatSubscriberNotice(notice),
        });
      } catch { /* One subscriber must not block the owner or any other subscriber. */ }
    }
    void this.sessions.reconcile().catch(() => {});
  }
  private notifyTaskSubscribers(job: Job, task: Task, stateOverride?: string, observedError?: SafeErrorSummary): void {
    if (!job.ledgerJobId) return;
    // A multi-step job folds its own status; a single step's task completion must never fan out a terminal
    // "completed" to subscribers while later steps are still locked/running (design §4.4 invariant 3).
    if (this.stepJobIncomplete(job)) return;
    let view: { caseId?: string; purpose?: string; targetId: string; title?: string };
    try { view = this.ledger.get(job.originSessionId, job.ledgerJobId); }
    catch { return; }
    const state = stateOverride ?? taskState(job);
    const status = this.standardState(state);
    const attemptId = job.attemptId ?? job.taskId;
    const rawFailure = failureOf(task);
    const failure = rawFailure ?? observedError;
    const summary = !rawFailure && observedError
      ? readableErrorDigest(observedError)
      : resultText(task).slice(0, 500);
    const base = {
      originSessionId: job.originSessionId, jobId: job.ledgerJobId, caseId: view.caseId, purpose: view.purpose, targetId: view.targetId,
      title: job.title ?? view.title, summary,
      artifacts: artifactLinks(task).map(link => ({ name: link.name, url: link.url })),
    };
    if (state === 'TASK_STATE_SUBMITTED') this.fanoutSubscribers({ ...base, event: 'progress', eventKey: `progress:submitted:${attemptId}`, status: 'submitted' });
    if (state === 'TASK_STATE_WORKING') this.fanoutSubscribers({ ...base, event: 'progress', eventKey: `progress:working:${attemptId}`, status: 'working' });
    // A failed task tells the subscribers why, not only that it ended.
    if (actionable.has(state)) this.fanoutSubscribers({ ...base, event: 'terminal', eventKey: `terminal:${attemptId}:${status}`, status,
      ...(failure ? { error: noticeErrorSummary(failure) } : {}) });
  }
  /** Resolve skill sources only inside the task cwd or the host-configured project root, including realpath checks. */
  private async skillPackSourceRoots(cwd: string, sourceDirs?: string[]): Promise<string[]> {
    const cwdReal = await realpath(path.resolve(cwd));
    const allowed = [cwdReal];
    const allowedLexical = [path.resolve(cwd)];
    const configuredRoot = this.config.workbench?.projectRoot;
    if (configuredRoot) {
      allowedLexical.push(path.resolve(configuredRoot));
      const projectReal = await realpath(path.resolve(configuredRoot)).catch(() => undefined);
      if (projectReal && !allowed.includes(projectReal)) allowed.push(projectReal);
    }
    const roots: string[] = [];
    for (const sourceDir of sourceDirs ?? [cwdReal]) {
      const lexical = path.isAbsolute(sourceDir) ? path.resolve(sourceDir) : path.resolve(cwdReal, sourceDir);
      if (!allowedLexical.some(root => isPathInside(root, lexical)) && !allowed.some(root => isPathInside(root, lexical))) {
        throw new Error(`Skill source directory escapes the allowed project roots: ${sourceDir}`);
      }
      let real: string;
      try { real = await realpath(lexical); }
      catch { throw new Error(`Skill source directory does not exist: ${sourceDir}`); }
      if (!allowed.some(root => isPathInside(root, real))) throw new Error(`Skill source directory escapes through a symlink: ${sourceDir}`);
      const info = await lstat(real);
      if (!info.isDirectory()) throw new Error(`Skill source root is not a directory: ${sourceDir}`);
      if (!roots.includes(real)) roots.push(real);
    }
    return roots;
  }

  // ===============================================================================================
  // Async Todo private RPC implementations (PR-C, §4.1/§6.1).
  //
  // These are NOT Layer B tools and are NOT public gateway methods: no key is added to
  // REMOTE_AGENT_METHODS and nothing here is serialized into the manifest. `originSessionId` is a
  // required argument of every call (the loopback `/invoke` carries no caller identity), and a todo of
  // another origin answers 404 — never a silent cross-origin read.
  // ===============================================================================================

  /**
   * Reject an RPC that tries to claim provenance only a person may have (§6.1 permission column).
   * `person` and `via` both fail closed with `TicketError('forbidden')` → HTTP 403, exactly like
   * `execution_review` and `step_decide`. The workbench page (or its authenticated relay) is the only
   * channel that may write those claims.
   */
  private assertAsyncTodoCoachClaim(actor: { kind?: string; via?: string } | undefined, method: string): void {
    if (actor?.kind === 'person') {
      throw new TicketError(`${method} cannot claim decidedBy.kind="person" over RPC; only the workbench page or its trusted relay records a person decision`, 'forbidden');
    }
    if (actor?.via !== undefined) {
      throw new TicketError(`${method} cannot claim decidedBy.via over RPC; only the workbench page or its trusted relay records via="page"|"relay"`, 'forbidden');
    }
  }

  /** The board revision a caller must CAS against next; 0 when the origin never wrote a board. */
  private asyncTodoBoardRevision(originSessionId: string): number {
    return this.ledger.getAsyncTodoBoard(originSessionId)?.boardRevision ?? 0;
  }

  /**
   * Project ONE todo together with its bound Jobs' NATIVE facts and acceptance history (§6.1).
   *
   * The plan never restates execution state: `executionStatus`, the steps and the acceptance records are
   * read live from the ledger, so a client cannot mistake `TodoItem.lifecycle` for a Job status.
   */
  private asyncTodoProjection(originSessionId: string, todo: TodoItemView,
    derivedRelations?: TodoDerivedRelationRow,
    prs?: readonly TodoPrSummary[]): Record<string, unknown> {
    const jobs = todo.jobs.map(link => {
      let view: LedgerJobView | undefined;
      try { view = this.ledger.get(originSessionId, link.jobId); } catch { view = undefined; }
      if (!view) return { ...link };
      const history = (view.acceptanceHistory ?? []).slice(-20).map(record => ({
        attemptId: record.attemptId, resultRevision: record.resultRevision, resultDigest: record.resultDigest,
        reviewStatus: record.reviewStatus, recordedAt: record.recordedAt,
        ...(record.decidedBy ? { decidedBy: record.decidedBy } : {}), ...(record.note ? { note: record.note } : {}),
      }));
      const raw = this.state.jobs.find(item => item.ledgerJobId === link.jobId && item.attemptId === view.currentAttemptId);
      const currentAttempt = view.attempts.find(item => item.attemptId === view.currentAttemptId);
      const optionExtras = currentAttempt ? this.awaitingOptionsViewExtras(link.jobId, raw, currentAttempt, view.executionStatus) : {};
      return {
        ...link,
        executionStatus: view.executionStatus,
        ...(view.currentStepId !== undefined ? { currentStepId: view.currentStepId } : {}),
        steps: (view.steps ?? []).map(step => ({ stepId: step.stepId, title: step.title, status: step.status,
          ...(step.asyncTodoId ? { asyncTodoId: step.asyncTodoId } : {}) })),
        acceptanceHistory: history,
        ...(history.length ? { latestAcceptance: history[history.length - 1] } : {}),
        ...optionExtras,
      };
    });
    // S1: the derived relation projection is APPENDED to the existing `{...todo, jobs}` shape. It adds
    // fields only — it never rewrites one — and it is dropped entirely when the derivation has no row
    // for this todo, so the old projection stays byte-compatible for every existing consumer.
    // Phase 1B: read-only `prs` summary array is attached only when matching PRs exist.
    return {
      ...todo,
      jobs,
      ...(derivedRelations ? { derivedRelations } : {}),
      ...(prs && prs.length > 0 ? { prs } : {}),
    };
  }

  /**
   * Detect whether an invocation session belongs to a dispatched A2A Worker (or read-only CR worker).
   * Persisted `this.ledger` (hot + cold/archived) is authoritative so archived/hidden worker sessions
   * never downgrade to `interactive` and CR `sandboxMode` never depends on remote `task.metadata`.
   */
  private workerPmInfoOf(originSessionId: string): WorkerPmInfo | undefined {
    const candidates = new Set<string>([originSessionId]);
    const canonical = this.resolveOriginSessionId(originSessionId);
    candidates.add(canonical);
    const aliases = this.state.sessionAliases;
    if (aliases) {
      for (const aliasKey of Object.keys(aliases)) {
        const resolved = this.resolveOriginSessionId(aliasKey);
        if (resolved === canonical || resolved === originSessionId) {
          candidates.add(aliasKey);
        }
      }
    }

    const worktreeMappings = Object.values(this.state.worktreeIsolations ?? {});
    const resolveDispatchedCwd = (rawCwd: string | undefined, isolationToken?: string): string | undefined => {
      if (isolationToken && this.state.worktreeIsolations?.[isolationToken]?.originalCwd) {
        return this.state.worktreeIsolations[isolationToken]!.originalCwd;
      }
      if (!rawCwd || !rawCwd.trim()) return undefined;
      return resolveWorktreeOriginalCwdFromMappings(rawCwd, worktreeMappings) ?? rawCwd;
    };

    const stateJob = this.state.jobs.find(item => item.sessionId && candidates.has(item.sessionId));
    const matches = this.ledger.findAttemptsByBackendSession([...candidates]);

    let selected: { job: LedgerJob; attempt: LedgerAttempt } | undefined;
    if (matches.length > 0) {
      matches.sort((a, b) => {
        const aActive = !ledgerTerminalStatuses.has(a.attempt.executionStatus);
        const bActive = !ledgerTerminalStatuses.has(b.attempt.executionStatus);
        if (aActive !== bActive) return aActive ? -1 : 1;
        const aUpdated = a.attempt.updatedAt ?? '';
        const bUpdated = b.attempt.updatedAt ?? '';
        if (aUpdated !== bUpdated) return bUpdated.localeCompare(aUpdated);
        const aCreated = a.attempt.createdAt ?? '';
        const bCreated = b.attempt.createdAt ?? '';
        if (aCreated !== bCreated) return bCreated.localeCompare(aCreated);
        return b.attempt.attemptId.localeCompare(a.attempt.attemptId);
      });
      selected = matches[0];
    } else if (stateJob?.ledgerJobId) {
      const ledgerJob = this.ledger.findJobReadonly(stateJob.ledgerJobId);
      const ledgerAttempt = stateJob.attemptId
        ? this.ledger.findAttemptReadonly(stateJob.attemptId)
        : (ledgerJob ? this.ledger.findAttemptReadonly(ledgerJob.currentAttemptId) : undefined);
      if (ledgerJob && ledgerAttempt) {
        selected = { job: ledgerJob, attempt: ledgerAttempt };
      }
    }

    if (selected) {
      const { job, attempt } = selected;
      const attemptInput = attempt.input && typeof attempt.input === 'object' && !Array.isArray(attempt.input)
        ? attempt.input as Record<string, unknown>
        : undefined;
      const snapshot = attempt.targetSnapshot && typeof attempt.targetSnapshot === 'object'
        ? attempt.targetSnapshot as Record<string, unknown>
        : undefined;
      const snapshotBinding = snapshot?.binding && typeof snapshot.binding === 'object'
        ? snapshot.binding as Record<string, unknown>
        : undefined;
      const isolationToken = typeof attemptInput?.isolationToken === 'string'
        ? attemptInput.isolationToken
        : undefined;
      const rawCwd = typeof snapshot?.cwd === 'string' && snapshot.cwd.trim()
        ? snapshot.cwd
        : typeof snapshotBinding?.cwd === 'string' && snapshotBinding.cwd.trim()
          ? snapshotBinding.cwd
          : typeof attemptInput?.cwd === 'string' && attemptInput.cwd.trim()
            ? attemptInput.cwd
            : typeof job.stepRuntime?.cwd === 'string' && job.stepRuntime.cwd.trim()
              ? job.stepRuntime.cwd
              : (stateJob && stateJob.ledgerJobId === job.jobId ? stateJob.cwd : undefined);
      const dispatchedCwd = resolveDispatchedCwd(rawCwd, isolationToken);
      const matchingStateMeta = stateJob && stateJob.ledgerJobId === job.jobId && (!stateJob.attemptId || stateJob.attemptId === attempt.attemptId)
        ? (stateJob.task as { metadata?: Record<string, unknown> } | undefined)?.metadata
        : undefined;
      const matchingOneAgentsMeta = matchingStateMeta && typeof matchingStateMeta === 'object'
        && matchingStateMeta['1agents'] && typeof matchingStateMeta['1agents'] === 'object'
        ? matchingStateMeta['1agents'] as Record<string, unknown>
        : undefined;
      const sandboxMode = attemptInput?.sandboxMode === 'read-only'
        || attempt.routing?.selected?.readOnly === true
        || matchingOneAgentsMeta?.sandboxMode === 'read-only'
        ? 'read-only'
        : undefined;

      const currentStep = attempt.stepId
        ? job.steps?.find(step => step.stepId === attempt.stepId)
        : undefined;
      const todoIdSet = new Set<string>();
      if (attempt.asyncTodoId) todoIdSet.add(attempt.asyncTodoId);
      if (job.asyncTodoId) todoIdSet.add(job.asyncTodoId);
      if (currentStep?.asyncTodoId) todoIdSet.add(currentStep.asyncTodoId);
      for (const step of job.steps ?? []) {
        if (step.asyncTodoId) todoIdSet.add(step.asyncTodoId);
      }
      const boundTodoIds = [...todoIdSet];
      const currentTodoId = attempt.asyncTodoId
        ?? job.asyncTodoId
        ?? currentStep?.asyncTodoId
        ?? (boundTodoIds.length === 1 ? boundTodoIds[0] : undefined);

      return {
        jobId: job.jobId,
        attemptId: attempt.attemptId,
        originSessionId: job.originSessionId,
        boundTodoIds,
        ...(currentTodoId ? { currentTodoId } : {}),
        ...(dispatchedCwd ? { dispatchedCwd } : {}),
        ...(sandboxMode ? { sandboxMode } : {}),
      };
    }

    if (!stateJob) return undefined;
    const taskMeta = (stateJob.task as { metadata?: Record<string, unknown> } | undefined)?.metadata;
    const oneAgentsMeta = taskMeta && typeof taskMeta === 'object' && taskMeta['1agents'] && typeof taskMeta['1agents'] === 'object'
      ? taskMeta['1agents'] as Record<string, unknown>
      : undefined;
    const sandboxMode = oneAgentsMeta?.sandboxMode === 'read-only' ? 'read-only' : undefined;
    const dispatchedCwd = resolveDispatchedCwd(stateJob.cwd);
    return {
      ...(stateJob.ledgerJobId ? { jobId: stateJob.ledgerJobId } : {}),
      ...(stateJob.attemptId ? { attemptId: stateJob.attemptId } : {}),
      ...(stateJob.originSessionId ? { originSessionId: stateJob.originSessionId } : {}),
      ...(dispatchedCwd ? { dispatchedCwd } : {}),
      ...(sandboxMode ? { sandboxMode } : {}),
    };
  }

  /** Normalize local `#N` `issueId` refs in `async_todo_upsert` items to global `iss_*` ids (fail-closed). */
  private async normalizeAsyncTodoIssueIds(
    originSessionId: string,
    items: readonly unknown[],
    explicitCwd?: string,
  ): Promise<unknown[]> {
    const sessionCwd = explicitCwd ?? this.sessions.capabilitiesOf(originSessionId)?.homeCwd;
    const out: unknown[] = [];
    for (const raw of items) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        out.push(raw);
        continue;
      }
      const record = raw as Record<string, unknown>;
      if (record.delete === true || typeof record.issueId !== 'string') {
        out.push(raw);
        continue;
      }
      const trimmed = record.issueId.trim();
      if (!trimmed || trimmed.startsWith('iss_')) {
        out.push(raw);
        continue;
      }
      try {
        const normalizedId = await this.pm.normalizeIssueRef(trimmed, sessionCwd);
        out.push({ ...record, issueId: normalizedId });
      } catch (error) {
        if (isPmError(error)) {
          throw new AsyncTodoError('invalid', `Failed to resolve issueId "${trimmed}" (${error.code}): ${error.message}`);
        }
        throw error;
      }
    }
    return out;
  }

  /** `async_todo_list`: one page of the origin's todo summaries plus the board revision and total. */
  private async asyncTodoList(input: z.output<typeof asyncTodoListSchema>): Promise<Record<string, unknown>> {
    const filter = {
      ...(input.lifecycle !== undefined ? { lifecycle: input.lifecycle } : {}),
      ...(input.caseId !== undefined ? { caseId: input.caseId } : {}),
    };
    const page = this.ledger.listAsyncTodos(input.originSessionId, { ...filter, limit: input.limit, offset: input.offset });
    // S1: ONE derivation for this request, computed from the CURRENT ledger bytes and then reused by
    // every row of the page. The scope is the caller's own origin, so a list can never read another
    // origin's board.
    const state = this.ledger.readonlyState();
    const board = state.asyncTodos?.[input.originSessionId];
    const scopedIds = board
      ? Object.values(board.items)
        .filter(todo => (input.lifecycle === undefined || todo.lifecycle === input.lifecycle)
          && (input.caseId === undefined || todo.caseId === input.caseId))
        .map(todo => todo.todoId)
      : [];
    const wanted = input.todoIds !== undefined ? new Set(input.todoIds) : undefined;
    const scopedTodoIds = wanted ? scopedIds.filter(todoId => wanted.has(todoId)) : scopedIds;
    const derived = deriveTodoRelationProjection(state, {
      originSessionId: input.originSessionId,
      ...(input.caseId !== undefined ? { caseId: input.caseId } : {}),
      ...(input.rootTodoId !== undefined ? { rootTodoId: input.rootTodoId } : {}),
      ...(input.maxDepth !== undefined ? { maxDepth: input.maxDepth } : {}),
      todoIds: scopedTodoIds,
      limit: input.limit,
      offset: input.offset,
    });
    // A root expansion OR an explicit todoIds filter is resolved BY the derivation, so the page is
    // then exactly the derived slice — otherwise `total` (derived) and `items` (unfiltered) disagree.
    const expanded = input.rootTodoId !== undefined || input.maxDepth !== undefined || input.todoIds !== undefined;
    const includePrs = input.includePrs !== false;
    const ownTodos = expanded
      ? derived.scope.items
        .map(row => page.find(todo => derivedRowKey(todo) === derivedRowKey(row))
          ?? this.ledger.getAsyncTodo(input.originSessionId, row.todoId))
        .filter((todo): todo is TodoItemView => todo !== undefined)
      : page;
    if (!input.includePredecessors) {
      const predecessorOrigins = includePrs ? this.predecessorOriginsOf(input.originSessionId) : [];
      const prMap = includePrs
        ? await this.pm.loadTodoPrSummaries(
          ownTodos.map(todo => ({
            originSessionId: input.originSessionId,
            ...(predecessorOrigins.length > 0 ? { predecessorOriginSessionIds: predecessorOrigins } : {}),
            todoId: todo.todoId,
          })),
          { viewerScopeByOrigin: origin => this.sessions.capabilitiesOf(origin)?.homeCwd, limitPerTodo: 3 },
        )
        : undefined;
      const ownItems = ownTodos.map(todo => this.asyncTodoProjection(
        input.originSessionId,
        todo,
        derived.rows.get(derivedRowKey(todo)),
        prMap?.get(todoPrProjectionKey(input.originSessionId, todo.todoId)),
      ));
      return {
        boardRevision: this.asyncTodoBoardRevision(input.originSessionId),
        total: expanded ? derived.scope.pagination.total : scopedTodoIds.length,
        offset: input.offset,
        limit: input.limit,
        items: ownItems,
        derivedRelationsScope: derived.scope,
      };
    }
    const seenIds = new Set(scopedTodoIds);
    const merged: Array<{ origin: string; todo: TodoItemView }> = [];
    for (const todo of this.ledger.listAsyncTodos(input.originSessionId, filter)) {
      if (wanted && !wanted.has(todo.todoId)) continue;
      merged.push({ origin: input.originSessionId, todo });
    }
    for (const pred of this.predecessorOriginsOf(input.originSessionId)) {
      for (const todo of this.ledger.listAsyncTodos(pred, filter)) {
        if (seenIds.has(todo.todoId)) continue;
        if (wanted && !wanted.has(todo.todoId)) continue;
        seenIds.add(todo.todoId);
        merged.push({ origin: pred, todo });
      }
    }
    const slice = merged.slice(input.offset, input.offset + input.limit);
    const predecessorCache = new Map<string, string[]>();
    const predecessorsFor = (origin: string): string[] => {
      let cached = predecessorCache.get(origin);
      if (!cached) {
        cached = this.predecessorOriginsOf(origin);
        predecessorCache.set(origin, cached);
      }
      return cached;
    };
    const prMap = includePrs
      ? await this.pm.loadTodoPrSummaries(
        slice.map(entry => {
          const preds = predecessorsFor(entry.origin);
          return {
            originSessionId: entry.origin,
            ...(preds.length > 0 ? { predecessorOriginSessionIds: preds } : {}),
            todoId: entry.todo.todoId,
          };
        }),
        { viewerScopeByOrigin: origin => this.sessions.capabilitiesOf(origin)?.homeCwd, limitPerTodo: 3 },
      )
      : undefined;
    const items = slice.map(entry => {
      const prs = prMap?.get(todoPrProjectionKey(entry.origin, entry.todo.todoId));
      if (entry.origin === input.originSessionId) {
        return this.asyncTodoProjection(entry.origin, entry.todo, derived.rows.get(derivedRowKey(entry.todo)), prs);
      }
      const predDerived = deriveTodoRelationProjection(state, {
        originSessionId: entry.origin,
        ...((input.caseId ?? entry.todo.caseId) !== undefined ? { caseId: input.caseId ?? entry.todo.caseId } : {}),
        todoIds: [entry.todo.todoId],
        limit: 1,
        offset: 0,
      });
      return {
        ...this.asyncTodoProjection(entry.origin, entry.todo, predDerived.rows.get(derivedRowKey(entry.todo)), prs),
        inheritedFromOriginSessionId: entry.origin,
      };
    });
    return {
      boardRevision: this.asyncTodoBoardRevision(input.originSessionId),
      total: merged.length,
      offset: input.offset,
      limit: input.limit,
      items,
      derivedRelationsScope: derived.scope,
    };
  }

  /** `async_todo_get`: one todo (native Job/Step state and acceptance history included) or 404. */
  private asyncTodoGet(originSessionId: string, todoId: string,
    options: { caseId?: string; rootTodoId?: string; maxDepth?: number } = {}): Record<string, unknown> {
    let ownerOrigin = originSessionId;
    let todo = this.ledger.getAsyncTodo(originSessionId, todoId);
    if (!todo) {
      for (const pred of this.predecessorOriginsOf(originSessionId)) {
        const hit = this.ledger.getAsyncTodo(pred, todoId);
        if (hit) { ownerOrigin = pred; todo = hit; break; }
      }
    }
    if (!todo) throw new AsyncTodoError('not_found', `No async todo ${todoId} in origin scope`);
    // S1: the scope is the todo's OWN origin — a detail can never widen the allow-list.
    const derived = deriveTodoRelationProjection(this.ledger.readonlyState(), {
      originSessionId: ownerOrigin,
      ...((options.caseId ?? todo.caseId) !== undefined ? { caseId: options.caseId ?? todo.caseId } : {}),
      ...(options.rootTodoId !== undefined ? { rootTodoId: options.rootTodoId } : {}),
      ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
      todoIds: [todoId],
      limit: 1,
      offset: 0,
    });
    return {
      boardRevision: this.asyncTodoBoardRevision(originSessionId),
      item: this.asyncTodoProjection(ownerOrigin, todo, derived.rows.get(derivedRowKey(todo))),
      derivedRelationsScope: derived.scope,
      ...(ownerOrigin !== originSessionId ? { inheritedFromOriginSessionId: ownerOrigin } : {}),
    };
  }

  /**
   * The latest `boardRevision` of one origin, for a 409 answer (public: read by the HTTP layer).
   */
  latestAsyncTodoBoardRevision(originSessionId: string): number | undefined {
    try { return this.ledger.getAsyncTodoBoard(originSessionId)?.boardRevision; } catch { return undefined; }
  }

  /**
   * The wakeup frame of one Job's OWNER notice, or `undefined` when nothing is bound / the policy says no
   * (§4.2, §4.3). Only the owner notice ever calls this: `fanoutSubscribers()` builds its own payload and
   * never receives the snapshot, so a subscriber copy can never leak the owner's plan (A27).
   *
   * Two policy gates, in this order:
   *   - `notifyOnTerminal === false` on ANY bound todo suppresses the snapshot (the terminal notice itself
   *     still ships — the snapshot is an addition, never a replacement);
   *   - `scope === 'on_failure_only'` attaches it ONLY for `failed` / `canceled` / `unknown`, exactly the
   *     §4.2 set. A `rejected` job is a refusal, not a failure, and must not borrow this wake.
   * `on_wave_all` attaches on every bound terminal here; the wave SETTLEMENT wake is the Watchdog's job
   * (PR-D) and this method never fakes one.
   */
  private asyncTodoSnapshotForJob(originSessionId: string, jobId: string | undefined, terminalStatus: string): TodoSnapshot | undefined {
    if (!jobId) return undefined;
    let bindings: ReturnType<JobLedger['todoBindingsOfJob']>;
    try { bindings = this.ledger.todoBindingsOfJob(originSessionId, jobId); } catch { return undefined; }
    if (!bindings.length) return undefined;
    if (bindings.some(binding => binding.wakePolicy.notifyOnTerminal === false)) return undefined;
    const failureOnlyWake = terminalStatus === 'failed' || terminalStatus === 'canceled' || terminalStatus === 'unknown';
    if (!bindings.some(binding => binding.wakePolicy.scope !== 'on_failure_only' || failureOnlyWake)) return undefined;
    const board = this.ledger.getAsyncTodoBoard(originSessionId);
    if (!board) return undefined;
    return buildTodoSnapshot(board, this.ledger.asyncTodoFactsLookup(originSessionId), { generatedAt: new Date().toISOString() });
  }

  /**
   * The dependency gate of a dispatch batch (§4.1 rule 5, A4).
   *
   * "Accepted" is required for every dependency that lives OUTSIDE the batch. Inside the batch the rule is
   * ORDER, not membership: the compiled chain is linear in the declared order, so item `i` may only depend
   * on an item that is strictly EARLIER (`index < i`). Treating "same batch" as "already satisfied" was a
   * real hole — a single inline todo could name itself, and `todoIds: ['b','a']` (with `b` depending on
   * `a`) would compile `b` into step 1 and run it before its own dependency. Both are 400 here, before any
   * target resolution or `ledger.prepare`, so no Job is created.
   */
  private assertAsyncTodoDependenciesAccepted(originSessionId: string, contracts: readonly TodoItemInput[]): void {
    const board = this.ledger.getAsyncTodoBoard(originSessionId);
    const position = new Map<string, number>();
    contracts.forEach((contract, index) => {
      if (contract.todoId !== undefined && !position.has(contract.todoId)) position.set(contract.todoId, index);
    });
    contracts.forEach((contract, index) => {
      for (const dependency of contract.dependsOn) {
        if (dependency === contract.todoId) {
          throw new AsyncTodoError('invalid', `Todo ${contract.todoId ?? index} cannot depend on itself`);
        }
        const dependencyIndex = position.get(dependency);
        if (dependencyIndex !== undefined) {
          // Same batch: only an EARLIER item may be a predecessor of this one.
          if (dependencyIndex > index) {
            throw new AsyncTodoError('invalid', `Todo ${contract.todoId} depends on ${dependency}, which is declared later in this batch; a vertical queue compiles in the declared order`);
          }
          continue;
        }
        const target = board && Object.hasOwn(board.items, dependency) ? board.items[dependency] : undefined;
        if (!target) throw new AsyncTodoError('invalid', `Todo ${contract.todoId} depends on unknown todo ${dependency}`);
        if (target.terminalReason !== 'accepted') {
          throw new AsyncTodoError('conflict', `Todo ${contract.todoId} waits on ${dependency}, which is not accepted yet (terminalReason=${target.terminalReason ?? 'none'})`);
        }
      }
    });
  }

  /**
   * `async_todo_dispatch` (§4.1, §6.1): resolve the requested shape into Todo contracts, then reuse
   * `submitExecution()` verbatim so every preflight, routing decision, capacity check and the idempotent
   * `clientRequestId` replay stay identical to `execution_submit`.
   *
   * The Todo ⇄ Job binding is written by `ledger.prepare()` in the SAME transaction that creates the
   * Job/Attempt/steps, so there is no window where a todo claims a Job that does not exist, and two
   * concurrent dispatchers of one todo cannot both win (A2).
   */
  private async dispatchAsyncTodo(input: z.output<typeof asyncTodoDispatchSchema>): Promise<unknown> {
    this.assertAsyncTodoCoachClaim(input.initiatedBy, 'async_todo_dispatch');
    const originSessionId = input.originSessionId;
    // The queue forms require an explicit stable todoId per item: the step id (and every later review
    // reference) is derived from it BEFORE `ledger.prepare`, exactly like `input.todos` on execution_submit.
    let contracts: TodoItemInput[];
    let expectedTodoRevision: number | undefined;
    if (input.todoIds !== undefined) {
      const seen = new Set<string>();
      contracts = input.todoIds.map(todoId => {
        if (seen.has(todoId)) throw new AsyncTodoError('invalid', `Duplicate todoId in one dispatch: ${todoId}`);
        seen.add(todoId);
        const todo = this.ledger.getAsyncTodo(originSessionId, todoId);
        if (!todo) throw new AsyncTodoError('not_found', `No async todo ${todoId} in origin scope`);
        return todoDispatchInputOf(todo);
      });
    } else if (input.todoId !== undefined) {
      const todo = this.ledger.getAsyncTodo(originSessionId, input.todoId);
      if (!todo) throw new AsyncTodoError('not_found', `No async todo ${input.todoId} in origin scope`);
      expectedTodoRevision = input.expectedTodoRevision;
      if (input.atomicTaskId !== undefined && input.atomicTaskId !== todo.atomicTaskId) {
        throw new AsyncTodoError('invalid', `Todo ${input.todoId} already froze atomicTaskId=${todo.atomicTaskId ?? 'none'}; its contract cannot change at dispatch`);
      }
      contracts = [todoDispatchInputOf(todo)];
    } else if (input.todo !== undefined) {
      if (input.todo.todoId === undefined) {
        throw new AsyncTodoError('invalid', 'An inline todo requires an explicit stable todoId (create it with todo_update first to have the gateway issue todo-<seq>)');
      }
      const declared = input.todo.atomicTaskId;
      if (input.atomicTaskId !== undefined && declared !== undefined && input.atomicTaskId !== declared) {
        throw new AsyncTodoError('invalid', `atomicTaskId ${input.atomicTaskId} conflicts with the todo's own atomicTaskId ${declared}`);
      }
      contracts = [{ ...input.todo, ...(input.atomicTaskId !== undefined && declared === undefined ? { atomicTaskId: input.atomicTaskId } : {}) }];
      contracts = await this.normalizeAsyncTodoIssueIds(originSessionId, contracts, input.cwd) as TodoItemInput[];
    } else {
      contracts = normalizeQueueTodoInputs(input.todos ?? [], { minItems: 2 });
      contracts = await this.normalizeAsyncTodoIssueIds(originSessionId, contracts, input.cwd) as TodoItemInput[];
    }
    for (const contract of contracts) {
      const checked = validateTodoGoal(contract.goal);
      if (!checked.ok) {
        throw new AsyncTodoError('invalid', `Todo ${contract.todoId ?? '(inline)'}: ${checked.message}`);
      }
    }
    this.assertAsyncTodoDependenciesAccepted(originSessionId, contracts);
    const single = contracts.length === 1;
    const first = contracts[0]!;
    let replacesJobRef: { sourceId: string; jobId: string } | undefined;
    if (input.replacesJobId !== undefined) {
      // The replaced Job must belong to THIS origin: a cross-origin ref would silently point at nothing.
      this.ledger.get(originSessionId, input.replacesJobId);
      replacesJobRef = { sourceId: this.ledger.sourceId, jobId: input.replacesJobId };
    }
    const submitInput: Record<string, unknown> = {
      prompt: first.goal,
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.agentPreset !== undefined ? { agentPreset: input.agentPreset } : {}),
      ...(input.optionMode !== undefined ? { optionMode: input.optionMode } : {}),
      ...(input.selectedOptions !== undefined ? { selectedOptions: input.selectedOptions } : {}),
      ...(input.sandboxMode !== undefined ? { sandboxMode: input.sandboxMode } : {}),
      ...(input.isolation !== undefined ? { isolation: input.isolation } : {}),
      ...(input.isolationMerge !== undefined ? { isolationMerge: input.isolationMerge } : {}),
      ...(input.readOnlyPaths !== undefined ? { readOnlyPaths: input.readOnlyPaths } : {}),
      ...(input.routingRoleId !== undefined ? { routingRoleId: input.routingRoleId } : {}),
      ...(input.routingSlot !== undefined ? { routingSlot: input.routingSlot } : {}),
      ...(input.peerJobId !== undefined ? { peerJobId: input.peerJobId } : {}),
    };
    const view = await this.submitExecution({
      originSessionId, targetId: input.targetId, input: submitInput,
      clientRequestId: input.clientRequestId ?? `async-todo:${randomUUID()}`,
      title: input.title ?? (single ? first.title : `${first.title} 等 ${contracts.length} 项`),
      ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
      ...(input.deliveryMode !== undefined ? { deliveryMode: input.deliveryMode } : {}),
      ...(input.initiatedBy !== undefined ? { initiatedBy: input.initiatedBy } : {}),
      ...(input.notifySessions !== undefined ? { notifySessions: input.notifySessions } : {}),
      ...(replacesJobRef ? { replacesJobRef } : {}),
    }, {
      asyncTodo: {
        contracts,
        ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
        ...(input.expectedBoardRevision !== undefined ? { expectedBoardRevision: input.expectedBoardRevision } : {}),
        ...(expectedTodoRevision !== undefined ? { expectedTodoRevision } : {}),
      },
    });
    const jobId = view.jobId;
    const ledgerView = this.ledger.get(originSessionId, jobId);
    const todoBindings = (ledgerView.steps ?? [])
      .filter(step => step.asyncTodoId !== undefined)
      .map(step => ({ todoId: step.asyncTodoId!, jobId, stepId: step.stepId }));
    return { ...view, todoBindings, boardRevision: this.asyncTodoBoardRevision(originSessionId) };
  }

  /** `async_todo_review`: one coach verdict, routed by the Job's own binding (§6.1). */
  private async asyncTodoReview(input: z.output<typeof asyncTodoReviewSchema>): Promise<unknown> {
    this.assertAsyncTodoCoachClaim(input.decidedBy, 'async_todo_review');
    const originSessionId = input.originSessionId;
    const decidedBy = input.decidedBy ?? { kind: 'coach' as const };
    let view: LedgerJobView;
    try { view = this.ledger.get(originSessionId, input.jobId); }
    catch { throw new AsyncTodoError('not_found', `No job ${input.jobId} in origin scope`); }
    if (view.asyncTodoQueueId) {
      // A VERTICAL queue: per-item verdicts only. The ledger writes the unique whole-contract
      // `BusinessAcceptance` itself — `changes_requested` immediately, `accepted` only when EVERY item is
      // accepted AND no item owns a `person` exit.
      const result: AsyncTodoQueueReviewResult = this.ledger.reviewAsyncTodoQueueItem(originSessionId, input.jobId, {
        todoId: input.todoId, reviewStatus: input.reviewStatus,
        ...(input.note !== undefined ? { note: input.note } : {}),
        decidedBy,
        ...(input.attemptId !== undefined ? { attemptId: input.attemptId } : {}),
        ...(input.resultRevision !== undefined ? { resultRevision: input.resultRevision } : {}),
        ...(input.resultDigest !== undefined ? { resultDigest: input.resultDigest } : {}),
      });
      this.flush();
      const isolation = await this.finalizeWorktreeIsolation(originSessionId, input.jobId);
      // A `person` item freezes the whole contract at `blocked_human`: the coach's verdict IS recorded,
      // but the whole-contract acceptance belongs to the authenticated workbench (A43).
      if (result.awaitingPerson) {
        return { ...result, blockedHuman: true, awaitingPerson: true,
          ...(isolation ? { isolation } : {}),
          hint: '队列含 advancePolicy=person 的 Todo：逐项 review 已记录，整单验收必须由工作台 person 写入。' };
      }
      return { ...result, awaitingPerson: false, ...(isolation ? { isolation } : {}) };
    }
    if (view.asyncTodoId === undefined) {
      throw new AsyncTodoError('not_found', `Job ${input.jobId} is not bound to any async todo; use execution_review for a traditional job`);
    }
    if (view.asyncTodoId !== input.todoId) {
      throw new AsyncTodoError('conflict', `Job ${input.jobId} is bound to todo ${view.asyncTodoId}, not ${input.todoId}`);
    }
    // A HORIZONTAL single-todo job keeps the ordinary coach acceptance semantics; the missing bound
    // round facts are filled from the current completed attempt, exactly like `task_review` does.
    const attempt = view.attempts.find(item => item.attemptId === view.currentAttemptId);
    const attemptId = input.attemptId ?? view.currentAttemptId;
    const resultRevision = input.resultRevision ?? attempt?.result?.resultRevision ?? view.resultRevision;
    const resultDigest = input.resultDigest ?? attempt?.result?.resultDigest;
    if (!attemptId || !resultRevision || !resultDigest) {
      throw new AsyncTodoError('invalid', 'async_todo_review needs attemptId/resultRevision/resultDigest (they could not be derived from the current round)');
    }
    const result = this.ledger.reviewAsyncTodoJob(originSessionId, {
      todoId: input.todoId, jobId: input.jobId, reviewStatus: input.reviewStatus,
      ...(input.note !== undefined ? { note: input.note } : {}),
      attemptId, resultRevision, resultDigest, decidedBy,
    });
    if (input.reviewStatus === 'accepted') continueByConvention(this.ledger, originSessionId, input.jobId);
    this.flush();
    const isolation = await this.finalizeWorktreeIsolation(originSessionId, input.jobId);
    return { review: result.review, acceptance: result.acceptance, awaitingPerson: false, ...(isolation ? { isolation } : {}) };
  }

  private isolationRecordForJob(jobId: string): WorktreeIsolationRecord | undefined {
    return Object.values(this.state.worktreeIsolations ?? {}).find(record => record.jobId === jobId);
  }

  private isolationViewForJob(jobId: string): WorktreeIsolationRecord | undefined {
    const record = this.isolationRecordForJob(jobId);
    return record ? structuredClone(record) : undefined;
  }

  private async rememberWorktreeIsolation(record: WorktreeIsolationRecord): Promise<void> {
    this.state.worktreeIsolations ??= {};
    this.state.worktreeIsolations[record.token] = record;
    this.save();
    try { this.flush(); }
    catch (error) {
      try { await removeManagedWorktree(record); delete this.state.worktreeIsolations[record.token]; }
      finally { this.save(); this.flush(); }
      throw error;
    }
  }

  /** Called only after business acceptance. Default policy freezes the diff for a human/PM merge. */
  private async finalizeWorktreeIsolation(originSessionId: string, jobId: string): Promise<WorktreeIsolationRecord | undefined> {
    const record = this.isolationRecordForJob(jobId);
    if (!record) return undefined;
    const accepted = this.ledger.get(originSessionId, jobId).businessAcceptance?.reviewStatus === 'accepted';
    if (!accepted) return undefined;
    if (record.status === 'awaiting_manual_merge' || record.status === 'merged' || record.status === 'removed') return this.isolationViewForJob(jobId);
    if (this.finalizingIsolations.has(jobId)) return this.isolationViewForJob(jobId);
    this.finalizingIsolations.add(jobId);
    try {
      const inspection = await inspectManagedWorktree(record);
      record.headCommit = inspection.headCommit;
      record.dirty = inspection.dirty;
      record.changedFiles = inspection.changedFiles;
      record.diff = inspection.diff;
      record.diffDigest = inspection.diffDigest;
      record.diffTruncated = inspection.diffTruncated;
      record.acceptedAt = new Date(this.now()).toISOString();
      if (record.mergePolicy === 'ff-only') {
        try {
          const merged = await fastForwardManagedWorktree(record, inspection.headCommit);
          record.headCommit = merged.mergedCommit;
          record.status = 'merged';
          await removeManagedWorktree(record);
          record.status = 'removed';
        } catch (error) {
          record.status = 'cleanup_failed';
          record.cleanupError = error instanceof Error ? error.message : String(error);
        }
      } else record.status = 'awaiting_manual_merge';
      this.save();
      return this.isolationViewForJob(jobId);
    } finally { this.finalizingIsolations.delete(jobId); }
  }

  /** Explicit post-merge cleanup. `force` is for squash/cherry-pick merges and requires an audit note. */
  private async cleanupWorktreeIsolation(originSessionId: string, jobId: string, options: { force?: boolean; note?: string } = {}): Promise<WorktreeIsolationRecord> {
    const record = this.isolationRecordForJob(jobId);
    if (!record) throw new Error('No worktree isolation for this job');
    if (this.finalizingIsolations.has(jobId)) throw new Error('Worktree isolation finalization is still running');
    const view = this.ledger.get(originSessionId, jobId);
    if (view.inFlightAttemptIds.length > 0) throw new Error('Cannot clean a worktree while the job has a running round');
    const currentAccepted = view.businessAcceptance?.reviewStatus === 'accepted' && view.businessAcceptance.attemptId === view.currentAttemptId;
    if (!currentAccepted && !options.force) throw new Error('Worktree cleanup requires the current round to be accepted');
    if (record.status === 'removed') return this.isolationViewForJob(jobId)!;
    const inspection = await inspectManagedWorktree(record);
    record.dirty = inspection.dirty;
    record.changedFiles = inspection.changedFiles;
    this.save();
    const disallowedDirty = disallowedDirtyFiles(record, inspection.changedFiles);
    if (disallowedDirty.length && !options.force) throw new Error(`Isolation worktree has uncommitted changes outside generated projection paths; commit or clean them before cleanup: ${disallowedDirty.join(', ')}`);
    if (!options.force && !(await branchIsMerged(record))) {
      throw new Error('Isolation branch is not merged into the target HEAD; merge it first or pass force with an audit note');
    }
    if (options.force && (!options.note || options.note.trim().length < 10)) throw new Error('Forced cleanup requires a note of at least 10 characters');
    try {
      await removeManagedWorktree(record);
      record.status = 'removed';
      record.cleanupError = undefined;
    } catch (error) {
      record.status = 'cleanup_failed';
      record.cleanupError = error instanceof Error ? error.message : String(error);
      this.save();
      throw error;
    }
    this.save();
    return this.isolationViewForJob(jobId)!;
  }

  /** Crash recovery: finish accepted isolations, retry safe cleanup, and remove pre-prepare orphan trees. */
  private async recoverWorktreeIsolations(): Promise<void> {
    for (const record of Object.values(this.state.worktreeIsolations ?? {})) {
      try {
        if (!record.jobId) {
          const state = this.ledger.readonlyState();
          const preparedJob = Object.values(state.jobs).find(job => Object.values(state.attempts).some(attempt => {
            if (attempt.jobId !== job.jobId) return false;
            const input = attempt.input as { isolationToken?: string } | undefined;
            return input?.isolationToken === record.token;
          }));
          if (preparedJob) { record.jobId = preparedJob.jobId; this.save(); this.flush(); }
          else {
            await removeManagedWorktree(record);
            delete this.state.worktreeIsolations![record.token];
            this.save(); this.flush();
            continue;
          }
        }
        const origin = this.ledger.originOf(record.jobId);
        if (!origin) continue;
        const view = this.ledger.get(origin, record.jobId);
        const attempt = view.attempts.find(item => item.attemptId === view.currentAttemptId);
        const rejectedBeforeSubmission = attempt?.submissionStatus === 'known_not_submitted'
          && ['rejected', 'failed', 'canceled'].includes(view.executionStatus);
        if (rejectedBeforeSubmission) {
          await removeManagedWorktree(record);
          record.status = 'removed';
          record.cleanupError = undefined;
          this.save(); this.flush();
          continue;
        }
        if (view.businessAcceptance?.reviewStatus !== 'accepted') continue;
        if (record.status === 'merged') {
          await removeManagedWorktree(record);
          record.status = 'removed';
        } else if (record.status === 'active' || record.status === 'cleanup_failed') {
          if (!existsSync(record.worktreePath)) {
            if (await branchIsMerged(record)) {
              await removeManagedWorktree(record);
              record.status = 'removed';
            } else {
              record.status = 'cleanup_failed';
              record.cleanupError = 'Isolation worktree is missing and its branch is not merged; manual recovery required';
            }
          } else await this.finalizeWorktreeIsolation(origin, record.jobId);
        }
        this.save(); this.flush();
      } catch (error) {
        record.status = 'cleanup_failed';
        record.cleanupError = error instanceof Error ? error.message : String(error);
        this.save();
        try { this.flush(); } catch { /* keep the in-memory diagnostic for the next recovery pass */ }
      }
    }
  }

  private sessionOptionPreferenceKey(originSessionId: string, targetId: string, agentPreset: string | undefined): string {
    return `${originSessionId}\0${targetId}\0${agentPreset ?? 'standard'}`;
  }
  private getSessionOptionPreference(originSessionId: string, targetId: string, agentPreset: string | undefined): SessionOptionPreference | undefined {
    const key = this.sessionOptionPreferenceKey(originSessionId, targetId, agentPreset);
    return this.state.sessionOptionPreferences?.[key];
  }
  private saveSessionOptionPreference(originSessionId: string, targetId: string, agentPreset: string | undefined, selectedOptions: A2ASelectedOptions): void {
    const map = this.state.sessionOptionPreferences ?? (this.state.sessionOptionPreferences = {});
    map[this.sessionOptionPreferenceKey(originSessionId, targetId, agentPreset)] = {
      kind: selectedOptions.kind,
      selectedOptions: structuredClone(selectedOptions),
      updatedAt: new Date().toISOString(),
    };
    this.save();
  }

  private async submitExecution(input: z.output<typeof executionSubmitSchema>, options: { jobId?: string; previous?: Job; resumingFromAwaitOptions?: boolean; submissionUnknownConvergence?: 'awaiting_options'; inheritedStep?: { stepId: string; sessionRole: 'executor' | 'checker'; stepAttemptIndex: number }; deliveryRecovery?: PptDeliveryRun; deliveryRecoveryInput?: PptDeliveryRecoveryInput; notificationOrigin?: string; requestDigestInput?: unknown; acceptanceSupplied?: boolean; inheritedAtomicTask?: AtomicTaskFreeze;
    /** PR-C internal channel: the already-normalized Async Todo contracts of an `async_todo_dispatch`. */
    asyncTodo?: { contracts: readonly TodoItemInput[]; prompt?: string; expectedBoardRevision?: number; expectedTodoRevision?: number } } = {}) {
    // Read `input.lifecycleMode` once and drop it from the forwarded input: it is a governance gate,
    // not a dispatch parameter, and an older host would reject the unknown metadata key.
    const lifecycleInput = takeLifecycleModeInput(input.input);
    input = { ...input, input: lifecycleInput.rest };
    // Unified two-step option negotiation (`optionMode`: "select" | "last", `selectedOptions`).
    // Validated and stripped BEFORE `ledger.prepare` so invalid inputs leave zero orphan attempts.
    const optionSelectionInput = takeOptionSelectionInput(input.input);
    input = { ...input, input: optionSelectionInput.rest };
    // `input.sandboxMode` and `input.atomicTaskId` are the P0 dispatch constraints: validated and
    // stripped before anything else, so an invalid value leaves zero orphan attempts. A caller-supplied
    // `input.atomicTask` is NEVER read here: the inherited freeze arrives through the internal
    // `options.inheritedAtomicTask` channel, so a continue round cannot forge or replace one.
    const sandboxInput = takeSandboxModeInput(input.input);
    input = { ...input, input: sandboxInput.rest };
    const isolationInput = takeWorktreeIsolationInput(input.input);
    input = { ...input, input: isolationInput.rest };
    const atomicTaskInput = takeAtomicTaskInput(input.input);
    input = { ...input, input: atomicTaskInput.rest };
    // P1: `input.readOnlyPaths` is a request for extra READ-ONLY host access. It is validated
    // (realpath + sensitive-path blacklist) and stripped here, BEFORE `ledger.prepare`, so an invalid
    // entry leaves zero orphan attempts. The list is re-applied as host preflight metadata below.
    const readOnlyPathsInput = await takeReadOnlyPathsInput(input.input);
    input = { ...input, input: readOnlyPathsInput.rest };
    const completionControl = takeCompletionControlInput(input.input);
    input = { ...input, input: completionControl.rest };
    const inheritedAtomicTask = options.inheritedAtomicTask;
    if (inheritedAtomicTask !== undefined && !options.jobId) {
      throw new Error('inheritedAtomicTask is an internal continuation channel and requires an existing jobId');
    }
    if (options.jobId && atomicTaskInput.atomicTaskId !== undefined) {
      // A continue inherits its contract; it can neither introduce one on a non-atomic job nor swap it.
      if (!inheritedAtomicTask) {
        throw new Error('input.atomicTaskId cannot be introduced on execution_continue: the job was not dispatched as an atomic task');
      }
      if (inheritedAtomicTask.spec.id !== atomicTaskInput.atomicTaskId) {
        throw new Error(`input.atomicTaskId "${atomicTaskInput.atomicTaskId}" does not match the frozen atomic task "${inheritedAtomicTask.spec.id}"`);
      }
    }
    // Skill projection and acceptance are gateway-side contracts. They stay in the ledger input for
    // continue inheritance/idempotency, but are stripped from the host-facing input below.
    const skillPackInput = takeSkillPackInput(input.input);
    input = { ...input, input: skillPackInput.rest };
    const acceptanceInput = takeAcceptanceInput(input.input);
    input = { ...input, input: acceptanceInput.rest };
    // PR-T1: the gateway-private causal tags are parsed and stripped BEFORE any other validation, so a
    // malformed traceId/causedBy fails closed with zero orphan attempts and never reaches the host.
    const telemetryInput = takeTelemetryInput(input.input);
    input = { ...input, input: telemetryInput.rest };
    const projectionDigestFields = {
      ...(skillPackInput.skillPack !== undefined ? { skillPack: skillPackInput.skillPack } : {}),
      ...(acceptanceInput.acceptance !== undefined ? { acceptance: acceptanceInput.acceptance } : {}),
    };
    assertProjectionInputBytes(projectionDigestFields, 'input.skillPack/input.acceptance');
    // Pull a v2 step workflow out of the forwarded input: only its Step-1 prompt is ever dispatched.
    let stepExtract = takeStepWorkflowInput(input.input);
    input = { ...input, input: stepExtract.rest };
    // A first-class workflow reference is a third, mutually exclusive way to seed the step list.
    // Reject the conflicting shapes BEFORE `ledger.prepare` so a bad request leaves zero orphan attempts.
    const workflowInput = takeWorkflowIdInput(input.input);
    input = { ...input, input: workflowInput.rest };
    if (workflowInput.workflowId !== undefined && options.jobId) {
      throw new Error('input.workflowId is only accepted on execution_submit, not on execution_continue');
    }
    if (workflowInput.workflowId !== undefined && stepExtract.workflow !== undefined) {
      throw new Error('input.workflowId and input.stepWorkflow are mutually exclusive; pass exactly one');
    }
    // Async Todo v1: `input.todos` is a SUPERVISOR-DECLARED plan, never a workflow. It is parsed and
    // stripped here (never forwarded to a host), then compiled + whole-batch pre-frozen below — BEFORE
    // `ledger.prepare`, so a bad item leaves zero orphan Jobs/Attempts.
    const todosRaw = input.input.todos;
    let queueTodos: TodoItemInput[] | undefined;
    if (todosRaw !== undefined) {
      if (options.jobId) throw new Error('input.todos is only accepted on execution_submit; a running queue appends through its own CAS');
      if (stepExtract.workflow !== undefined || workflowInput.workflowId !== undefined || workflowInput.workflowDigest !== undefined) {
        throw new Error('input.todos and input.stepWorkflow/input.workflowId are mutually exclusive; pass exactly one');
      }
      if (atomicTaskInput.atomicTaskId !== undefined) {
        throw new Error('input.todos and input.atomicTaskId are mutually exclusive; set atomicTaskId on each todo instead');
      }
      queueTodos = normalizeQueueTodoInputs(Array.isArray(todosRaw) ? todosRaw : [todosRaw]);
      const explicitTodosCwd = typeof input.input.cwd === 'string' ? input.input.cwd : undefined;
      queueTodos = await this.normalizeAsyncTodoIssueIds(input.originSessionId, queueTodos, explicitTodosCwd) as TodoItemInput[];
      const { todos: _todos, ...rest } = input.input;
      input = { ...input, input: rest };
    }
    if (this.config.workbench?.requireTodoForDispatch === true && !options.asyncTodo && !queueTodos && !options.jobId) {
      throw new Error('Todo binding is required for dispatching a new task (workbench.requireTodoForDispatch=true)');
    }
    // PR-C: an `async_todo_dispatch` hands its ALREADY-normalized contracts in through an internal option.
    // One contract compiles to ONE step (so the native gates still run for a horizontal single todo);
    // 2..50 contracts reuse the PR-B queue path unchanged. The option is gateway-internal and can never
    // be combined with a caller-declared plan, so `execution_submit`'s public behavior is untouched.
    const asyncTodoContracts = options.asyncTodo?.contracts;
    if (asyncTodoContracts !== undefined) {
      if (queueTodos !== undefined || stepExtract.workflow !== undefined || workflowInput.workflowId !== undefined || workflowInput.workflowDigest !== undefined) {
        throw new Error('asyncTodoDispatch cannot be combined with input.todos/input.stepWorkflow/input.workflowId');
      }
      if (atomicTaskInput.atomicTaskId !== undefined) {
        throw new Error('asyncTodoDispatch carries its atomic task on the todo, never as a job-level input.atomicTaskId');
      }
    }
    const singleTodo = asyncTodoContracts !== undefined && asyncTodoContracts.length === 1 ? asyncTodoContracts[0] : undefined;
    if (asyncTodoContracts !== undefined && asyncTodoContracts.length > 1) queueTodos = [...asyncTodoContracts];
    /**
     * §6.2 supplementary context: a Todo dispatch's instruction is each item's `goal`, so a batch-level
     * `prompt` is folded into EVERY compiled step goal instead of being silently dropped (it cannot ride on
     * `stepRuntime.basePrompt`, which the compiler only uses when a step has no goal). The todo board's own
     * `goal`/`contractDigest` stay untouched — only the derived step prompt changes.
     */
    const appendAsyncTodoPrompt = (workflow: { steps: { goal?: string; promptTemplate?: string }[] }): void => {
      const supplement = options.asyncTodo?.prompt;
      if (!supplement) return;
      const header = '\n\n【批次补充上下文】\n';
      for (const step of workflow.steps) {
        const base = step.goal ?? step.promptTemplate ?? '';
        // `stepWorkflowSchema` caps a step goal at 4000 characters, and the frozen workflow is re-parsed
        // on a later append/reload — so the supplement is bounded to the REMAINING room and the per-step
        // contract always wins. An over-long goal would make the persisted workflow invalid later.
        const room = STEP_GOAL_MAX_CODEPOINTS - Array.from(base).length - Array.from(header).length;
        if (room <= 16) continue;
        step.goal = `${base}${header}${clipCodePoints(supplement, room)}`;
      }
    };
    if (input.handoffId) {
      const handoff = this.ledger.findHandoff(input.originSessionId, input.handoffId);
      if (!handoff || handoff.status === 'rejected' || handoff.status === 'proposed') throw new Error('Handoff must be accepted before it opens a job');
      if (input.targetId !== handoff.toTargetId) throw new Error('Handoff target does not match');
      if (input.purpose && input.purpose !== handoff.purpose) throw new Error('Handoff purpose does not match');
      if (input.caseId && input.caseId !== handoff.caseId) throw new Error('Handoff case does not match');
      // The accepted version is the one the handoff names. Another version needs a new proposal.
      if (input.resultRevision && input.resultRevision !== handoff.artifactRevision) throw new Error('Handoff version does not match; propose the new version instead');
      if (handoff.status === 'taken' && handoff.childJobId) {
        const takenDefaults = { scope: 'job' as const, jobId: handoff.childJobId, caseId: handoff.caseId };
        this.validateSubscriptions(input.originSessionId, input.notifySessions, takenDefaults);
        this.attachSubscriptions(input.originSessionId, input.notifySessions, takenDefaults);
        return this.ledgerView(input.originSessionId, handoff.childJobId);
      }
      const frozen = handoff.snapshots ?? [];
      const snapshot = { caseId: handoff.caseId, handoffId: handoff.handoffId, revision: handoff.artifactRevision, digest: handoff.artifactDigest,
        files: frozen.map(item => ({ digest: item.digest, name: item.name, size: item.size,
          ...(item.mediaType ? { mediaType: item.mediaType } : {}), path: this.snapshots.absolutePath(item.storedPath) })) };
      input = { ...input, purpose: handoff.purpose, caseId: handoff.caseId, resultRevision: handoff.artifactRevision,
        parentJobRef: { sourceId: this.ledger.sourceId, jobId: handoff.fromJobId }, parentAttemptId: handoff.fromAttemptId,
        ...(frozen.length ? { input: { ...input.input, handoffSnapshot: snapshot } } : {}) };
    }
    // A goal-only submission has a stable identity, so retries reach the same replay key and Case even
    // before the first Case has been opened. Existing explicitly opened cases with that goal are reused.
    if (input.caseGoal !== undefined && !input.caseId) {
      const existing = this.ledger.casesFor(input.originSessionId).find(record => record.goal === input.caseGoal);
      const generated = `case-${createHash('sha256').update(`${input.originSessionId}\u0000${input.caseGoal}`).digest('hex')}`;
      input = { ...input, caseId: existing?.caseId ?? generated };
    }
    // Without a goal, naming a case still only joins an existing one. With a goal, verify conflicts now
    // but defer the actual openCase write until every dispatch/lifecycle/routing precondition has passed.
    if (input.caseId && input.caseGoal === undefined) requireCase(this.ledger, input.originSessionId, input.caseId);
    if (input.caseId && input.caseGoal !== undefined) {
      const existing = this.ledger.findCase(input.originSessionId, input.caseId);
      if (existing && existing.goal !== input.caseGoal) throw new CaseError('conflict', 'This case already exists with another goal');
    }
    // Reject the whole notifySessions batch before prepare, so a bad subscriber cannot persist an orphan request id.
    this.validateSubscriptions(input.originSessionId, input.notifySessions, {
      scope: 'job', jobId: options.jobId, caseId: input.caseId, pendingJob: !options.jobId,
      pendingCase: input.caseGoal !== undefined,
    });
    // The lifecycle mode, projection/acceptance contracts AND the step workflow/runtime are part of what
    // the caller asked for, even though they are never dispatched: two requests that differ only by one of
    // these fields must not look like one idempotent request. Re-add the stripped fields so replay/prepare
    // see a digest over them.
    const hadStepInput = stepExtract.workflow !== undefined || stepExtract.runtime !== undefined
      || workflowInput.workflowId !== undefined || workflowInput.workflowDigest !== undefined
      || queueTodos !== undefined
      || Object.keys(projectionDigestFields).length > 0;
    const stepDigestFields = {
      ...(stepExtract.workflow !== undefined ? { stepWorkflow: stepExtract.workflow } : {}),
      ...(stepExtract.runtime ? { stepRuntime: stepExtract.runtime } : {}),
      ...(workflowInput.workflowId !== undefined ? { workflowId: workflowInput.workflowId } : {}),
      ...(workflowInput.workflowDigest !== undefined ? { workflowDigest: workflowInput.workflowDigest } : {}),
      // The declared plan IS part of what the caller asked for: two submits that differ only by their
      // todos (or by one goal) are different requests, never one idempotent replay.
      ...(queueTodos !== undefined ? { todos: queueTodos } : {}),
      // The declared todo contract IS part of what the caller asked for: two dispatches that differ only
      // by one goal must never be treated as one idempotent request under the same clientRequestId.
      ...(asyncTodoContracts !== undefined ? { asyncTodoContracts } : {}),
      ...(options.asyncTodo?.prompt !== undefined ? { asyncTodoPrompt: options.asyncTodo.prompt } : {}),
      ...projectionDigestFields,
    };
    const telemetryDigestFields = {
      ...(telemetryInput.traceId !== undefined ? { traceId: telemetryInput.traceId } : {}),
      ...(telemetryInput.causedBy !== undefined ? { causedBy: telemetryInput.causedBy } : {}),
    };
    const hadTelemetryInput = Object.keys(telemetryDigestFields).length > 0;
    // The sandbox constraint and the named atomic task are part of what the caller asked for, even
    // though neither is forwarded: two requests that differ only by one of them must NOT be treated as
    // one idempotent request (and the second one must be refused under the same clientRequestId).
    const dispatchDigestFields = {
      ...(sandboxInput.sandboxMode !== undefined ? { sandboxMode: sandboxInput.sandboxMode } : {}),
      ...(isolationInput.isolation !== undefined ? { isolation: isolationInput.isolation } : {}),
      ...(isolationInput.isolationMerge !== undefined ? { isolationMerge: isolationInput.isolationMerge } : {}),
      ...(atomicTaskInput.atomicTaskId !== undefined ? { atomicTaskId: atomicTaskInput.atomicTaskId } : {}),
      // The read-only path set is part of what the caller asked for: two requests that differ only by
      // one entry must not look like one idempotent request.
      ...(readOnlyPathsInput.readOnlyPaths !== undefined ? { readOnlyPaths: readOnlyPathsInput.readOnlyPaths } : {}),
    };
    const hadDispatchInput = Object.keys(dispatchDigestFields).length > 0;
    const requestDigestInput = options.requestDigestInput
      ?? (hadStepInput || hadTelemetryInput || hadDispatchInput
        ? { ...input.input, ...stepDigestFields, ...telemetryDigestFields, ...dispatchDigestFields, ...(input.caseGoal !== undefined ? { caseGoal: input.caseGoal } : {}), ...(lifecycleInput.mode !== undefined ? { lifecycleMode: lifecycleInput.mode } : {}) }
        : (lifecycleInput.mode !== undefined || input.caseGoal !== undefined || hadDispatchInput
          ? { ...lifecycleInput.rest, ...dispatchDigestFields, ...(input.caseGoal !== undefined ? { caseGoal: input.caseGoal } : {}), ...(lifecycleInput.mode !== undefined ? { lifecycleMode: lifecycleInput.mode } : {}) }
          : undefined));
    const replay = this.ledger.replay({ ...input, requestDigestInput, jobId: options.jobId, operation: options.jobId ? 'continue' : 'submit', targetSnapshot: { targetId: input.targetId } });
    if (replay) {
      this.attachSubscriptions(input.originSessionId, input.notifySessions, { scope: 'job', jobId: replay.job.jobId, caseId: replay.job.caseId ?? input.caseId });
      return { ...this.ledgerView(input.originSessionId, replay.job.jobId), attemptId: replay.attempt.attemptId, requestedAttempt: replay.attempt };
    }
    this.assertDispatchOpen(input.originSessionId, options.jobId ?? input.parentJobRef?.jobId);
    // A cached read-only probe failure must not blind-block every dispatch for the failure TTL.
    // Try one rate-limited, single-flight forced re-probe first (no-op for healthy/unknown targets).
    await this.reprobeBeforeDispatch(input.targetId);
    let resolved = this.targets.resolve(input.targetId, input.input);
    const continuingJob = options.jobId ? this.ledger.get(input.originSessionId, options.jobId) : undefined;
    const existingIsolation = options.jobId ? this.isolationRecordForJob(options.jobId) : undefined;
    if (existingIsolation) resolved.cwd = existingIsolation.executionCwd;
    // Admit the canonical cwd before source roots, acceptance reads, skill materialization or ledger.prepare.
    // targets.ts only performs lexical admission, so a symlink must be resolved here as well. Generic A2A
    // dispatches without a projection contract keep their existing host-preflight path.
    const requestPreflight = resolved.input.preflight === undefined
      ? undefined : a2aPreflightRequirementsSchema.parse(resolved.input.preflight);
    const admittedDirectories = existingIsolation ? [existingIsolation.worktreePath]
      : resolved.target.binding.allowedDirectories ?? requestPreflight?.allowedDirectories;
    const projectionCwd = resolved.cwd && (skillPackInput.skillPack !== undefined || acceptanceInput.acceptance !== undefined)
      ? await admittedCwd(resolved.cwd, admittedDirectories)
      : undefined;
    // A named atomic task is loaded and fully validated here, BEFORE `ledger.prepare`: a path escape, a
    // symlinked package, a missing/invalid/mismatched task.json or a bad rubric must all leave zero
    // orphan attempts. The parsed spec is what every later round reads — never the file again.
    let atomicTask: AtomicTaskFreeze | undefined;
    if (inheritedAtomicTask !== undefined || atomicTaskInput.atomicTaskId !== undefined) {
      if (inheritedAtomicTask) {
        // A continue round reuses the exact object frozen before the FIRST dispatch: the package on disk
        // is never re-read, so editing (or deleting) it between rounds cannot change this job's contract.
        atomicTask = inheritedAtomicTask;
      } else {
        if (!resolved.cwd) throw new Error('input.atomicTaskId requires an execution cwd');
        const canonicalCwd = projectionCwd ?? await admittedCwd(resolved.cwd, admittedDirectories);
        atomicTask = await loadAtomicTaskSpec(canonicalCwd, atomicTaskInput.atomicTaskId!);
      }
      // A named atomic task IS the instruction: an omitted prompt falls back to its title, so the round
      // cannot fail after `ledger.prepare` merely because the caller relied on the package's text.
      if (typeof resolved.input.prompt !== 'string' || !resolved.input.prompt.trim()) {
        resolved.input.prompt = atomicTask.spec.title ?? atomicTask.spec.summary ?? `执行原子任务 ${atomicTask.spec.id}`;
      }
    }
    // Persisted with the attempt so a restart (JSON or SQLite) restores the same frozen contract, and
    // so `execution_get`/the terminal notice can resolve the receipt without re-reading the package.
    const dispatchLedgerFields = {
      ...(sandboxInput.sandboxMode !== undefined ? { sandboxMode: sandboxInput.sandboxMode } : {}),
      ...(isolationInput.isolation !== undefined ? { isolation: isolationInput.isolation } : {}),
      ...(isolationInput.isolationMerge !== undefined ? { isolationMerge: isolationInput.isolationMerge } : {}),
      ...(atomicTask ? { atomicTask } : {}),
      // Persist the validated read-only roots with the attempt so `execution_continue` inherits them and
      // a restart restores the same read boundary instead of silently dropping it.
      ...(readOnlyPathsInput.readOnlyPaths !== undefined ? { readOnlyPaths: readOnlyPathsInput.readOnlyPaths } : {}),
    };
    // All source-bound projection checks happen before ledger.prepare. A bad skill graph, unsafe source
    // root, invalid acceptance file or continue acceptance conflict therefore leaves zero orphan attempts.
    let skillGraph: SkillPackGraph | undefined;
    if (skillPackInput.skillPack !== undefined) {
      if (!projectionCwd) throw new Error('input.skillPack requires an execution cwd');
      const sourceRoots = await this.skillPackSourceRoots(projectionCwd, skillPackInput.skillPack.sourceDirs);
      skillGraph = await resolveSkillPackGraph({ skillNames: skillPackInput.skillPack.skills, sourceRoots });
    }
    let acceptanceLock: AcceptanceLock | undefined;
    const acceptanceSupplied = options.acceptanceSupplied ?? acceptanceInput.acceptance !== undefined;
    if (acceptanceInput.acceptance !== undefined && (!options.jobId || acceptanceSupplied)) {
      if (!projectionCwd) throw new Error('input.acceptance requires an execution cwd');
      if (continuingJob?.acceptanceLock && !sameAcceptanceRefs(continuingJob.acceptanceLock, acceptanceInput.acceptance)) {
        throw new Error('input.acceptance conflicts with the job acceptanceLock; acceptance is frozen on execution_submit');
      }
      const computed = await computeAcceptanceLock({ cwd: projectionCwd, ...acceptanceInput.acceptance });
      if (continuingJob?.acceptanceLock) {
        if (!sameAcceptanceLock(continuingJob.acceptanceLock, computed)) {
          throw new Error('Frozen acceptance file changed on disk since execution_submit');
        }
        acceptanceLock = continuingJob.acceptanceLock;
      } else acceptanceLock = computed;
    } else if (continuingJob?.acceptanceLock) acceptanceLock = continuingJob.acceptanceLock;
    // Validate + build the Step-1 progressive-disclosure prompt BEFORE `ledger.prepare`, so an invalid
    // workflow (cycle / fan-out / `..` promptTemplate escape / missing template) fails closed with 0 orphans.
    let stepPlan: ReturnType<typeof prepareStepWorkflow> | undefined;
    let workflowRef: { workflowId?: string; version?: string; digest: string; source: 'file' | 'inline' } | undefined;
    let trustedFileRoleId: string | undefined;
    if (workflowInput.workflowId !== undefined && !options.jobId) {
      // Workflow assets may authorize a checklist role only when they come from a host-trusted root.
      // The caller's cwd is an untrusted worktree and must never contribute a workflow or role source.
      const trustedRoots = [resolved.target.binding.cwd, this.config.workbench?.projectRoot]
        .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
      const roots = trustedRoots.length ? this.workflowRoots(trustedRoots, { isolated: true }) : [];
      const record = await readWorkflow(roots, workflowInput.workflowId, this.workflowVersions);
      if (workflowInput.workflowDigest !== undefined && workflowInput.workflowDigest !== record.digest) {
        throw new Error(`input.workflowDigest does not match ${record.relativePath} (expected ${record.digest}, got ${workflowInput.workflowDigest})`);
      }
      // The parsed snapshot is what the job freezes; later edits to the file cannot reach this job.
      stepExtract = { ...stepExtract, workflow: record.workflow };
      trustedFileRoleId = record.workflow.sessions?.executor?.roleId;
      workflowRef = { workflowId: record.workflowId, ...(record.version ? { version: record.version } : {}), digest: record.digest, source: 'file' };
    }
    if (stepExtract.workflow !== undefined && !options.jobId) {
      // Checklist sources are host-trusted role packages, never caller-selected directories. Inline
      // workflows may name roles for routing, but only a target binding or a host-root workflow asset can
      // authorize the executor's checklist role.
      const trustedRoleId = resolved.target.binding.roleId ?? trustedFileRoleId;
      if (trustedRoleId) assertSafeRoleId(trustedRoleId);
      const trustedRoleRoot = resolved.target.binding.cwd ?? this.config.workbench?.projectRoot;
      const derivedRoleDir = trustedRoleId && trustedRoleRoot
        ? path.join(trustedRoleRoot, '.1agents', 'roles', trustedRoleId) : undefined;
      const suppliedRoleDir = stepExtract.runtime?.roleDir;
      if (suppliedRoleDir && (!derivedRoleDir || path.resolve(trustedRoleRoot!, suppliedRoleDir) !== path.resolve(derivedRoleDir))) {
        throw new Error('input.stepRuntime.roleDir must resolve to the trusted executor role directory');
      }
      stepPlan = prepareStepWorkflow({
        stepWorkflow: stepExtract.workflow,
        ...(derivedRoleDir ? { roleDir: derivedRoleDir } : {}),
        ...(resolved.cwd ? { cwd: resolved.cwd } : {}),
        basePrompt: stepExtract.runtime?.basePrompt ?? (typeof input.input.prompt === 'string' ? input.input.prompt : ''),
        ...(stepExtract.runtime ? { stepRuntime: stepExtract.runtime } : {}),
      });
      // An inline workflow still gets a frozen provenance digest over its canonical JSON, so a task can
      // always be traced back to the exact declaration it ran — file or inline.
      if (!workflowRef) {
        const declared = stepPlan.workflow;
        workflowRef = {
          ...(declared.id ? { workflowId: declared.id } : {}),
          ...(declared.version ? { version: declared.version } : {}),
          digest: inlineWorkflowDigest(declared),
          source: 'inline',
        };
      }
      // Only the Step-1 prompt reaches the remote executor; the workflow body / later steps stay here.
      resolved.input.prompt = stepPlan.step1Prompt;
    } else if (stepExtract.workflow !== undefined && options.jobId) {
      throw new Error('input.stepWorkflow is only accepted on execution_submit, not on execution_continue');
    }
    // Async Todo v1 (§5.1/§5.2): compile the supervisor-declared queue and PRE-FREEZE every atomic
    // package with the ONE Job-level cwd, all BEFORE `ledger.prepare`. A schema/dependency/package
    // failure therefore throws here and leaves zero Jobs and zero Attempts behind.
    let compiledQueue: CompiledAsyncTodoQueue | undefined;
    if (queueTodos) {
      const targetCwd = resolved.cwd ?? resolved.target.binding.cwd;
      if (!targetCwd) throw new Error('input.todos requires an execution cwd');
      const canonicalQueueCwd = await admittedCwd(targetCwd, admittedDirectories);
      const freezes = await prefreezeAtomicTaskPackages(queueTodos, { cwd: canonicalQueueCwd });
      compiledQueue = compileAsyncTodosToStepWorkflow(queueTodos, { freezes, cwd: canonicalQueueCwd });
      appendAsyncTodoPrompt(compiledQueue.workflow);
      stepPlan = prepareStepWorkflow({ stepWorkflow: compiledQueue.workflow, cwd: canonicalQueueCwd, basePrompt: '' });
      workflowRef = { digest: inlineWorkflowDigest(compiledQueue.workflow), source: 'inline' };
      // Only the Step-1 progressive-disclosure prompt reaches the remote executor.
      resolved.input.prompt = stepPlan.step1Prompt;
    }
    // PR-C: the HORIZONTAL single-todo dispatch compiles through the SAME pure compiler as a queue item, so
    // its gates/acceptance/atomic freeze are identical to a one-item queue. It is frozen before
    // `ledger.prepare`, so a bad package or an inconsistent gate contract leaves zero Jobs and no binding.
    let singleTodoStepId: string | undefined;
    if (singleTodo) {
      const singleCwd = resolved.cwd ?? resolved.target.binding.cwd;
      if (!singleCwd) throw new Error('async_todo_dispatch requires an execution cwd');
      const canonicalSingleCwd = await admittedCwd(singleCwd, admittedDirectories);
      const freezes = await prefreezeAtomicTaskPackages([singleTodo], { cwd: canonicalSingleCwd });
      const compiledSingle = compileAsyncTodosToStepWorkflow([singleTodo], { freezes, cwd: canonicalSingleCwd });
      appendAsyncTodoPrompt(compiledSingle.workflow);
      stepPlan = prepareStepWorkflow({ stepWorkflow: compiledSingle.workflow, cwd: canonicalSingleCwd, basePrompt: '' });
      workflowRef = { digest: inlineWorkflowDigest(compiledSingle.workflow), source: 'inline' };
      singleTodoStepId = compiledSingle.todos[0]!.stepId;
      resolved.input.prompt = stepPlan.step1Prompt;
    }
    if (options.previous) {
      // P1: a continue may OMIT `cwd`/`agentPreset` — it inherits them from the frozen attempt snapshot.
      // The previous cwd is the HOST-reported (already canonical) path, while the resolved cwd is the
      // caller's own spelling, so an omitted/echoed cwd must compare canonically, not byte-for-byte.
      const endpointConflict = Boolean(options.previous.remoteEndpoint && options.previous.remoteEndpoint !== resolved.endpoint);
      const cwdConflict = !sameCanonicalPath(options.previous.cwd, resolved.cwd);
      // S6: a continue must not silently switch the execution environment. If the previous round had no
      // preset, supplying a NEW one is a change (only omit/inherit or an identical value is allowed).
      const presetConflict = options.previous.agentPreset !== resolved.agentPreset;
      if (options.previous.remote !== resolved.remote || endpointConflict || cwdConflict || presetConflict) {
        throw new RemoteAgentError('SESSION_CONFLICT', 'Continue must preserve the original remote, cwd and preset');
      }
    }
    const reportRequest = input.input.reportReview;
    if (reportRequest !== undefined && (options.jobId || resolved.target.kind !== 'agent_host' || !this.config.reportReview || !this.config.workbench)) throw new Error('Report review requires a new temporary agent_host task and configured report/workbench policy');
    if (reportRequest !== undefined) reportReviewInputSchema.parse(reportRequest);

    // Pre-validate unified two-step option selection (`optionMode` / `selectedOptions`) and dynamic
    // host preset/model/option validity BEFORE ledger.prepare so invalid parameters fail fast with
    // zero orphan jobs/attempts, zero todo mutations, and zero async failure notices.
    const effectiveIsAcp = isAcpAgentPreset(resolved.agentPreset);
    const effectivePresetName = resolved.agentPreset ?? 'standard';
    let awaitOptions = false;
    let effectiveSelectedOptions: A2ASelectedOptions | undefined;
    let optionSource: 'session_saved' | 'explicit_selected' | undefined;
    if (!options.jobId) {
      if (optionSelectionInput.optionMode === 'select') {
        awaitOptions = true;
      } else if (optionSelectionInput.optionMode === 'last') {
        if (optionSelectionInput.selectedOptions !== undefined) {
          effectiveSelectedOptions = optionSelectionInput.selectedOptions;
          optionSource = 'explicit_selected';
        } else {
          const savedPref = this.getSessionOptionPreference(input.originSessionId, resolved.target.targetId, resolved.agentPreset);
          if (savedPref && savedPref.kind === (effectiveIsAcp ? 'acp' : 'standard')) {
            effectiveSelectedOptions = savedPref.selectedOptions;
            optionSource = 'session_saved';
          } else {
            awaitOptions = true;
          }
        }
      } else if (optionSelectionInput.selectedOptions !== undefined) {
        effectiveSelectedOptions = optionSelectionInput.selectedOptions;
        optionSource = 'explicit_selected';
      }
    } else if (options.resumingFromAwaitOptions) {
      effectiveSelectedOptions = optionSelectionInput.selectedOptions
        ?? (effectiveIsAcp ? { kind: 'acp', confirmDefault: true } : { kind: 'standard', confirmDefault: true });
      optionSource = 'explicit_selected';
    } else if (optionSelectionInput.selectedOptions !== undefined) {
      effectiveSelectedOptions = optionSelectionInput.selectedOptions;
      optionSource = 'explicit_selected';
    }

    const isDynamicHost = resolved.target.kind === 'agent_host'
      && !resolved.target.binding.agentFile
      && resolved.target.binding.driver !== 'ppt_delivery'
      && reportRequest === undefined;
    const directProvider = typeof resolved.input.provider === 'string' && resolved.input.provider.trim()
      ? resolved.input.provider.trim()
      : undefined;
    const directModel = typeof resolved.input.model === 'string' && resolved.input.model.trim()
      ? resolved.input.model.trim()
      : undefined;
    const directReasoning = typeof resolved.input.reasoning === 'string' && resolved.input.reasoning.trim()
      ? resolved.input.reasoning.trim()
      : undefined;

    let selectedAcpOptions: A2AAcpOptions | undefined;
    // Run remote option-catalog preflight even when `confirmDefault === true`, so unknown/disabled
    // `agentPreset` values still fail fast before `ledger.prepare()`. Downstream
    // `validateDispatchOptionsAgainstCatalog()` handles `unknown_preset` and `OPTION_KIND_MISMATCH`
    // first and skips model/option detail checks when `confirmDefault === true`.
    const shouldRunRemoteOptionPreflight = isDynamicHost
      && !awaitOptions
      && (
        resolved.agentPreset !== undefined
        || effectiveSelectedOptions !== undefined
        || (directProvider !== undefined && directModel !== undefined)
      );

    if (shouldRunRemoteOptionPreflight) {
      const previousCatalog = options.previous?.task
        ? (Task.fromJSON(options.previous.task).metadata?.['1agents'] as { result?: A2AResultMetadata } | undefined)?.result?.optionCatalog
        : undefined;
      const lookup = await this.fetchOptionCatalogForPreflight(
        resolved.remote,
        resolved.endpoint,
        resolved.agentPreset,
        resolved.cwd,
        previousCatalog,
      );
      const validated = validateDispatchOptionsAgainstCatalog({
        remote: resolved.remote,
        agentPreset: resolved.agentPreset,
        selectedOptions: effectiveSelectedOptions,
        provider: directProvider,
        model: directModel,
        reasoning: directReasoning,
        lookup,
      });
      if (validated.normalizedSelectedOptions !== undefined) {
        effectiveSelectedOptions = validated.normalizedSelectedOptions;
      }
      if (validated.normalizedProvider !== undefined && validated.normalizedModel !== undefined) {
        resolved.input.provider = validated.normalizedProvider;
        resolved.input.model = validated.normalizedModel;
        if (validated.normalizedReasoning !== undefined) resolved.input.reasoning = validated.normalizedReasoning;
      }
      if (validated.normalizedAcpOptions !== undefined) {
        selectedAcpOptions = validated.normalizedAcpOptions;
      }
    } else {
      if (optionSelectionInput.selectedOptions !== undefined) {
        const expectedKind = effectiveIsAcp ? 'acp' : 'standard';
        if (optionSelectionInput.selectedOptions.kind !== expectedKind) {
          throw new DispatchPreflightError(
            'OPTION_KIND_MISMATCH',
            `selectedOptions.kind "${optionSelectionInput.selectedOptions.kind}" does not match preset "${effectivePresetName}" (expected "${expectedKind}")`,
            { preset: effectivePresetName, expectedKind, actualKind: optionSelectionInput.selectedOptions.kind },
          );
        }
      }
      if (!awaitOptions && effectiveSelectedOptions) {
        if (effectiveSelectedOptions.kind === 'standard' && !effectiveSelectedOptions.confirmDefault) {
          if (effectiveSelectedOptions.provider && effectiveSelectedOptions.model) {
            resolved.input.provider = effectiveSelectedOptions.provider;
            resolved.input.model = effectiveSelectedOptions.model;
            if (effectiveSelectedOptions.reasoning !== undefined) resolved.input.reasoning = effectiveSelectedOptions.reasoning;
          }
        } else if (effectiveSelectedOptions.kind === 'acp' && !effectiveSelectedOptions.confirmDefault) {
          selectedAcpOptions = {
            ...(effectiveSelectedOptions.modeId ? { modeId: effectiveSelectedOptions.modeId } : {}),
            ...(effectiveSelectedOptions.options?.length ? { options: effectiveSelectedOptions.options } : {}),
          };
        }
      }
    }

    // Pre-validate routingFallback / routingSlot / peerJobId / cross-model-family BEFORE ledger.prepare
    // so invalid routing inputs NEVER persist an orphan attempt or submission_unknown state.
    const preFields = resolved.input;
    const preExplicitRoutingSlot = preFields.routingSlot !== undefined
      ? z.enum(['worker', 'reviewer']).parse(preFields.routingSlot)
      : undefined;
    const preExplicitPeerJobId = preFields.peerJobId !== undefined ? string.parse(preFields.peerJobId) : undefined;
    // The peer this dispatch declares, whichever shape declared it. `routingFallback.peerJobId` is an
    // equally authoritative peer declaration and must reach causal attribution as a `review_of` edge.
    let resolvedPeerJobId: string | undefined = preExplicitPeerJobId;
    const preExplicitRoutingRole = preFields.routingRoleId !== undefined ? string.parse(preFields.routingRoleId) : undefined;
    // A pinned provider/model route and a routing slot are two different routing decisions: honouring one
    // and silently dropping the other would report a route that never ran. Conflicts fail closed here,
    // before ledger.prepare, so an inconsistent request never persists an orphan attempt.
    const preBoundProvider = resolved.target.binding.provider;
    const preBoundModel = resolved.target.binding.model;
    const hasPinnedRoute = preFields.provider !== undefined || preFields.model !== undefined
      || preBoundProvider !== undefined || preBoundModel !== undefined;
    // A reasoning effort only refines a concrete provider/model route. Refuse an orphan effort before
    // ledger.prepare so a task that cannot select its model never persists an attempt.
    const reasoning = preFields.reasoning === undefined ? undefined : reasoningSchema.parse(preFields.reasoning);
    if (reasoning !== undefined) {
      const effectiveProvider = preFields.provider ?? preBoundProvider;
      const effectiveModel = preFields.model ?? preBoundModel;
      if (effectiveProvider === undefined || effectiveModel === undefined) throw new Error('reasoning requires provider and model');
    }
    if (preFields.routingFallback !== undefined && hasPinnedRoute) {
      throw new Error('routingFallback conflicts with an explicit or target-bound provider/model route');
    }
    if ((preExplicitRoutingSlot !== undefined || preExplicitRoutingRole !== undefined) && hasPinnedRoute) {
      throw new Error('routingSlot/routingRoleId conflicts with an explicit or target-bound provider/model route');
    }
    // A pinned route with a named peer is still a cross-model dispatch: the peer's recorded route must be
    // from another model family, or the reviewer and worker would be judged by the same model family.
    if (hasPinnedRoute && preFields.routingFallback === undefined && preExplicitRoutingSlot === undefined
      && preExplicitRoutingRole === undefined && preExplicitPeerJobId !== undefined) {
      const pinnedProvider = preFields.provider ?? preBoundProvider;
      const pinnedModel = preFields.model ?? preBoundModel;
      if (pinnedProvider !== undefined && pinnedModel !== undefined) {
        const peerEndpoint = this.resolvePeerActualEndpoint(input.originSessionId, preExplicitPeerJobId, true);
        assertCrossModelFamily(peerEndpoint!, { provider: String(pinnedProvider), model: String(pinnedModel) });
      }
    }
    const routingFallbackSchema = z.object({
      slot: routingSlotV2Schema,
      peerActualEndpoint: routingEndpointSchema.optional(),
      peerJobId: string.optional(),
    }).strict();
    let preRoutingPolicy: { slot: RoutingSlotV2; peerActualEndpoint?: RoutingEndpoint } | undefined;
    let preRoutingDeliveryMode: DeliveryMode | undefined;

    if (preFields.routingFallback !== undefined) {
      const parsedFallback = routingFallbackSchema.parse(preFields.routingFallback);
      const fallbackCandidates = [parsedFallback.slot.primary, ...parsedFallback.slot.fallbacks];
      for (const ep of fallbackCandidates) extractModelFamily(ep);
      let peerEndpoint = parsedFallback.peerActualEndpoint;
      if (peerEndpoint) extractModelFamily(peerEndpoint);
      // A read-only slot is a reviewer slot: the hard cross-model-family invariant needs the actual
      // worker route, so the parent job is a legitimate peer source there and nowhere else.
      const declaresReadOnly = fallbackCandidates.some(candidate => candidate.readOnly === true);
      const peerJobLookupId = parsedFallback.peerJobId ?? preExplicitPeerJobId
        ?? (declaresReadOnly ? input.parentJobRef?.jobId : undefined);
      if (parsedFallback.peerJobId !== undefined) resolvedPeerJobId = parsedFallback.peerJobId;
      if (peerJobLookupId) {
        const recordedPeer = this.resolvePeerActualEndpoint(input.originSessionId, peerJobLookupId, true)!;
        // The ledger record is the authority. A caller-declared peerActualEndpoint must not hide a
        // different actual route, or the declared peer family could fake a passing invariant.
        if (peerEndpoint) {
          const declaredFamily = extractModelFamily(peerEndpoint);
          const recordedFamily = extractModelFamily(recordedPeer);
          if (declaredFamily !== recordedFamily) {
            throw new Error(`routingFallback peerActualEndpoint does not match the peer's recorded actual route (declared family "${declaredFamily}" vs recorded family "${recordedFamily}")`);
          }
        }
        peerEndpoint = recordedPeer;
      }
      // Refuse an unverifiable read-only slot BEFORE ledger.prepare (0 orphan jobs) instead of
      // dispatching it with the invariant silently skipped.
      if (declaresReadOnly && !peerEndpoint) {
        throw new Error('routingFallback readOnly endpoints require peerActualEndpoint, peerJobId, or parentJobRef.jobId to verify the cross-model-family invariant');
      }
      preRoutingPolicy = { slot: parsedFallback.slot, ...(peerEndpoint ? { peerActualEndpoint: peerEndpoint } : {}) };
    } else if (preFields.provider === undefined && preFields.model === undefined && resolved.target.binding.provider === undefined && resolved.target.binding.model === undefined) {
      const inferredSlot: 'worker' | 'reviewer' | undefined = preExplicitRoutingSlot
        ?? (input.purpose === 'worker' || input.purpose === 'implement'
          ? 'worker'
          : (input.purpose === 'reviewer' || input.purpose === 'review' || input.purpose === 'cr' ? 'reviewer' : undefined));
      if (inferredSlot) {
        const preBoundRole = resolved.target.binding.loadRole ? resolved.target.binding.roleId : undefined;
        const preExplicitRole = resolved.target.kind === 'agent_host' && preFields.roleId !== undefined ? string.parse(preFields.roleId) : undefined;
        const preRoleId = preExplicitRoutingRole ?? preBoundRole ?? preExplicitRole;
        if (preRoleId) assertSafeRoleId(preRoleId);
        const routingPath = preRoleId && resolved.cwd
          ? path.join(resolved.cwd, '.1agents', 'roles', preRoleId, 'routing.json')
          : undefined;
        const hasRoutingFile = Boolean(routingPath && existsSync(routingPath));
        // S4: an explicit slot on an ACP preset cannot be honoured; ignoring it would report a
        // routing decision that never happened. Refuse before ledger.prepare like routingFallback does.
        if (preExplicitRoutingSlot && isAcpAgentPreset(resolved.agentPreset)) {
          throw new Error(`routingSlot "${preExplicitRoutingSlot}" applies only to standard presets`);
        }
        if (preExplicitRoutingSlot && !hasRoutingFile) {
          throw new Error(`routingSlot "${preExplicitRoutingSlot}" requires a valid routingRoleId/roleId and routing.json (${routingPath ?? 'missing roleId/cwd'})`);
        }
        if (hasRoutingFile && routingPath && !isAcpAgentPreset(resolved.agentPreset)) {
          const normalizedRouting = normalizeRoleRouting(JSON.parse(readFileSync(routingPath, 'utf8')));
          const slot = normalizedRouting[inferredSlot];
          const peerJobLookupId = preExplicitPeerJobId
            ?? (inferredSlot === 'reviewer' ? input.parentJobRef?.jobId : undefined);
          // M1: a reviewer slot without the actual worker route cannot prove the cross-model-family
          // invariant. Missing peer identity or a peer without a recorded route must both fail closed.
          if (inferredSlot === 'reviewer' && !peerJobLookupId) {
            throw new Error('reviewer routing slot requires peerJobId or parentJobRef.jobId to verify the cross-model-family invariant');
          }
          const peerEndpoint = peerJobLookupId
            ? this.resolvePeerActualEndpoint(input.originSessionId, peerJobLookupId, inferredSlot === 'reviewer' || Boolean(preExplicitPeerJobId))
            : undefined;
          preRoutingPolicy = { slot, ...(peerEndpoint ? { peerActualEndpoint: peerEndpoint } : {}) };
        }
      }
    }

    if (preRoutingPolicy) {
      if (isAcpAgentPreset(resolved.agentPreset)) {
        throw new Error('routingFallback applies only to standard presets');
      }
      const initialPick = selectDispatchCandidate({
        slot: preRoutingPolicy.slot,
        attemptedKeys: new Set(),
        ...(preRoutingPolicy.peerActualEndpoint ? { peerActualEndpoint: preRoutingPolicy.peerActualEndpoint } : {}),
      });
      preRoutingDeliveryMode = initialPick.endpoint.deliveryMode;
      const preContractDeliveryMode = preFields.resultContract && typeof preFields.resultContract === 'object'
        ? (preFields.resultContract as { deliveryMode?: unknown }).deliveryMode
        : undefined;
      // readOnly belongs to the whole slot, not only to the candidate picked first: any read-only
      // candidate in the fallback chain forces "none", or the hop that runs would write.
      const declaresReadOnly = [preRoutingPolicy.slot.primary, ...preRoutingPolicy.slot.fallbacks]
        .some(candidate => candidate.readOnly === true);
      if (declaresReadOnly) {
        if (preFields.deliveryMode !== undefined && preFields.deliveryMode !== 'none') {
          throw new Error(`Read-only routing slot requires deliveryMode "none" (got "${String(preFields.deliveryMode)}")`);
        }
        if (preContractDeliveryMode !== undefined && preContractDeliveryMode !== 'none') {
          throw new Error(`Read-only routing slot requires resultContract.deliveryMode "none" (got "${String(preContractDeliveryMode)}")`);
        }
      }
    }

    const development = this.developmentFor(resolved.target, options.jobId);
    // A continuation keeps the tier it was opened with, and may not switch tiers under the same jobId.
    const previousLifecycleMode = options.jobId ? this.attemptLifecycleMode(options.jobId) : undefined;
    if (lifecycleInput.mode !== undefined && previousLifecycleMode !== undefined && previousLifecycleMode !== lifecycleInput.mode) {
      throw new Error(`Cannot change lifecycleMode on execution_continue (${previousLifecycleMode} -> ${lifecycleInput.mode}); open a new job with replacesJobRef`);
    }
    if (lifecycleInput.mode === 'formal') {
      await this.assertFormalLifecycleAdmissible({ resolved, ...(development ? { development } : {}), declared: resolved.input });
    }
    const effectiveLifecycleMode = lifecycleInput.mode ?? previousLifecycleMode;
    let mountedSkills: Record<string, MountedSkill> | undefined;
    let skillPointerHeader = '';
    // PR-T1: resolve the causal identity BEFORE `ledger.prepare` (pure reads only). The return window is
    // consumed and the edges are written only after the prepare is durably committed, so a dispatch that
    // fails validation leaves the window intact and never records an edge pointing at a job that never existed.
    const causalityPlan = options.jobId
      ? (() => {
        const continuingTrace = continuingJob ? continuingJob.traceId ?? continuingJob.jobId : undefined;
        const explicit = this.resolveExplicitCausality({ originSessionId: input.originSessionId,
          ...(telemetryInput.traceId ? { traceId: telemetryInput.traceId } : {}),
          ...(telemetryInput.causedBy ? { causedBy: telemetryInput.causedBy } : {}) });
        if (explicit.edges.length) {
          // A continue belongs to ITS job's trace: force every explicit edge onto that trace so a
          // `causedBy` naming another trace cannot drag this round out of its own history.
          const edges = continuingTrace
            ? explicit.edges.map(edge => (edge.traceId === continuingTrace ? edge
              : sanitizeTopologyEdge({ ...edge, traceId: continuingTrace, edgeId: makeEdgeId(edge.edgeId, 'continue-trace', continuingTrace) })))
            : explicit.edges;
          return { traceId: continuingTrace, edges, consumeNoticeIds: explicit.noticeIds };
        }
        // PR-T14: a continue without explicit `causedBy` writes its own explicit rework edge below;
        // never fabricate guessed return-window `inferred` edges.
        return { traceId: continuingTrace, edges: [], consumeNoticeIds: [] };
      })()
      : this.planDispatchCausality({ originSessionId: input.originSessionId,
        ...(telemetryInput.traceId ? { traceId: telemetryInput.traceId } : {}),
        ...(telemetryInput.causedBy ? { causedBy: telemetryInput.causedBy } : {}),
        ...(input.parentJobRef ? { parentJobRef: input.parentJobRef } : {}),
        ...(input.parentAttemptId ? { parentAttemptId: input.parentAttemptId } : {}),
        // `routingFallback.peerJobId` is a peer declaration too: it must produce the same `review_of`
        // edge a bare `peerJobId` would, otherwise the declared review relationship vanishes.
        ...(resolvedPeerJobId ? { peerJobId: resolvedPeerJobId } : {}),
        ...(input.caseId ? { caseId: input.caseId } : {}),
        ...(input.replacesJobRef ? { replacesJobRef: input.replacesJobRef } : {}),
        ...(input.handoffId ? { handoffId: input.handoffId } : {}) });
    // Declarative worktree isolation is materialized only after every source-bound validation has passed.
    // The host sees the linked worktree as its cwd; DSH's path fence then grants that tree rw and the main
    // working tree remains protected. A continue reuses the original tree instead of creating a new one.
    let createdIsolation: WorktreeIsolationRecord | undefined;
    if (existingIsolation) {
      if (existingIsolation.status !== 'active') throw new Error('This job\'s isolation worktree is finalized; clean it up before opening another round');
      if (isolationInput.isolationMerge !== undefined && existingIsolation.mergePolicy !== isolationInput.isolationMerge) {
        throw new Error('input.isolationMerge conflicts with the job\'s frozen isolation policy');
      }
      resolved.cwd = existingIsolation.executionCwd;
    } else if (isolationInput.isolation === 'worktree') {
      if (options.jobId) throw new Error('input.isolation="worktree" cannot be introduced on execution_continue');
      const originalCwd = resolved.cwd ?? resolved.target.binding.cwd;
      if (!originalCwd) throw new Error('input.isolation="worktree" requires an execution cwd');
      createdIsolation = await createManagedWorktree({ stateDirectory: this.config.stateDirectory,
        ...(this.config.worktreeRoot ? { worktreeRoot: this.config.worktreeRoot } : {}),
        originalCwd, token: randomUUID(), mergePolicy: isolationInput.isolationMerge ?? 'manual', now: this.now,
        generatedDirtyPrefixes: ['.1agents/jobs', ...(skillGraph ? ['.agents/skills', '.claude/skills'] : [])] });
      await this.rememberWorktreeIsolation(createdIsolation);
      resolved.cwd = createdIsolation.executionCwd;
    }
    // Materialize gateway-owned projections into the SAME tree the host will execute in. For an isolated
    // dispatch this is the temporary worktree, never the business working tree.
    let prepared: ReturnType<JobLedger['prepare']>;
    try {
      if (createdIsolation && acceptanceInput.acceptance !== undefined) {
        acceptanceLock = await computeAcceptanceLock({ cwd: resolved.cwd!, ...acceptanceInput.acceptance });
      }
      if (skillGraph) {
        if (!resolved.cwd) throw new Error('input.skillPack requires an execution cwd');
        const materialized = await materializeSkillPack({ cwd: resolved.cwd, graph: skillGraph, requireGitAnchor: true });
        mountedSkills = materialized.mountedSkills;
        if (!continuingJob?.mountedSkills) skillPointerHeader = formatSkillPointerHeader({ mode: 'initial', skills: skillGraph.skills });
        else {
          const deltaSkills = [...materialized.mounted, ...materialized.updated];
          skillPointerHeader = formatSkillPointerHeader({
            mode: 'delta', skills: deltaSkills, mountedSkills: continuingJob.mountedSkills, removed: materialized.removed,
          });
        }
        if (typeof resolved.input.prompt !== 'string' || Buffer.byteLength(skillPointerHeader + resolved.input.prompt, 'utf8') > 256 * 1024) {
          throw new Error('Skill pointer header would exceed the 256 KiB prompt limit');
        }
      }
      // Case creation belongs to the same ledger transaction as Job/Attempt preparation. A late parent-ref
      // or workflow validation failure therefore rolls back the Case too, leaving zero orphan records.
      const roleIdForDefaults = (typeof input.input.roleId === 'string' && input.input.roleId.trim())
        ? input.input.roleId.trim()
        : (resolved.target.binding.loadRole ? resolved.target.binding.roleId : undefined);
      const roleCompletionDefaults = !options.jobId ? this.readRoleCompletionDefaults(roleIdForDefaults, resolved.cwd) : undefined;
      const effectiveSubmitMode = !options.jobId
        ? (completionControl.submitMode ?? roleCompletionDefaults?.defaultSubmitMode)
        : continuingJob?.submitMode;
      const mergedCompletionPolicy = !options.jobId && (roleCompletionDefaults?.completionPolicy || completionControl.completionPolicy)
        ? { ...(roleCompletionDefaults?.completionPolicy ?? {}), ...(completionControl.completionPolicy ?? {}) }
        : undefined;
      prepared = this.ledger.prepare({ ...input, input: { ...input.input, ...projectionDigestFields, ...dispatchLedgerFields,
        ...(createdIsolation ? { isolationToken: createdIsolation.token } : {}) },
      ...(!options.jobId && effectiveSubmitMode ? { submitMode: effectiveSubmitMode } : {}),
      ...(!options.jobId && mergedCompletionPolicy ? { completionPolicy: mergedCompletionPolicy } : {}),
      ...(input.caseGoal !== undefined ? { autoCase: { goal: input.caseGoal, ...(input.caseId ? { caseId: input.caseId } : {}) } } : {}),
      ...(stepPlan ? { stepDefinitions: stepPlan.definitions, stepWorkflow: stepPlan.workflow, stepRuntime: stepPlan.runtime, sessions: stepPlan.sessions,
      stepId: stepPlan.workflow.steps[0]!.id, sessionRole: 'executor' as const, stepAttemptIndex: 1, ...(workflowRef ? { workflowRef } : {}) } : {}),
      ...(!stepPlan && options.inheritedStep ? options.inheritedStep : {}),
      // The queue binding is part of the SAME transaction as the Job/Attempt/steps (todo links included).
      ...(compiledQueue ? { asyncTodoQueue: { contracts: compiledQueue.todos.map(todo => ({ input: todo.input, stepId: todo.stepId })),
      ...(options.asyncTodo?.expectedBoardRevision !== undefined ? { expectedBoardRevision: options.asyncTodo.expectedBoardRevision } : {}) } } : {}),
      // The horizontal binding is written by the SAME transaction that creates the Job/Attempt/steps.
      ...(singleTodo && singleTodoStepId ? { asyncTodoSingle: { input: singleTodo, raw: singleTodo as unknown as Record<string, unknown>, stepId: singleTodoStepId,
      ...(options.asyncTodo?.expectedBoardRevision !== undefined ? { expectedBoardRevision: options.asyncTodo.expectedBoardRevision } : {}),
      ...(options.asyncTodo?.expectedTodoRevision !== undefined ? { expectedTodoRevision: options.asyncTodo.expectedTodoRevision } : {}) } } : {}),
      ...(mountedSkills ? { mountedSkills } : {}), ...(acceptanceLock ? { acceptanceLock } : {}),
      ...(options.submissionUnknownConvergence ? { submissionUnknownConvergence: options.submissionUnknownConvergence } : {}),
      ...(options.resumingFromAwaitOptions ? { supersedePreviousAttempt: true } : {}),
      // A NEW job freezes the resolved trace; a continue keeps whatever the job already has.
      ...(!options.jobId && causalityPlan.traceId ? { traceId: causalityPlan.traceId } : {}),
      requestDigestInput, jobId: options.jobId, targetSnapshot: { ...this.targetSnapshot(resolved), ...(development ? { development } : {}), ...(effectiveLifecycleMode ? { lifecycleMode: effectiveLifecycleMode } : {}), ...(reportRequest !== undefined ? { provider: 'report_review', targetKind: 'workflow', driver: 'report_review' } : {}) },
      operation: options.jobId ? 'continue' : 'submit' });
    } catch (error) {
      if (createdIsolation) {
        try { await removeManagedWorktree(createdIsolation); delete this.state.worktreeIsolations![createdIsolation.token]; this.save(); this.flush(); }
        catch (cleanupError) {
          createdIsolation.status = 'cleanup_failed';
          createdIsolation.cleanupError = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          this.save();
        }
      }
      throw error;
    }
    const convergedForDispatch = options.submissionUnknownConvergence === 'awaiting_options'
      && prepared.attempt.submissionStatus === 'prepared';
    if (prepared.idempotent && !convergedForDispatch) {
      if (createdIsolation) {
        try { await removeManagedWorktree(createdIsolation); delete this.state.worktreeIsolations![createdIsolation.token]; this.save(); this.flush(); }
        catch (cleanupError) {
          createdIsolation.status = 'cleanup_failed';
          createdIsolation.cleanupError = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          this.save();
        }
      }
      this.attachSubscriptions(input.originSessionId, input.notifySessions, { scope: 'job', jobId: prepared.job.jobId, caseId: prepared.job.caseId ?? input.caseId });
      if (input.handoffId) this.noteHandoffTaken(input.originSessionId, input.handoffId, prepared.job.jobId);
      return this.ledgerView(input.originSessionId, prepared.job.jobId);
    }
    const { job, attempt } = prepared;
    if (!options.jobId && resolved.cwd) this.noteWorkspaceDispatch(input.originSessionId, job.jobId, resolved.cwd);
    if (createdIsolation) {
      createdIsolation.jobId = job.jobId;
      this.save();
      this.flush();
      const startupLedger = this.ledger.readonlyState();
      for (const job of Object.values(startupLedger.jobs)) {
        if (!job.steps?.length || ledgerTerminalStatuses.has(job.executionStatus)) continue;
        const current = startupLedger.attempts[job.currentAttemptId];
        if (current && ['failed', 'rejected'].includes(current.executionStatus)) {
          this.preExistingFailedCurrentAttempts.add(`${job.jobId}:${current.attemptId}`);
        }
      }
    }
    // Durable prepare succeeded: now the causal edges are true and the return window may be consumed.
    this.commitDispatchCausality(input.originSessionId, causalityPlan, { jobId: job.jobId, attemptId: attempt.attemptId });
    if (options.jobId) {
      // Same-task rework loop: even a plain `previousAttemptId` continue is a hop from the prior round to
      // this one, and the trace shape must be able to see the loop rather than a flat sequence. When the
      // return window already produced that hop (the router woke on this job's own notice), those edges ARE
      // the loop — adding a second, notice-less twin would double-count one rework round.
      const alreadyRecorded = causalityPlan.edges.some(edge => edge.kind === 'reroute'
        && (edge.fromJobId ?? job.jobId) === job.jobId);
      if (!alreadyRecorded) {
        const reworkTrace = job.traceId ?? job.jobId;
        const rework = this.edgeOf('reroute', 'explicit', { traceId: reworkTrace, fromJobId: job.jobId,
          ...(attempt.previousAttemptId ? { fromAttemptId: attempt.previousAttemptId } : {}),
          toJobId: job.jobId, toAttemptId: attempt.attemptId,
          fromSessionId: input.originSessionId,
          identity: ['continue', attempt.attemptId] });
        if (rework) this.recordEdge(rework);
      }
    }
    this.attachSubscriptions(input.originSessionId, input.notifySessions, { scope: 'job', jobId: job.jobId, caseId: job.caseId ?? input.caseId });
    if (input.handoffId) this.noteHandoffTaken(input.originSessionId, input.handoffId, job.jobId);
    // The last hop's failure, kept at function scope so the outer failure path can report it even when the
    // final control-flow throw is a routing/candidate exhaustion instead of the hop error itself.
    let lastError: unknown;
    // Fail-closed dispatch accounting: only a real transport ambiguity may become `submission_unknown`.
    // A clean pre-Task rejection or an explicit terminal failure receipt proves the remote never accepted work.
    let hadAmbiguousDispatch = false;
    let sawTerminalCandidateFailure = false;
    // A remote Task was definitely allocated: if persisting/returning it then fails, the outcome is still
    // fail-closed `unknown` (the remote may hold work), never `known_not_submitted`.
    let remoteTaskAccepted = false;
    // Recorded here (not inside the try) so the failure path can attach the full fallback trail to the diagnostic.
    const fallbackEvents: { from: string; to: string; trigger: FallbackTriggerKind; elapsedMs: number }[] = [];
    try {
      if (reportRequest !== undefined) {
        const { reportReview: _review, ...authorInput } = resolved.input;
        const run = await createReportReviewRun({ sourceId: this.ledger.sourceId, jobId: job.jobId, attemptId: attempt.attemptId,
          originSessionId: input.originSessionId, title: input.title ?? '项目架构分析报告', targetId: input.targetId, remote: resolved.remote,
          cwd: resolved.cwd!, authorInput, reviewerId: this.config.workbench!.reviewerId }, this.config.reportReview!, reportReviewInputSchema.parse(reportRequest));
        this.state.reportReviews![attempt.attemptId] = run;
        this.ledger.markDispatching(attempt.attemptId);
        this.ledger.accept(attempt.attemptId, { provider: 'report_review', runId: attempt.attemptId }, { executionStatus: 'working', phase: run.phase });
        // Persist the freshly created report run now: the ledger write above never routes through save() in
        // SQLite mode, so without this the run lives only in memory until the first advance() tick.
        this.save();
        return this.ledgerView(input.originSessionId, job.jobId);
      }
      if (resolved.target.binding.driver === 'ppt_delivery') {
        if (options.jobId && !options.deliveryRecovery) throw new Error('PPT continuation requires a verified recovery checkpoint');
        const roleInput = pptDeliveryInputSchema.parse(input.input);
        if (!this.config.pptDelivery) throw new Error('PPT delivery role policy is not configured');
        const run = options.deliveryRecovery ? await recoverPptDeliveryRun(options.deliveryRecovery, attempt.attemptId, options.deliveryRecoveryInput)
          : await createPptDeliveryRun({ sourceId: this.ledger.sourceId, jobId: job.jobId, attemptId: attempt.attemptId,
            originSessionId: input.originSessionId, input: roleInput, policy: { ...this.config.pptDelivery,
              ...(this.config.workbench ? { humanReviewerId: this.config.workbench.reviewerId } : {}) } });
        this.state.pptDeliveries.runs[attempt.attemptId] = run;
        this.ledger.markDispatching(attempt.attemptId);
        this.ledger.accept(attempt.attemptId, { provider: 'resident_role', runId: attempt.attemptId }, { executionStatus: 'working', phase: 'preparing' });
        // Same SQLite gap as report reviews: persist the new delivery run immediately so a crash before the
        // first advance() tick cannot lose it from `ppt_delivery_runs`.
        this.save();
        return this.ledgerView(input.originSessionId, job.jobId);
      }
      const fields = resolved.input;
      const fixed = resolved.target.binding;
      const provider = fields.provider === undefined ? fixed.provider : string.parse(fields.provider);
      const model = fields.model === undefined ? fixed.model : string.parse(fields.model);
      if ((provider === undefined) !== (model === undefined)) throw new Error('provider and model must be passed together');
      if (provider && isAcpAgentPreset(resolved.agentPreset)) throw new Error('provider and model apply only to standard presets; oneagents-acp-* presets switch models through session/set_config_option');
      const preflight = fields.preflight === undefined ? undefined : a2aPreflightRequirementsSchema.parse(fields.preflight);
      const activeIsolation = existingIsolation ?? createdIsolation;
      const declaredRequirements = activeIsolation
        ? { ...preflight, allowedDirectories: [activeIsolation.worktreePath] }
        : resolved.directoryPolicy ? { ...preflight, allowedDirectories: resolved.directoryPolicy.allowedDirectories } : preflight;
      // The sandbox profile travels with the requirements: the host provisions the environment the target names.
      const sandboxed = resolved.sandbox ? { ...declaredRequirements, sandbox: resolved.sandbox } : declaredRequirements;
      const declaredContract = fields.resultContract === undefined ? undefined : a2aResultContractSchema.parse(fields.resultContract);
      const declaredResult = declaredContract && options.notificationOrigin ? { ...declaredContract, jobId: job.jobId } : declaredContract;
      const explicitMode = fields.deliveryMode !== undefined || declaredResult?.deliveryMode !== undefined;
      const mode = requestedDeliveryMode(fields.deliveryMode ?? preRoutingDeliveryMode, declaredResult?.deliveryMode, options.previous?.deliveryMode);
      // artifacts and workspace_files get <cwd>/.1agents/jobs/<jobId> unless the caller already named a location.
      // The directory stays inside cwd; .gitignore keeps it out of git status. none and workspace_git do not
      // invent one; an explicit jobDirectory or manifest is kept. The host creates a default directory at preflight.
      const located = resolved.cwd ? resolveDefaultJobDirectory(resolved.cwd, job.jobId) : undefined;
      // An atomic task's prompt section names the frozen package and the exact receipt location; the
      // job directory is where this round is expected to write it (read-only rounds use result metadata
      // or the final text instead, which the receipt collector also accepts).
      const atomicJobDirectory = atomicTask ? located : undefined;
      const atomicPromptSection = atomicTask
        ? `\n\n${atomicTaskInstructions(atomicTask.spec, atomicTask.taskDir, atomicJobDirectory)}` : '';
      // P1: an atomic task's declared `outputs[].path` derives extra `allowedOutputRoots` (relative inside
      // `cwd`) so a finished piece of work that legitimately lands next to the job directory is not refused
      // as `artifact-outside-job-directory`. Merged into every hop's result contract below.
      const atomicOutputRoots = atomicTask && resolved.cwd
        ? deriveAtomicTaskAllowedOutputRoots(atomicTask.spec, resolved.input as Record<string, unknown> | undefined)
        : undefined;
      // A caller-declared `input.sandboxMode: "read-only"` narrows the whole dispatch, including every
      // routing hop, exactly like a read-only routing candidate does.
      const requestedReadOnly = sandboxInput.sandboxMode === 'read-only';
      // Every hop of a routing slot carries its own delivery mode: the instructions, the result contract, the
      // manifest path and the recorded `routing.selected.deliveryMode` must describe the candidate that ran.
      let admittedSpaces: Pick<z.output<typeof a2aPreflightRequirementsSchema>, 'artifactSpace' | 'rolePublication'> = {};
      let allowJobDirectory = true;
      const hopContextFor = (hopMode: DeliveryMode, options: { jobDirectory?: boolean } = {}) => {
        const allowDirectory = options.jobDirectory ?? allowJobDirectory;
        const wantsDirectory = allowDirectory && (hopMode === 'artifacts' || hopMode === 'workspace_files');
        const hopArtifacts = wantsDirectory && !declaredResult?.artifactManifestPath && !declaredRequirements?.jobDirectory && located
          ? { directory: located, manifest: path.posix.join(located, `manifest-${attempt.attemptId}.json`) } : undefined;
        const includeMode = hopMode !== 'artifacts' || explicitMode || preRoutingPolicy !== undefined;
        const baseOptions = declaredResult ?? { jobId: job.jobId };
        const mergedRoots = atomicOutputRoots?.length
          ? Array.from(new Set([...(declaredResult?.allowedOutputRoots ?? []), ...atomicOutputRoots])).slice(0, 32)
          : undefined;
        const base: A2AResultContract | undefined = !declaredResult && !includeMode ? undefined
          : {
            ...baseOptions,
            ...(includeMode ? { deliveryMode: hopMode } : {}),
            ...(mergedRoots ? { allowedOutputRoots: mergedRoots } : {}),
          };
        const hopRequirements = sandboxed === undefined && hopArtifacts === undefined && Object.keys(admittedSpaces).length === 0 ? undefined
          : { ...sandboxed, ...(hopArtifacts ? { jobDirectory: hopArtifacts.directory } : {}), ...admittedSpaces };
        return { mode: hopMode, artifacts: hopArtifacts, requirements: hopRequirements,
          resultContract: hopArtifacts ? { ...(base ?? { jobId: job.jobId }), artifactManifestPath: hopArtifacts.manifest } : base };
      };
      let dispatchHop = hopContextFor(mode);
      let { artifacts, requirements, resultContract } = dispatchHop;
      const boundRole = resolved.target.binding.loadRole ? resolved.target.binding.roleId : undefined;
      const explicitRole = resolved.target.kind === 'agent_host' && fields.roleId !== undefined ? string.parse(fields.roleId) : undefined;
      try { await this.checkDispatch(resolved.remote, resolved.cwd!, requirements, resolved.endpoint); }
      catch (error) {
        // The default directory is best effort: a host that predates it (or lacks preflight) must still run the task,
        // just without artifacts. Whatever the caller declared is checked again below and still fails dispatch.
        if (!artifacts) throw error;
        allowJobDirectory = false;
        dispatchHop = hopContextFor(mode);
        ({ artifacts, requirements, resultContract } = dispatchHop);
        await this.checkDispatch(resolved.remote, resolved.cwd!, requirements, resolved.endpoint);
      }
      const publicationRole = boundRole ?? explicitRole ?? job.roleId;
      const publication = publicationRole && resolved.cwd ? rolePublicationDirectory(resolved.cwd, publicationRole) : undefined;
      const caseSpace = job.caseId && resolved.cwd ? this.ledger.artifactSpace(input.originSessionId, job.caseId) : undefined;
      const optional = { ...(caseSpace ? { artifactSpace: caseSpace.root } : {}), ...(publication ? { rolePublication: publication } : {}) };
      if (Object.keys(optional).length && resolved.cwd) {
        try {
          await this.checkDispatch(resolved.remote, resolved.cwd, { ...requirements, ...optional }, resolved.endpoint);
          admittedSpaces = optional;
          dispatchHop = hopContextFor(mode);
          ({ artifacts, requirements, resultContract } = dispatchHop);
        } catch (error) {
          // A refused shared space must not block the task's own directory, but it must not vanish
          // either: without the admission the agent cannot write there, and the caller would see a
          // task that ran and silently ignored the space it was given.
          const detail = error instanceof Error ? error.message : String(error);
          const which = caseSpace ? `shared artifact space ${caseSpace.root}` : `role publication ${publication}`;
          this.state.artifactSpaceRefusals = { ...(this.state.artifactSpaceRefusals ?? {}),
            [job.jobId]: { at: new Date().toISOString(), path: caseSpace?.root ?? publication ?? '', reason: detail.slice(0, 500) } };
          this.save();
          console.error(`[a2a-gateway] ${which} refused for job ${job.jobId}: ${detail}`);
        }
      }
      // Admit every possible hop before the first send: a fallback candidate with its own delivery mode
      // must not be dispatched against a job directory the host never accepted.
      const hopContexts = new Map<DeliveryMode, typeof dispatchHop>([[mode, dispatchHop]]);
      if (preRoutingPolicy) {
        const hopModes = new Set([preRoutingPolicy.slot.primary, ...preRoutingPolicy.slot.fallbacks]
          .map(candidate => requestedDeliveryMode(fields.deliveryMode ?? candidate.deliveryMode, declaredResult?.deliveryMode, options.previous?.deliveryMode)));
        for (const hopMode of hopModes) {
          if (hopContexts.has(hopMode)) continue;
          let candidateHop = hopContextFor(hopMode);
          if (candidateHop.artifacts && resolved.cwd) {
            try { await this.checkDispatch(resolved.remote, resolved.cwd, candidateHop.requirements, resolved.endpoint); }
            catch (error) {
              // Mirror the primary hop: an explicitly declared location must fail dispatch,
              // while the invented default directory degrades to "no artifacts" for this hop only.
              if (declaredResult?.artifactManifestPath || declaredRequirements?.jobDirectory) throw error;
              candidateHop = hopContextFor(hopMode, { jobDirectory: false });
            }
          }
          hopContexts.set(hopMode, candidateHop);
        }
      }
      const client = await this.client(resolved.remote, resolved.endpoint);
      // Target changes/disable during asynchronous preflight must win before sending.
      const fresh = this.targets.resolve(input.targetId, input.input);
      if (fresh.configVersion !== resolved.configVersion || fresh.connectionVersion !== resolved.connectionVersion) throw new Error('Execution target changed before dispatch');
      this.assertDispatchOpen(input.originSessionId, options.jobId ?? input.parentJobRef?.jobId);
      let hasTicket = false;
      try { this.ledger.ticket(input.originSessionId, job.jobId); hasTicket = true; }
      catch (error) { if (!(error instanceof TicketError)) throw error; }
      this.ledger.markDispatching(attempt.attemptId);
      // The dispatch decision must be durable before we contact the provider, so a crash mid-send can never
      // silently re-send a task whose acceptance is unknown (recoverAfterRestart marks it submission_unknown).
      this.flush();
      const lifecycle = this.jobLifecycle(fields.lifecycle, options.previous?.lifecycle);

      const sendWithRoute = async (routeProvider: string | undefined, routeModel: string | undefined, messageId: string, hop: typeof dispatchHop, readOnly?: boolean) => {
        // Either source narrows the sandbox; `effectiveReadOnly` is what the host is actually told.
        const effectiveReadOnly = readOnly === true || requestedReadOnly;
        // A read-only ROUTE keeps its own wording even when the caller also asked for read-only: the
        // review-route context must not be replaced by the generic sandbox line.
        const readOnlyConstraint = effectiveReadOnly
          ? (readOnly === true
            ? '\n\n[Routing constraint: read-only review route; do not modify repository files, commit, or push.]'
            : '\n\n[Sandbox constraint: read-only; do not modify repository files, commit, or push.]')
          : '';
        const res = await client.sendMessage(SendMessageRequest.fromJSON({ message: { messageId, role: 'ROLE_USER',
          ...(options.previous ? { contextId: options.previous.contextId } : {}), parts: [{ text: skillPointerHeader + (skillPointerHeader ? '\n' : '') + prompt.parse(fields.prompt)
            + deliveryInstructions(hop.mode, hop.artifacts?.directory, hop.artifacts?.manifest ?? hop.resultContract?.artifactManifestPath)
            + spaceInstructions({ originSessionId: input.originSessionId, jobId: job.jobId, attemptId: attempt.attemptId, caseId: job.caseId,
              artifactSpace: hop.requirements?.artifactSpace, rolePublication: hop.requirements?.rolePublication, deliveryMode: hop.mode, hasTicket })
            + submitModeInstructions(job.submitMode)
            + snapshotInstructions(input.input?.handoffSnapshot)
            + atomicPromptSection
            + readOnlyConstraint }] },
          metadata: { '1agents': { ...(!options.previous ? { cwd: resolved.cwd, ...(resolved.agentPreset ? { agentPreset: resolved.agentPreset } : {}),
            ...(resolved.target.binding.agentFile ? { agentFile: resolved.target.binding.agentFile } : {}) } : {}),
            ...(explicitRole ? { roleId: explicitRole } : !options.previous && boundRole ? { roleId: boundRole } : {}),
            // A caller-declared `input.readOnlyPaths` (or one inherited from the previous attempt) travels
            // as host preflight metadata; the host grants each canonical path `ro` and never a write.
            ...(hop.requirements || readOnlyPathsInput.readOnlyPaths ? { preflight: {
              ...(hop.requirements ?? {}),
              ...(readOnlyPathsInput.readOnlyPaths ? { readOnlyPaths: readOnlyPathsInput.readOnlyPaths } : {}),
            } } : {}), ...(hop.resultContract ? { resultContract: hop.resultContract } : {}),
            ...(routeProvider && routeModel ? { provider: routeProvider, model: routeModel } : {}),
            ...(reasoning !== undefined && routeProvider && routeModel ? { reasoning } : {}),
            ...(awaitOptions ? { awaitOptions: true } : {}),
            ...(selectedAcpOptions ? { acpOptions: selectedAcpOptions } : {}),
            // A read-only routing candidate (e.g. routing.json's `readOnly: true` reviewer slot) or a
            // caller-declared `input.sandboxMode` must not rely on the prompt asking nicely: the host is
            // told to enforce an OS-level read-only sandbox.
            ...(effectiveReadOnly ? { sandboxMode: 'read-only' } : {}),
            execution: {
              jobId: job.jobId,
              attemptId: attempt.attemptId,
              originSessionId: job.originSessionId,
              traceId: job.traceId ?? job.jobId,
            } } },
          configuration: { returnImmediately: true, ...(this.config.callback ? { taskPushNotificationConfig: { url: this.config.callback.url,
            authentication: { scheme: 'Bearer', credentials: this.config.callback.token } } } : {}) } }), this.auth(resolved.remote));
        if (!('id' in res)) throw new Error('Remote did not return an A2A Task');
        return res;
      };

      const dispatchStartedAt = this.now();
      let task: Task;
      let selectedRoute: RoutingEndpoint | undefined;
      let selectedHop: typeof dispatchHop | undefined;

      if (preRoutingPolicy) {
        const attemptedKeys = new Set<string>();
        const maxDurationMs = preRoutingPolicy.slot.maxFallbackDurationMs ?? DEFAULT_MAX_FALLBACK_DURATION_MS;
        const allowedTriggers = preRoutingPolicy.slot.fallbackOn ?? [...FALLBACK_TRIGGER_KINDS];
        let acceptedTask: Task | undefined;
        // Records the hop that is about to run. A RoutingInvariantError here (candidates exhausted) is a
        // deterministic routing outcome, never a transport ambiguity: it is thrown outside the send try/catch.
        const recordFallbackHop = (from: RoutingEndpoint, trigger: FallbackTriggerKind, elapsedMs: number): void => {
          const peek = selectDispatchCandidate({
            slot: preRoutingPolicy.slot,
            attemptedKeys,
            ...(preRoutingPolicy.peerActualEndpoint ? { peerActualEndpoint: preRoutingPolicy.peerActualEndpoint } : {}),
          });
          fallbackEvents.push({
            from: `${from.provider}/${from.model}`,
            to: `${peek.endpoint.provider}/${peek.endpoint.model}`,
            trigger,
            elapsedMs,
          });
        };

        for (;;) {
          const picked = selectDispatchCandidate({
            slot: preRoutingPolicy.slot,
            attemptedKeys,
            ...(preRoutingPolicy.peerActualEndpoint ? { peerActualEndpoint: preRoutingPolicy.peerActualEndpoint } : {}),
          });
          const candidate = picked.endpoint;
          // The winning candidate's own deliveryMode governs this hop, even when it is a fallback
          // whose mode differs from the primary's.
          const candidateMode = requestedDeliveryMode(fields.deliveryMode ?? candidate.deliveryMode, declaredResult?.deliveryMode, options.previous?.deliveryMode);
          const candidateHop = hopContexts.get(candidateMode) ?? hopContextFor(candidateMode);
          attemptedKeys.add(endpointKey(candidate));
          const msgId = attemptedKeys.size === 1 ? attempt.attemptId : `${attempt.attemptId}-fb${attemptedKeys.size - 1}`;
          // Only `sendWithRoute` may be judged as a transport outcome. Control-flow throws below (duration
          // budget, candidate exhaustion) must never be mistaken for an uncertain send.
          let candidateTask: Task | undefined;
          let dispatchError: unknown;
          let dispatched = false;
          try {
            candidateTask = await sendWithRoute(candidate.provider, candidate.model, msgId, candidateHop, candidate.readOnly);
            dispatched = true;
          } catch (error) {
            dispatchError = error;
          }
          if (dispatched) {
            const dispatchFailure = failureOf(candidateTask!);
            const trigger = dispatchFailure ? classifyFallbackTrigger(dispatchFailure, allowedTriggers) : undefined;
            if (!trigger) {
              acceptedTask = candidateTask;
              selectedRoute = candidate;
              selectedHop = candidateHop;
              break;
            }
            // The remote answered with an explicit terminal failure receipt: the Task was allocated and ran,
            // so this hop is a known failure, never an "unknown whether it was accepted" ambiguity.
            sawTerminalCandidateFailure = true;
            // Keep the allocated Task id in the audit text: it distinguishes a remote Task that actually ran
            // and failed from a pre-Task rejection, which never owns an id.
            const failedTaskId = typeof candidateTask?.id === 'string' && candidateTask.id.trim() ? ` taskId=${candidateTask.id.trim()}` : '';
            lastError = new Error(`Dispatch failed on ${candidate.provider}/${candidate.model} (${trigger})${failedTaskId}: ${dispatchFailure?.message ?? 'rejected'}`);
            const elapsedMs = this.now() - dispatchStartedAt;
            if (elapsedMs > maxDurationMs) throw lastError;
            recordFallbackHop(candidate, trigger, elapsedMs);
          } else {
            // A pre-Task rejection is a deterministic "not submitted"; every other throw (socket hang up,
            // HTTP 5xx without an explicit rejection receipt, timeout, ...) leaves acceptance genuinely unknown.
            if (!(dispatchError instanceof A2ADispatchRejectedError)) {
              hadAmbiguousDispatch = true;
              this.invalidateTargetTransport(resolved.remote, resolved.endpoint, resolved.connection.connectionId, resolved.connectionVersion);
            }
            const trigger = classifyFallbackTrigger(dispatchError, allowedTriggers);
            if (!trigger) throw dispatchError;
            lastError = dispatchError;
            const elapsedMs = this.now() - dispatchStartedAt;
            if (elapsedMs > maxDurationMs) throw dispatchError;
            recordFallbackHop(candidate, trigger, elapsedMs);
          }
        }
        if (!acceptedTask) throw lastError ?? new Error('Routing fallback failed without accepted task');
        task = acceptedTask;
        remoteTaskAccepted = true;
      } else {
        try {
          task = await sendWithRoute(provider, model, attempt.attemptId, dispatchHop);
          remoteTaskAccepted = true;
        } catch (error) {
          // Same rule as the fallback loop: only a non-rejection throw is an uncertain transport outcome.
          if (!(error instanceof A2ADispatchRejectedError)) {
            hadAmbiguousDispatch = true;
            this.invalidateTargetTransport(resolved.remote, resolved.endpoint, resolved.connection.connectionId, resolved.connectionVersion);
          }
          throw error;
        }
      }

      // The recorded delivery mode is the mode the accepted hop actually ran with.
      const dispatchedMode = selectedHop?.mode ?? dispatchHop.mode;
      const routingRecord: AttemptRoutingRecord | undefined = selectedRoute
        ? { selected: { ...selectedRoute, deliveryMode: dispatchedMode }, fallbacks: fallbackEvents, elapsedMs: this.now() - dispatchStartedAt }
        : (provider && model ? { selected: { provider, model, deliveryMode: dispatchedMode }, fallbacks: [], elapsedMs: this.now() - dispatchStartedAt } : undefined);

      const acceptedJob = this.accept(task, { remote: resolved.remote, remoteEndpoint: resolved.endpoint, originSessionId: options.notificationOrigin ?? input.originSessionId, cwd: resolved.cwd!,
        agentPreset: resolved.agentPreset, title: input.title ?? (typeof fields.title === 'string' ? fields.title : undefined),
        notificationTarget: typeof fields.notificationTarget === 'string' ? fields.notificationTarget : undefined,
        ledgerJobId: job.jobId, attemptId: attempt.attemptId, ...(lifecycle ? { lifecycle } : {}), deliveryMode: dispatchedMode,
        ...(routingRecord ? { routing: routingRecord } : {}),
        ...(awaitOptions ? { awaitingOptions: true } : {}) });
      if (awaitOptions) await this.awaitOptionCatalogBriefly(acceptedJob, job.jobId);
      if (!awaitOptions && effectiveSelectedOptions && !['TASK_STATE_FAILED', 'TASK_STATE_REJECTED', 'TASK_STATE_CANCELED'].includes(taskState(acceptedJob))) {
        this.saveSessionOptionPreference(input.originSessionId, resolved.target.targetId, resolved.agentPreset, effectiveSelectedOptions);
        return {
          ...this.ledgerView(input.originSessionId, job.jobId),
          started: true,
          ...(optionSource ? { optionSource } : {}),
          appliedOptions: effectiveSelectedOptions,
          notice: '任务已按选定配置正式进入异步执行，你可以去处理其他事情，完成后将收到 A2A 通知。',
        };
      }
      const view = this.ledgerView(input.originSessionId, job.jobId);
      if (awaitOptions) {
        return {
          ...view,
          awaitingOptions: true,
          displayState: 'awaiting_options_confirmation',
          clientRequestId: input.clientRequestId,
          nextStep: {
            action: 'continue',
            jobId: job.jobId,
            attemptId: attempt.attemptId,
            required: 'selectedOptions',
            hint: '任务停在选参确认：请 execution_continue / task(action="continue") 并传 selectedOptions 正式启动。',
          },
        };
      }
      return view;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Execution dispatch failed';
      // When the final throw is a candidate/duration exhaustion, keep the last hop's own failure in the audit
      // text; otherwise the diagnostic would only say "no candidate left" and lose what actually failed.
      const lastHop = lastError instanceof Error ? lastError.message : undefined;
      const explanation = lastHop && !message.includes(lastHop) ? `${message} Last failed hop: ${lastHop}` : message;
      // Keep the full fallback trail in the diagnostic: it is the audit evidence for why the job is terminal.
      const trace = fallbackEvents.length
        ? ` Fallback trail: ${fallbackEvents.map(event => `${event.from} -> ${event.to} [${event.trigger} @${event.elapsedMs}ms]`).join('; ')}`
        : '';
      const routingCode = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code : undefined;
      // Name a deterministic routing exhaustion explicitly, so a historic `submission_unknown` carrying this
      // exact diagnostic can be converged later without guessing (see convergeZombieUnknownAttempts()).
      const exhausted = !hadAmbiguousDispatch && (routingCode === 'NO_ELIGIBLE_FALLBACK' || routingCode === 'SAME_MODEL_FAMILY');
      // An uncertain transport outcome is labelled explicitly: convergence must never mistake this record's
      // routing-exhaustion text for a deterministic failure (it stays fail-closed).
      const diagnostic = `${hadAmbiguousDispatch ? 'Ambiguous dispatch outcome (remote acceptance unknown): '
        : remoteTaskAccepted ? 'Remote task accepted but local acceptance was not persisted (outcome unknown): '
        : exhausted ? `Routing candidates exhausted (${routingCode!}): ` : ''}${explanation}${trace}`;
      if (hadAmbiguousDispatch || remoteTaskAccepted) this.ledger.markUnknown(attempt.attemptId, diagnostic);
      else if (this.ledger.getAttempt(attempt.attemptId).submissionStatus !== 'known_not_submitted')
        // No hop was ever in doubt: a terminal failure receipt proves the remote ran and failed; otherwise the
        // request was refused before a Task existed. Neither outcome may be reported as `submission_unknown`.
        this.ledger.knownNotSubmitted(attempt.attemptId, { executionStatus: sawTerminalCandidateFailure ? 'failed' : 'rejected', diagnostic });
      // After an ambiguous transport failure (e.g. host restarted or plugin unloaded → 404/405), kick an
      // async forced read-only re-probe so stale "ready" health flips to unavailable once the probe settles.
      if (hadAmbiguousDispatch && !this.closed) {
        void this.probeTarget(resolved.target.targetId, { force: true }).catch(() => {});
      }
      if (createdIsolation && !hadAmbiguousDispatch && !remoteTaskAccepted) {
        try { await removeManagedWorktree(createdIsolation); delete this.state.worktreeIsolations![createdIsolation.token]; this.save(); this.flush(); }
        catch (cleanupError) {
          createdIsolation.status = 'cleanup_failed';
          createdIsolation.cleanupError = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          this.save();
        }
      }
      // The caller-facing error stays the raw failure message; the audit labels live on the ledger diagnostic.
      return { ...this.ledgerView(input.originSessionId, job.jobId), error: message };
    } finally {
      if (prepared.supersededAttemptIds?.length) {
        const nowIso = new Date(this.now()).toISOString();
        let wrappersChanged = false;
        for (const supersededId of prepared.supersededAttemptIds) {
          if (this.settleSupersededWrapperJob(supersededId, nowIso)) wrappersChanged = true;
        }
        if (wrappersChanged) this.save();
      }
    }
  }
  private resolvePeerActualEndpoint(originSessionId: string, peerJobId: string, required: boolean): RoutingEndpoint | undefined {
    const peer = this.ledger.get(originSessionId, peerJobId);
    const ordered = [...peer.attempts].reverse();
    const withRoute = ordered.find(a => a.routing?.selected);
    if (withRoute?.routing?.selected) {
      return {
        provider: withRoute.routing.selected.provider,
        model: withRoute.routing.selected.model,
        deliveryMode: deliveryModeSchema.safeParse(withRoute.routing.selected.deliveryMode).data ?? 'workspace_git',
        ...(withRoute.routing.selected.readOnly !== undefined ? { readOnly: withRoute.routing.selected.readOnly } : {}),
        ...(withRoute.routing.selected.family ? { family: withRoute.routing.selected.family } : {}),
      };
    }
    const withInputModel = ordered.find(a => {
      const inp = a.input as Record<string, unknown> | undefined;
      return typeof inp?.provider === 'string' && typeof inp?.model === 'string';
    });
    if (withInputModel) {
      const inp = withInputModel.input as Record<string, unknown>;
      return {
        provider: String(inp.provider),
        model: String(inp.model),
        deliveryMode: deliveryModeSchema.safeParse(inp.deliveryMode).data ?? 'workspace_git',
      };
    }
    if (required) {
      throw new Error(`Peer job ${peerJobId} has no recorded actual model route; cannot verify cross-model-family invariant`);
    }
    return undefined;
  }
  private childView(origin: string, jobId: string): PptDeliveryChild {
    return this.ledgerView(origin, jobId) as PptDeliveryChild;
  }
  private async advanceDelivery(run: PptDeliveryRun): Promise<void> {
    const existing = this.advancingDeliveries.get(run.attemptId);
    if (existing) return existing;
    const operation = this.advanceDeliveryOnce(run); this.advancingDeliveries.set(run.attemptId, operation);
    try { await operation; } finally { this.advancingDeliveries.delete(run.attemptId); }
  }
  private async advanceDeliveryOnce(run: PptDeliveryRun): Promise<void> {
    const rootOrigin = run.originSessionId;
    const submitChild = async (request: PptDeliveryChildRequest, previous?: PptDeliveryChild) => {
      if (request.parentJobRef.sourceId !== run.sourceId || request.parentJobRef.jobId !== run.jobId || request.parentAttemptId !== run.attemptId) throw new Error('Delivery child parent scope mismatch');
      if (![run.policy.summaryTargetId, run.policy.makerTargetId, run.policy.reviewTargetId, ...Object.values(run.policy.backupTargets ?? {})].includes(request.targetId)) throw new Error('Delivery child target is outside frozen policy');
      if (this.ledger.get(rootOrigin, run.jobId).currentAttemptId !== run.attemptId) throw new Error('Delivery attempt is no longer current');
      const raw = previous ? this.state.jobs.find(item => item.attemptId === previous.attemptId) : undefined;
      if (previous && !raw) throw new Error('Previous delivery child has no A2A backend reference');
      const originalChild = previous ? this.ledger.get(rootOrigin, previous.jobId) : undefined;
      if (originalChild && originalChild.parentJobRef?.jobId !== run.jobId) throw new Error('Recovered child belongs to another parent');
      // Reusing an existing child never reparents its Job. The new parent round records reuse in its recovery receipt.
      return await this.submitExecution({ ...request, originSessionId: rootOrigin,
        ...(originalChild ? { parentJobRef: originalChild.parentJobRef, parentAttemptId: originalChild.parentAttemptId } : {}) }, { notificationOrigin: request.originSessionId,
        ...(previous ? { jobId: previous.jobId, previous: raw } : {}) }) as PptDeliveryChild;
    };
    await advancePptDelivery(run, {
      persist: async saved => { this.state.pptDeliveries.runs[saved.attemptId] = saved; this.save(); },
      submitChild: request => submitChild(request),
      continueChild: request => submitChild(request, request.child),
      getChild: async child => this.childView(rootOrigin, child.jobId),
      ackChild: async child => {
        const raw = this.state.jobs.find(item => item.attemptId === child.attemptId);
        if (!raw) return;
        for (const record of this.state.notices.filter(item => item.notice.taskId === raw.taskId && item.notice.originSessionId === raw.originSessionId)) record.acknowledged = true;
        this.save();
      },
      updateParent: async update => {
        if (run.cancellationRequestedAt) return;
        this.ledger.observe(run.attemptId, { executionStatus: update.executionStatus, phase: update.phase,
          ...(update.resultSummary ? { resultSummary: update.resultSummary } : {}),
          ...(update.artifactLinks ? { artifactLinks: update.artifactLinks } : {}),
          ...(update.deliveryReceipt ? { structuredResultRef: update.deliveryReceipt,
            resultDigest: String(update.deliveryReceipt.resultDigest ?? run.validation?.artifactDigest ?? ''), resultRevision: `revision-${run.revision}` } : {}),
          ...(update.error ? { diagnostic: update.error } : {}) });
        if (update.executionStatus !== 'working') this.executionNotice(run, update.resultSummary ?? update.error ?? 'PPT delivery requires attention', update.artifactLinks ?? []);
      },
    });
  }
  private executionNotice(run: PptDeliveryRun, resultSummary: string, links: any[]): void {
    const pendingReview = run.executionStatus === 'input_required' && run.phase === 'awaiting_human' && !run.cancellationRequestedAt
      ? run.humanReviews?.find(review => review.status === 'pending' && review.attemptId === run.attemptId && review.revision === scriptRevisionName(run)) : undefined;
    const noticeId = createHash('sha256').update(JSON.stringify([run.sourceId, run.jobId, run.attemptId, run.revision, run.executionStatus,
      ...(pendingReview ? [pendingReview.reviewId] : [])])).digest('hex');
    if (this.state.executionNotices!.some(item => item.noticeId === noticeId)) return;
    if (run.executionStatus !== 'completed') {
      const partial = deliveryException(run, resultSummary);
      if (!resultSummary.includes('\n\n已完成：')) resultSummary = partial.summary;
      if (!links.length) links = partial.artifacts;
    }
    const artifactLinks = links.map(item => ({ url: item.url, mediaType: item.mediaType, sha256: item.sha256, size: item.size }));
    let resultBrief: string | undefined;
    if (run.executionStatus === 'completed') {
      try {
        const attempt = this.ledger.getAttempt(run.attemptId);
        resultBrief = attempt.result?.resultBrief;
        if (!resultBrief && attempt.executionStatus === 'completed') {
          const generated = generateResultBrief({
            executionStatus: attempt.executionStatus,
            resultSummary,
            sessionReaderExecutable: this.sessionReaderExecutable(),
            now: () => new Date(this.now()).toISOString(),
          });
          this.ledger.observe(run.attemptId, { resultBrief: generated.resultBrief, resultBriefMeta: generated.meta });
          resultBrief = generated.resultBrief;
        }
      } catch { /* optional brief */ }
    }
    const reviewUrl = this.config.workbench?.publicBaseUrl ? new URL(this.config.workbench.publicBaseUrl) : undefined;
    if (reviewUrl && pendingReview) reviewUrl.hash = `acp/tasks/${encodeURIComponent(run.jobId)}?review=${encodeURIComponent(pendingReview.reviewId)}`;
    const reviewEntry = pendingReview ? `\n\n${reviewUrl ? `[打开文字稿审核](${reviewUrl.href})` : '请用户打开本机 A2A 网关的任务工作台页面（/workbench/ui/）→「待我确认」。'}\n审核版本：${pendingReview.revision}；审核请求：${pendingReview.reviewId}。\n人工决定必须在审核页记录，execution_review 和通知已读均不能替代。` : '';
    const briefBlock = resultBrief ? `${resultBrief}\n\n` : `${resultSummary}\n\n`;
    const text = `[任务交付通知] ${pendingReview ? '文字稿待人工确认' : run.executionStatus === 'completed' ? '任务已完成' : run.executionStatus === 'canceled' ? '任务已取消' : '任务需要处理'}\n${run.input.projectName} PPT\n\n${briefBlock}` +
      artifactLinks.map(item => `[${item.mediaType?.includes('presentation') ? (run.executionStatus === 'completed' ? '最终 PPT' : '已有 PPT（未完成最终验收）') : '预览产物'}](${item.url})`).join('\n') +
      reviewEntry +
      `\n\n---\nnoticeId=${noticeId}\nsourceId=${run.sourceId}\njobId=${run.jobId}\nattemptId=${run.attemptId}\nstate=${run.executionStatus}`;
    this.state.executionNotices!.push({ noticeId, messageId: `execution-notice:${noticeId}`, originSessionId: run.originSessionId,
      jobId: run.jobId, attemptId: run.attemptId, executionStatus: run.executionStatus, resultSummary,
      ...(resultBrief ? { resultBrief } : {}), artifactLinks, createdAt: new Date().toISOString(), text });
    this.save();
  }
  private async advanceReport(run: ReportReviewRun): Promise<void> {
    const existing = this.advancingDeliveries.get(run.attemptId);
    if (existing) return existing;
    const operation = advanceReportReview(run, {
      persist: value => { this.state.reportReviews![value.attemptId] = value; this.save(); },
      child: attemptId => this.ledger.getAttempt(attemptId),
      submit: async (value, prompt, previous) => {
        this.assertDispatchOpen(value.originSessionId, value.jobId);
        const prior = previous ? this.state.jobs.find(job => job.attemptId === previous.attemptId) : undefined;
        if (previous && !prior) throw new Error('Original report author session is unavailable');
        const result = await this.submitExecution({ originSessionId: value.originSessionId, targetId: value.targetId,
          title: `${value.title}：临时执行`, input: { ...value.authorInput, cwd: value.directory, prompt },
          clientRequestId: `${value.jobId}:${reportRevision(value)}:author`,
          parentJobRef: { sourceId: value.sourceId, jobId: value.jobId }, parentAttemptId: value.attemptId, purpose: 'architecture_report' },
          { ...(prior ? { jobId: previous!.jobId, previous: prior } : {}), notificationOrigin: `report-review:${value.jobId}` });
        return { jobId: result.jobId, attemptId: result.attemptId };
      },
      update: value => this.updateReport(value),
    });
    this.advancingDeliveries.set(run.attemptId, operation);
    try { await operation; } finally { this.advancingDeliveries.delete(run.attemptId); }
  }
  private updateReport(run: ReportReviewRun): void {
    this.ledger.observe(run.attemptId, { executionStatus: run.executionStatus, phase: run.phase, resultSummary: run.resultSummary,
      ...(run.digest ? { resultDigest: run.digest, resultRevision: reportRevision(run), structuredResultRef: {
        reportPath: run.reportPath, snapshotPath: run.snapshotPath, fileCheck: run.fileCheck,
        humanReview: run.humanReviews.at(-1),
      } } : {}) });
    // Only final task outcomes reach the delegator; child completion and human waiting stay in the workbench.
    if (!['completed', 'failed', 'canceled'].includes(run.executionStatus)) return;
    const noticeId = createHash('sha256').update(JSON.stringify([run.sourceId, run.jobId, run.attemptId, reportRevision(run), run.executionStatus])).digest('hex');
    if (this.state.executionNotices!.some(notice => notice.noticeId === noticeId)) return;
    const text = `[报告任务通知] ${run.executionStatus === 'completed' ? '人工已确认，任务完成' : '任务未完成'}\n${run.title}\n${run.resultSummary ?? ''}\n报告：${run.reportPath}\n\n---\nnoticeId=${noticeId}\nsourceId=${run.sourceId}\njobId=${run.jobId}\nattemptId=${run.attemptId}\nstate=${run.executionStatus}`;
    const resultBrief = run.executionStatus === 'completed'
      ? this.ledger.getAttempt(run.attemptId).result?.resultBrief
      : undefined;
    this.state.executionNotices!.push({ noticeId, messageId: `execution-notice:${noticeId}`, originSessionId: run.originSessionId,
      jobId: run.jobId, attemptId: run.attemptId, executionStatus: run.executionStatus, resultSummary: run.resultSummary ?? '',
      ...(resultBrief ? { resultBrief } : {}), artifactLinks: [], createdAt: new Date().toISOString(), text });
    this.save();
  }
  private async decideReportReview(run: ReportReviewRun, reviewId: string, input: unknown) {
    const review = run.humanReviews.find(item => item.reviewId === reviewId);
    if (!review) throw new Error('Review not found in authorized task');
    const decision = humanReviewDecisionSchema.parse(input), replay = review.history.some(item => item.clientRequestId === decision.clientRequestId);
    if (!replay && (this.state.executionCancellations?.[run.attemptId] || ['completed', 'failed', 'canceled'].includes(run.executionStatus))) throw new HumanReviewError('already_decided', 'Report task is no longer awaiting a decision');
    let digest = run.digest ?? '';
    if (!replay && decision.action === 'approve') {
      try { digest = await reportBindingDigest(run); }
      catch { throw new HumanReviewError('version_conflict', 'Report bytes changed or are unavailable; this version cannot be approved'); }
    }
    const config = this.config.workbench!;
    const result = decideHumanReview(review, decision, { id: config.reviewerId, displayName: config.reviewerName, source: '1agents-web' },
      { attemptId: run.attemptId, revision: reportRevision(run), digest });
    if (!result.idempotent) {
      const next = { ...run, humanReviews: run.humanReviews.map(item => item.reviewId === reviewId ? result.review : item) };
      const reportReviews = { ...this.state.reportReviews, [run.attemptId]: next };
      atomicJson(this.stateFile, { ...this.state, reportReviews }); this.state.reportReviews = reportReviews;
    }
    const current = this.state.reportReviews![run.attemptId]!;
    if (current.humanReviews.some(item => item.resume?.status === 'pending')) void this.advanceReport(current).catch(() => {});
    return this.workbenchTask(run.jobId);
  }
  private cancellationJobs(origin: string, jobId: string, cascade: boolean): string[] {
    const found = new Set<string>();
    const visit = (id: string): void => {
      if (found.has(id)) return;
      found.add(id);
      const job = this.ledger.get(origin, id);
      if (cascade) for (const child of job.children) visit(child.jobId);
    };
    visit(jobId); return [...found].reverse();
  }
  private assertDispatchOpen(origin: string, jobId?: string): void {
    const seen = new Set<string>();
    while (jobId && !seen.has(jobId)) {
      seen.add(jobId);
      if (Object.values(this.state.executionCancellations ?? {}).some(item => item.jobId === jobId)) throw new Error('Job is closing or closed; no further dispatch is allowed');
      const job = this.ledger.get(origin, jobId), run = this.state.pptDeliveries?.runs[job.currentAttemptId] as PptDeliveryRun | undefined;
      if (job.executionStatus === 'canceled' || run?.cancellationRequestedAt || run?.executionStatus === 'canceled'
        || run?.humanReviews?.some(review => review.status === 'canceled')) throw new Error('Job is closing or closed; no further dispatch is allowed');
      jobId = job.parentJobRef?.jobId;
    }
  }
  private async cancelExecution(origin: string, jobId: string, cascade?: boolean, reason?: string) {
    const job = this.ledger.get(origin, jobId), run = this.state.pptDeliveries.runs[job.currentAttemptId] as PptDeliveryRun | undefined;
    if (this.state.reportReviews?.[job.currentAttemptId] && cascade === false) throw new Error('Report cancellation must include its child task');
    if (run && cascade === false) throw new Error('PPT delivery cancellation must include its child tasks');
    // Multi-step: cancel every still-active step so `reconcile()` never keeps driving the funnel, then emit the
    // single integer-job canceled notice (the only terminal notice出口 for a multi-step job).
    if (job.steps?.length) {
      for (const step of job.steps) {
        if (['running', 'checking', 'awaiting_approval', 'blocked', 'locked'].includes(step.status)) {
          try { this.ledger.transitionJobStep(origin, jobId, step.stepId, { type: 'cancel', ...(reason ? { note: reason } : {}) }); }
          catch { /* already terminal — leave it */ }
        }
      }
      this.emitStepJobTerminalNoticeIfReady(origin, jobId);
    }
    let record = this.state.executionCancellations![job.currentAttemptId];
    if (record && cascade === true && !record.cascade) { record.cascade = true; record.status = 'pending'; }
    if (!record) {
      record = { jobId, attemptId: job.currentAttemptId, originSessionId: origin, cascade: cascade ?? Boolean(run || this.state.reportReviews?.[job.currentAttemptId]),
        requestedAt: new Date().toISOString(), status: 'pending', targets: [], diagnostics: [], ...(reason ? { reason } : {}) };
      this.state.executionCancellations![record.attemptId] = record;
    }
    // Close admission synchronously and durably, before waiting for an in-flight submit or contacting a backend.
    for (const id of this.cancellationJobs(origin, jobId, record.cascade)) {
      const view = this.ledger.get(origin, id);
      for (const attempt of view.attempts) {
        const delivery = this.state.pptDeliveries.runs[attempt.attemptId] as PptDeliveryRun | undefined;
        if (delivery && !['completed', 'failed', 'canceled'].includes(delivery.executionStatus)) {
          delivery.cancellationRequestedAt ??= record.requestedAt;
          if (delivery.humanWaitStartedAt) {
            delivery.humanWaitingMs = (delivery.humanWaitingMs ?? 0) + Math.max(0, Date.parse(record.requestedAt) - Date.parse(delivery.humanWaitStartedAt));
            delete delivery.humanWaitStartedAt;
          }
          delivery.phase = 'canceling_children'; delivery.updatedAt = new Date().toISOString();
          delivery.humanReviews = delivery.humanReviews?.map(review => review.status === 'pending'
            ? { ...review, status: 'canceled', updatedAt: delivery.updatedAt } : review);
        }
      }
    }
    this.save();
    if (!['completed', 'failed', 'canceled', 'rejected'].includes(job.executionStatus)) this.ledger.requestCancellation(job.currentAttemptId);
    for (const attemptId of job.inFlightAttemptIds) {
      if (attemptId === job.currentAttemptId && !['completed', 'failed', 'canceled', 'rejected'].includes(job.executionStatus)) continue;
      try { this.ledger.requestCancellation(attemptId); } catch { /* already terminal */ }
    }
    // Durably persist the cancellation record (and the closed `assertDispatchOpen` admission gate) BEFORE we
    // contact any backend. A write failure must abort here, not leave a crash window where the gate is unrecorded.
    this.flush();
    await this.reconcileCancellation(record);
    // The reconcile pass updates targets/status; make the final cancellation state durable before returning.
    this.flush();
    return this.ledgerView(origin, jobId);
  }
  private async reconcileCancellation(record: ExecutionCancellation): Promise<void> {
    const existing = this.canceling.get(record.attemptId);
    if (existing) return existing;
    const operation = this.performCancellation(record);
    this.canceling.set(record.attemptId, operation);
    try { await operation; } finally { this.canceling.delete(record.attemptId); }
  }
  private async performCancellation(record: ExecutionCancellation): Promise<void> {
    if (record.status === 'completed') return;
    const origin = record.originSessionId;
    // A send already on the wire may still return a child. Wait for its owner, then enumerate the real ledger again.
    for (const id of this.cancellationJobs(origin, record.jobId, record.cascade)) {
      for (const attempt of this.ledger.get(origin, id).attempts) await this.advancingDeliveries.get(attempt.attemptId);
    }
    const ids = this.cancellationJobs(origin, record.jobId, record.cascade), localRuns: PptDeliveryRun[] = [], localReports: ReportReviewRun[] = [];
    for (const id of ids) {
      for (const attempt of this.ledger.get(origin, id).attempts) {
        if (['completed', 'failed', 'canceled', 'rejected'].includes(attempt.executionStatus)) continue;
        const report = this.state.reportReviews?.[attempt.attemptId];
        if (report) { localReports.push(report); continue; }
        const delivery = this.state.pptDeliveries.runs[attempt.attemptId] as PptDeliveryRun | undefined;
        if (delivery) {
          if (['completed', 'failed', 'canceled'].includes(delivery.executionStatus)) {
            const partial = deliveryException(delivery, delivery.resultSummary ?? delivery.diagnostics.at(-1) ?? 'Delivery terminated');
            // A delivery reports its own free-text problem; the ledger keeps that
            // as a diagnostic and reserves `error` for the structured failure.
            const pending = delivery.parentUpdatePending;
            this.ledger.observe(attempt.attemptId, pending
              ? { executionStatus: pending.executionStatus, phase: pending.phase,
                ...(pending.resultSummary !== undefined ? { resultSummary: pending.resultSummary } : {}),
                ...(pending.artifactLinks !== undefined ? { artifactLinks: pending.artifactLinks } : {}),
                ...(pending.error !== undefined ? { diagnostic: pending.error } : {}) }
              : { executionStatus: delivery.executionStatus, phase: delivery.phase, resultSummary: partial.summary, artifactLinks: partial.artifacts });
            delete delivery.parentUpdatePending;
          } else localRuns.push(delivery);
          continue;
        }
        try {
          const raw = this.state.jobs.find(item => item.attemptId === attempt.attemptId);
          if (raw) await this.invokeMethod('remote_agent_cancel', { originSessionId: raw.originSessionId, remote: raw.remote, taskId: raw.taskId });
          else if (attempt.submissionStatus === 'prepared') this.ledger.knownNotSubmitted(attempt.attemptId, { executionStatus: 'canceled', diagnostic: 'Closed before dispatch' });
          else if (attempt.submissionStatus === 'accepted' && attempt.backendRunRef?.remote && attempt.backendRunRef?.taskId) {
            this.ledger.requestCancellation(attempt.attemptId);
            const remote = attempt.backendRunRef.remote;
            const endpoint = typeof attempt.backendRunRef.endpoint === 'string'
              ? attempt.backendRunRef.endpoint
              : (typeof attempt.targetSnapshot?.endpoint === 'string' ? attempt.targetSnapshot.endpoint : undefined);
            const client = await this.client(remote, endpoint);
            const canceledTask = await client.cancelTask(CancelTaskRequest.fromJSON({ id: attempt.backendRunRef.taskId }), this.auth(remote));
            const nextState = wire(canceledTask).status?.state ?? 'TASK_STATE_CANCELED';
            this.ledger.observe(attempt.attemptId, {
              executionStatus: this.standardState(nextState),
              providerState: nextState,
              checkedAt: new Date(this.now()).toISOString(),
              stale: false,
            });
          } else throw new Error(`Cannot confirm backend admission for ${attempt.attemptId}`);
        } catch (error) {
          const diagnostic = error instanceof Error ? error.message : 'Cancellation could not be confirmed';
          if (!record.diagnostics.includes(diagnostic)) record.diagnostics.push(diagnostic);
        }
      }
    }
    const localIds = new Set([...localRuns, ...localReports].map(run => run.attemptId));
    const targets = ids.flatMap(id => this.ledger.get(origin, id).attempts).map(attempt => ({ jobId: attempt.jobId, attemptId: attempt.attemptId,
      executionStatus: attempt.executionStatus, submissionStatus: attempt.submissionStatus }));
    const unresolved = targets.filter(item => !localIds.has(item.attemptId)
      && (!['completed', 'failed', 'canceled', 'rejected'].includes(item.executionStatus) || item.submissionStatus === 'submission_unknown'));
    if (!unresolved.length) for (const run of localRuns) {
      run.executionStatus = 'canceled'; run.phase = 'user_canceled'; run.updatedAt = new Date().toISOString();
      delete run.pending; delete run.parentUpdatePending;
      run.transitions.push({ at: run.updatedAt, stage: run.stage, phase: run.phase, reason: 'User closed task; all delegated executions confirmed terminal' });
      for (const item of run.children) {
        const observed = this.ledger.getAttempt(item.child.attemptId);
        item.child.executionStatus = observed.executionStatus; item.child.submissionStatus = observed.submissionStatus;
      }
      if (run.currentChild) run.currentChild.executionStatus = this.ledger.getAttempt(run.currentChild.attemptId).executionStatus;
      const partial = deliveryException(run, '任务已按用户要求停止；后续派单已关闭，子任务已确认停止。已有产物保留。');
      run.resultSummary = partial.summary;
      this.ledger.observe(run.attemptId, { executionStatus: 'canceled', phase: run.phase, resultSummary: partial.summary, artifactLinks: partial.artifacts });
      this.executionNotice(run, partial.summary, partial.artifacts);
    }
    if (!unresolved.length) for (const run of localReports) {
      run.executionStatus = 'canceled'; run.phase = 'user_canceled'; run.updatedAt = new Date().toISOString();
      run.humanReviews = run.humanReviews.map(review => review.status === 'pending' ? { ...review, status: 'canceled', updatedAt: run.updatedAt } : review);
      this.save(); this.updateReport(run);
    }
    const previousStatus = record.status;
    const previousTargets = JSON.stringify(record.targets);
    record.status = unresolved.length ? 'blocked' : 'completed';
    record.targets = ids.flatMap(id => this.ledger.get(origin, id).attempts).map(attempt => ({ jobId: attempt.jobId, attemptId: attempt.attemptId,
      executionStatus: attempt.executionStatus, submissionStatus: attempt.submissionStatus }));
    record.checkedAt = new Date().toISOString();
    if (record.status === 'completed' && !record.completedAt) record.completedAt = record.checkedAt;
    if (previousStatus !== record.status || previousTargets !== JSON.stringify(record.targets)) {
      this.save();
    }
  }

  private writeArchive(data: {
    jobs: Job[];
    notices: NoticeRecord[];
    cancellations: Record<string, ExecutionCancellation>;
    pptRuns: Record<string, any>;
    reportRuns: Record<string, ReportReviewRun>;
    ledgerJobs?: Record<string, LedgerJob>;
    ledgerAttempts?: Record<string, LedgerAttempt>;
    ledgerEvents?: LedgerEvent[];
    ledgerRequests?: Record<string, RequestRecord>;
    processRequests?: ProcessRequest[];
    executionNotices?: ExecutionNotice[];
  }): void {
    let existing: {
      version: 1;
      jobs: Job[];
      notices: NoticeRecord[];
      cancellations: Record<string, ExecutionCancellation>;
      pptRuns: Record<string, any>;
      reportRuns: Record<string, ReportReviewRun>;
      ledgerJobs?: Record<string, LedgerJob>;
      ledgerAttempts?: Record<string, LedgerAttempt>;
      ledgerEvents?: LedgerEvent[];
      ledgerRequests?: Record<string, RequestRecord>;
      processRequests?: ProcessRequest[];
      executionNotices?: ExecutionNotice[];
      archivedAt: string;
    } = {
      version: 1,
      jobs: [],
      notices: [],
      cancellations: {},
      pptRuns: {},
      reportRuns: {},
      archivedAt: new Date(this.now()).toISOString(),
    };
    try {
      if (existsSync(this.archiveFile)) {
        const parsed = JSON.parse(readFileSync(this.archiveFile, "utf8"));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid gateway archive file');
        existing = parsed;
        existing.jobs ??= [];
        existing.notices ??= [];
        existing.cancellations ??= {};
        existing.pptRuns ??= {};
        existing.reportRuns ??= {};
      }
    } catch (error) {
      // Fail-closed: an existing archive we cannot parse must never be silently replaced with a fresh object.
      throw new Error(`Cannot extend gateway archive: ${error instanceof Error ? error.message : String(error)}`);
    }

    const jobKeys = new Set(existing.jobs.map(j => `${j.remote}:${j.taskId}:${j.originSessionId}`));
    for (const j of data.jobs) {
      const key = `${j.remote}:${j.taskId}:${j.originSessionId}`;
      if (!jobKeys.has(key)) {
        existing.jobs.push(j);
        jobKeys.add(key);
      }
    }

    const noticeKeys = new Set(existing.notices.map(n => n.notice.noticeId));
    for (const n of data.notices) {
      if (!noticeKeys.has(n.notice.noticeId)) {
        existing.notices.push(n);
        noticeKeys.add(n.notice.noticeId);
      }
    }

    Object.assign(existing.cancellations, data.cancellations);
    Object.assign(existing.pptRuns, data.pptRuns);
    Object.assign(existing.reportRuns, data.reportRuns);

    // Terminal ledger facts moved cold, kept in the same single archive file alongside the legacy arrays.
    if (data.ledgerJobs || data.ledgerAttempts || data.ledgerEvents || data.ledgerRequests) {
      if (data.ledgerJobs) Object.assign((existing.ledgerJobs ??= {}), data.ledgerJobs);
      if (data.ledgerAttempts) Object.assign((existing.ledgerAttempts ??= {}), data.ledgerAttempts);
      if (data.ledgerEvents?.length) {
        const events = (existing.ledgerEvents ??= []), seen = new Set(events.map(event => event.eventId));
        for (const event of data.ledgerEvents) if (!seen.has(event.eventId)) { events.push(event); seen.add(event.eventId); }
      }
      // Idempotency keys ride along with their cold jobs so a repeat submit still replays idempotently.
      if (data.ledgerRequests) Object.assign((existing.ledgerRequests ??= {}), data.ledgerRequests);
    }
    if (data.processRequests?.length) {
      const list = (existing.processRequests ??= []), seen = new Set(list.map(item => item.requestId));
      for (const item of data.processRequests) if (!seen.has(item.requestId)) { list.push(item); seen.add(item.requestId); }
    }
    if (data.executionNotices?.length) {
      const list = (existing.executionNotices ??= []), seen = new Set(list.map(item => item.noticeId));
      for (const item of data.executionNotices) if (!seen.has(item.noticeId)) { list.push(item); seen.add(item.noticeId); }
    }
    existing.archivedAt = new Date(this.now()).toISOString();

    atomicJson(this.archiveFile, existing);
    // Refresh the read-through cache to what we just wrote, keyed by the new file identity (unless oversized).
    try { const stat = statSync(this.archiveFile); this.archiveCache = stat.size <= ARCHIVE_CACHE_MAX_BYTES ? { mtimeMs: stat.mtimeMs, size: stat.size, data: existing } : undefined; }
    catch { this.archiveCache = undefined; }
  }

  archiveColdState(retentionDays = this.config.coldRetentionDays): {
    archivedJobs: number;
    archivedNotices: number;
    archivedCancellations: number;
    archivedPptRuns: number;
    archivedReportRuns: number;
    archivedLedgerJobs: number;
    archivedLedgerAttempts: number;
    archivedLedgerEvents: number;
    archivedLedgerRequests: number;
    archivedProcessRequests: number;
    archivedExecutionNotices: number;
  } {
    this.lastArchivedAt = this.now();
    const cutoff = this.now() - retentionDays * 24 * 60 * 60 * 1000;
    const cutoffIso = new Date(cutoff).toISOString();

    const pendingNoticeTaskIds = new Set(
      this.state.notices
        .filter(n => new Date(n.notice?.createdAt || 0).getTime() >= cutoff && !n.acknowledged && !n.delivered)
        .map(n => n.notice.taskId)
    );
    const activeCancellationJobIds = new Set<string>(
      Object.values(this.state.executionCancellations ?? {})
        .filter(c => c.status !== "completed")
        // `targets[].jobId` and `c.jobId` are ledger job ids, not remote task ids. Include the directly
        // cancelled job as well, so a wrapper job whose `ledgerJobId` matches is protected even in the
        // pending window before `performCancellation` has populated `targets`.
        .flatMap(c => [c.jobId, ...c.targets.map(t => t.jobId)])
    );

    const remainingJobs: Job[] = [];
    const coldJobs: Job[] = [];
    for (const job of this.state.jobs) {
      const isTerminal = terminal.has(taskState(job));
      // "Time since last activity": the newest of closedAt / checkedAt (same rule the ledger applies to its
      // own terminal jobs) — never the first non-null timestamp, which could archive a recently-touched job.
      const jobTime = latestTimestampMs(job.closedAt, job.checkedAt);
      const isCold = isTerminal && jobTime < cutoff;
      // `pendingNoticeTaskIds` holds remote task ids; `activeCancellationJobIds` holds ledger job ids, so a
      // wrapper job is protected through its `ledgerJobId` (never by comparing its taskId against that set).
      const hasActiveRef = pendingNoticeTaskIds.has(job.taskId)
        || (job.ledgerJobId !== undefined && activeCancellationJobIds.has(job.ledgerJobId));
      if (isCold && !hasActiveRef) {
        coldJobs.push(job);
      } else {
        remainingJobs.push(job);
      }
    }

    const remainingNotices: NoticeRecord[] = [];
    const coldNotices: NoticeRecord[] = [];
    for (const notice of this.state.notices) {
      const noticeTime = new Date(notice.notice?.createdAt || 0).getTime();
      if (noticeTime < cutoff) {
        coldNotices.push(notice);
      } else {
        remainingNotices.push(notice);
      }
    }

    const remainingCancellations: Record<string, ExecutionCancellation> = {};
    const coldCancellations: Record<string, ExecutionCancellation> = {};
    for (const [id, c] of Object.entries(this.state.executionCancellations ?? {})) {
      const reqTime = new Date(c.completedAt || c.requestedAt || 0).getTime();
      if (c.status === "completed" && reqTime < cutoff) {
        coldCancellations[id] = c;
      } else if (c.status === "blocked" && reqTime < cutoff) {
        coldCancellations[id] = { ...c, status: "completed", completedAt: new Date(this.now()).toISOString(), diagnostics: [...c.diagnostics, "Auto-closed after cold retention timeout"] };
      } else {
        remainingCancellations[id] = c;
      }
    }

    const remainingPptRuns: Record<string, any> = {};
    const coldPptRuns: Record<string, any> = {};
    for (const [id, run] of Object.entries((this.state.pptDeliveries?.runs ?? {}) as Record<string, PptDeliveryRun>)) {
      const isTerminal = ["completed", "failed", "canceled"].includes(run.executionStatus) && !run.parentUpdatePending;
      const runTime = new Date(run.updatedAt || run.createdAt || 0).getTime();
      if (isTerminal && runTime < cutoff) {
        coldPptRuns[id] = run;
      } else {
        remainingPptRuns[id] = run;
      }
    }

    const remainingReportRuns: Record<string, ReportReviewRun> = {};
    const coldReportRuns: Record<string, ReportReviewRun> = {};
    for (const [id, run] of Object.entries(this.state.reportReviews ?? {})) {
      const isTerminal = ["completed", "failed", "canceled"].includes(run.executionStatus);
      const runTime = new Date(run.updatedAt || run.createdAt || 0).getTime();
      if (isTerminal && runTime < cutoff) {
        coldReportRuns[id] = run;
      } else {
        remainingReportRuns[id] = run;
      }
    }

    // Jobs whose live business state must stay hot: pending work, unfinished cancellation, unprocessed notices.
    const protectedLedgerJobIds = new Set<string>();
    for (const request of this.state.processRequests ?? []) if (request.status === 'pending') protectedLedgerJobIds.add(request.jobId);
    for (const cancellation of Object.values(this.state.executionCancellations ?? {})) {
      if (cancellation.status !== 'completed') {
        protectedLedgerJobIds.add(cancellation.jobId);
        for (const target of cancellation.targets) protectedLedgerJobIds.add(target.jobId);
      }
    }
    for (const notice of this.state.executionNotices ?? []) if (!notice.processedAt) protectedLedgerJobIds.add(notice.jobId);
    for (const record of this.state.notices) {
      if (record.acknowledged || record.delivered) continue;
      const owner = this.state.jobs.find(job => job.taskId === record.notice.taskId && job.originSessionId === record.notice.originSessionId);
      if (owner?.ledgerJobId) protectedLedgerJobIds.add(owner.ledgerJobId);
    }
    if (activeCancellationJobIds.size) {
      for (const job of this.state.jobs) if (job.ledgerJobId && activeCancellationJobIds.has(job.ledgerJobId)) protectedLedgerJobIds.add(job.ledgerJobId);
    }

    // Phase 1: plan only. Nothing is mutated or persisted until the archive file is durable.
    const ledgerPlan = this.ledger.planColdArchive(cutoffIso, { protectedJobIds: protectedLedgerJobIds });

    const remainingProcessRequests: ProcessRequest[] = [];
    const coldProcessRequests: ProcessRequest[] = [];
    for (const request of this.state.processRequests ?? []) {
      const requestTime = new Date(request.updatedAt || request.createdAt || 0).getTime();
      if (request.status !== 'pending' && requestTime < cutoff) coldProcessRequests.push(request);
      else remainingProcessRequests.push(request);
    }

    const remainingExecutionNotices: ExecutionNotice[] = [];
    const coldExecutionNotices: ExecutionNotice[] = [];
    for (const notice of this.state.executionNotices ?? []) {
      const processedTime = notice.processedAt ? new Date(notice.processedAt).getTime() : Infinity;
      if (notice.processedAt && processedTime < cutoff) coldExecutionNotices.push(notice);
      else remainingExecutionNotices.push(notice);
    }

    const archivedCount = {
      archivedJobs: coldJobs.length,
      archivedNotices: coldNotices.length,
      archivedCancellations: Object.keys(coldCancellations).length,
      archivedPptRuns: Object.keys(coldPptRuns).length,
      archivedReportRuns: Object.keys(coldReportRuns).length,
      archivedLedgerJobs: ledgerPlan.jobIds.length,
      archivedLedgerAttempts: Object.keys(ledgerPlan.attempts).length,
      archivedLedgerEvents: ledgerPlan.events.length,
      archivedLedgerRequests: Object.keys(ledgerPlan.requests).length,
      archivedProcessRequests: coldProcessRequests.length,
      archivedExecutionNotices: coldExecutionNotices.length,
    };

    const anyCold = coldJobs.length || coldNotices.length || Object.keys(coldCancellations).length || Object.keys(coldPptRuns).length
      || Object.keys(coldReportRuns).length || ledgerPlan.jobIds.length
      || coldProcessRequests.length || coldExecutionNotices.length;
    if (anyCold) {
      if (this.storage.kind === 'sqlite') {
        // Single-database logical archive: move the wrapper rows AND the ledger rows to the cold partition
        // in one transaction. Only after the commit do we drop the hot copies from memory, so a failed
        // transaction leaves hot state untouched (zero data loss).
        try {
          this.storage.archiveColdBatch!({
            nowIso: new Date(this.now()).toISOString(),
            jobs: coldJobs, notices: coldNotices, cancellations: coldCancellations, pptRuns: coldPptRuns, reportRuns: coldReportRuns,
            processRequests: coldProcessRequests, executionNotices: coldExecutionNotices, ledgerJobIds: ledgerPlan.jobIds,
          });
        } catch {
          return {
            archivedJobs: 0, archivedNotices: 0, archivedCancellations: 0, archivedPptRuns: 0, archivedReportRuns: 0,
            archivedLedgerJobs: 0, archivedLedgerAttempts: 0, archivedLedgerEvents: 0, archivedLedgerRequests: 0, archivedProcessRequests: 0, archivedExecutionNotices: 0,
          };
        }
        this.state.jobs = remainingJobs;
        this.state.notices = remainingNotices;
        this.state.executionCancellations = remainingCancellations;
        if (this.state.pptDeliveries?.runs) this.state.pptDeliveries.runs = remainingPptRuns;
        this.state.reportReviews = remainingReportRuns;
        this.state.processRequests = remainingProcessRequests;
        this.state.executionNotices = remainingExecutionNotices;
        if (ledgerPlan.jobIds.length) { this.ledger.discardHotRecords(ledgerPlan.jobIds); this.telemetryLedgerEpoch += 1; }
        this.dirty = true;
      } else {
      try {
        // Phase 2: durably extend the archive file first (fail-closed if it cannot be parsed or written).
        this.writeArchive({
          jobs: coldJobs, notices: coldNotices, cancellations: coldCancellations, pptRuns: coldPptRuns, reportRuns: coldReportRuns,
          ...(Object.keys(ledgerPlan.jobs).length ? { ledgerJobs: ledgerPlan.jobs } : {}),
          ...(Object.keys(ledgerPlan.attempts).length ? { ledgerAttempts: ledgerPlan.attempts } : {}),
          ...(ledgerPlan.events.length ? { ledgerEvents: ledgerPlan.events } : {}),
          ...(Object.keys(ledgerPlan.requests).length ? { ledgerRequests: ledgerPlan.requests } : {}),
          ...(coldProcessRequests.length ? { processRequests: coldProcessRequests } : {}),
          ...(coldExecutionNotices.length ? { executionNotices: coldExecutionNotices } : {}),
        });
        // Keep the small archived-request index in sync with what just moved cold. Write the file first, then
        // publish the new index in memory: a failed index write is a Phase 2 failure (hot state stays intact).
        if (Object.keys(ledgerPlan.requests).length) {
          const nextArchivedRequests = { ...this.archivedRequestsIndex, ...ledgerPlan.requests };
          this.writeArchivedRequestsIndex(nextArchivedRequests);
          this.archivedRequestsIndex = nextArchivedRequests;
        }
      } catch {
        // The archive could not be durably extended (corrupt/read-only file): keep every hot record intact and
        // skip this pass rather than deleting facts that were never saved.
        return {
          archivedJobs: 0, archivedNotices: 0, archivedCancellations: 0, archivedPptRuns: 0, archivedReportRuns: 0,
          archivedLedgerJobs: 0, archivedLedgerAttempts: 0, archivedLedgerEvents: 0, archivedLedgerRequests: 0, archivedProcessRequests: 0, archivedExecutionNotices: 0,
        };
      }
      // Phase 3: only now that the archive is durable, drop the hot copies. `commitColdArchive` persists the
      // ledger; when no ledger job moved, persist the gateway arrays ourselves.
      this.state.jobs = remainingJobs;
      this.state.notices = remainingNotices;
      this.state.executionCancellations = remainingCancellations;
      if (this.state.pptDeliveries?.runs) this.state.pptDeliveries.runs = remainingPptRuns;
      this.state.reportReviews = remainingReportRuns;
      this.state.processRequests = remainingProcessRequests;
      this.state.executionNotices = remainingExecutionNotices;
      if (ledgerPlan.jobIds.length) { this.ledger.commitColdArchive(ledgerPlan.jobIds); this.telemetryLedgerEpoch += 1; } else this.save();
      }
    }
    // Archiving is a durable checkpoint: make the trimmed hot state (and any pending write) hit disk now.
    this.flush();
    return archivedCount;
  }

  private invalidateTargetTransport(remote: string, endpoint: string | undefined, connectionId: string, connectionVersion: number): void {
    const configured = this.config.remotes[remote];
    const resolvedUrl = endpoint ?? configured?.url;
    if (resolvedUrl) this.clients.delete(`${remote}:${resolvedUrl}`);
    this.probeCards.delete(`${connectionId}:${connectionVersion}`);
  }

  /**
   * Perform a real HTTP Agent Card resolution against the remote origin.
   * `@a2a-js/sdk`'s `client.getAgentCard()` returns its in-memory `this.agentCard` without touching the
   * network when `extendedAgentCard` is unset, so reusing `this.clients` would mask a downed host forever.
   */
  private async fetchLiveAgentCard(remote: string, pinnedEndpoint?: string, timeoutMs = 5_000) {
    const configured = this.config.remotes[remote];
    if (!configured) throw new Error(`Unknown remote: ${remote}`);
    const config = { ...configured, url: pinnedEndpoint ?? configured.url };
    const clientKey = `${remote}:${config.url}`;
    const fetchImpl: typeof fetch = async (input, init) => {
      if (this.closed) throw new Error('Gateway is closed');
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin !== new URL(config.url).origin) throw new Error('Agent Card endpoint must use the configured remote origin');
      const controller = new AbortController();
      this.controllers.add(controller);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs), ...(init?.signal ? [init.signal] : [])]);
      try {
        return await fetch(input, { ...init, signal, redirect: 'error' });
      } finally {
        this.controllers.delete(controller);
      }
    };
    try {
      return await new DefaultAgentCardResolver({ fetchImpl }).resolve(config.url);
    } catch (error) {
      this.clients.delete(clientKey);
      throw error;
    }
  }

  private async probeTarget(targetId: string, options: { force?: boolean } = {}) {
    const target = this.targets.getTarget(targetId), connection = this.targets.getConnection(target.connectionId);
    if (!target.enabled || !connection.enabled || target.kind === 'workflow') return this.targets.invoke('execution_target_probe', { targetId });
    const checkedAt = new Date().toISOString(), baseTtl = connection.probePolicy?.ttlMs ?? 60_000;
    const timeoutMs = connection.probePolicy?.timeoutMs ?? 5_000;
    const checkedScope = ['agent_card']; let connectionStatus: 'reachable' | 'unreachable' = 'reachable';
    let targetStatus: 'ready' | 'misconfigured' | 'unavailable' = 'ready'; let reasonCode: string | undefined;
    let diagnostic: ReturnType<typeof classifyProbeError> | undefined;
    try {
      const key = `${connection.connectionId}:${connection.connectionVersion}`;
      let probe = options.force ? undefined : this.probeCards.get(key);
      if (!probe || probe.until <= Date.now()) {
        const result = this.fetchLiveAgentCard(connection.remote, connection.endpoint, timeoutMs);
        probe = { until: Date.now() + baseTtl, result };
        this.probeCards.set(key, probe);
        // Never pin a rejected probe for `baseTtl`; explicit re-probes must observe recovery immediately,
        // while automatic `reconcile()` backoff is governed by `health.validUntil` below.
        void result.catch(() => { if (this.probeCards.get(key) === probe) this.probeCards.delete(key); });
      }
      await probe.result;
      if (target.binding.cwd) {
        const report = await this.preflight(connection.remote, { cwd: target.binding.cwd,
          ...(target.binding.allowedDirectories ? { allowedDirectories: target.binding.allowedDirectories } : {}) }, connection.endpoint);
        checkedScope.push('cwd_realpath_permissions', ...(target.binding.allowedDirectories ? ['directory_scope'] : []));
        if (!report.ok) { targetStatus = 'misconfigured'; reasonCode = 'remote_preflight_failed'; }
      }
    } catch (error) {
      connectionStatus = 'unreachable'; targetStatus = 'unavailable'; reasonCode = 'read_only_probe_failed';
      // Keep the original cause as a bounded, redacted diagnostic instead of collapsing every
      // failure (5s timeout, ECONNREFUSED, DNS, HTTP status) into one indistinguishable code.
      diagnostic = classifyProbeError(error);
      checkedScope.push(`probe_failure:${diagnostic.kind}`);
      if (diagnostic.httpStatus !== undefined) checkedScope.push(`probe_http_status:${diagnostic.httpStatus}`);
      if (diagnostic.code) checkedScope.push(`probe_error_code:${diagnostic.code}`);
      console.error(`[a2a-gateway] probeTarget failed ${JSON.stringify({ targetId, connectionId: target.connectionId,
        reasonCode, kind: diagnostic.kind, ...(diagnostic.httpStatus !== undefined ? { httpStatus: diagnostic.httpStatus } : {}),
        ...(diagnostic.code ? { code: diagnostic.code } : {}), detail: diagnostic.detail })}`);
    }
    const failureKey = `${targetId}:${target.configVersion}:${connection.connectionVersion}`;
    const failureCount = targetStatus === 'ready' ? 0 : (this.probeFailures.get(failureKey) ?? 0) + 1;
    this.probeFailures.set(failureKey, failureCount);
    const ttl = targetStatus === 'ready' ? baseTtl : Math.min(this.config.probeRecovery.maxFailureTtlMs, baseTtl * 2 ** Math.min(failureCount, 6));
    const health = { targetId, configVersion: target.configVersion, connectionId: target.connectionId,
      connectionVersion: connection.connectionVersion, checkedAt, validUntil: new Date(Date.now() + ttl).toISOString(), checkedScope,
      connectionStatus, targetStatus, failureCount, ...(reasonCode ? { reasonCode } : {}) };
    this.targets.recordProbe(health);
    return { ...this.targets.invoke('execution_target_probe', { targetId }) as any, performed: true, health,
      ...(diagnostic ? { diagnostic } : {}),
      unverified: ['arbitrary_task_success', 'model_quota', ...(target.binding.agentPreset ? ['preset_existence'] : [])] };
  }
  /**
   * Cached-unavailable targets fail every dispatch for the whole exponential TTL window (up to 10
   * minutes). A single transient 5s timeout should not cause minutes of blind collisions: attempt
   * ONE forced re-probe before dispatch, rate limited and single-flight so a storm of callers can
   * never hammer a dead host. If the host recovered, `recordProbe` flips health to ready and the
   * caller's `resolve()` succeeds; if not, the cached failure (with its fresh diagnostic) stands.
   */
  private async reprobeBeforeDispatch(targetId: string): Promise<void> {
    const policy = this.config.probeRecovery;
    if (!policy.enabled || this.closed) return;
    const health = this.targets.getHealth(targetId);
    if (!health || health.reasonCode !== 'read_only_probe_failed') return;
    const inFlight = this.probeRecoveryInFlight.get(targetId);
    if (inFlight) { await inFlight; return; }
    const last = this.probeRecoveryLastAt.get(targetId) ?? Number.NEGATIVE_INFINITY;
    if (this.now() - last < policy.minIntervalMs) return;
    this.probeRecoveryLastAt.set(targetId, this.now());
    const attempt = (async () => { try { await this.probeTarget(targetId, { force: true }); } catch { /* diagnostics are logged inside probeTarget */ } })();
    this.probeRecoveryInFlight.set(targetId, attempt);
    try { await attempt; } finally { if (this.probeRecoveryInFlight.get(targetId) === attempt) this.probeRecoveryInFlight.delete(targetId); }
  }
  private client(remote: string, pinnedEndpoint?: string): Promise<Client> {
    const configured = this.config.remotes[remote];
    if (!configured) throw new Error(`Unknown remote: ${remote}`);
    const config = { ...configured, url: pinnedEndpoint ?? configured.url }, key = `${remote}:${config.url}`;
    let pending = this.clients.get(key);
    if (!pending) {
      const fetchImpl: typeof fetch = async (input, init) => {
        if (this.closed) throw new Error('Gateway is closed');
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.origin !== new URL(config.url).origin) throw new Error('Agent Card endpoint must use the configured remote origin');
        const controller = new AbortController();
        this.controllers.add(controller);
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(this.config.clientTimeoutMs), ...(init?.signal ? [init.signal] : [])]);
        try {
          const response = await fetch(input, { ...init, signal, redirect: 'error' });
          if (response.headers.get('x-1agents-dispatch-rejected') === '1') {
            const payload = await response.json().catch(() => ({})) as { error?: unknown; code?: unknown; category?: unknown };
            const validCategories = new Set(['quota', 'rate_limit', 'http_429', 'http_5xx', 'timeout', 'auth']);
            const category = typeof payload.category === 'string' && validCategories.has(payload.category)
              ? (payload.category as 'quota' | 'rate_limit' | 'http_429' | 'http_5xx' | 'timeout' | 'auth')
              : (response.status === 429 ? 'http_429' : response.status >= 500 ? 'http_5xx' : 'auth');
            const code = typeof payload.code === 'string' && payload.code ? payload.code : `HTTP_${response.status}`;
            const message = typeof payload.error === 'string' && payload.error ? payload.error : `HTTP ${response.status} dispatch rejected`;
            throw new A2ADispatchRejectedError(response.status, code, category, message);
          }
          return response;
        }
        finally { this.controllers.delete(controller); }
      };
      pending = new ClientFactory({ transports: [new JsonRpcTransportFactory({ fetchImpl })],
        cardResolver: new DefaultAgentCardResolver({ fetchImpl }), clientConfig: { polling: true } }).createFromUrl(config.url);
      this.clients.set(key, pending);
      void pending.catch(() => { if (this.clients.get(key) === pending) this.clients.delete(key); });
    }
    return pending;
  }
  private auth(remote: string) { return { serviceParameters: { Authorization: `Bearer ${this.config.remotes[remote]!.token}` } }; }
  private async preflight(remote: string, input: z.output<typeof a2aPreflightInputSchema>, pinnedEndpoint?: string) {
    const configured = this.config.remotes[remote];
    const config = configured ? { ...configured, url: pinnedEndpoint ?? configured.url } : undefined;
    if (!config) throw new Error(`Unknown remote: ${remote}`);
    const url = await this.hostRoute(remote, config.url, '/preflight');
    const controller = new AbortController(); this.controllers.add(controller);
    try {
      const response = await fetch(url, { method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.token}` },
        body: JSON.stringify(input), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]) });
      if (!response.ok) { await response.body?.cancel(); throw new Error(`Remote preflight failed (HTTP ${response.status})`); }
      return a2aPreflightReportSchema.parse(await response.json());
    } finally { this.controllers.delete(controller); }
  }
  /** Clear the short-TTL in-memory remote option-catalog cache used by dispatch/continue preflight. */
  clearOptionCatalogCache(): void {
    this.optionCatalogCache.clear();
  }

  /**
   * Query the remote host's read-only option catalog with a short TTL cache and safe degradation.
   * - Explicit unknown/unsupported preset responses are returned as `unknown_preset` (never degraded).
   * - Route-unsupported (404-plain/405/501) falls back to `/model-catalog` for `standard`, or to a
   *   previously observed task `optionCatalog` on `execution_continue`.
   * - Timeouts, network errors, and 5xx responses safely degrade to `unavailable` so normal dispatches proceed.
   */
  private async fetchOptionCatalogForPreflight(
    remote: string,
    pinnedEndpoint: string | undefined,
    agentPreset: string | undefined,
    cwd: string | undefined,
    previousCatalog?: A2AOptionCatalog,
  ): Promise<OptionCatalogLookupResult> {
    const configured = this.config.remotes[remote];
    if (!configured) return { status: 'unavailable', reason: 'unknown_remote' };
    const endpointUrl = pinnedEndpoint ?? configured.url;
    const presetKey = agentPreset ?? 'standard';
    const key = optionCatalogCacheKey(remote, endpointUrl, agentPreset);
    const result = await this.optionCatalogCache.getOrFetch(key, async () => {
      const timeoutMs = this.config.optionCatalogTimeoutMs;
      const controller = new AbortController();
      this.controllers.add(controller);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<OptionCatalogLookupResult>(resolve => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ status: 'unavailable', reason: 'timeout' });
        }, timeoutMs);
        timer.unref?.();
      });
      const attempt = (async (): Promise<OptionCatalogLookupResult> => {
        try {
          if (this.closed || controller.signal.aborted) return { status: 'unavailable', reason: 'aborted' };
          const optionUrl = await this.hostRoute(remote, endpointUrl, '/option-catalog');
          if (this.closed || controller.signal.aborted) return { status: 'unavailable', reason: 'aborted' };
          const response = await fetch(optionUrl, {
            method: 'POST',
            redirect: 'error',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${configured.token}` },
            body: JSON.stringify({
              ...(agentPreset !== undefined ? { agentPreset } : {}),
              ...(cwd !== undefined ? { cwd } : {}),
            }),
            signal: controller.signal,
          });
          if (response.ok) {
            const parsed = a2aOptionCatalogSchema.safeParse(await response.json().catch(() => undefined));
            if (parsed.success) return { status: 'ok', catalog: parsed.data };
            return { status: 'unavailable', reason: 'invalid_catalog_payload' };
          }
          if (response.status === 400 || response.status === 404 || response.status === 422) {
            const payload = await response.json().catch(() => undefined);
            const classified = classifyUnknownPresetError(payload);
            if (classified.isUnknownPreset) {
              return {
                status: 'unknown_preset',
                preset: presetKey,
                ...(classified.message ? { message: classified.message } : {}),
                ...(classified.availablePresets ? { availablePresets: classified.availablePresets } : {}),
              };
            }
          } else {
            await response.body?.cancel().catch(() => {});
          }
          const unsupportedRoute = response.status === 404 || response.status === 405 || response.status === 501;
          if (!unsupportedRoute || presetKey !== 'standard') {
            return { status: 'unavailable', reason: `http_${response.status}` };
          }
          if (this.closed || controller.signal.aborted) return { status: 'unavailable', reason: 'aborted' };
          const modelUrl = await this.hostRoute(remote, endpointUrl, '/model-catalog');
          const modelResp = await fetch(modelUrl, {
            method: 'POST',
            redirect: 'error',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${configured.token}` },
            body: '{}',
            signal: controller.signal,
          });
          if (!modelResp.ok) {
            await modelResp.body?.cancel().catch(() => {});
            return { status: 'unavailable', reason: `model_catalog_http_${modelResp.status}` };
          }
          const parsedModel = a2aModelCatalogSchema.safeParse(await modelResp.json().catch(() => undefined));
          if (!parsedModel.success) return { status: 'unavailable', reason: 'invalid_model_catalog_payload' };
          return {
            status: 'ok',
            catalog: {
              kind: 'standard',
              preset: 'standard',
              default: parsedModel.data.default,
              groups: parsedModel.data.groups,
            },
          };
        } catch {
          return { status: 'unavailable', reason: 'network_or_timeout' };
        }
      })();
      void attempt.catch(() => {});
      try {
        return await Promise.race([attempt, deadline]);
      } finally {
        if (timer) clearTimeout(timer);
        this.controllers.delete(controller);
      }
    });
    if (result.status === 'unavailable' && previousCatalog && previousCatalog.preset === presetKey) {
      return { status: 'ok', catalog: structuredClone(previousCatalog), fromCache: true };
    }
    return result;
  }

  /** Standard routes on the execution host. Does not create a session or send a prompt. */
  private async modelCatalog(remote: string) {
    const config = this.config.remotes[remote];
    if (!config) throw new Error(`Unknown remote: ${remote}`);
    const url = await this.hostRoute(remote, config.url, '/model-catalog');
    const controller = new AbortController(); this.controllers.add(controller);
    try {
      const response = await fetch(url, { method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.token}` },
        body: '{}', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]) });
      if (!response.ok) { await response.body?.cancel(); throw new Error(`Remote model catalog failed (HTTP ${response.status})`); }
      return a2aModelCatalogSchema.parse(await response.json());
    } finally { this.controllers.delete(controller); }
  }
  /** Host extensions sit beside the JSONRPC endpoint the remote advertises, and only on its configured origin. */
  private async hostRoute(remote: string, base: string, suffix: string): Promise<URL> {
    const client = await this.client(remote, base), card = await client.getAgentCard(this.auth(remote));
    const endpoint = card.supportedInterfaces.find(value => value.protocolBinding === 'JSONRPC')?.url;
    if (!endpoint) throw new Error('Remote does not advertise a JSONRPC endpoint');
    const url = new URL(endpoint);
    if (url.origin !== new URL(base).origin || url.username || url.password) throw new Error('Host endpoint must use the configured remote origin');
    url.pathname = `${url.pathname.replace(/\/$/, '')}${suffix}`; url.search = ''; url.hash = '';
    return url;
  }
  /**
   * Read-only lookup for an A2A task by gateway attemptId (with jobId guard). Used to recover
   * `submission_unknown` attempts whose sendMessage timed out after the remote host had already
   * accepted the Task. Returns `undefined` on 404/405 (older hosts), `{ found: false }`, or any
   * mismatch so callers stay strictly fail-closed.
   */
  private async lookupRemoteTaskByAttempt(remote: string, attemptId: string, jobId: string, pinnedEndpoint?: string): Promise<Task | undefined> {
    const configured = this.config.remotes[remote];
    const config = configured ? { ...configured, url: pinnedEndpoint ?? configured.url } : undefined;
    if (!config) return undefined;
    const url = await this.hostRoute(remote, config.url, '/tasks/lookup');
    url.searchParams.set('attemptId', attemptId);
    url.searchParams.set('jobId', jobId);
    const controller = new AbortController(); this.controllers.add(controller);
    try {
      const response = await fetch(url, {
        method: 'GET',
        redirect: 'error',
        headers: { Authorization: `Bearer ${config.token}` },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]),
      });
      if (!response.ok) { await response.body?.cancel(); return undefined; }
      const payload = await response.json() as { found?: unknown; task?: unknown };
      if (payload?.found !== true || !payload.task || typeof payload.task !== 'object') return undefined;
      const task = Task.fromJSON(payload.task);
      if (typeof task.id !== 'string' || !task.id.trim() || typeof task.contextId !== 'string' || !task.contextId.trim()) return undefined;
      const meta = task.metadata?.['1agents'] as {
        attemptId?: unknown;
        execution?: { attemptId?: unknown; jobId?: unknown };
      } | undefined;
      if (typeof meta?.execution?.jobId === 'string' && meta.execution.jobId !== jobId) return undefined;
      if (typeof meta?.execution?.attemptId === 'string' && meta.execution.attemptId !== attemptId) return undefined;
      const byMeta = meta?.execution?.attemptId === attemptId || meta?.attemptId === attemptId;
      const byHistory = task.history.some(
        message => message.role === Role.ROLE_USER
          && (message.messageId === attemptId || message.messageId.startsWith(`${attemptId}-fb`)),
      );
      if (!byMeta && !byHistory) return undefined;
      return task;
    } finally { this.controllers.delete(controller); }
  }
  /** One verified artifact, read from the host that produced it and checked against the recorded receipt again here. */
  /** The execution host replaced a finished task's result (manual takeover): read it now rather than wait for a webhook. */
  async refreshWorkbenchTask(jobId: string) {
    this.workbenchTask(jobId);
    await Promise.allSettled(this.state.jobs.filter(raw => raw.ledgerJobId === jobId).map(raw => this.refresh(raw)));
    return this.workbenchTask(jobId);
  }
  /** A person sends a failed task another round in its own session. */
  async continueWorkbenchTask(jobId: string, prompt: string) {
    const task = this.workbenchTask(jobId);
    if (!task.canContinue) throw new Error('只有执行失败的任务可以在这里继续。');
    await this.invoke('execution_continue', { originSessionId: task.originSessionId, jobId, input: { prompt }, initiatedBy: { kind: 'person' } });
    return this.workbenchTask(jobId);
  }
  /** A person marks the task's current result as read (已阅). This is the acceptance the conventions wait for. */
  async acceptWorkbenchTask(jobId: string, note?: string, via: 'page' | 'relay' = 'page') {
    const task = this.workbenchTask(jobId);
    if (!task.canAccept) throw new Error('只有已完成、还没有结论的任务可以标记已阅。');
    // A gate belongs to the person it names; the page may not decide it for someone else.
    const reviewer = this.gateReviewer('acceptance');
    if (reviewer !== this.config.workbench!.reviewerId) throw new Error(`这道验收关口的负责人是 ${reviewer}。`);
    // §5.1 item 6: a vertical queue job never writes the shared acceptance(). It goes through the queue's
    // dedicated whole-contract mutation, which requires EVERY item review to be `accepted` first and
    // refuses a second acceptance for the same aggregate revision.
    const queueJob = this.ledger.get(task.originSessionId, jobId);
    if (queueJob.asyncTodoQueueId) {
      this.ledger.acceptAsyncTodoQueueJob(task.originSessionId, jobId, {
        decidedBy: { kind: 'person', id: reviewer, via }, ...(note ? { note } : {}),
        attemptId: task.currentAttemptId,
      });
      continueByConvention(this.ledger, task.originSessionId, jobId);
      this.noticeDecision(task.title ?? jobId, `验收通过（${via === 'page' ? '网关页面' : '宿主转发'}）`,
        queueJob.queueDelivery?.resultRevision, queueJob.queueDelivery?.resultDigest);
      this.flush();
      const isolation = await this.finalizeWorktreeIsolation(task.originSessionId, jobId);
      return { ...this.workbenchTask(jobId), ...(isolation ? { isolation } : {}) };
    }
    const result = this.ledger.getAttempt(task.currentAttemptId).result!;
    this.ledger.acceptance(task.originSessionId, jobId, { attemptId: task.currentAttemptId, resultRevision: result.resultRevision!, resultDigest: result.resultDigest!,
      reviewStatus: 'accepted', ...(note ? { note } : {}), decidedBy: { kind: 'person', id: reviewer, via } });
    // Same rule as the A2A acceptance: an accepted result makes the one convention that waited for it hold.
    // This only records the edge; opening the next task stays a separate, explicit submit.
    continueByConvention(this.ledger, task.originSessionId, jobId);
    this.noticeDecision(task.title ?? jobId, `验收通过（${via === 'page' ? '网关页面' : '宿主转发'}）`, result.resultRevision, result.resultDigest);
    // A human acceptance is a durable business decision: land it before the response is returned.
    this.flush();
    const isolation = await this.finalizeWorktreeIsolation(task.originSessionId, jobId);
    return { ...this.workbenchTask(jobId), ...(isolation ? { isolation } : {}) };
  }
  /**
   * Tell the person a decision was written in their name.
   *
   * The gateway cannot prove a click happened: a caller that runs as the same user can read the relay
   * secret and post the same request a page would. The banner is the check that does not depend on
   * that secret — if the person did not just decide this, they see it now instead of at review time.
   */
  private noticeDecision(title: string, what: string, revision?: string, digest?: string) {
    const config = this.config.workbench;
    if (!config?.desktopNotifications) return;
    const version = revision ? `版本 ${revision}${digest ? `（${digest.slice(0, 8)}）` : ''}` : '';
    notifyDesktop(`工作台决定 · ${title}`.slice(0, 120),
      [what, version, '若不是你本人操作，请立即核对'].filter(Boolean).join('；').slice(0, 240), config.publicBaseUrl);
  }
  async workbenchArtifact(jobId: string, sha256: string): Promise<{ content: Buffer; name: string; mediaType?: string }> {
    const detail = this.workbenchTask(jobId);
    for (const raw of this.state.jobs) {
      if (raw.ledgerJobId !== jobId) continue;
      const result = Task.fromJSON(raw.task).metadata?.['1agents']?.result as Partial<A2AResultMetadata> | undefined;
      const artifact = result?.artifacts?.find(item => item.sha256 === sha256);
      if (!artifact) continue;
      const config = this.config.remotes[raw.remote];
      if (!config) throw new WorkbenchArtifactError(404, 'artifact-host-not-configured');
      if (artifact.size > ARTIFACT_CONTENT_LIMIT) throw new WorkbenchArtifactError(413, 'artifact-too-large');
      const controller = new AbortController(); this.controllers.add(controller);
      try {
        const url = await this.hostRoute(raw.remote, config.url, '/artifacts/content');
        const response = await fetch(url, { method: 'POST', redirect: 'error',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.token}` },
          body: JSON.stringify({ taskId: raw.taskId, path: artifact.path, sha256 }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]) });
        if (!response.ok) {
          await response.body?.cancel();
          // An older host has no such route; everything else keeps the host's own verdict.
          throw new WorkbenchArtifactError(response.status === 409 || response.status === 413 ? response.status : 404,
            response.status === 404 || response.status === 409 || response.status === 413 ? 'artifact-unavailable-on-host' : 'artifact-host-unsupported');
        }
        const content = Buffer.from(await response.arrayBuffer());
        if (content.length !== artifact.size || createHash('sha256').update(content).digest('hex') !== sha256) {
          throw new WorkbenchArtifactError(409, 'artifact-digest-mismatch');
        }
        return { content, name: path.basename(artifact.path), ...(artifact.mediaType ? { mediaType: artifact.mediaType } : {}) };
      } catch (error) {
        if (error instanceof WorkbenchArtifactError) throw error;
        throw new WorkbenchArtifactError(502, 'artifact-host-unreachable');
      } finally { this.controllers.delete(controller); }
    }
    // Not a live task artifact: fall back to a step-frozen artifact of this authorized job. The file is read
    // straight from a safe root (stepRuntime.cwd, the attempt's snapshot cwd, or the case artifact space),
    // with the same non-escape + digest invariants as a host artifact.
    const job = this.ledger.get(detail.originSessionId, jobId);
    const frozen = (job.steps ?? []).flatMap(step => step.frozenArtifacts ?? []).find(item => item.digest === sha256);
    if (frozen) {
      const found = this.readFrozenStepArtifact(job, frozen, sha256);
      if (found) return found;
    }
    throw new WorkbenchArtifactError(404, 'artifact-not-found');
  }
  /** Safe read roots for a step-frozen artifact, in order: runtime cwd, the attempt's snapshot cwd, the case space. */
  private stepArtifactRoots(job: LedgerJob): string[] {
    const roots: string[] = [];
    if (job.stepRuntime?.cwd) roots.push(job.stepRuntime.cwd);
    let snapshotCwd: unknown;
    try { snapshotCwd = this.ledger.getAttempt(job.currentAttemptId).targetSnapshot?.cwd; } catch { /* attempt may be pruned */ }
    if (typeof snapshotCwd === 'string' && snapshotCwd) roots.push(snapshotCwd);
    if (job.caseId) {
      const space = this.ledger.artifactSpace(job.originSessionId, job.caseId);
      if (space?.root) roots.push(space.root);
    }
    return [...new Set(roots)];
  }
  /**
   * Read one step-frozen artifact by digest from the first safe root that holds it. Rejects `..` traversal,
   * symlink escapes and non-regular files (→ not found), refuses oversize bytes (413), and re-hashes the disk
   * bytes so a modified file is refused as `artifact-digest-mismatch` (409) — never served stale.
   */
  private readFrozenStepArtifact(job: LedgerJob, item: FrozenStepArtifact, sha256: string): { content: Buffer; name: string; mediaType?: string } | undefined {
    for (const root of this.stepArtifactRoots(job)) {
      let realRoot: string;
      try { realRoot = realpathSync(root); } catch { continue; }
      const target = path.isAbsolute(item.path) ? item.path : path.resolve(realRoot, item.path);
      const rel = path.relative(realRoot, target);
      if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
      let linkStat;
      try { linkStat = lstatSync(target); } catch { continue; }
      if (linkStat.isSymbolicLink()) continue;
      let realTarget: string;
      try { realTarget = realpathSync(target); } catch { continue; }
      const realRel = path.relative(realRoot, realTarget);
      if (!realRel || realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) continue;
      let info;
      try { info = statSync(realTarget); } catch { continue; }
      if (!info.isFile()) continue;
      if (info.size > ARTIFACT_CONTENT_LIMIT) throw new WorkbenchArtifactError(413, 'artifact-too-large');
      let fd: number | undefined;
      let content: Buffer;
      try {
        fd = openSync(realTarget, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
        content = readFileSync(fd);
      } catch { continue; }
      finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* already closed */ } } }
      if (content.length > ARTIFACT_CONTENT_LIMIT) throw new WorkbenchArtifactError(413, 'artifact-too-large');
      if (createHash('sha256').update(content).digest('hex') !== sha256) throw new WorkbenchArtifactError(409, 'artifact-digest-mismatch');
      return { content, name: path.basename(item.path), ...(item.mediaType ? { mediaType: item.mediaType } : {}) };
    }
    return undefined;
  }
  private async checkDispatch(remote: string, cwd: string, requirements?: z.output<typeof a2aPreflightRequirementsSchema>, pinnedEndpoint?: string): Promise<void> {
    if (!requirements) return;
    const report = await this.preflight(remote, { cwd, ...requirements }, pinnedEndpoint);
    if (!report.ok) throw new Error(`Remote preflight rejected dispatch: ${report.checks.filter(check => !check.ok).map(check => check.id).join(', ')}`);
  }
  private findArchivedJob(params: z.output<typeof taskSchema>): Job | undefined {
    if (this.storage.kind === 'sqlite') {
      return this.storage.findColdJob?.({ originSessionId: params.originSessionId, remote: params.remote, taskId: params.taskId }) as Job | undefined;
    }
    try {
      const archive = this.readArchive();
      if (archive && Array.isArray(archive.jobs)) {
        const job = archive.jobs.find((value: Job) => value.remote === params.remote && value.taskId === params.taskId && value.originSessionId === params.originSessionId);
        // Never hand out the mutable cache reference: a caller (or update()) must not poison the parsed archive.
        return job ? structuredClone(job) : undefined;
      }
    } catch {}
    return undefined;
  }
  private job(params: z.output<typeof taskSchema>): Job {
    const job = this.state.jobs.find(value => value.remote === params.remote && value.taskId === params.taskId && value.originSessionId === params.originSessionId)
      ?? this.findArchivedJob(params);
    if (!job) throw new Error('Task not found for this origin session');
    return job;
  }
  private view(job: Job) {
    const task = Task.fromJSON(job.task);
    const meta = task.metadata?.['1agents'] as { sessionId?: string; preflight?: unknown; result?: unknown; capacity?: unknown; taskSlot?: unknown; processSlot?: unknown; resumed?: unknown; restoreMethod?: unknown; provider?: unknown; model?: unknown } | undefined;
    const result = job.attemptId ? this.ledger.getAttempt(job.attemptId).result : undefined;
    const failure = failureOf(task);
    return { remote: job.remote, taskId: job.taskId, contextId: job.contextId, originSessionId: job.originSessionId,
      ...(job.ledgerJobId ? { jobId: job.ledgerJobId, attemptId: job.attemptId, sourceId: this.ledger.sourceId } : {}),
      cwd: job.cwd, agentPreset: job.agentPreset, sessionId: meta?.sessionId ?? job.sessionId,
      preflight: meta?.preflight, resultMetadata: meta?.result,
      ...(failure ? { error: failure } : {}),
      ...(meta?.capacity ? { capacity: meta.capacity } : {}),
      ...(meta?.taskSlot ? { taskSlot: meta.taskSlot } : {}),
      ...(meta?.processSlot ? { processSlot: meta.processSlot } : {}),
      ...(meta?.resumed === true ? { resumed: true } : {}),
      // Load and resume are one reattach; they differ only in whether the host replayed the transcript to its client.
      ...(meta?.resumed === true && (meta.restoreMethod === 'session/load' || meta.restoreMethod === 'session/resume') ? { historyReplayed: meta.restoreMethod === 'session/load' } : {}),
      ...(typeof meta?.provider === 'string' && typeof meta.model === 'string' ? { provider: meta.provider, model: meta.model } : {}),
      ...(job.lifecycle ? { lifecycle: job.lifecycle } : {}),
      ...(job.sessionState ? { sessionState: job.sessionState } : {}),
      ...(job.processReleased !== undefined ? { processReleased: job.processReleased } : {}),
      resultRevision: result?.resultRevision, resultDigest: result?.resultDigest,
      state: taskState(job), result: resultText(task), artifactLinks: artifactLinks(task), checkedAt: job.checkedAt, stale: Boolean(job.stale) };
  }
  private resultObservation(task: Task): LedgerObservation {
    const meta = task.metadata?.['1agents'] as { result?: A2AResultMetadata; manualRecovery?: unknown; sessionId?: unknown } | undefined;
    const metadata = meta?.result;
    const failure = failureOf(task);
    const state = wire(task).status?.state;
    const backendSessionId = typeof meta?.sessionId === 'string' && meta.sessionId.trim() ? meta.sessionId.trim() : undefined;
    const allowManualRecovery = meta?.manualRecovery === true && state === 'TASK_STATE_COMPLETED';
    // PR-T2: the execution host's authoritative usage travels in the result metadata. Map it onto the
    // ledger's attempt metrics verbatim — the gateway associates and projects, it never estimates. An
    // absent sample stays absent, so `executedTokens` is 0 only when the host really reported nothing.
    const usage = metadata?.usage;
    const metrics: AttemptMetrics | undefined = usage
      ? {
        ...(usage.tokens !== undefined ? { tokens: usage.tokens } : {}),
        ...(usage.cachedTokens !== undefined ? { cachedTokens: usage.cachedTokens } : {}),
        ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
        ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
        ...(usage.maxConcurrency !== undefined ? { maxConcurrency: usage.maxConcurrency } : {}),
        ...(usage.sampledAt !== undefined ? { sampledAt: usage.sampledAt } : {}),
      }
      : undefined;
    const rawText = resultText(task);
    const links = artifactLinks(task);
    let effectiveFailure = failure;
    let executionStatus = this.standardState(state);
    if (
      state === 'TASK_STATE_COMPLETED'
      && !effectiveFailure
      && !allowManualRecovery
      && (metadata?.artifacts ?? []).length === 0
      && links.length === 0
    ) {
      const banner = detectStandaloneProviderErrorText(rawText);
      if (banner) {
        const bannerFailure = safeErrorSummary({
          category: banner.category,
          code: banner.code,
          retryable: banner.retryable,
          outcomeUnknown: false,
          origin: 'a2a',
          message: banner.message,
        });
        if (bannerFailure) {
          effectiveFailure = bannerFailure;
          executionStatus = 'failed';
        }
      }
    }
    const resultSummary = effectiveFailure ? readableErrorDigest(effectiveFailure) : rawText;
    const failureReason = sanitizeFailureReason(metadata?.failureReason);
    return { executionStatus, providerState: state,
      resultSummary, artifactLinks: links,
      resultArtifacts: metadata?.artifacts ?? [], ...(metadata?.recordPath ? { structuredResultRef: metadata.recordPath } : {}),
      ...(metadata?.backgroundTasksPending ? { backgroundTasksPending: true } : {}),
      ...(failureReason ? { failureReason } : {}),
      ...(metrics && Object.keys(metrics).length > 0 ? { metrics } : {}),
      ...(backendSessionId ? { backendSessionId } : {}),
      ...(allowManualRecovery ? { allowManualRecovery: true } : {}),
      ...(effectiveFailure ? { error: effectiveFailure } : {}) };
  }
  private accept(task: Task, fields: Omit<Job, 'task' | 'taskId' | 'contextId' | 'checkedAt'>): Job {
    const target = task.metadata?.['1agents'] as Record<string, unknown> | undefined;
    const job: Job = { ...fields, taskId: task.id, contextId: task.contextId, task: wire(task), checkedAt: new Date().toISOString(),
      cwd: typeof target?.cwd === 'string' ? target.cwd : fields.cwd,
      agentPreset: typeof target?.agentPreset === 'string' ? target.agentPreset : fields.agentPreset };
    this.state.jobs.push(job);
    this.update(job, task);
    // Persist the wrapper job row. In SQLite mode the ledger delta is written by the backend and does not
    // route through save(), so without this a newly accepted job would never reach `a2a_jobs` and a restart
    // could not find it. In JSON mode this is a harmless coalesced no-op folded into the ledger write.
    this.save();
    return job;
  }
  private update(job: Job, task: Task): void {
    if (task.id !== job.taskId || task.contextId !== job.contextId) throw new Error('Remote returned a different task');
    const previous = Task.fromJSON(job.task);
    if ((terminal.has(taskState(job)) && !terminal.has(wire(task).status?.state)) ||
      Date.parse(previous.status?.timestamp ?? '') > Date.parse(task.status?.timestamp ?? '')) return;
    const beforeTask = JSON.stringify(job.task), wasStale = Boolean(job.stale);
    job.task = wire(task); job.checkedAt = new Date().toISOString(); job.stale = false;
    // A poll that returns the same task is not a substantive change: avoid rewriting the state file for it.
    let dirty = JSON.stringify(job.task) !== beforeTask || wasStale;
    const meta = task.metadata?.['1agents'] as { sessionId?: unknown } | undefined;
    if (typeof meta?.sessionId === 'string' && meta.sessionId && meta.sessionId !== job.sessionId) { job.sessionId = meta.sessionId; dirty = true; }
    if (job.sessionId && this.syncA2ALogicalSessions(job)) dirty = true;
    const state = taskState(job);
    // A job that has just entered a terminal state has nothing left to back off for.
    if (terminal.has(state)) this.refreshBackoff.delete(this.jobRefreshKey(job));
    if (job.awaitingOptions && failedStates.has(state)) { job.awaitingOptions = false; dirty = true; }
    const stepIncomplete = this.stepJobIncomplete(job);
    /** A newly persisted, owner-bound notice that must be queued on the main path, not left to `reconcile()`. */
    let immediateDelivery: { notice: RemoteAgentNotice; deliveryId: string } | undefined;
    let observed: LedgerObservation | undefined;
    let effectiveState = state;
    let suppressNotice = false;
    let deferredContinue: { prompt: string; clientRequestId: string } | undefined;
    if (job.attemptId) {
      observed = { ...this.resultObservation(task), stale: false, ...(job.routing ? { routing: job.routing } : {}),
        ...(job.sessionId ? { backendSessionId: job.sessionId } : {}) };
      if (!stepIncomplete && job.ledgerJobId && (state === 'TASK_STATE_COMPLETED' || state === 'TASK_STATE_FAILED')) {
        const applied = this.applySingleRoundCompletionPolicy(job, task, observed, state);
        if (applied.effectiveState) effectiveState = applied.effectiveState;
        if (applied.suppressNotice) suppressNotice = true;
        if (applied.deferredContinue) deferredContinue = applied.deferredContinue;
      }
      if (this.ledger.getAttempt(job.attemptId).submissionStatus !== 'accepted') this.ledger.accept(job.attemptId,
        { provider: 'a2a', remote: job.remote, endpoint: job.remoteEndpoint, taskId: task.id, contextId: task.contextId, sessionId: job.sessionId ?? task.metadata?.['1agents']?.sessionId }, observed);
      else this.ledger.observe(job.attemptId, observed);
      if (job.ledgerJobId) {
        this.freezeResultBriefForAttempt(job, observed);
        this.safeReconcileCaseNodeForJob(job.originSessionId, job.ledgerJobId);
      }
    }
    if (effectiveState === state && observed?.executionStatus === 'failed' && state === 'TASK_STATE_COMPLETED') {
      effectiveState = 'TASK_STATE_FAILED';
    }
    if (!stepIncomplete && !suppressNotice) {
      const emitted = this.emitSingleRoundTerminalNotice(job, task, effectiveState, observed?.error);
      if (emitted.created) dirty = true;
      immediateDelivery = emitted.delivery;
      const awaitingNotice = this.emitAwaitingOptionsNoticeIfNeeded(job, task, effectiveState);
      if (awaitingNotice) {
        dirty = true;
        immediateDelivery = awaitingNotice;
      }
    }
    if (!suppressNotice && job.attemptId && job.ledgerJobId) {
      const attemptFailedDelivery = this.emitAttemptFailedNoticeIfNeeded(job, task, { enqueue: false });
      if (attemptFailedDelivery) {
        immediateDelivery = attemptFailedDelivery;
        dirty = true;
      }
    }
    // Persist the wrapper job row whenever it changed. Two independent gaps make an unconditional save necessary:
    // the task snapshot can change without any core attempt fact changing (so `observe` skipped its write), and in
    // SQLite mode the ledger delta is written by the backend and never routes through save(), so `a2a_jobs.task`
    // would otherwise be skipped and a restart could roll the job back to the pre-poll snapshot. A redundant JSON
    // save() is a coalesced no-op.
    if (dirty) this.save();
    // Push the just-persisted notice to a bound owner WITHOUT waiting for the background main loop. The
    // `hasDelivery` guard keeps a repeated poll from replacing already-admitted queue text; the durable notice
    // record plus `reconcile()` stay as the retry/backfill path if this immediate attempt fails.
    if (immediateDelivery && this.sessions.healthy && this.sessions.hasBinding(job.originSessionId)) {
      try {
        if (!this.sessions.hasDelivery(job.originSessionId, immediateDelivery.deliveryId)) {
          this.sessions.enqueue({
            originSessionId: job.originSessionId,
            messageId: immediateDelivery.deliveryId,
            notice: { form: 'notice', summary: formatNoticeSummary(immediateDelivery.notice) },
            text: formatNotice(immediateDelivery.notice),
          });
        }
      } catch { /* the durable notice is already in state.notices; reconcile() backfills it */ }
      void this.sessions.reconcile().catch(() => {});
    }
    if (deferredContinue && job.ledgerJobId && !this.closed) {
      void this.invoke('execution_continue', {
        originSessionId: job.originSessionId,
        jobId: job.ledgerJobId,
        input: { prompt: deferredContinue.prompt },
        clientRequestId: deferredContinue.clientRequestId,
        initiatedBy: { kind: 'application', id: 'completion-policy' },
      }).catch(error => {
        console.error(`[a2a-gateway] completion-policy continue failed for job ${job.ledgerJobId}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    if (oneShotShouldClose(job.lifecycle, effectiveState, this.taskAcknowledged(job, effectiveState))) this.releaseOneShot(job);
    try { this.notifyTaskSubscribers(job, task, effectiveState, observed?.error); } catch { /* subscriber fan-out must not block the owner */ }
  }
  /**
   * Build and persist the single-round terminal notice for a wrapper Job. This is the ONE formula for
   * the per-attempt notice: `update()` owns it on the normal path, and `emitStepJobTerminalNoticeIfReady()`
   * calls it for a `continue` round whose step flow became terminal AFTER the wrapper task was already
   * terminal (the 9h44m silent-emission incident). Both paths share the same deterministic noticeId, so
   * whichever runs first wins and a later replay is deduped — exactly one notice per attempt.
   *
   * Returns `created: false` when the state is not actionable or an identical notice already exists;
   * `delivery` is populated only for an owner-bound notice that the caller should enqueue immediately.
   */
  private sessionReaderExecutable(): string | undefined {
    return this.config.projectDiscovery?.readerExecutable;
  }

  /** Optional Tier-1 defaults read from `<cwd>/.1agents/roles/<roleId>/profile.json`. Never throws. */
  private readRoleCompletionDefaults(roleId: string | undefined, cwd: string | undefined): {
    defaultSubmitMode?: StepSubmitMode;
    completionPolicy?: CompletionPolicyPatch;
  } | undefined {
    if (!roleId || !cwd || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(roleId) || roleId.includes('..')) return undefined;
    try {
      const cwdReal = realpathSync(path.resolve(cwd));
      const profilePath = path.join(cwd, '.1agents', 'roles', roleId, 'profile.json');
      const linkInfo = lstatSync(profilePath);
      if (!linkInfo.isFile() || linkInfo.isSymbolicLink()) return undefined;
      const profileReal = realpathSync(profilePath);
      const rel = path.relative(cwdReal, profileReal);
      if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return undefined;
      const parsed = roleSkillProfileSchema.safeParse(JSON.parse(readFileSync(profileReal, 'utf8')));
      if (!parsed.success) return undefined;
      const { defaultSubmitMode, completionPolicy } = parsed.data;
      if (!defaultSubmitMode && !completionPolicy) return undefined;
      return {
        ...(defaultSubmitMode ? { defaultSubmitMode } : {}),
        ...(completionPolicy ? { completionPolicy } : {}),
      };
    } catch { return undefined; }
  }

  /** Enforce layered `completionPolicy` and `explicit_submit` on single-round terminal updates. */
  private applySingleRoundCompletionPolicy(
    job: Job,
    task: Task,
    observed: LedgerObservation,
    state: string,
  ): { effectiveState?: string; suppressNotice?: boolean; deferredContinue?: { prompt: string; clientRequestId: string } } {
    if (!job.attemptId || !job.ledgerJobId) return {};
    let ledgerJob: ReturnType<JobLedger['get']>;
    let attempt: LedgerAttempt;
    try {
      ledgerJob = this.ledger.get(job.originSessionId, job.ledgerJobId);
      attempt = this.ledger.getAttempt(job.attemptId);
    } catch { return {}; }
    // M2 re-entry guard: once this exact attempt has queued a nudge/retry continue, a re-entrant
    // `update()` (including `execution_continue`'s own `this.refresh(previous)`) must never re-evaluate
    // it into `block` or emit a premature notice before the new round runs.
    if (attempt.completionPolicyDispatched) {
      observed.executionStatus = 'input_required';
      return { effectiveState: 'TASK_STATE_WORKING', suppressNotice: true };
    }
    const roleDefaults = this.readRoleCompletionDefaults(ledgerJob.roleId, job.cwd);
    const hasExplicitPolicy = Boolean(roleDefaults?.completionPolicy || ledgerJob.completionPolicy);
    const resolvedSubmitMode: StepSubmitMode = ledgerJob.submitMode ?? roleDefaults?.defaultSubmitMode ?? 'turn_end';
    const meta = task.metadata?.['1agents'] as { result?: A2AResultMetadata } | undefined;
    const backgroundTasksPending = meta?.result?.backgroundTasksPending === true;
    const hasActiveChildJobs = this.ledger.hasActiveChildJobs(job.originSessionId, job.ledgerJobId);
    const explicit = attempt.explicitSubmission;
    const failureReason = observed.failureReason ?? sanitizeFailureReason(meta?.result?.failureReason);
    const emptyTurn = failureReason === 'empty-turn' || failureReason === 'missing-final-answer';
    const truncated = failureReason === 'max-tokens';
    const isFailure = observed.executionStatus === 'failed' || state === 'TASK_STATE_FAILED';
    if (
      explicit === undefined
      && !backgroundTasksPending
      && !hasActiveChildJobs
      && resolvedSubmitMode !== 'explicit_submit'
      && !((isFailure || emptyTurn || truncated) && hasExplicitPolicy)
    ) {
      return {};
    }
    const policy = resolveCompletionPolicy(roleDefaults?.completionPolicy, ledgerJob.completionPolicy);
    const attribution = classifyTurnCompletionAttribution({
      submitMode: resolvedSubmitMode,
      explicitStatus: explicit?.status,
      hasProviderError: isFailure && !emptyTurn && !truncated,
      backgroundTasksPending,
      hasActiveChildJobs,
      emptyTurn,
      truncated,
    });
    const elapsedSinceBackgroundWaitMs = attempt.backgroundWaitSince
      ? Math.max(0, this.now() - Date.parse(attempt.backgroundWaitSince))
      : 0;
    const nudgesUsed = ledgerJob.attempts.reduce((max, item) => Math.max(max, item.completionPolicyNudges ?? 0), 0);
    const retriesUsed = ledgerJob.attempts.reduce((max, item) => Math.max(max, item.completionPolicyRetries ?? 0), 0);
    const decision = decideCompletionAction({
      attribution,
      policy,
      nudgesUsed,
      retriesUsed,
      // Model fallback runs at the dispatch boundary (`routing.ts`); post-turn fallback_model degrades safely to fail.
      hasFallbackRoute: false,
      elapsedSinceBackgroundWaitMs,
      explicitSummary: explicit?.summary,
      errorDetail: observed.error?.message,
      submitMode: resolvedSubmitMode,
    });
    if (decision.kind === 'keep_working') {
      this.ledger.recordCompletionPolicyState(job.attemptId, {
        completionAttribution: attribution,
        ...(attempt.backgroundWaitSince ? {} : { backgroundWaitSince: new Date(this.now()).toISOString() }),
      });
      observed.executionStatus = 'working';
      return { effectiveState: 'TASK_STATE_WORKING', suppressNotice: true };
    }
    if (decision.kind === 'nudge') {
      this.ledger.recordCompletionPolicyState(job.attemptId, {
        completionAttribution: attribution,
        completionPolicyNudges: decision.nextNudgeCount,
        completionPolicyDispatched: 'nudge',
      });
      // `input_required` lets `execution_continue` advance past `job.inFlightAttemptIds` cleanly.
      observed.executionStatus = 'input_required';
      return {
        effectiveState: 'TASK_STATE_WORKING',
        suppressNotice: true,
        deferredContinue: {
          prompt: decision.prompt,
          clientRequestId: `completion-nudge:${job.attemptId}:${decision.nextNudgeCount}`,
        },
      };
    }
    if (decision.kind === 'retry') {
      this.ledger.recordCompletionPolicyState(job.attemptId, {
        completionAttribution: attribution,
        completionPolicyRetries: decision.nextRetryCount,
        completionPolicyDispatched: 'retry',
      });
      observed.executionStatus = 'input_required';
      return {
        effectiveState: 'TASK_STATE_WORKING',
        suppressNotice: true,
        deferredContinue: {
          prompt: '上一轮异常结束，请继续完成任务并输出明确结果（如启用显式交卷请调用 task_submit）。',
          clientRequestId: `completion-retry:${job.attemptId}:${decision.nextRetryCount}`,
        },
      };
    }
    if (decision.kind === 'block') {
      this.ledger.recordCompletionPolicyState(job.attemptId, { completionAttribution: attribution });
      observed.executionStatus = 'input_required';
      observed.resultSummary = decision.detail;
      return { effectiveState: 'TASK_STATE_INPUT_REQUIRED' };
    }
    if (decision.kind === 'fail' || decision.kind === 'fallback_model') {
      this.ledger.recordCompletionPolicyState(job.attemptId, { completionAttribution: attribution });
      observed.executionStatus = 'failed';
      const detail = decision.kind === 'fail' ? decision.detail : (observed.error?.message ?? 'Provider execution failed.');
      if (!observed.error) {
        observed.error = safeErrorSummary({
          category: 'unknown',
          code: 'ACP_TURN_FAILED',
          retryable: false,
          outcomeUnknown: false,
          origin: 'a2a',
          message: detail,
        });
      }
      observed.resultSummary = detail;
      return { effectiveState: 'TASK_STATE_FAILED' };
    }
    this.ledger.recordCompletionPolicyState(job.attemptId, { completionAttribution: attribution });
    // M4: an explicit completed submission outranks standalone-banner heuristics on `TASK_STATE_COMPLETED`.
    if (attribution === 'explicit_completed' || decision.source === 'explicit_submit') {
      observed.executionStatus = 'completed';
      delete observed.error;
      if (explicit?.summary) observed.resultSummary = explicit.summary;
      return { effectiveState: 'TASK_STATE_COMPLETED' };
    }
    return {};
  }

  /** Write-once `resultBrief` on a terminal ledger attempt (best-effort; never blocks task completion). */
  private freezeResultBriefForAttempt(job: Job, observation: ReturnType<RemoteAgentGateway['resultObservation']>): string | undefined {
    if (!job.attemptId || !job.ledgerJobId) return undefined;
    let attempt: LedgerAttempt;
    try { attempt = this.ledger.getAttempt(job.attemptId); } catch { return undefined; }
    if (attempt.operation === 'legacy_import') return undefined;
    if (attempt.result?.resultBrief) return attempt.result.resultBrief;
    if (attempt.submissionStatus !== 'accepted') return undefined;
    if (!ledgerTerminalStatuses.has(attempt.executionStatus)) return undefined;
    let explicitSummary = attempt.explicitSubmission?.status === 'completed'
      ? attempt.explicitSubmission.summary
      : undefined;
    if (!explicitSummary) {
      try {
        const ticket = this.ledger.ticket(job.originSessionId, job.ledgerJobId);
        const ticketSummary = ticket.submissions?.at(-1)?.summary;
        if (ticketSummary?.trim()) explicitSummary = ticketSummary.trim();
      } catch { /* no ticket on this job */ }
    }
    const { resultBrief, meta } = generateResultBrief({
      cwd: job.cwd,
      executionStatus: attempt.executionStatus,
      ...(explicitSummary ? { explicitSummary } : {}),
      resultSummary: observation.resultSummary,
      sessionId: job.sessionId ?? (typeof observation.backendSessionId === 'string' ? observation.backendSessionId : undefined),
      resultArtifacts: observation.resultArtifacts,
      structuredResultRef: observation.structuredResultRef,
      sessionReaderExecutable: this.sessionReaderExecutable(),
      now: () => new Date(this.now()).toISOString(),
    });
    try {
      const updated = this.ledger.observe(job.attemptId, { resultBrief, resultBriefMeta: meta });
      if (!updated.persisted) return resultBrief;
    } catch { return resultBrief; }
    return resultBrief;
  }

  private noticeResultBriefForJob(job: Job): string | undefined {
    if (!job.attemptId) return undefined;
    try { return this.ledger.getAttempt(job.attemptId).result?.resultBrief; } catch { return undefined; }
  }

  private emitAwaitingOptionsNoticeIfNeeded(job: Job, task: Task, state: string): { notice: RemoteAgentNotice; deliveryId: string } | undefined {
    if (!job.awaitingOptions || !job.ledgerJobId || !job.attemptId || state !== 'TASK_STATE_INPUT_REQUIRED') return undefined;
    const resultMeta = task.metadata?.['1agents']?.result as A2AResultMetadata | undefined;
    if (!resultMeta?.optionCatalog) return undefined;
    const noticeId = createHash('sha256').update(JSON.stringify(['awaiting-options', this.ledger.sourceId, job.ledgerJobId, job.attemptId])).digest('hex');
    if (this.state.notices.some(record => record.notice.noticeId === noticeId)) return undefined;
    const deliveryId = `a2a-notice:${noticeId}`;
    const ownerBound = this.sessions.hasBinding(job.originSessionId);
    const nextStep = { action: 'continue' as const, jobId: job.ledgerJobId, required: 'selectedOptions' as const,
      hint: '请 task(action="continue", jobId, selectedOptions=...) 确认选参并正式启动；省略 selectedOptions 表示确认默认配置。' };
    const notice: RemoteAgentNotice = {
      noticeId, originSessionId: job.originSessionId, remote: job.remote, taskId: job.taskId, contextId: job.contextId,
      cwd: job.cwd, agentPreset: job.agentPreset, title: job.title, state,
      jobId: job.ledgerJobId, attemptId: job.attemptId,
      result: `任务已生成可选配置，等待确认：${nextStep.hint}`,
      awaitingOptions: { jobId: job.ledgerJobId, attemptId: job.attemptId,
        ...(this.ledger.getAttempt(job.attemptId).clientRequestId ? { clientRequestId: this.ledger.getAttempt(job.attemptId).clientRequestId } : {}), nextStep },
      createdAt: new Date().toISOString(),
    };
    this.state.notices.push({
      ...(ownerBound ? { sessionDeliveryId: deliveryId } : (job.notificationTarget ? { target: job.notificationTarget } : {})),
      notice,
    });
    return ownerBound ? { notice, deliveryId } : undefined;
  }

  private emitSingleRoundTerminalNotice(job: Job, task: Task, state: string, observedError?: SafeErrorSummary): {
    created: boolean; delivery?: { notice: RemoteAgentNotice; deliveryId: string };
  } {
    if (!actionable.has(state)) return { created: false };
    const reason = state === 'TASK_STATE_CANCELED' && job.attemptId ? this.state.executionCancellations?.[job.attemptId]?.reason : undefined;
    const failure = failureOf(task) ?? observedError;
    // An atomic task's terminal notice carries its gate verdict and gated next steps. Both come from
    // the frozen pre-dispatch spec, never from the worker's own text.
    const atomicOutcome = this.atomicTaskOutcomeOf(job, this.standardState(state), task);
    const noticeId = createHash('sha256').update(JSON.stringify([job.remote, job.taskId, state, task.status?.timestamp])).digest('hex');
    const deliveryId = `a2a-notice:${noticeId}`;
    const ownerBound = this.sessions.hasBinding(job.originSessionId);
    if (this.state.notices.some(value => value.notice.noticeId === noticeId)) return { created: false };
    const singleStepSnapshot = this.asyncTodoSnapshotForJob(job.originSessionId, job.ledgerJobId, ledgerStatusOfWireState(state));
    const meta = task.metadata?.['1agents'] as { sessionId?: unknown } | undefined;
    const sessionId = job.sessionId ?? (typeof meta?.sessionId === 'string' ? meta.sessionId : undefined);
    const resultBrief = state === 'TASK_STATE_COMPLETED' ? this.noticeResultBriefForJob(job) : undefined;
    const notice: RemoteAgentNotice = { noticeId, originSessionId: job.originSessionId, remote: job.remote, taskId: job.taskId, contextId: job.contextId,
      cwd: job.cwd, agentPreset: job.agentPreset, title: job.title, state, result: reason ? `${reason}\n\n${resultText(task)}`.trim() : resultText(task),
      ...(job.ledgerJobId ? { jobId: job.ledgerJobId } : {}),
      ...(job.attemptId ? { attemptId: job.attemptId } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(resultBrief ? { resultBrief } : {}),
      ...(artifactLinks(task).length ? { artifactLinks: artifactLinks(task) } : {}),
      ...(atomicOutcome?.atomicTaskReceipt ? { atomicTaskReceipt: atomicOutcome.atomicTaskReceipt } : {}),
      // The gate verdict is the gateway's own conclusion (execution status + frozen spec), so the
      // notice can never render "门禁：通过" for a failed round that merely carries `ok: true` in text.
      ...(atomicOutcome ? { atomicTaskGate: atomicOutcome.gate } : {}),
      ...(atomicOutcome ? { suggestedNextSteps: atomicOutcome.suggestedNextSteps } : {}),
      ...(failure ? { error: noticeErrorSummary(failure) } : {}), ...(singleStepSnapshot ? { asyncTodoSnapshot: singleStepSnapshot } : {}),
      createdAt: new Date().toISOString() };
    this.state.notices.push({
      ...(ownerBound ? { sessionDeliveryId: deliveryId } : { target: job.notificationTarget }),
      notice,
    });
    // P1: a terminal owner notice is a wake in its own right. Record it as a quiet anchor so the
    // Watchdog waits a FULL quietGraceMs after the wake (not only after the Job completion).
    if (ownerBound) this.ledger.recordAsyncTodoOwnerWake(job.originSessionId, new Date(this.now()).toISOString());
    // Main-path decoupling: a bound owner is served here and now. `reconcile()` stays the backfill path for
    // every other record, but a stalled background loop can no longer strand a finished single-step task.
    return { created: true, ...(ownerBound ? { delivery: { notice, deliveryId } } : {}) };
  }
  /** True when this wrapper job belongs to a multi-step ledger job that has not yet passed every step. */
  /**
   * True for ANY multi-step job (steps.length > 0), regardless of its folded status. This is the single guard
   * that keeps a per-step wrapper `Job`'s `update()` / `notifyTaskSubscribers` from ever emitting a second
   * notice (or `terminal` fan-out) for a multi-step job. The ONLY place a multi-step job's整单 terminal notice
   * and terminal fan-out are produced is {@link emitStepJobTerminalNoticeIfReady}.
   */
  private stepJobIncomplete(job: Job): boolean {
    if (!job.ledgerJobId) return false;
    try {
      const view = this.ledger.get(job.originSessionId, job.ledgerJobId);
      if (!view.steps?.length) return false;
      // An explicit `continue` on a fully terminal step flow (passed/canceled — the exact predicate
      // the ledger uses to follow the continue attempt) is a NEW top-level round, not a step turn of
      // the frozen flow. Let its wrapper use the normal single-round `update()` notice path (latest
      // reply text, artifact links, immediate owner wake); `emitStepJobTerminalNoticeIfReady()` defers
      // this round to the same path so a canceled-step history cannot emit a wrong all-passed notice.
      const currentAttempt = view.attempts.find(item => item.attemptId === view.currentAttemptId);
      if (stepFlowIsTerminal(view.steps)
          && job.attemptId === view.currentAttemptId
          && currentAttempt?.operation === 'continue') return false;
      return true;
    } catch { return false; }
  }
  /**
   * Owner wakeup when the CURRENT attempt folds to `failed`/`rejected` while the ledger job remains
   * non-terminal (for example a blocked step folding to `input_required`). Orthogonal to the single
   * whole-job terminal notice; deduped by `['attempt-failed', sourceId, jobId, attemptId]`.
   */
  private ledgerJobEligibleForAttemptFailedNotice(originSessionId: string, jobId: string): ReturnType<JobLedger['get']> | undefined {
    let view: ReturnType<JobLedger['get']>;
    try { view = this.ledger.get(originSessionId, jobId); } catch { return undefined; }
    if (!view.steps?.length || ledgerTerminalStatuses.has(view.executionStatus)) return undefined;
    const stub: Job = {
      remote: '', originSessionId, taskId: '', contextId: '', cwd: '', task: {}, checkedAt: '',
      ledgerJobId: jobId, attemptId: view.currentAttemptId,
    };
    if (!this.stepJobIncomplete(stub)) return undefined;
    return view;
  }
  private failureSummaryForAttempt(attempt: LedgerAttempt, task?: Task): SafeErrorSummary | undefined {
    if (task) {
      const fromTask = failureOf(task);
      if (fromTask) return fromTask;
    }
    const structured = noticeErrorSummary(attempt.error);
    if (structured) return structured;
    const diagnostic = safeErrorText(attempt.diagnostic);
    if (!diagnostic) return undefined;
    return safeErrorSummary({ category: 'unknown', message: diagnostic, retryable: false });
  }
  private stepSettledForAttemptFailedNotice(view: ReturnType<JobLedger['get']>, attempt: LedgerAttempt): boolean {
    const context = buildAttemptFailureContext(view, attempt);
    // Wait until step-driver settles `running` / `checking` (e.g. to `blocked` with `blockedReason`),
    // so deterministic noticeId dedupe never locks in a pre-settlement `job=working/step=running` body.
    return context.stepStatus !== 'running' && context.stepStatus !== 'checking';
  }
  private isHistoricalAttemptFailure(jobId: string, attempt: LedgerAttempt): boolean {
    if (this.preExistingFailedCurrentAttempts.has(`${jobId}:${attempt.attemptId}`)) return true;
    const stamp = Date.parse(attempt.updatedAt || attempt.createdAt || '');
    return Number.isFinite(stamp) && stamp < this.startedAtMs;
  }
  /**
    * Emit one attempt-failed owner notice for a ledger attempt id. Does not require a wrapper row
    * (companion `knownNotSubmitted` failures never create one).
    */
  private emitAttemptFailedNoticeForAttempt(originSessionId: string, jobId: string, attemptId: string,
    task: Task | undefined, options: { enqueue?: boolean; historicalBackfill?: boolean } = {}): { notice: RemoteAgentNotice; deliveryId: string } | undefined {
    const view = this.ledgerJobEligibleForAttemptFailedNotice(originSessionId, jobId);
    if (!view) return undefined;
    if (attemptId !== view.currentAttemptId) return undefined;
    const attempt = view.attempts.find(item => item.attemptId === attemptId);
    if (!attempt || !['failed', 'rejected'].includes(attempt.executionStatus)) return undefined;
    if (!this.stepSettledForAttemptFailedNotice(view, attempt)) return undefined;
    const noticeId = createHash('sha256').update(JSON.stringify(['attempt-failed', this.ledger.sourceId, jobId, attemptId])).digest('hex');
    if (this.state.notices.some(record => record.notice.noticeId === noticeId)) {
      this.preExistingFailedCurrentAttempts.delete(`${jobId}:${attemptId}`);
      return undefined;
    }
    const failure = this.failureSummaryForAttempt(attempt, task);
    const context = buildAttemptFailureContext(view, attempt);
    const historicalBackfill = options.historicalBackfill === true;
    const attemptFailure = {
      jobId, attemptId, attemptStatus: attempt.executionStatus, ...context,
      ...(historicalBackfill ? { historicalBackfill: true } : {}),
    };
    const wrapper = this.state.jobs.find(item => item.ledgerJobId === jobId && item.attemptId === attemptId);
    const snap = attempt.targetSnapshot;
    const notice: RemoteAgentNotice = {
      noticeId, originSessionId,
      jobId, attemptId,
      remote: wrapper?.remote ?? String(snap?.remote ?? ''),
      taskId: wrapper?.taskId ?? attempt.backendRunRef?.taskId ?? '',
      contextId: wrapper?.contextId ?? attempt.backendRunRef?.contextId ?? '',
      cwd: wrapper?.cwd ?? String(snap?.cwd ?? ''),
      ...(wrapper?.agentPreset ? { agentPreset: wrapper.agentPreset } : {}),
      ...(view.title ? { title: view.title } : {}),
      state: attempt.executionStatus === 'rejected' ? 'TASK_STATE_REJECTED' : 'TASK_STATE_FAILED',
      result: attemptFailureNoticeResult({ ...attemptFailure, ...(failure ? { failure } : {}) }),
      attemptFailure,
      ...(failure ? { error: noticeErrorSummary(failure) } : {}),
      createdAt: new Date().toISOString(),
    };
    const deliveryId = `a2a-notice:${noticeId}`;
    const ownerBound = this.sessions.hasBinding(originSessionId);
    this.state.notices.push({
      ...(ownerBound ? { sessionDeliveryId: deliveryId } : (wrapper?.notificationTarget ? { target: wrapper.notificationTarget } : {})),
      notice,
    });
    this.preExistingFailedCurrentAttempts.delete(`${jobId}:${attemptId}`);
    if (ownerBound) this.ledger.recordAsyncTodoOwnerWake(originSessionId, new Date(this.now()).toISOString());
    this.save();
    const enqueue = options.enqueue !== false;
    if (enqueue && this.sessions.healthy && ownerBound) {
      try {
        if (!this.sessions.hasDelivery(originSessionId, deliveryId)) {
          this.sessions.enqueue({ originSessionId, messageId: deliveryId,
            notice: { form: 'notice', summary: formatNoticeSummary(notice) }, text: formatNotice(notice) });
        }
      } catch { /* durable notice remains; reconcile() backfills */ }
      void this.sessions.reconcile().catch(() => {});
    }
    return { notice, deliveryId };
  }
  private emitAttemptFailedNoticeIfNeeded(job: Job, task: Task, options: { enqueue?: boolean } = {}): { notice: RemoteAgentNotice; deliveryId: string } | undefined {
    if (!job.ledgerJobId || !job.attemptId) return undefined;
    return this.emitAttemptFailedNoticeForAttempt(job.originSessionId, job.ledgerJobId, job.attemptId, task, options);
  }
  /** Check the current ledger attempt (including those without wrapper jobs) and emit attempt-failed once. */
  private emitAttemptFailedNoticeForLedgerJob(
    originSessionId: string,
    jobId: string,
    options: { allowHistoricalBackfill?: boolean } = {},
  ): { emitted: boolean; historicalBackfill: boolean } {
    const view = this.ledgerJobEligibleForAttemptFailedNotice(originSessionId, jobId);
    if (!view) return { emitted: false, historicalBackfill: false };
    const current = view.attempts.find(item => item.attemptId === view.currentAttemptId);
    if (!current || !['failed', 'rejected'].includes(current.executionStatus)) return { emitted: false, historicalBackfill: false };
    const historicalBackfill = this.isHistoricalAttemptFailure(jobId, current);
    if (historicalBackfill && options.allowHistoricalBackfill === false) return { emitted: false, historicalBackfill: true };
    const wrapper = this.state.jobs.find(item => item.ledgerJobId === jobId && item.attemptId === current.attemptId);
    const task = wrapper ? Task.fromJSON(wrapper.task) : undefined;
    const emitted = Boolean(this.emitAttemptFailedNoticeForAttempt(originSessionId, jobId, current.attemptId, task, { historicalBackfill }));
    return { emitted, historicalBackfill };
  }
  /**
   * Emit the integer-job terminal notice for a multi-step job EXACTLY ONCE (deterministic noticeId dedupe),
   * once every step passed or the job folded to canceled/failed. This is the only place a multi-step 整单
   * completion reaches the owner inbox / subscribers — per-step wrapper task completions are suppressed.
   */
  private emitStepJobTerminalNoticeIfReady(originSessionId: string, jobId: string): void {
    let view: ReturnType<JobLedger['get']>;
    try { view = this.ledger.get(originSessionId, jobId); } catch { return; }
    if (!view.steps?.length) return;
    const status = view.executionStatus;
    if (!['completed', 'canceled', 'failed', 'rejected'].includes(status)) return;
    const currentAttempt = view.attempts.find(item => item.attemptId === view.currentAttemptId);
    // Prefer the wrapper job that belongs to the current attempt: after a `continue` the same ledger
    // job has several wrapper rows, and the old round's taskId/contextId/remote must not leak into the
    // new terminal notice. Fall back to any wrapper for older single-attempt records.
    const raw = this.state.jobs.find(item => item.ledgerJobId === jobId && item.attemptId === view.currentAttemptId)
      ?? this.state.jobs.find(item => item.ledgerJobId === jobId);
    // A continue round on a terminal step flow is NOT a step-flow completion: its wrapper `update()`
    // owns the single-round terminal notice (latest reply text, artifact links), never the generic
    // all-passed text. Historically this path just returned, but the wrapper task often goes terminal
    // BEFORE the step is marked passed: `update()` then suppressed the notice (step flow not terminal
    // yet) and `refreshJobs` never revisits a terminal wrapper — the notice was stranded until an
    // explicit query. Emit the SAME single-round notice here, deduped by the identical noticeId, so
    // exactly one notice is produced whichever path gets there first.
    if (currentAttempt?.operation === 'continue' && stepFlowIsTerminal(view.steps)) {
      if (raw && terminal.has(taskState(raw))) {
        const rawTask = Task.fromJSON(raw.task);
        const rawState = taskState(raw);
        const observed = this.resultObservation(rawTask);
        const effectiveState = observed.executionStatus === 'failed' && rawState === 'TASK_STATE_COMPLETED'
          ? 'TASK_STATE_FAILED'
          : rawState;
        const emitted = this.emitSingleRoundTerminalNotice(raw, rawTask, effectiveState, observed.error);
        if (emitted.created) {
          this.save();
          if (emitted.delivery && this.sessions.healthy && this.sessions.hasBinding(originSessionId)) {
            try {
              if (!this.sessions.hasDelivery(originSessionId, emitted.delivery.deliveryId)) {
                this.sessions.enqueue({ originSessionId, messageId: emitted.delivery.deliveryId,
                  notice: { form: 'notice', summary: formatNoticeSummary(emitted.delivery.notice) },
                  text: formatNotice(emitted.delivery.notice) });
              }
            } catch { /* durable notice is already persisted; reconcile() backfills it */ }
            void this.sessions.reconcile().catch(() => {});
          }
        }
      }
      return;
    }
    // Async Todo v1: a vertical queue's terminal notice is bound to its AGGREGATE delivery revision, so
    // a person rollback → re-run (d1 → d2) produces a fresh notice while a traditional multi-step job
    // keeps its historical `['step-job-terminal', sourceId, jobId, status]` identity byte for byte.
    const noticeKey = view.queueDelivery
      ? ['step-job-terminal', this.ledger.sourceId, jobId, status, view.queueDelivery.resultRevision]
      : ['step-job-terminal', this.ledger.sourceId, jobId, status];
    const noticeId = createHash('sha256').update(JSON.stringify(noticeKey)).digest('hex');
    if (this.state.notices.some(record => record.notice.noticeId === noticeId)) return;
    const attempt = currentAttempt;
    const snap = attempt?.targetSnapshot as { remote?: unknown; cwd?: unknown } | undefined;
    const result = status === 'completed' ? '全部步骤已通过' : status === 'canceled' ? '任务已中止' : '任务失败';
    const taskStateValue = status === 'completed' ? 'TASK_STATE_COMPLETED' : status === 'canceled' ? 'TASK_STATE_CANCELED' : 'TASK_STATE_FAILED';
    // Async Todo v1 (§4.2/§4.3): an OWNER terminal notice of a bound Job may carry the board snapshot,
    // gated by the bound todos' `wakePolicy`. The subscriber copies below never receive it (A27).
    const asyncTodoSnapshot = this.asyncTodoSnapshotForJob(originSessionId, jobId, status);
    const sessionId = raw?.sessionId ?? attempt?.backendRunRef?.sessionId;
    const resultBrief = status === 'completed' ? attempt?.result?.resultBrief : undefined;
    const notice: RemoteAgentNotice = {
      noticeId, originSessionId,
      jobId,
      attemptId: view.currentAttemptId,
      ...(sessionId ? { sessionId } : {}),
      ...(resultBrief ? { resultBrief } : {}),
      remote: raw?.remote ?? String(snap?.remote ?? ''),
      taskId: raw?.taskId ?? '',
      contextId: raw?.contextId ?? '',
      cwd: raw?.cwd ?? String(snap?.cwd ?? ''),
      ...(raw?.agentPreset ? { agentPreset: raw.agentPreset } : {}),
      ...(view.title ? { title: view.title } : {}),
      state: taskStateValue, result, ...(asyncTodoSnapshot ? { asyncTodoSnapshot } : {}), createdAt: new Date().toISOString(),
    };
    // Same delivery fallback as the single-step `update()` path: a bound owner gets a SessionDelivery id,
    // otherwise fall back to the wrapper job's legacy webhook `notificationTarget`.
    const ownerBound = this.sessions.hasBinding(originSessionId);
    this.state.notices.push({ ...(ownerBound ? { sessionDeliveryId: `a2a-notice:${noticeId}` } : (raw?.notificationTarget ? { target: raw.notificationTarget } : {})), notice });
    // P1: same owner-wake quiet anchor as the single-step terminal notice path.
    if (ownerBound) this.ledger.recordAsyncTodoOwnerWake(originSessionId, new Date(this.now()).toISOString());
    this.save();
    if (this.sessions.healthy && this.sessions.hasBinding(originSessionId)) {
      try {
        if (!this.sessions.hasDelivery(originSessionId, `a2a-notice:${noticeId}`)) {
          this.sessions.enqueue({ originSessionId, messageId: `a2a-notice:${noticeId}`, notice: { form: 'notice', summary: formatNoticeSummary(notice) }, text: formatNotice(notice) });
        }
      } catch { /* durable notice is already in state.notices; reconcile drains it */ }
      // Same main-path rule as `update()`: enqueueing must not wait for the background reconcile loop.
      void this.sessions.reconcile().catch(() => {});
    }
    try {
      this.fanoutSubscribers({ originSessionId, jobId, ...(view.caseId ? { caseId: view.caseId } : {}), ...(view.purpose ? { purpose: view.purpose } : {}),
        targetId: view.targetId, event: 'terminal', eventKey: `step-terminal:${jobId}:${status}`, status, ...(view.title ? { title: view.title } : {}), summary: result });
    } catch { /* subscriber fan-out must never break the terminal emission */ }
    this.safeReconcileCaseNodeForJob(originSessionId, jobId);
    this.flush();
  }
  /**
   * Minimal observability for the silent-emission class of bugs: a step flow that has fully passed,
   * whose job folded terminal, but with NO terminal notice at all after `stepNoticeMissingAlertMs`
   * is a defect worth surfacing (a real incident waited 9h44m for an explicit query). Warn ONCE per
   * (job, current attempt, status) via the existing console.warn channel; the in-memory set keeps the
   * ~3s reconcile loop from flooding the log.
   */
  private reconcileStepNoticeMissing(): void {
    const threshold = this.config.stepNoticeMissingAlertMs;
    if (!Number.isFinite(threshold) || threshold <= 0) return;
    const nowMs = this.now();
    for (const job of Object.values(this.ledger.readonlyState().jobs)) {
      if (!job.steps?.length || !stepFlowIsTerminal(job.steps)) continue;
      if (!['completed', 'canceled', 'failed', 'rejected'].includes(job.executionStatus)) continue;
      const key = `${job.jobId}:${job.currentAttemptId}:${job.executionStatus}`;
      if (this.stepNoticeMissingAlerts.has(key)) continue;
      const passedAts = job.steps.filter(step => step.status === 'passed')
        .map(step => Date.parse(step.passedAt ?? '')).filter(value => Number.isFinite(value));
      if (!passedAts.length) continue;
      const firstPassedAt = Math.min(...passedAts);
      const elapsedMs = nowMs - firstPassedAt;
      if (elapsedMs < threshold) continue;
      const genericNoticeId = createHash('sha256').update(JSON.stringify(job.queueDelivery
        ? ['step-job-terminal', this.ledger.sourceId, job.jobId, job.executionStatus, job.queueDelivery.resultRevision]
        : ['step-job-terminal', this.ledger.sourceId, job.jobId, job.executionStatus])).digest('hex');
      if (this.state.notices.some(record => record.notice.noticeId === genericNoticeId)) continue;
      const wrapper = this.state.jobs.find(item => item.ledgerJobId === job.jobId && item.attemptId === job.currentAttemptId);
      if (wrapper && terminal.has(taskState(wrapper))) {
        const singleId = createHash('sha256').update(JSON.stringify([wrapper.remote, wrapper.taskId,
          taskState(wrapper), Task.fromJSON(wrapper.task).status?.timestamp])).digest('hex');
        if (this.state.notices.some(record => record.notice.noticeId === singleId)) continue;
      }
      this.stepNoticeMissingAlerts.add(key);
      console.warn(`[a2a-gateway] step notice missing: job=${job.jobId} attempt=${job.currentAttemptId} `
        + `status=${job.executionStatus} passedAt=${new Date(firstPassedAt).toISOString()} elapsedMs=${elapsedMs}`);
    }
  }
  /**
   * Emit a deterministic per-step `progress` subscriber event while a multi-step job is still active.
   *
   * Scope: ONLY step-level progress. The whole-job `terminal` event stays uniquely owned by
   * {@link emitStepJobTerminalNoticeIfReady}; this method returns early for every terminal status so a
   * completed/canceled/failed job never produces a progress fan-out. The `eventKey` embeds the step,
   * status, gate stage and `jobVersion`, so a repeated reconcile at the same version de-duplicates at the
   * subscriber queue while a genuine advance produces a fresh key.
   */
  private emitStepJobProgressIfActive(originSessionId: string, jobId: string): void {
    let view: ReturnType<JobLedger['get']>;
    try { view = this.ledger.get(originSessionId, jobId); } catch { return; }
    if (!view.steps?.length) return;
    if (['completed', 'canceled', 'failed', 'rejected'].includes(view.executionStatus)) return;
    const steps = view.steps, total = steps.length;
    const index = resolveActiveStepIndex(steps, view.currentStepId);
    const step = steps[index]!;
    const stage = step.gateStage ?? 'none';
    const eventKey = `step-progress:${jobId}:${step.stepId}:${step.status}:${stage}:${view.jobVersion}`;
    const statusZh = ({ locked: '未解锁', running: '执行中', checking: '门阀检查中', awaiting_approval: '待人工放行', passed: '已通过', blocked: '阻塞待处理', canceled: '已中止' } as Record<string, string>)[step.status] ?? step.status;
    const stageZh = step.gateStage ? `（${({ script: '脚本关口', checklist: '交叉复审', rubric: '评分评价' } as Record<string, string>)[step.gateStage]}）` : '';
    const summary = `第 ${index + 1}/${total} 步 · ${step.title} · ${statusZh}${stageZh}`;
    try {
      this.fanoutSubscribers({ originSessionId, jobId, ...(view.caseId ? { caseId: view.caseId } : {}), ...(view.purpose ? { purpose: view.purpose } : {}),
        targetId: view.targetId, event: 'progress', eventKey, status: view.executionStatus, ...(view.title ? { title: view.title } : {}), summary });
    } catch { /* subscriber fan-out must never break the step transition */ }
  }
  private jobRefreshKey(job: Job): string { return `${job.remote}:${job.taskId}`; }
  /** An explicit read (execution_get / remote_agent_get / remote_agent_message) clears a job's polling backoff. */
  private resetRefreshBackoff(job: Job): void { this.refreshBackoff.delete(this.jobRefreshKey(job)); }
  /**
   * Return the additive reminder only when this `(originSessionId, jobId)` pair must be
   * short-circuited. A first read does not record anything here: the caller records it only after
   * the normal refresh succeeds, so a failed first read can be retried inside the window.
   */
  private executionQueryPollingGuard(originSessionId: string, jobId: string): ExecutionQueryPollingReminder | undefined {
    const previous = this.executionQuerySeenAt.get(JSON.stringify([originSessionId, jobId]));
    if (previous === undefined) return undefined;
    const elapsed = Math.max(0, this.now() - previous);
    if (elapsed >= EXECUTION_QUERY_POLLING_WINDOW_MS) return undefined;
    return { throttled: true, windowMs: EXECUTION_QUERY_POLLING_WINDOW_MS,
      retryAfterMs: EXECUTION_QUERY_POLLING_WINDOW_MS - elapsed, message: EXECUTION_QUERY_POLLING_MESSAGE };
  }
  /**
   * Start/refresh a successful external read's courtesy window. The map is a process-local courtesy
   * cache (not durable business state) and is hard-bounded: when full, the oldest entry is dropped.
   */
  private rememberExecutionQuery(originSessionId: string, jobId: string): void {
    const key = JSON.stringify([originSessionId, jobId]);
    this.executionQuerySeenAt.delete(key);
    this.executionQuerySeenAt.set(key, this.now());
    while (this.executionQuerySeenAt.size > 2048) {
      const oldest = this.executionQuerySeenAt.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.executionQuerySeenAt.delete(oldest);
    }
  }
  /**
   * Race ONE job's remote pull (transport handshake + `getTask`) against `refreshTimeoutMs`.
   *
   * A reconcile phase only stops WAITING for stuck work; a per-job pull is different, because its promise is
   * cached in `this.refreshing` and reused by every later round. It is therefore cut for real: the controller is
   * registered in `this.controllers` (so `gateway.close()` aborts it too), `controller.abort(...)` breaks the
   * underlying fetch/socket immediately, and `onTimeout` may evict transport state that the abort cannot reach.
   * The pull's late rejection is observed and dropped, so a timeout never surfaces as an unhandled rejection.
   */
  private async runWithRefreshTimeout<T>(job: Job, work: (signal: AbortSignal) => Promise<T>,
    onTimeout?: (error: RefreshTimeoutError) => void): Promise<T> {
    const timeoutMs = this.config.refreshTimeoutMs;
    const controller = new AbortController();
    this.controllers.add(controller);
    let timer: NodeJS.Timeout | undefined;
    try {
      const pending = work(controller.signal);
      void pending.catch(() => undefined);
      const guard = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new RefreshTimeoutError(job.remote, job.taskId, timeoutMs);
          controller.abort(error);
          try { onTimeout?.(error); } catch { /* eviction bookkeeping must never mask the timeout itself */ }
          reject(error);
        }, timeoutMs);
        timer.unref?.();
      });
      return await Promise.race([pending, guard]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.controllers.delete(controller);
    }
  }

  private async refresh(job: Job): Promise<'progress' | 'unchanged' | 'failed'> {
    const key = `${job.remote}:${job.taskId}`;
    const previous = this.refreshing.get(key);
    if (previous) return previous;
    const signature = (item: Job): string => `${taskState(item)}|${(item.task as { status?: { timestamp?: string } } | undefined)?.status?.timestamp ?? ''}|${item.stale ? 1 : 0}`;
    const before = signature(job);
    // Exactly the key `client()` caches under, so a hung transport handshake can be evicted by identity below.
    const clientKey = `${job.remote}:${job.remoteEndpoint ?? this.config.remotes[job.remote]?.url}`;
    const pending = (async (): Promise<'progress' | 'unchanged' | 'failed'> => {
      let clientPromise: Promise<Client> | undefined;
      let transportSettled = false;
      try {
        const fresh = await this.runWithRefreshTimeout(job, signal => {
          clientPromise = this.client(job.remote, job.remoteEndpoint);
          void clientPromise.then(() => { transportSettled = true; }, () => { transportSettled = true; });
          return clientPromise.then(client => {
            if (signal.aborted) return Promise.reject(signal.reason ?? new RefreshTimeoutError(job.remote, job.taskId, this.config.refreshTimeoutMs));
            return client.getTask(GetTaskRequest.fromJSON({ id: job.taskId }), { ...this.auth(job.remote), signal });
          });
        }, () => {
          // The handshake itself never resolved (`createFromUrl` hangs before any request exists), so no signal
          // reached the network. Evict the still-pending client promise, or every later refresh of this remote
          // would await the same zombie transport forever.
          if (clientPromise && !transportSettled && this.clients.get(clientKey) === clientPromise) this.clients.delete(clientKey);
        });
        // Measure a runnable script gate BEFORE `update()` renders the terminal notice, so the notice and
        // the ledger view carry the gateway's own verdict immediately (one measurement per attempt). It has its
        // own `execFile` timeout, so it stays outside the pull's `refreshTimeoutMs` budget.
        await this.ensureAtomicTaskScriptGate(job, fresh);
        this.update(job, fresh);
        return before === signature(job) ? 'unchanged' : 'progress';
      } catch (error) {
        job.stale = true;
        if (error instanceof RefreshTimeoutError) {
          // Throttled and content-free: only the remote, the task id and the budget, never a prompt/token/secret.
          this.logReconcileError('refreshJobs',
            `job pull for ${error.remote}/${error.taskId} did not settle within ${error.timeoutMs}ms; aborted at the socket and backing off`, { timeout: true });
        }
        if (job.attemptId) this.ledger.observe(job.attemptId, { stale: true });
        // Always persist: in SQLite mode the ledger write above only touches the ledger tables, so `a2a_jobs` must
        // still be told that `job.stale === true`, which a restart has to preserve.
        this.save();
        return 'failed';
      }
    })();
    this.refreshing.set(key, pending);
    // Exact identity: a later round may already own a fresh entry for this key, and it must not be deleted here.
    try { return await pending; } finally { if (this.refreshing.get(key) === pending) this.refreshing.delete(key); }
  }
  /**
   * Refresh one non-terminal job through an in-memory exponential backoff.
   *
   * A job whose `getTask` keeps failing backs off immediately from `pollIntervalMs` up to
   * `refreshMaxBackoffMs`. A job that merely returns identical task bytes keeps polling at the normal
   * cadence (it is still alive, and skipping it would delay seeing a later completion); only after it has
   * been stuck for a full `refreshMaxBackoffMs` window without any progress does it also start backing off.
   * Real progress, or an explicit read (which resets the entry), returns it to the normal cadence.
   */
  private async refreshWithBackoff(job: Job): Promise<void> {
    const key = this.jobRefreshKey(job), backoff = this.refreshBackoff.get(key);
    if (backoff && this.now() < backoff.nextAt) return;
    const result = await this.refresh(job);
    if (result === 'progress') { this.refreshBackoff.delete(key); return; }
    if (result === 'failed') {
      const failures = (this.refreshBackoff.get(key)?.failures ?? 0) + 1;
      const backoffMs = Math.min(this.config.pollIntervalMs * 2 ** Math.min(failures - 1, 20), this.config.refreshMaxBackoffMs);
      this.refreshBackoff.set(key, { failures, nextAt: this.now() + backoffMs });
      return;
    }
    // 'unchanged': no dial movement yet, but a job stuck past the maximum window is dialled down too.
    const stuckSince = this.refreshBackoff.get(key)?.stuckSince ?? this.now();
    if (this.now() - stuckSince >= this.config.refreshMaxBackoffMs) {
      const failures = (this.refreshBackoff.get(key)?.failures ?? 0) + 1;
      const backoffMs = Math.min(this.config.pollIntervalMs * 2 ** Math.min(failures - 1, 20), this.config.refreshMaxBackoffMs);
      this.refreshBackoff.set(key, { failures, nextAt: this.now() + backoffMs, stuckSince });
    } else {
      this.refreshBackoff.set(key, { failures: 0, nextAt: 0, stuckSince });
    }
  }
  private pruneRefreshBackoff(): void {
    const live = new Set(this.state.jobs.map(job => this.jobRefreshKey(job)));
    for (const key of [...this.refreshBackoff.keys()]) if (!live.has(key)) this.refreshBackoff.delete(key);
  }
  /**
   * Converge zombie `submission_unknown` attempts to a deterministic terminal state.
   *
   * A dispatch that genuinely timed out is fail-closed and stays `submission_unknown` (it must never be
   * re-sent). But a `submission_unknown` that provably never reached a remote Task has no remote work to
   * reconcile: leaving it unresolved forever keeps the job in the active view and blocks the SQLite
   * session-archive scan. This sweep therefore only touches an attempt when ALL of the following hold:
   *   1. it carries NO remote identity at all (`taskId` / `flowRunId` / `runId` are absent);
   *   2. no local wrapper job (`state.jobs`) exists for it;
   *   3. it is not a live local PPT-delivery / report-review run;
   *   4. either its diagnostic carries the self-certifying `Routing candidates exhausted (<CODE>):` prefix,
   *      or it has exceeded `unknownConvergenceTimeoutMs` (an unparsable timestamp fails closed). Historical
   *      bare exhaustion texts take the timeout branch too: they cannot exclude an earlier ambiguity.
   *
   * The ledger rows (job/attempt/request) are kept, so `clientRequestId` idempotency is preserved; the
   * attempt becomes `known_not_submitted`/`failed`, an auditable `attempt.submission_failed` event is
   * written, and `job.unresolvedAttemptIds` is cleared. Idempotent: a second call converges nothing.
   */
  /**
   * Backfill `submission_unknown` A2A attempts that lack a `backendRunRef` by querying the remote
   * host's read-only `/tasks/lookup` endpoint. Only an explicit remote match for `(attemptId, jobId)`
   * claims the Task, binds `backendRunRef` (including `sessionId`), attaches the wrapper `Job`, and
   * drives `update()` to sync terminal status, result summary, artifacts, and parent notices.
   *
   * Strictly fail-closed: `{ found: false }`, 404/405 from older hosts, network errors, or duplicate
   * `taskId` conflicts leave the attempt in `submission_unknown`.
   */
  async reconcileSubmissionUnknownAttempts(): Promise<{ recovered: number; attemptIds: string[] }> {
    const state = this.ledger.readonlyState();
    let hasUnresolved = false;
    for (const jobId in state.jobs) {
      if ((state.jobs[jobId]?.unresolvedAttemptIds?.length ?? 0) > 0) { hasUnresolved = true; break; }
    }
    if (!hasUnresolved) return { recovered: 0, attemptIds: [] };
    const wrapperAttemptIds = new Set(this.state.jobs.map(job => job.attemptId).filter((id): id is string => typeof id === 'string'));
    const candidates: Array<{ attempt: LedgerAttempt; ledgerJob: LedgerJob; remote: string; remoteEndpoint?: string }> = [];
    for (const attempt of Object.values(state.attempts)) {
      if (attempt.submissionStatus !== 'submission_unknown') continue;
      const ref = attempt.backendRunRef;
      if (ref && [ref.taskId, ref.flowRunId, ref.runId].some(value => typeof value === 'string' && value.trim())) continue;
      if (wrapperAttemptIds.has(attempt.attemptId)) continue;
      const snap = attempt.targetSnapshot as Record<string, unknown> | undefined;
      const provider = typeof snap?.provider === 'string' ? snap.provider : attempt.provider;
      if (provider !== 'a2a') continue;
      const remote = typeof snap?.remote === 'string' && snap.remote.trim() ? snap.remote.trim() : undefined;
      if (!remote || !Object.hasOwn(this.config.remotes, remote)) continue;
      const ledgerJob = state.jobs[attempt.jobId];
      if (!ledgerJob) continue;
      const remoteEndpoint = typeof snap?.endpoint === 'string' && snap.endpoint.trim() ? snap.endpoint.trim() : undefined;
      candidates.push({ attempt, ledgerJob, remote, remoteEndpoint });
    }
    if (!candidates.length) return { recovered: 0, attemptIds: [] };
    const recovered: string[] = [];
    await Promise.allSettled(candidates.map(async ({ attempt, ledgerJob, remote, remoteEndpoint }) => {
      let task: Task | undefined;
      try {
        task = await this.lookupRemoteTaskByAttempt(remote, attempt.attemptId, attempt.jobId, remoteEndpoint);
      } catch (error) {
        console.warn(`[a2a-gateway] remote lookup failed for submission_unknown attempt ${attempt.attemptId}: ${redactForLog(error instanceof Error ? error.message : String(error))}`);
        return;
      }
      if (!task || this.closed) return;
      // Re-validate against live state after awaiting the remote HTTP round-trip.
      const freshAttempt = this.ledger.findAttemptReadonly(attempt.attemptId);
      if (!freshAttempt || freshAttempt.submissionStatus !== 'submission_unknown') return;
      const freshRef = freshAttempt.backendRunRef;
      if (freshRef && [freshRef.taskId, freshRef.flowRunId, freshRef.runId].some(value => typeof value === 'string' && value.trim())) return;
      // Never bind a remote taskId that another attempt already owns on this remote.
      const claimedByOther = Object.values(this.ledger.readonlyState().attempts).some(other =>
        other.attemptId !== attempt.attemptId
        && other.backendRunRef?.taskId === task!.id
        && (!other.backendRunRef.remote || other.backendRunRef.remote === remote));
      if (claimedByOther) return;
      const existingByAttempt = this.state.jobs.find(item => item.attemptId === attempt.attemptId);
      if (existingByAttempt) {
        if (existingByAttempt.taskId === task.id && existingByAttempt.contextId === task.contextId) {
          this.update(existingByAttempt, task);
          this.save();
          recovered.push(attempt.attemptId);
        }
        return;
      }
      const existingByTask = this.state.jobs.find(item => item.taskId === task!.id && item.remote === remote);
      if (existingByTask && existingByTask.attemptId && existingByTask.attemptId !== attempt.attemptId) return;
      const inputObj = attempt.input && typeof attempt.input === 'object' && !Array.isArray(attempt.input)
        ? attempt.input as Record<string, unknown> : {};
      const snap = attempt.targetSnapshot as Record<string, unknown> | undefined;
      const taskMeta = task.metadata?.['1agents'] as { cwd?: unknown; agentPreset?: unknown } | undefined;
      const cwd = (typeof inputObj.cwd === 'string' && inputObj.cwd.trim() ? inputObj.cwd : undefined)
        ?? (typeof snap?.cwd === 'string' && snap.cwd.trim() ? snap.cwd : undefined)
        ?? (typeof taskMeta?.cwd === 'string' && taskMeta.cwd.trim() ? taskMeta.cwd : '/');
      const agentPreset = (typeof inputObj.agentPreset === 'string' && inputObj.agentPreset.trim() ? inputObj.agentPreset : undefined)
        ?? (typeof snap?.agentPreset === 'string' && snap.agentPreset.trim() ? snap.agentPreset : undefined)
        ?? (typeof taskMeta?.agentPreset === 'string' && taskMeta.agentPreset.trim() ? taskMeta.agentPreset : undefined);
      const title = ledgerJob.title ?? (typeof inputObj.title === 'string' ? inputObj.title : undefined);
      const notificationTarget = typeof inputObj.notificationTarget === 'string' ? inputObj.notificationTarget : undefined;
      const parsedLifecycle = inputObj.lifecycle !== undefined ? sessionLifecycleSchema.safeParse(inputObj.lifecycle).data : undefined;
      const lifecycle = parsedLifecycle ? this.jobLifecycle(parsedLifecycle) : undefined;
      const deliveryMode = inputObj.deliveryMode !== undefined ? deliveryModeSchema.safeParse(inputObj.deliveryMode).data : undefined;
      const awaitingOptions = inputObj.awaitOptions === true ? true : undefined;
      try {
        this.accept(task, {
          remote,
          ...(remoteEndpoint ? { remoteEndpoint } : {}),
          originSessionId: ledgerJob.originSessionId,
          cwd,
          ...(agentPreset ? { agentPreset } : {}),
          ...(title ? { title } : {}),
          ...(notificationTarget ? { notificationTarget } : {}),
          ledgerJobId: ledgerJob.jobId,
          attemptId: attempt.attemptId,
          ...(lifecycle ? { lifecycle } : {}),
          ...(deliveryMode ? { deliveryMode } : {}),
          ...(awaitingOptions ? { awaitingOptions } : {}),
        });
        recovered.push(attempt.attemptId);
      } catch (error) {
        console.warn(`[a2a-gateway] failed to claim recovered task ${task.id} for attempt ${attempt.attemptId}: ${redactForLog(error instanceof Error ? error.message : String(error))}`);
      }
    }));
    if (recovered.length) {
      try { this.flush(); } catch { /* storage unavailable: durable write retries on next tick */ }
    }
    return { recovered: recovered.length, attemptIds: recovered };
  }

  convergeZombieUnknownAttempts(): { converged: number; attemptIds: string[] } {
    const state = this.ledger.readonlyState();
    // Fast path: `reconcile()` runs this sweep on every tick (~3s). With no hot job holding an unresolved
    // attempt there is nothing to converge, so skip building the wrapper/run index and scanning every attempt.
    let hasUnresolved = false;
    for (const jobId in state.jobs) {
      if ((state.jobs[jobId]?.unresolvedAttemptIds?.length ?? 0) > 0) { hasUnresolved = true; break; }
    }
    if (!hasUnresolved) return { converged: 0, attemptIds: [] };
    const timeoutMs = this.config.unknownConvergenceTimeoutMs;
    const now = this.now();
    const wrapperAttemptIds = new Set(this.state.jobs.map(job => job.attemptId).filter((id): id is string => typeof id === 'string'));
    const localRunActive = (attemptId: string): boolean => {
      const delivery = this.state.pptDeliveries?.runs?.[attemptId] as PptDeliveryRun | undefined;
      if (delivery && !ledgerTerminalStatuses.has(delivery.executionStatus as ExecutionStatus)) return true;
      const report = this.state.reportReviews?.[attemptId];
      if (report && !ledgerTerminalStatuses.has(report.executionStatus as ExecutionStatus)) return true;
      return false;
    };
    const converged: string[] = [];
    for (const attempt of Object.values(state.attempts)) {
      if (attempt.submissionStatus !== 'submission_unknown') continue;
      // Safety 1: any remote identity means a real remote task may exist and must be reconciled instead.
      const ref = attempt.backendRunRef;
      if (ref && [ref.taskId, ref.flowRunId, ref.runId].some(value => typeof value === 'string' && value.trim())) continue;
      // Safety 2/3: a wrapper or a live local run still owns the attempt.
      if (wrapperAttemptIds.has(attempt.attemptId) || localRunActive(attempt.attemptId)) continue;
      const deterministic = isDeterministicRoutingExhaustion(attempt.diagnostic);
      let reason: string | undefined = deterministic ? 'routing-exhausted' : undefined;
      if (!reason) {
        const stamp = Date.parse(attempt.updatedAt || attempt.createdAt || '');
        // An invalid timestamp fails closed: never converge on a record whose age cannot be proven.
        if (!Number.isFinite(stamp) || now - stamp < timeoutMs) continue;
        reason = 'timeout-no-remote-ref';
      }
      const previous = attempt.diagnostic?.trim();
      const diagnostic = `${previous ? `${previous} ` : ''}[converged: ${reason}${reason === 'timeout-no-remote-ref' ? ` after ${Math.max(0, now - Date.parse(attempt.updatedAt || attempt.createdAt || '0'))}ms` : ''}]`;
      try {
        this.ledger.knownNotSubmitted(attempt.attemptId, { executionStatus: 'failed', diagnostic });
        converged.push(attempt.attemptId);
      } catch {
        // A concurrent transition (accept/cancel/reconcile) won the race; it is no longer a zombie. Never
        // let one attempt abort the whole sweep (or `reconcile()`).
      }
    }
    if (converged.length) {
      try { this.flush(); } catch { /* storage unavailable: the ledger write is durable, retry on the next tick */ }
      const jobs = this.ledger.readonlyState().jobs;
      for (const attemptId of converged) {
        try {
          const attempt = this.ledger.getAttempt(attemptId);
          const job = jobs[attempt.jobId];
          if (job) this.emitAttemptFailedNoticeForLedgerJob(job.originSessionId, job.jobId);
        } catch { /* best-effort owner wake after convergence */ }
      }
    }
    return { converged: converged.length, attemptIds: converged };
  }

  private settleSupersededWrapperJob(attemptId: string, nowIso: string): boolean {
    let changed = false;
    for (const wrapper of this.state.jobs) {
      if (wrapper.attemptId !== attemptId) continue;
      if (wrapper.awaitingOptions) {
        wrapper.awaitingOptions = false;
        changed = true;
      }
      if (!terminal.has(taskState(wrapper))) {
        const existing = wire(Task.fromJSON(wrapper.task));
        wrapper.task = { ...existing, status: { ...(existing.status ?? {}), state: 'TASK_STATE_CANCELED', timestamp: nowIso } };
        this.refreshBackoff.delete(this.jobRefreshKey(wrapper));
        changed = true;
      }
    }
    return changed;
  }

  reconcileStaleInFlightAttempts(): { healed: number; attemptIds: string[]; jobIds: string[] } {
    const activeWrapperAttemptIds = new Set<string>();
    for (const wrapper of this.state.jobs) {
      if (wrapper.attemptId && !terminal.has(taskState(wrapper))) activeWrapperAttemptIds.add(wrapper.attemptId);
    }
    for (const run of Object.values(this.state.pptDeliveries?.runs ?? {}) as PptDeliveryRun[]) {
      if (run?.attemptId && !ledgerTerminalStatuses.has(run.executionStatus as ExecutionStatus)) {
        activeWrapperAttemptIds.add(run.attemptId);
      }
    }
    for (const report of Object.values(this.state.reportReviews ?? {})) {
      if (report?.attemptId && !ledgerTerminalStatuses.has(report.executionStatus as ExecutionStatus)) {
        activeWrapperAttemptIds.add(report.attemptId);
      }
    }
    const activeCancellationJobIds = new Set<string>();
    for (const cancellation of Object.values(this.state.executionCancellations ?? {})) {
      if (cancellation.status === 'completed') continue;
      activeCancellationJobIds.add(cancellation.jobId);
      for (const target of cancellation.targets ?? []) activeCancellationJobIds.add(target.jobId);
    }
    const nowIso = new Date(this.now()).toISOString();
    const result = this.ledger.reconcileStaleInFlightAttempts({
      activeWrapperAttemptIds,
      activeCancellationJobIds,
      now: nowIso,
    });
    let wrappersChanged = false;
    for (const attemptId of result.attemptIds) {
      if (this.settleSupersededWrapperJob(attemptId, nowIso)) wrappersChanged = true;
    }
    if (wrappersChanged) this.save();
    if (result.healed > 0 || result.jobIds.length > 0 || wrappersChanged) {
      try { this.flush(); } catch { /* storage unavailable: durable write retries on next tick */ }
    }
    return result;
  }

  async reconcile(): Promise<void> {
    if (this.closed) return;
    if (this.reconciling) return this.reconciling;
    const startedAt = this.now();
    this.reconcileStartedAt = startedAt;
    const phaseTimeoutMs = this.config.reconcilePhaseTimeoutMs;
    const pending = (async () => {
      // Every phase below is isolated: a throw OR a promise that never settles is recorded and then abandoned,
      // and the phases after it still run. Notification backfill and session delivery are deliberately near the
      // end, so a stuck probe/refresh/cancellation can never starve them again (the 1.1.29 silent standstill).
      await this.runReconcilePhase('probeTargets', () => Promise.allSettled(this.targets.listTargets()
        .filter(target => target.enabled && target.kind !== 'workflow' && !this.targets.getHealth(target.targetId))
        .map(target => this.probeTarget(target.targetId))), phaseTimeoutMs);
      await this.runReconcilePhase('refreshJobs', async () => {
        const ledgerAttempts = this.ledger.readonlyState().attempts;
        await Promise.allSettled(this.state.jobs.filter(job => {
          if (terminal.has(taskState(job))) return false;
          const attempt = job.attemptId ? ledgerAttempts[job.attemptId] : undefined;
          if (attempt && (ledgerTerminalStatuses.has(attempt.executionStatus) || attempt.supersededByAttemptId)) return false;
          return true;
        }).map(job => this.refreshWithBackoff(job)));
        this.pruneRefreshBackoff();
      }, phaseTimeoutMs);
      // Reconcile `submission_unknown` A2A attempts that lack a remote reference by querying the remote host
      // BEFORE zombie convergence can fail them out. Only an explicit remote match claims the Task.
      await this.runReconcilePhase('reconcileSubmissionUnknown', async () => {
        if (this.storage.healthy) await this.reconcileSubmissionUnknownAttempts();
      }, phaseTimeoutMs);
      // Converge zombie `submission_unknown` attempts that provably never reached a remote Task before any
      // consumer drives the job again, so the active view and the later session-archive scan see a terminal job.
      await this.runReconcilePhase('convergeZombieUnknown', () => {
        if (this.storage.healthy) this.convergeZombieUnknownAttempts();
      }, phaseTimeoutMs);
      await this.runReconcilePhase('reconcileStaleInFlight', () => {
        if (this.storage.healthy) this.reconcileStaleInFlightAttempts();
      }, phaseTimeoutMs);
      // Resume the step funnel for every active multi-step job whose current executor turn has finished.
      // The ledger is the only state: a restart simply re-runs this loop from `job.steps[]`.
      await this.runReconcilePhase('advanceStepJobs', async () => {
        let historicalBackfillEmitted = 0;
        for (const row of this.ledger.listActiveStepJobs()) {
          if (this.closed) break;
          try {
            const view = this.ledger.get(row.originSessionId, row.jobId);
            // A prepared/dispatching attempt reserves the round even before its backend run reference exists.
            // Only the CURRENT attempt blocks: a non-current ghost must not deadlock the funnel forever.
            const current = view.attempts.find(attempt => attempt.attemptId === view.currentAttemptId);
            if (view.inFlightAttemptIds.includes(view.currentAttemptId)
                || (current && ['prepared', 'dispatching'].includes(current.submissionStatus)
                  && !['completed', 'failed', 'canceled', 'rejected'].includes(current.executionStatus))) continue;
            // Adopt the finished executor turn's session so the next step continues the SAME session.
            if (current?.sessionRole === 'executor' && current.backendRunRef?.sessionId
                && view.steps?.some(step => step.status === 'running') && !view.sessions?.executor?.sessionId) {
              this.ledger.updateCompanionSession(row.originSessionId, row.jobId, 'executor',
                { status: 'active', sessionId: String(current.backendRunRef.sessionId), backendRunRef: current.backendRunRef });
            }
            await advanceStepJob(this.ledger, this.stepAdapter(), row.originSessionId, row.jobId);
            this.emitStepJobProgressIfActive(row.originSessionId, row.jobId);
            const attemptNotice = this.emitAttemptFailedNoticeForLedgerJob(row.originSessionId, row.jobId, {
              allowHistoricalBackfill: historicalBackfillEmitted < this.attemptFailedBackfillLimit,
            });
            if (attemptNotice.emitted && attemptNotice.historicalBackfill) historicalBackfillEmitted += 1;
            this.emitStepJobTerminalNoticeIfReady(row.originSessionId, row.jobId);
          } catch (error) {
            console.error(`[a2a-gateway] step advance failed for job ${row.jobId}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        // A step job that has folded to a terminal status emits its integer-job notice exactly once here.
        for (const job of Object.values(this.ledger.readonlyState().jobs)) {
          if (!job.steps?.length) continue;
          if (!['completed', 'canceled', 'failed', 'rejected'].includes(job.executionStatus)) continue;
          this.emitStepJobTerminalNoticeIfReady(job.originSessionId, job.jobId);
        }
        // Silent-emission safety net: warn once when a passed step flow has no notice after the threshold.
        this.reconcileStepNoticeMissing();
      }, phaseTimeoutMs);
      await this.runReconcilePhase('checkBackgroundWaitNudges', async () => {
        const snapshot = this.ledger.readonlyState();
        for (const ledgerJob of Object.values(snapshot.jobs)) {
          if (this.closed || ledgerTerminalStatuses.has(ledgerJob.executionStatus)) continue;
          const attempt = snapshot.attempts[ledgerJob.currentAttemptId];
          if (!attempt?.backgroundWaitSince || (attempt.completionPolicyNudges ?? 0) >= 1) continue;
          const step = ledgerJob.steps?.find(item => item.status === 'running');
          const roleDefaults = this.readRoleCompletionDefaults(ledgerJob.roleId, ledgerJob.stepRuntime?.cwd);
          const policy = resolveCompletionPolicy(
            roleDefaults?.completionPolicy,
            ledgerJob.stepWorkflow?.completionPolicy,
            ledgerJob.completionPolicy,
            step?.completionPolicy,
          );
          if (policy.onBackgroundPending !== 'wait_then_nudge') continue;
          const elapsed = this.now() - Date.parse(attempt.backgroundWaitSince);
          if (elapsed < policy.backgroundIdleTimeoutMs) continue;
          const decision = decideCompletionAction({
            attribution: 'background_pending',
            policy,
            nudgesUsed: attempt.completionPolicyNudges ?? 0,
            elapsedSinceBackgroundWaitMs: elapsed,
          });
          if (decision.kind !== 'nudge') continue;
          this.ledger.recordCompletionPolicyState(attempt.attemptId, {
            completionPolicyNudges: decision.nextNudgeCount,
            completionAttribution: 'background_pending',
          });
          if (step && ledgerJob.steps?.length) {
            this.ledger.recordStepRework(ledgerJob.originSessionId, ledgerJob.jobId, step.stepId, {
              note: decision.prompt,
              role: 'executor',
              limit: 3,
            });
          } else {
            await this.invoke('execution_continue', {
              originSessionId: ledgerJob.originSessionId,
              jobId: ledgerJob.jobId,
              input: { prompt: decision.prompt },
              clientRequestId: `bg-wait-nudge:${attempt.attemptId}:${decision.nextNudgeCount}`,
              initiatedBy: { kind: 'application', id: 'completion-policy' },
            }).catch(() => { /* best-effort background idle nudge */ });
          }
        }
      }, phaseTimeoutMs);
      await this.runReconcilePhase('reconcileCaseNodes', () => this.reconcileCaseNodesForTerminalJobs(), phaseTimeoutMs);
      await this.runReconcilePhase('reconcileCancellations', async () => {
        for (const cancellation of Object.values(this.state.executionCancellations ?? {})) {
          if (cancellation.status !== 'completed') await this.reconcileCancellation(cancellation);
        }
      }, phaseTimeoutMs);
      await this.runReconcilePhase('advancePptDeliveries', async () => {
        for (const run of Object.values(this.state.pptDeliveries.runs) as PptDeliveryRun[]) {
          if (this.closed) break;
          if (run.cancellationRequestedAt && run.executionStatus !== 'canceled') continue;
          if (run.executionStatus === 'working' || run.parentUpdatePending || run.humanReviews?.some(review => review.resume?.status === 'pending')) {
            try { await this.advanceDelivery(run); }
            catch (error) { run.diagnostics.push(error instanceof Error ? error.message : 'Delivery reconciliation failed'); this.save(); }
          }
          if (run.executionStatus !== 'working' && !run.parentUpdatePending) this.executionNotice(run,
            run.resultSummary ?? this.ledgerView(run.originSessionId, run.jobId).resultSummary ?? run.diagnostics.at(-1) ?? 'PPT delivery requires attention', run.validation?.artifacts ?? []);
        }
      }, phaseTimeoutMs);
      await this.runReconcilePhase('advanceReportReviews', async () => {
        for (const run of Object.values(this.state.reportReviews ?? {})) {
          if (this.closed) break;
          if (this.state.executionCancellations?.[run.attemptId]) continue;
          const terminalNoticeId = ['completed', 'failed', 'canceled'].includes(run.executionStatus)
            ? createHash('sha256').update(JSON.stringify([run.sourceId, run.jobId, run.attemptId, reportRevision(run), run.executionStatus])).digest('hex')
            : undefined;
          const needsTerminalNotice = terminalNoticeId && !this.state.executionNotices?.some(notice => notice.noticeId === terminalNoticeId);
          if (run.executionStatus === 'working' || run.humanReviews.some(review => review.resume?.status === 'pending') || needsTerminalNotice) {
            try { await this.advanceReport(run); }
            catch (error) {
              const summary = `报告协调器等待处理：${error instanceof Error ? error.message : 'unknown error'}`;
              if (run.resultSummary !== summary) {
                run.resultSummary = summary;
                this.save();
              }
            }
          }
        }
      }, phaseTimeoutMs);
      await this.runReconcilePhase('freezeResultBriefs', () => {
        const attempts = Object.values(this.ledger.readonlyState().attempts);
        for (const attempt of attempts) {
          if (attempt.operation === 'legacy_import') continue;
          if (attempt.result?.resultBrief || attempt.submissionStatus !== 'accepted') continue;
          if (!ledgerTerminalStatuses.has(attempt.executionStatus)) continue;
          const wrapper = this.state.jobs.find(item => item.attemptId === attempt.attemptId);
          const stub: Job = wrapper ?? {
            remote: String(attempt.targetSnapshot?.remote ?? ''),
            originSessionId: this.ledger.originOf(attempt.jobId) ?? '',
            taskId: attempt.backendRunRef?.taskId ?? '',
            contextId: attempt.backendRunRef?.contextId ?? '',
            cwd: String(attempt.targetSnapshot?.cwd ?? ''),
            task: {}, checkedAt: '',
            ledgerJobId: attempt.jobId, attemptId: attempt.attemptId,
            sessionId: typeof attempt.backendRunRef?.sessionId === 'string' ? attempt.backendRunRef.sessionId : undefined,
          };
          this.freezeResultBriefForAttempt(stub, {
            resultSummary: attempt.result?.resultSummary,
            resultArtifacts: attempt.result?.resultArtifacts,
            structuredResultRef: attempt.result?.structuredResultRef,
            backendSessionId: typeof attempt.backendRunRef?.sessionId === 'string' ? attempt.backendRunRef.sessionId : undefined,
          });
        }
      }, phaseTimeoutMs);
      await this.runReconcilePhase('enqueueNotices', () => {
        if (!this.sessions.healthy) return;
        // The persisted notice owns its route. Later bindings must not double-deliver old webhooks.
        for (const record of this.state.notices) {
          if (!record.sessionDeliveryId) continue;
          if (record.acknowledged) {
            const ackKey = `${record.notice.originSessionId}\0${record.notice.noticeId}`;
            if (!this.syncedAcknowledgedNotices.has(ackKey)) {
              this.sessions.acknowledgeNotice(record.notice.originSessionId, record.notice.noticeId);
              this.syncedAcknowledgedNotices.add(ackKey);
            }
            continue;
          }
          const notice = record.notice;
          // Keep already-persisted queue text immutable across notification format upgrades.
          if (this.sessions.hasDelivery(notice.originSessionId, record.sessionDeliveryId)) continue;
          this.sessions.enqueue({
            originSessionId: notice.originSessionId,
            messageId: record.sessionDeliveryId,
            notice: { form: 'notice', summary: formatNoticeSummary(notice) },
            text: formatNotice(notice),
          });
        }
        for (const notice of this.state.executionNotices ?? []) {
          if (!notice.processedAt && this.sessions.hasBinding(notice.originSessionId) && !this.sessions.hasDelivery(notice.originSessionId, notice.messageId)) {
            const summary = `A2A交付通知 · ${notice.executionStatus}（${notice.jobId}）`.slice(0, 120);
            this.sessions.enqueue({
              originSessionId: notice.originSessionId,
              messageId: notice.messageId,
              notice: { form: 'notice', summary },
              text: notice.text,
            });
          }
        }
      }, phaseTimeoutMs);
      // PR-D: the Async Todo Watchdog. It sits AFTER `advanceStepJobs`/`enqueueNotices` (so every
      // terminal Job fact and every queued owner notice is already visible) and BEFORE
      // `reconcileSessions` (so a nudge it queues is drained by the same round). It never gates the
      // phases around it: a throw is contained by `runReconcilePhase` like any other phase.
      await this.runReconcilePhase('asyncTodoWatchdog', () => this.reconcileAsyncTodoWatchdog(), phaseTimeoutMs);
      await this.runReconcilePhase('expireProcessRequests', () => {
        if (!this.sessions.healthy) return;
        const nowMs = this.now();
        for (const req of this.state.processRequests ?? []) {
          if (req.status !== 'pending' || Date.parse(req.deadlineAt) > nowMs) continue;
          const origin = this.ledger.originOf(req.jobId);
          if (origin) this.sessions.acknowledgeProcessRequest(origin, req.requestId);
        }
      }, phaseTimeoutMs);
      await this.runReconcilePhase('reconcileSessions', async () => {
        if (this.sessions.healthy) await this.sessions.reconcile();
      }, phaseTimeoutMs);
      await this.runReconcilePhase('deliverWebhooks', () => Promise.allSettled(this.state.notices
        .filter(record => record.target && !record.delivered && !record.acknowledged).map(record => this.deliver(record))), phaseTimeoutMs);
      await this.runReconcilePhase('releaseOneShots', () => {
        this.releaseOneShots();
      }, phaseTimeoutMs);
      await this.runReconcilePhase('reconcileIdleSessions', () => this.reconcileIdleSessions(), phaseTimeoutMs);
      await this.runReconcilePhase('reconcileAutomationAcks', () => this.automation?.reconcileAcknowledgements(), phaseTimeoutMs);
      // The physical scan walks real directories, so it keeps the larger floor the operator-facing budget implies.
      await this.runReconcilePhase('archiveOrScanSessions', () => this.reconcileRetention(), Math.max(phaseTimeoutMs, 60_000));
    })();
    this.reconciling = pending;
    try { await pending; } finally {
      const finishedAt = this.now();
      this.lastReconcileCompletedAt = new Date(finishedAt).toISOString();
      this.lastReconcileDurationMs = Math.max(0, finishedAt - startedAt);
      this.reconcileStartedAt = undefined;
      this.reconciling = undefined;
    }
  }

  /**
   * Run ONE reconcile phase under an independent try/catch and a clearable timeout race.
   *
   * Promise work is not cancellable, but the ROUND stops waiting for it: a never-settling phase is abandoned
   * after `timeoutMs` and the next phase starts. Late rejections are swallowed so a timed-out phase can never
   * surface as an unhandled rejection, and the timer is cleared/unref'd so it leaks neither a handle nor a
   * reason to keep the process alive.
   */
  private async runReconcilePhase(phase: string, run: () => unknown | Promise<unknown>, timeoutMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const work = Promise.resolve().then(run).then(() => undefined);
    // A timed-out phase may settle later; that late outcome must be observed and dropped, never rethrown.
    void work.catch(() => undefined);
    const guard = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ReconcilePhaseTimeout(phase, timeoutMs)), timeoutMs);
      timer.unref?.();
    });
    try {
      await Promise.race([work, guard]);
      // The phase settled (even with a result nobody read): it is not hung, so any timeout streak is over.
      this.consecutivePhaseTimeouts.delete(phase);
    } catch (error) {
      if (error instanceof ReconcilePhaseTimeout) {
        this.reconcileTimeouts += 1;
        this.consecutivePhaseTimeouts.set(phase, (this.consecutivePhaseTimeouts.get(phase) ?? 0) + 1);
        this.logReconcileError(phase, `phase did not settle within ${timeoutMs}ms; continuing with the remaining phases`, { timeout: true });
      } else {
        this.reconcileFailures += 1;
        // A thrown phase DID settle: it is broken, not hung, and must not accumulate a degradation streak.
        this.consecutivePhaseTimeouts.delete(phase);
        this.logReconcileError(phase, error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Derived staleness threshold for the watchdog; an explicit config value wins. */
  private reconcileStallThresholdMs(): number {
    return this.config.reconcileStallThresholdMs ?? Math.max(60_000, this.config.pollIntervalMs * 10);
  }

  /** Record the latest reconcile fault and warn at most once per phase per minute. */
  private logReconcileError(phase: string, message: string, options: { timeout?: boolean } = {}): void {
    const now = this.now();
    this.lastReconcileError = { phase, message, at: new Date(now).toISOString() };
    const last = this.reconcileErrorLoggedAt.get(phase);
    if (last !== undefined && now - last < RECONCILE_ERROR_LOG_INTERVAL_MS) return;
    this.reconcileErrorLoggedAt.set(phase, now);
    console.warn(`[a2a-gateway] ${new Date(now).toISOString()} reconcile ${options.timeout ? 'phase timeout' : 'error'} (${phase}): ${message}`);
  }

  /**
   * Compact, content-free reconcile watchdog view for `GET /health`. `stalled` is true when the current round
   * has been in flight longer than the threshold, or when the last completed round is older than it. Before the
   * first round completes only the in-flight age counts, so a gateway that is still starting up never lies.
   *
   * `consecutiveTimeouts` is the longest current timeout streak of any single phase. A round that abandons the
   * same hung phase and then "completes" its remaining phases is NOT stalled by the clock, yet the main loop is
   * effectively dead for that work; `RECONCILE_DEGRADED_CONSECUTIVE_TIMEOUTS` of those in a row degrade too.
   */
  reconcileHealth(): { status: 'ok' | 'degraded'; lastCompletedAt: string | null; inFlightMs: number; stalled: boolean;
    timeouts: number; failures: number; consecutiveTimeouts: number;
    lastError: { phase: string; message: string; at: string } | null } {
    const now = this.now();
    const threshold = this.reconcileStallThresholdMs();
    const inFlightMs = this.reconcileStartedAt !== undefined ? Math.max(0, now - this.reconcileStartedAt) : 0;
    const sinceCompletion = this.lastReconcileCompletedAt !== undefined ? now - Date.parse(this.lastReconcileCompletedAt) : undefined;
    const stalled = !this.closed && (inFlightMs >= threshold || (sinceCompletion !== undefined && sinceCompletion >= threshold));
    let consecutiveTimeouts = 0;
    for (const count of this.consecutivePhaseTimeouts.values()) consecutiveTimeouts = Math.max(consecutiveTimeouts, count);
    const degraded = !this.closed && (stalled || consecutiveTimeouts >= RECONCILE_DEGRADED_CONSECUTIVE_TIMEOUTS);
    return {
      status: degraded ? 'degraded' : 'ok',
      lastCompletedAt: this.lastReconcileCompletedAt ?? null,
      inFlightMs,
      stalled,
      timeouts: this.reconcileTimeouts,
      failures: this.reconcileFailures,
      consecutiveTimeouts,
      lastError: this.lastReconcileError ?? null,
    };
  }

  /** Background retention: the JSON wall-clock archive, or the SQLite physical DSH session-archive scan. */
  private async reconcileRetention(): Promise<void> {
    if (this.storage.kind === 'json') {
      // JSON backend keeps the historical wall-clock retention archive.
      if (this.now() - this.lastArchivedAt >= 24 * 60 * 60 * 1000) this.archiveColdState();
      return;
    }
    // SQLite backend: retire the day-based cold archive; instead run the physical DSH session-archive scan on
    // its own interval (immediately on first reconcile, then once per `intervalMs`). The scan is fail-safe and
    // serialized; a skipped/failed round advances `lastSessionArchiveScanAt` so it can never hot-loop against an
    // unreadable directory, and it never throws into the main reconcile.
    if (this.config.sessionArchiveScan?.enabled === false) return;
    const intervalMs = this.config.sessionArchiveScan?.intervalMs ?? 24 * 60 * 60 * 1000;
    if (this.lastSessionArchiveScanAt === 0 || this.now() - this.lastSessionArchiveScanAt >= intervalMs) {
      await this.scanArchivedSessions();
    }
  }

  /**
   * Run the physical DSH session-archive scan (SQLite mode). Hides terminal ledger/wrapper tasks whose own
   * DSH session has left the live `sessionsDir` (moved to `sessionsArchiveDir`), and restores cold tasks
   * whose DSH session is live again. Never throws: a skipped round just reports a `skippedReason`.
   *
   * Unit-test isolation: with no `sessionArchiveScan.sessionsDir` configured this returns `scanned: false`
   * and never reads the host's real `~/.dsh/sessions`.
   */
  async scanArchivedSessions(): Promise<SessionArchiveScanStats> {
    const empty: SessionArchiveScanStats = {
      scanned: false, hiddenLedgerJobs: 0, restoredLedgerJobs: 0, hiddenWrapperJobs: 0, restoredWrapperJobs: 0, activeSessions: 0, archivedSessions: 0,
    };
    if (this.storage.kind !== 'sqlite') return { ...empty, skippedReason: 'storage backend is not sqlite' };
    // M1: an explicitly disabled scan must be a hard no-op even when a real `sessionsDir` is configured.
    // Checked before anything else (and before touching the schedule) so nothing is ever hidden/restored.
    if (this.config.sessionArchiveScan?.enabled === false) return { ...empty, skippedReason: 'session archive scan disabled' };
    if (this.sessionArchiveScanInFlight) return { ...empty, skippedReason: 'session archive scan already in flight' };
    const config = this.config.sessionArchiveScan;
    const sessionsDir = config?.sessionsDir;
    if (!sessionsDir) return { ...empty, skippedReason: 'sessionArchiveScan.sessionsDir is not configured' };
    // Advance the schedule up front: a skipped or failing round (unreadable/unmounted directory) must not
    // make the scan re-run on every 3 s reconcile tick.
    this.lastSessionArchiveScanAt = this.now();
    const run = this.runSessionArchiveScan(sessionsDir, config?.sessionsArchiveDir);
    this.sessionArchiveScanInFlight = run;
    try { return await run; } finally { this.sessionArchiveScanInFlight = undefined; }
  }

  private async runSessionArchiveScan(sessionsDir: string, sessionsArchiveDir?: string): Promise<SessionArchiveScanStats> {
    const stats: SessionArchiveScanStats = {
      scanned: false, hiddenLedgerJobs: 0, restoredLedgerJobs: 0, hiddenWrapperJobs: 0, restoredWrapperJobs: 0, activeSessions: 0, archivedSessions: 0,
    };
    let scan: Awaited<ReturnType<typeof scanDshSessionDirs>>;
    try { scan = await scanDshSessionDirs(sessionsDir, sessionsArchiveDir); }
    catch (error) { return { ...stats, skippedReason: error instanceof Error ? error.message : 'session scan failed' }; }
    if (!scan.ok) return { ...stats, skippedReason: scan.reason ?? 'session scan skipped' };
    stats.scanned = true;
    stats.activeSessions = scan.activeSessions.size;
    stats.archivedSessions = scan.archivedSessions.size;
    const originHosts = this.sessionOriginHosts();
    const ctx: SessionArchiveContext = {
      activeSessions: scan.activeSessions,
      archivedSessions: scan.archivedSessions,
      isLocalRemote: (remote) => (typeof remote === 'string' && remote ? isLoopbackEndpointUrl(this.config.remotes[remote]?.url) : false),
      isLocalOrigin: (originSessionId) => isLocalDshOrigin(originSessionId, originHosts.get(originSessionId), this.config.sessionHosts),
    };
    const protectedIds = this.sessionScanProtectedJobIds();
    // 1) Hide hot terminal jobs whose session left the live tree.
    const ledgerState = this.ledger.readonlyState();
    const hotJobs: SessionArchiveJob[] = Object.values(ledgerState.jobs)
      .map(job => this.sessionArchiveJobOf(job, ledgerState, protectedIds));
    const hideIds = computeHideSessionJobIds(hotJobs, ctx);
    if (hideIds.size && this.storage.hideJobsForArchivedSessions) {
      try {
        const result = this.storage.hideJobsForArchivedSessions({ ledgerJobIds: [...hideIds], nowIso: new Date(this.now()).toISOString() });
        stats.hiddenLedgerJobs = result.hiddenLedgerJobs;
        stats.hiddenWrapperJobs = result.hiddenWrapperJobs;
        // Only after the durable move: drop the hot copies from memory and persist the trimmed wrapper list.
        this.ledger.discardHotRecords(hideIds);
        this.telemetryLedgerEpoch += 1;
        this.state.jobs = this.state.jobs.filter(job => !(job.ledgerJobId && hideIds.has(job.ledgerJobId)));
        this.dirty = true;
        this.flush();
      } catch (error) {
        stats.skippedReason = error instanceof Error ? error.message : 'session hide failed';
      }
    }
    // 2) Restore cold jobs whose local session is live again.
    let coldJobs: ColdLedgerJobInfo[];
    try { coldJobs = this.storage.listColdLedgerJobs?.() ?? []; }
    catch (error) { return { ...stats, skippedReason: error instanceof Error ? error.message : 'cold ledger job listing failed' }; }
    const restoreCandidates: SessionArchiveJob[] = coldJobs.map(job => ({
      jobId: job.jobId, originSessionId: job.originSessionId, backendSessionId: job.backendSessionId,
      remote: job.remote, terminal: ledgerTerminalStatuses.has(job.executionStatus as ExecutionStatus),
      protectedByActivity: protectedIds.has(job.jobId), parentJobId: job.parentJobId,
    }));
    const restoreIds = computeRestoreSessionJobIds(restoreCandidates, ctx);
    if (restoreIds.size && this.storage.restoreColdJobs) {
      try {
        const restored = this.storage.restoreColdJobs([...restoreIds]);
        if (restored.ledger.length) { this.ledger.applyRehydratedRecords(restored.ledger); this.telemetryLedgerEpoch += 1; }
        if (restored.wrapperJobs.length) this.state.jobs.push(...(restored.wrapperJobs as Job[]));
        stats.restoredLedgerJobs = restored.ledger.length;
        stats.restoredWrapperJobs = restored.wrapperJobs.length;
        if (restored.ledger.length || restored.wrapperJobs.length) { this.dirty = true; this.flush(); }
      } catch (error) {
        stats.skippedReason = error instanceof Error ? error.message : 'session restore failed';
      }
    }
    return stats;
  }

  /** Build the scanner's per-job envelope from a hot ledger job + its current attempt's backend run ref. */
  private sessionArchiveJobOf(job: LedgerJob, state: LedgerState, protectedIds: ReadonlySet<string>): SessionArchiveJob {
    const attempt = state.attempts[job.currentAttemptId];
    return {
      jobId: job.jobId,
      originSessionId: job.originSessionId,
      backendSessionId: attempt?.backendRunRef?.sessionId,
      remote: attempt?.backendRunRef?.remote,
      terminal: ledgerTerminalStatuses.has(job.executionStatus),
      protectedByActivity: protectedIds.has(job.jobId),
      parentJobId: job.parentJobRef?.jobId,
    };
  }

  /**
   * Ledger job ids that must stay hot: unfinished cancellations, unprocessed execution notices, un-acked
   * /un-delivered notices, open tickets, proposed handoffs, and pending process requests. Mirrors the
   * protection set `archiveColdState()` builds, plus tickets/handoffs so a physical hide never strands a
   * half-open workflow.
   */
  private sessionScanProtectedJobIds(): Set<string> {
    const protectedIds = new Set<string>();
    for (const request of this.state.processRequests ?? []) if (request.status === 'pending') protectedIds.add(request.jobId);
    for (const cancellation of Object.values(this.state.executionCancellations ?? {})) {
      if (cancellation.status === 'completed') continue;
      protectedIds.add(cancellation.jobId);
      for (const target of cancellation.targets) protectedIds.add(target.jobId);
    }
    for (const notice of this.state.executionNotices ?? []) if (!notice.processedAt) protectedIds.add(notice.jobId);
    for (const record of this.state.notices) {
      if (record.acknowledged || record.delivered) continue;
      const owner = this.state.jobs.find(job => job.taskId === record.notice.taskId && job.originSessionId === record.notice.originSessionId);
      if (owner?.ledgerJobId) protectedIds.add(owner.ledgerJobId);
    }
    const ledgerState = this.ledger.readonlyState();
    for (const [jobId, ticket] of Object.entries(ledgerState.tickets ?? {})) if (ticket.status !== 'closed') protectedIds.add(jobId);
    for (const handoff of ledgerState.handoffs ?? []) {
      if (handoff.status !== 'proposed') continue;
      protectedIds.add(handoff.fromJobId);
      if (handoff.childJobId) protectedIds.add(handoff.childJobId);
    }
    return protectedIds;
  }

  /** origin session id -> bound session host alias (empty when the store exposes no bindings). */
  private sessionOriginHosts(): Map<string, string> {
    const store = (this.sessions as unknown as { store?: { loadBindings?: () => Array<{ originSessionId: string; host: string }> } }).store;
    let bindings: Array<{ originSessionId: string; host: string }> = [];
    try { bindings = typeof store?.loadBindings === 'function' ? store.loadBindings() : []; } catch { bindings = []; }
    return new Map(bindings.map(binding => [binding.originSessionId, binding.host] as const));
  }
  private async deliver(record: NoticeRecord): Promise<void> {
    const id = record.notice.noticeId;
    const target = this.config.notificationTargets[record.target!];
    if (!target || this.delivering.has(id)) return;
    this.delivering.add(id);
    const controller = new AbortController(); this.controllers.add(controller);
    try {
      const response = await fetch(target.url, { method: 'POST', redirect: 'error', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${target.token}`, 'Idempotency-Key': id }, body: JSON.stringify(record.notice) });
      await response.body?.cancel();
      if (response.ok) { record.delivered = true; this.save(); }
    } catch { /* Durable outbox retries on the next tick, with the same ID. */ }
    finally { this.controllers.delete(controller); this.delivering.delete(id); }
  }
  /**
   * Step 2: enqueue already-coalesced room frames. This method does not reconcile inline: the existing
   * durable session pump owns host delivery and retry, so room posts return promptly after the flush.
   * The synthetic sender is the ROOM, never the person, which makes sender self-delivery impossible by
   * construction in addition to the explicit recipient filter in RoomService.
   */
  private deliverRoomWakes(wakes: readonly RoomWake[]): void {
    for (const wake of wakes) {
      const toSessionId = this.sessions.normalizeSessionId(wake.toHost, wake.toSessionId);
      const owner = this.sessions.originForTarget(wake.toHost, toSessionId);
      const messageId = wake.deliveryId;
      if (owner) {
        this.sessions.enqueue({ originSessionId: owner, messageId, text: wake.text, mode: 'queue',
          fromSessionId: wake.fromSessionId, fromHost: wake.fromHost,
          notice: { form: 'notice', summary: wake.summary }, threadId: `session-room:${wake.roomId}` });
      } else {
        this.sessions.enqueueTarget({ targetKey: `session-msg:${wake.toHost}:${toSessionId}`,
          host: wake.toHost, sessionId: toSessionId, messageId, text: wake.text, mode: 'queue',
          fromSessionId: wake.fromSessionId, fromHost: wake.fromHost,
          notice: { form: 'notice', summary: wake.summary }, threadId: `session-room:${wake.roomId}` });
      }
    }
  }

  /**
   * Send one cross-session message. Every parameter is validated before anything is persisted, so a
   * rejected call leaves no dirty delivery. A bound target joins its owner FIFO and therefore merges
   * with that session's A2A notices; an unbound target gets its own queue.
   *
   * The call awaits `this.sessions.reconcile()` — the serial, shared delivery pump that prevents
   * duplicate sends — so this one delivery's real host verdict is best-effort known before returning:
   * a wrong/nonexistent `toSessionId` is refused synchronously (and its never-sent row discarded)
   * instead of leaving a `pending`/`rejected` record that blocks `/health`.
   */
  private async sessionMessageSend(input: z.output<typeof sessionMessageSendSchema>) {
    // PR-T1: the causal tags are gateway-private. They are consumed here and NEVER forwarded into the
    // delivery queue or the L0 host envelope (`messageCorrelationSchema` stays frozen).
    const { traceId: inputTraceId, causedBy: inputCausedBy, ...deliveryInput } = input;
    input = deliveryInput as z.output<typeof sessionMessageSendSchema>;
    let { fromSessionId, toSessionId } = input;
    const messageId = input.messageId ?? `session-msg:${randomUUID()}`;
    if (isReservedMessageId(messageId)) {
      throw new Error(`The ${RESERVED_MESSAGE_ID_PREFIXES.join(', ')} message ID namespaces are reserved for task notifications`);
    }
    const routed = this.resolveLogicalRoutingTarget(toSessionId, input.toHost);
    toSessionId = routed.sessionId;
    const hosts = this.sessions.hostNames();
    const boundHosts = this.sessions.hostsForSession(toSessionId);
    // An ambiguous target must not silently pick one of its hosts: that would misroute the message.
    if (!routed.host && boundHosts.length > 1) {
      throw new Error('toSessionId is bound to multiple session hosts; pass toHost explicitly');
    }
    const toHost = routed.host
      ?? boundHosts[0]
      ?? routed.fallbackHost
      ?? (hosts.includes('dsh-local') ? 'dsh-local' : hosts.length === 1 ? hosts[0] : undefined);
    if (!toHost) throw new Error('Cannot resolve a unique session host for toSessionId; pass toHost');
    // An explicit host must exist and a Codex target must be a thread UUID. A DSH host takes the
    // canonical `session-<uuid>`: normalize before every derived identity below (threadId, owner,
    // targetKey, summary and the enqueued/delivered target).
    toSessionId = this.sessions.resolveTarget({ host: toHost, sessionId: toSessionId }).sessionId;
    const senderHosts = this.sessions.hostsForSession(fromSessionId);
    if (!input.fromHost && senderHosts.length > 1) {
      throw new Error('fromSessionId is bound to multiple session hosts; pass fromHost explicitly');
    }
    const senderHost = input.fromHost ?? (senderHosts.length === 1 ? senderHosts[0] : undefined);
    if (senderHost) fromSessionId = this.sessions.normalizeSessionId(senderHost, fromSessionId);
    const mode = input.mode ?? 'queue';
    const expectsReply = input.expectsReply ?? false;
    const threadId = `session-thread:${createHash('sha256').update(JSON.stringify([
      fromSessionId, input.fromHost ?? null, toHost, toSessionId, messageId,
    ])).digest('hex')}`;
    const metadata = formatSessionMessageMetadata({ messageId, expectsReply });
    const text = `[跨会话留言]\n${metadata}\n---\n${input.text}`;
    // The wrapper is part of the delivered body; refuse before enqueue when it no longer fits the host limit.
    if (Buffer.byteLength(text, 'utf8') > 256 * 1024) {
      throw new Error('Cross-session message exceeds the 256 KiB host delivery limit after adding message metadata');
    }
    const rawSummary = input.summary ?? `来自 ${fromSessionId} 的留言（${expectsReply ? '需要回复' : '无需回复'}）`;
    const summary = rawSummary.length <= 240 ? rawSummary : `${rawSummary.slice(0, 239)}…`;
    const notice = { form: 'notice' as const, summary };
    const owner = this.sessions.originForTarget(toHost, toSessionId);
    const targetKey = `session-msg:${toHost}:${toSessionId}`;
    const kind = owner ? 'owner' as const : 'target' as const;
    const scopeId = owner ?? targetKey;
    const correlation = normalizeCorrelation(input.correlation);
    const preview = messagePreview(input.text);
    const existed = owner
      ? this.sessions.hasDelivery(owner, messageId)
      : this.sessions.hasTargetDelivery(targetKey, messageId);
    // A queue already blocked by a rejected head must fail closed before appending another pending row.
    if (!existed) {
      const blocked = this.sessions.blockedHeadError(kind, scopeId);
      if (blocked?.status === 'rejected') {
        throw new Error(`Cannot deliver cross-session message to ${toHost}/${toSessionId}: target queue is blocked by a rejected delivery (${blocked.error ?? 'rejected'})`);
      }
    }
    if (owner) {
      this.sessions.enqueue({ originSessionId: owner, messageId, text, mode, fromSessionId,
        ...(input.fromHost ? { fromHost: input.fromHost } : {}), expectsReply, threadId, preview, notice,
        ...(correlation ? { correlation } : {}) });
    } else {
      this.sessions.enqueueTarget({ targetKey, host: toHost, sessionId: toSessionId, messageId, text, mode, fromSessionId,
        ...(input.fromHost ? { fromHost: input.fromHost } : {}), expectsReply, threadId, preview, notice,
        ...(correlation ? { correlation } : {}) });
    }
    // Wait only for `this.sessions.reconcile()` — the serial, shared delivery pump (no duplicate sends) —
    // never the whole remote A2A reconcile; this is a best-effort verdict for this one delivery.
    await this.sessions.reconcile();
    const latest = owner
      ? this.sessions.get({ originSessionId: owner, messageId })
      : this.sessions.getTarget({ targetKey, messageId });
    if (latest.status === 'rejected') {
      // The host explicitly refused this brand-new admission: remove it so there is zero dirty record.
      // AUTH_FAILED is the one definitive rejection that must never be auto-discarded: the message
      // stays in the durable queue so it can be resolved and retried after the auth is fixed.
      if (latest.errorCode !== 'AUTH_FAILED' && !existed) this.sessions.discardRejectedDelivery(kind, scopeId, messageId);
      throw new Error(`Cannot deliver cross-session message to ${toHost}/${toSessionId}: ${latest.error ?? 'DSH rejected the session message.'}`);
    }
    if (latest.status === 'pending') {
      // Race fallback: our row is still pending, but a rejected head is already blocking the queue. Because
      // `collectBatch` never merges a `steer` message behind a queue head (and the pump stops at a rejected
      // head), this row was never dispatched: status `pending` + `attempts === 0` proves it. Discard it with
      // `discardPendingDelivery` (NOT `discardRejectedDelivery`, which only deletes `rejected` rows and would
      // leave this `pending` row as dead-code dirt at the tail).
      const blocked = this.sessions.blockedHeadError(kind, scopeId);
      if (blocked?.status === 'rejected') {
        if (!existed) this.sessions.discardPendingDelivery(kind, scopeId, messageId);
        throw new Error(`Cannot deliver cross-session message to ${toHost}/${toSessionId}: ${blocked.error ?? 'DSH rejected the session message.'}`);
      }
    }
    // PR-T1: only a message the host did not refuse becomes a causal hop. A pure chat message with no
    // resolvable task context is left out of the graph instead of being forced into a fake trace.
    this.recordCrossSessionMessage({ fromSessionId, toSessionId, messageId,
      ...(inputTraceId ? { traceId: inputTraceId } : {}), ...(inputCausedBy ? { causedBy: inputCausedBy } : {}),
      ...(correlation?.job_id ? { correlationJobId: correlation.job_id } : {}) });
    return { messageId, fromSessionId, ...(input.fromHost ? { fromHost: input.fromHost } : {}), toHost, toSessionId, mode,
      expectsReply, threadId, status: latest.status, queuedOn: kind,
      ...(correlation ? { correlation } : {}), receipt: latest };
  }
  /**
   * Record a `cross_session_msg` edge when — and only when — the message has a resolvable causal
   * context: an explicit trace, explicit `causedBy`, a correlation job, a recent return, or a task this
   * sender is currently executing. Unrelated chat stays out of the topology graph.
   */
  private recordCrossSessionMessage(input: { fromSessionId: string; toSessionId: string; messageId: string;
    traceId?: string; causedBy?: CausedByInput; correlationJobId?: string }): void {
    try {
      const explicit = this.resolveExplicitCausality({ originSessionId: input.fromSessionId,
        ...(input.traceId ? { traceId: input.traceId } : {}), ...(input.causedBy ? { causedBy: input.causedBy } : {}) });
      let traceId = explicit.traceId;
      let fromJobId: string | undefined;
      let fromAttemptId: string | undefined;
      let confidence: 'explicit' | 'inferred' = explicit.edges.length || input.traceId ? 'explicit' : 'inferred';
      let noticeId: string | undefined;
      let latencyMs: number | undefined;
      const nowMs = this.now();
      // Carry the resolved upstream anchor onto the message edge: an explicit `causedBy` already found
      // the task behind this message, and re-deriving it would lose that precise attribution.
      const anchor = explicit.anchors[0];
      if (anchor) {
        fromJobId ??= anchor.jobId;
        fromAttemptId ??= anchor.attemptId;
        noticeId ??= anchor.noticeId;
        if (anchor.anchorMs !== undefined && Number.isFinite(anchor.anchorMs)) latencyMs ??= Math.max(0, nowMs - anchor.anchorMs);
      }
      if (input.correlationJobId && this.canReferenceJob(input.fromSessionId, input.correlationJobId)) {
        const job = this.ledger.getJobSummary(input.correlationJobId);
        if (job) {
          traceId ??= job.traceId ?? job.jobId;
          fromJobId ??= job.jobId;
          fromAttemptId ??= job.currentAttemptId;
          // A correlation tag the sender is genuinely entitled to is an explicit claim, not a guess.
          if (!explicit.edges.length && !input.traceId) confidence = 'explicit';
        }
      }
      if (!traceId) {
        const returns = this.routingReturns.peekForDispatch(input.fromSessionId, nowMs);
        if (returns.length) {
          const entry = returns[0]!;
          traceId = entry.traceId;
          fromJobId = entry.jobId;
          fromAttemptId = entry.attemptId;
          noticeId = entry.noticeId;
          latencyMs = Math.max(0, nowMs - entry.anchorMs);
          confidence = 'inferred';
        }
      }
      if (!traceId) {
        const executing = this.deriveSessionCausality(input.fromSessionId);
        if (executing) { traceId = executing.traceId; fromJobId = executing.jobId; fromAttemptId = executing.attemptId; confidence = 'inferred'; }
      }
      // No task context at all: a pure message is not a topology hop.
      if (!traceId) return;
      const edge = this.edgeOf('cross_session_msg', confidence, { traceId, fromSessionId: input.fromSessionId,
        toSessionId: input.toSessionId, messageId: input.messageId,
        ...(fromJobId ? { fromJobId } : {}), ...(fromAttemptId ? { fromAttemptId } : {}),
        ...(noticeId ? { noticeId } : {}), ...(latencyMs !== undefined ? { latencyMs } : {}),
        identity: ['message', input.messageId] });
      if (edge) this.recordEdge(edge);
    } catch { /* message telemetry is best-effort; the delivery already succeeded. */ }
  }
  /** Reply to a received message by id; the destination and thread are derived, never caller-supplied. */
  private async sessionMessageReply(input: z.output<typeof sessionMessageReplySchema>) {
    let { fromSessionId } = input;
    const { replyToMessageId } = input;
    const messageId = input.messageId ?? `session-msg:${randomUUID()}`;
    if (isReservedMessageId(messageId)) {
      throw new Error(`The ${RESERVED_MESSAGE_ID_PREFIXES.join(', ')} message ID namespaces are reserved for task notifications`);
    }
    const senderHosts = this.sessions.hostsForSession(fromSessionId);
    const fromHost = input.fromHost ?? (senderHosts.length === 1 ? senderHosts[0] : undefined);
    if (!fromHost) throw new Error('Cannot resolve a unique sender host for cross-session reply');
    if (this.sessions.hostKind(fromHost) === 'dsh') fromSessionId = this.sessions.normalizeSessionId(fromHost, fromSessionId);
    const resolved = this.sessions.resolveReply({ replyToMessageId, fromSessionId, host: fromHost });
    const correlation = resolved.parentCorrelation;
    const mode = input.mode ?? 'queue';
    const expectsReply = input.expectsReply ?? false;
    const metadata = formatSessionMessageMetadata({ messageId, expectsReply });
    const text = `[跨会话回复]\n${metadata}\n---\n${input.text}`;
    if (Buffer.byteLength(text, 'utf8') > 256 * 1024) {
      throw new Error('Cross-session reply exceeds the 256 KiB host delivery limit after adding reply metadata');
    }
    const rawSummary = input.summary ?? `回复消息 ${replyToMessageId}`;
    const summary = rawSummary.length <= 240 ? rawSummary : `${rawSummary.slice(0, 239)}…`;
    const notice = { form: 'notice' as const, summary };
    const owner = this.sessions.originForTarget(resolved.toHost, resolved.toSessionId);
    const targetKey = `session-msg:${resolved.toHost}:${resolved.toSessionId}`;
    const kind = owner ? 'owner' as const : 'target' as const;
    const scopeId = owner ?? targetKey;
    const preview = messagePreview(input.text);
    const existed = owner
      ? this.sessions.hasDelivery(owner, messageId)
      : this.sessions.hasTargetDelivery(targetKey, messageId);
    if (!existed) {
      const blocked = this.sessions.blockedHeadError(kind, scopeId);
      if (blocked?.status === 'rejected') {
        throw new Error(`Cannot deliver cross-session reply to ${resolved.toHost}/${resolved.toSessionId}: target queue is blocked by a rejected delivery (${blocked.error ?? 'rejected'})`);
      }
    }
    if (owner) {
      this.sessions.enqueue({ originSessionId: owner, messageId, text, mode, fromSessionId, fromHost,
        expectsReply, replyToMessageId, threadId: resolved.threadId, preview, notice,
        ...(correlation ? { correlation } : {}) });
    } else {
      this.sessions.enqueueTarget({ targetKey, host: resolved.toHost, sessionId: resolved.toSessionId, messageId, text, mode,
        fromSessionId, fromHost, expectsReply, replyToMessageId, threadId: resolved.threadId, preview, notice,
        ...(correlation ? { correlation } : {}) });
    }
    await this.sessions.reconcile();
    const latest = owner
      ? this.sessions.get({ originSessionId: owner, messageId })
      : this.sessions.getTarget({ targetKey, messageId });
    if (latest.status === 'rejected') {
      if (latest.errorCode !== 'AUTH_FAILED' && !existed) this.sessions.discardRejectedDelivery(kind, scopeId, messageId);
      throw new Error(`Cannot deliver cross-session reply to ${resolved.toHost}/${resolved.toSessionId}: ${latest.error ?? 'DSH rejected the session message.'}`);
    }
    if (latest.status === 'pending') {
      const blocked = this.sessions.blockedHeadError(kind, scopeId);
      if (blocked?.status === 'rejected') {
        if (!existed) this.sessions.discardPendingDelivery(kind, scopeId, messageId);
        throw new Error(`Cannot deliver cross-session reply to ${resolved.toHost}/${resolved.toSessionId}: ${blocked.error ?? 'rejected'}`);
      }
    }
    this.recordCrossSessionMessage({ fromSessionId, toSessionId: resolved.toSessionId, messageId,
      ...(correlation?.job_id ? { correlationJobId: correlation.job_id } : {}) });
    return { messageId, fromSessionId, fromHost, toHost: resolved.toHost, toSessionId: resolved.toSessionId,
      replyToMessageId, threadId: resolved.threadId, expectsReply, mode, status: latest.status, queuedOn: kind,
      ...(correlation ? { correlation } : {}), receipt: latest };
  }
  async invoke(method: string, params: unknown, options?: { executionQueryPollingGuard?: boolean }): Promise<unknown> {
    if (this.closed) throw new Error('Gateway is closed');
    const operation = this.invokeMethod(method, params, options);
    this.operations.add(operation);
    // Strongly-persisted mutations (dispatch, cancel, subscribe, approvals, ack, ...) flush themselves before
    // returning and surface a write failure. Here we only mop up whatever this call left dirty, and a read-only
    // call must never fail because of an unrelated residual write, so the fallback flush is best-effort.
    try { return await operation; } finally {
      this.operations.delete(operation);
      if (this.dirty) { try { this.flush(); } catch { /* keep pending; the coalescing timer retries */ } }
    }
  }
  private resolveAliasOrigin(sessionId: string): string {
    const aliases = this.state.sessionAliases;
    if (!aliases) return sessionId;
    let current = sessionId;
    const visited = new Set<string>([current]);
    for (let depth = 0; depth < 8; depth += 1) {
      const next = aliases[current]?.originSessionId;
      if (!next || next === current || visited.has(next)) break;
      visited.add(next);
      current = next;
    }
    return current;
  }

  private resolveOriginSessionId(sessionId: string): string {
    const current = this.resolveAliasOrigin(sessionId);
    const record = logicalRecordFor(this.state, current);
    // Only remap an active logical ID that is NOT itself a direct session binding key and NOT a
    // retired physical shell, so legacy `{ originSessionId: 'coach-1', sessionId: 'existing-session' }`
    // bindings keep their own key and retired shells still hit `assertNotRotatedOut` (409).
    if (record && current === record.logicalSessionId && current !== record.currentShell.sessionId
      && !retiredShell(this.state, current)) {
      try {
        if (!this.sessions.getBindingStatus(current).bound) return record.currentShell.sessionId;
      } catch { /* leave unremapped if session store is unavailable */ }
    }
    return current;
  }

  private resolveLogicalRoutingTarget(
    toSessionId: string,
    explicitToHost?: string,
  ): { sessionId: string; host?: string; fallbackHost?: string } {
    const aliasResolved = this.resolveAliasOrigin(toSessionId);
    const record = logicalRecordFor(this.state, aliasResolved);
    if (record && record.status === 'active') {
      const validHost = this.sessions.hostNames().includes(record.currentShell.host)
        ? record.currentShell.host
        : undefined;
      if (explicitToHost) {
        return { sessionId: record.currentShell.sessionId, host: explicitToHost };
      }
      if (aliasResolved !== record.currentShell.sessionId) {
        return { sessionId: record.currentShell.sessionId, ...(validHost ? { host: validHost } : {}) };
      }
      return { sessionId: record.currentShell.sessionId, ...(validHost ? { fallbackHost: validHost } : {}) };
    }
    return { sessionId: aliasResolved, ...(explicitToHost ? { host: explicitToHost } : {}) };
  }

  private a2aLogicalSessionId(job: { ledgerJobId?: string; contextId: string }, sessionRole?: string): string {
    if (job.ledgerJobId) {
      return sessionRole && sessionRole !== 'executor'
        ? `a2a:${job.ledgerJobId}:${sessionRole}`
        : `a2a:${job.ledgerJobId}`;
    }
    return `a2a:ctx:${job.contextId}`;
  }

  private syncA2ALogicalSessions(job: Job): boolean {
    const sessionId = job.sessionId?.trim();
    if (!sessionId) return false;
    const nowIso = new Date(this.now()).toISOString();
    const attempt = job.attemptId ? this.ledger.findAttemptReadonly(job.attemptId) : undefined;
    const sessionRole = attempt?.sessionRole;
    const targetId = attempt?.targetSnapshot?.targetId;
    let originHost: string | undefined;
    try {
      originHost = this.sessions.getBindingStatus(job.originSessionId).binding?.host;
    } catch { /* session store may be unavailable */ }
    let changed = false;
    if (ensureObservedOriginLogicalSession(this.state, {
      originSessionId: job.originSessionId,
      ...(originHost ? { host: originHost } : {}),
      boundAt: job.checkedAt || nowIso,
    }, nowIso).changed) {
      changed = true;
    }
    if (ensureA2AWorkerLogicalSession(this.state, {
      logicalSessionId: this.a2aLogicalSessionId(job, sessionRole),
      sessionId,
      host: job.remote || 'a2a',
      boundAt: job.checkedAt || nowIso,
      originSessionId: job.originSessionId,
      ...(job.ledgerJobId ? { jobId: job.ledgerJobId } : {}),
      ...(targetId ? { targetId } : {}),
      ...(sessionRole ? { role: sessionRole } : {}),
      ...(job.agentPreset ? { agentPreset: job.agentPreset } : {}),
    }, nowIso).changed) {
      changed = true;
    }
    return changed;
  }

  private backfillLogicalSessions(flushIfChanged: boolean): number {
    const nowIso = new Date(this.now()).toISOString();
    let bindings: LogicalBackfillBinding[] = [];
    try {
      bindings = this.sessions.listBindings().map(item => ({
        originSessionId: item.originSessionId,
        host: item.host,
        sessionId: item.sessionId,
        createdAt: item.createdAt,
        ...(item.capabilities ? { capabilities: item.capabilities } : {}),
      }));
    } catch {
      return 0;
    }
    const rotations: LogicalBackfillRotation[] = Object.values(this.state.sessionRotations ?? {}).map(item => ({
      fromOriginSessionId: item.fromOriginSessionId,
      toOriginSessionId: item.toOriginSessionId,
      host: item.host,
      rotatedAt: item.rotatedAt,
      ...(item.reason !== undefined ? { reason: item.reason } : {}),
    }));
    let created = 0;
    if (bindings.length > 0 || rotations.length > 0) {
      created += backfillLogicalSessions(this.state, bindings, rotations, nowIso);
    }

    const a2aGroups = new Map<string, LogicalBackfillA2AEntry>();
    try {
      const ledgerState = this.ledger.readonlyState();
      const sortedAttempts = Object.values(ledgerState.attempts ?? {})
        .sort((left, right) => (left.createdAt ?? '').localeCompare(right.createdAt ?? '') || left.attemptId.localeCompare(right.attemptId));
      for (const attempt of sortedAttempts) {
        const sessionId = typeof attempt.backendRunRef?.sessionId === 'string' ? attempt.backendRunRef.sessionId.trim() : '';
        if (!sessionId) continue;
        const job = ledgerState.jobs[attempt.jobId];
        if (!job) continue;
        const logicalSessionId = this.a2aLogicalSessionId({ ledgerJobId: job.jobId, contextId: job.jobId }, attempt.sessionRole);
        const host = (typeof attempt.backendRunRef?.remote === 'string' && attempt.backendRunRef.remote.trim())
          || (typeof attempt.targetSnapshot?.remote === 'string' && attempt.targetSnapshot.remote.trim())
          || 'a2a';
        const boundAt = attempt.createdAt || job.createdAt || nowIso;
        let entry = a2aGroups.get(logicalSessionId);
        if (!entry) {
          const agentPreset = typeof attempt.targetSnapshot?.agentPreset === 'string' && attempt.targetSnapshot.agentPreset.trim()
            ? attempt.targetSnapshot.agentPreset.trim()
            : undefined;
          entry = {
            logicalSessionId,
            originSessionId: job.originSessionId,
            jobId: job.jobId,
            ...(attempt.targetSnapshot?.targetId ? { targetId: attempt.targetSnapshot.targetId } : {}),
            ...(attempt.sessionRole ? { role: attempt.sessionRole } : {}),
            ...(agentPreset ? { agentPreset } : {}),
            shells: [],
          };
          a2aGroups.set(logicalSessionId, entry);
        }
        entry.shells.push({ sessionId, host, boundAt });
      }
    } catch { /* ledger may not be ready in minimal startup tests */ }

    for (const job of this.state.jobs) {
      if (job.ledgerJobId || !job.sessionId?.trim()) continue;
      const logicalSessionId = this.a2aLogicalSessionId(job);
      let entry = a2aGroups.get(logicalSessionId);
      if (!entry) {
        entry = {
          logicalSessionId,
          originSessionId: job.originSessionId,
          ...(job.agentPreset ? { agentPreset: job.agentPreset } : {}),
          shells: [],
        };
        a2aGroups.set(logicalSessionId, entry);
      }
      entry.shells.push({ sessionId: job.sessionId.trim(), host: job.remote || 'a2a', boundAt: job.checkedAt || nowIso });
    }

    if (a2aGroups.size > 0) {
      created += backfillA2ALogicalSessions(this.state, [...a2aGroups.values()], nowIso);
    }
    if (created > 0) {
      this.save();
      if (flushIfChanged) this.flush();
    }
    return created;
  }

  private registerLogicalSessionRpc(input: z.output<typeof sessionLogicalRegisterSchema>): LogicalSessionProjection & { created: boolean } {
    if (!this.sessions.hostNames().includes(input.host)) {
      throw new LogicalSessionError(400, 'INVALID_PARAMS', `INVALID_PARAMS: Unknown session host: ${input.host}`);
    }
    const sessionId = this.sessions.normalizeSessionId(input.host, input.sessionId);
    const result = registerLogicalSession(
      this.state,
      { ...input, sessionId },
      new Date(this.now()).toISOString(),
    );
    if (result.changed) {
      this.save();
      this.flush();
    }
    return { ...result.projection, created: result.created };
  }

  private countLogicalSessions(filter: {
    kind?: LogicalSessionKind;
    resident?: boolean;
    roleKind?: SessionCapabilityRoleKind;
    originSessionId?: string;
    status?: 'active' | 'retired';
  }): number {
    return Object.values(this.state.logicalSessions ?? {})
      .filter(record => !filter.kind || record.kind === filter.kind)
      .filter(record => filter.resident === undefined || (record.capabilities?.resident === true) === filter.resident)
      .filter(record => !filter.roleKind || record.capabilities?.roleKind === filter.roleKind)
      .filter(record => !filter.originSessionId || record.a2a?.originSessionId === filter.originSessionId)
      .filter(record => !filter.status || record.status === filter.status)
      .length;
  }

  /** Read-only logical-session projection for `/workbench/logical-sessions`. Never writes or flushes. */
  workbenchLogicalSessions(query: {
    kind?: LogicalSessionKind;
    resident?: boolean;
    roleKind?: SessionCapabilityRoleKind;
    originSessionId?: string;
    status?: 'active' | 'retired';
    limit?: number;
  } = {}): { sessions: LogicalSessionProjection[]; total: number } {
    const sessions = listLogicalSessions(this.state, query);
    const total = this.countLogicalSessions(query);
    return { sessions, total };
  }

  private registerSessionAliases(input: z.output<typeof sessionAliasRegisterSchema>): {
    originSessionId: string;
    registered: string[];
    skipped: string[];
  } {
    const canonicalOrigin = this.resolveOriginSessionId(input.originSessionId);
    const map = this.state.sessionAliases ?? (this.state.sessionAliases = {});
    const nowIso = new Date(this.now()).toISOString();
    const registered: string[] = [];
    const skipped: string[] = [];
    let changed = false;
    for (const rawAlias of new Set(input.aliases)) {
      if (rawAlias === canonicalOrigin || this.resolveOriginSessionId(canonicalOrigin) === rawAlias) {
        skipped.push(rawAlias);
        continue;
      }
      const existing = map[rawAlias];
      if (existing && existing.originSessionId === canonicalOrigin && (input.agent === undefined || existing.agent === input.agent)) {
        registered.push(rawAlias);
        continue;
      }
      map[rawAlias] = {
        originSessionId: canonicalOrigin,
        ...(input.agent ? { agent: input.agent } : existing?.agent ? { agent: existing.agent } : {}),
        updatedAt: nowIso,
      };
      registered.push(rawAlias);
      changed = true;
    }
    if (changed) {
      this.dirty = true;
      this.flush();
    }
    return { originSessionId: canonicalOrigin, registered, skipped };
  }

  private canonicalizeSessionParams(method: string, params: unknown): unknown {
    if (method === 'session_alias_register' || method === 'session_alias_resolve'
      || method === 'session_logical_register' || method === 'session_logical_get'
      || method === 'session_logical_resolve' || method === 'session_logical_list') return params;
    if (!params || typeof params !== 'object' || Array.isArray(params)) return params;
    const hasAliases = Boolean(this.state.sessionAliases && Object.keys(this.state.sessionAliases).length > 0);
    const hasLogical = Boolean(this.state.logicalSessions && Object.keys(this.state.logicalSessions).length > 0);
    if (!hasAliases && !hasLogical) return params;
    const record = params as Record<string, unknown>;
    let next: Record<string, unknown> | undefined;
    if (typeof record.originSessionId === 'string') {
      const canonical = this.resolveOriginSessionId(record.originSessionId);
      if (canonical !== record.originSessionId) {
        next = { ...record, originSessionId: canonical };
        if (method === 'session_bind' && record.sessionId === record.originSessionId) {
          next.sessionId = canonical;
        }
      }
    }
    if ((method === 'session_message_send' || method === 'session_message_reply') && typeof record.fromSessionId === 'string') {
      const canonicalFrom = this.resolveOriginSessionId(record.fromSessionId);
      if (canonicalFrom !== record.fromSessionId) {
        next = { ...(next ?? record), fromSessionId: canonicalFrom };
      }
    }
    if (method === 'session_message_inbox' && typeof record.sessionId === 'string') {
      const canonicalSession = this.resolveOriginSessionId(record.sessionId);
      if (canonicalSession !== record.sessionId) {
        next = { ...(next ?? record), sessionId: canonicalSession };
      }
    }
    return next ?? params;
  }

  /** Immediate-first predecessor origins reachable along `sessionRotations` and logical shell history. */
  private predecessorOriginsOf(originSessionId: string): string[] {
    const predecessors: string[] = [];
    const visited = new Set<string>([originSessionId]);
    const rotations = this.state.sessionRotations;
    if (rotations) {
      let frontier = [originSessionId];
      while (frontier.length > 0 && predecessors.length < MAX_SESSION_ROTATION_DEPTH) {
        const nextFrontier: string[] = [];
        for (const target of frontier) {
          for (const record of Object.values(rotations)) {
            if (record.toOriginSessionId !== target || visited.has(record.fromOriginSessionId)) continue;
            visited.add(record.fromOriginSessionId);
            predecessors.push(record.fromOriginSessionId);
            nextFrontier.push(record.fromOriginSessionId);
            if (predecessors.length >= MAX_SESSION_ROTATION_DEPTH) return predecessors;
          }
        }
        frontier = nextFrontier;
      }
    }
    const logical = logicalRecordFor(this.state, originSessionId);
    if (logical && predecessors.length < MAX_SESSION_ROTATION_DEPTH) {
      for (let i = logical.shells.length - 1; i >= 0; i -= 1) {
        const shell = logical.shells[i]!;
        if (!shell.retiredAt || visited.has(shell.sessionId)) continue;
        visited.add(shell.sessionId);
        predecessors.push(shell.sessionId);
        if (predecessors.length >= MAX_SESSION_ROTATION_DEPTH) break;
      }
    }
    return predecessors;
  }

  private resolveReadableJobOrigin(originSessionId: string, jobId: string): { ownerOrigin: string; inherited: boolean } | undefined {
    const owner = this.ledger.ownerOriginOfJob(jobId);
    if (!owner) return undefined;
    if (owner === originSessionId) return { ownerOrigin: owner, inherited: false };
    return this.predecessorOriginsOf(originSessionId).includes(owner)
      ? { ownerOrigin: owner, inherited: true }
      : undefined;
  }

  private assertNotRotatedOut(originSessionId: string, method: string): void {
    const record = this.state.sessionRotations && Object.hasOwn(this.state.sessionRotations, originSessionId)
      ? this.state.sessionRotations[originSessionId] : undefined;
    if (record) {
      throw new SessionRotationError(
        'conflict',
        'SESSION_ROTATED_OUT',
        `Session ${originSessionId} was rotated out to ${record.toOriginSessionId}; ${method} is rejected on the retired shell`,
      );
    }
    const retired = retiredShell(this.state, originSessionId);
    if (retired) {
      const logical = logicalRecordFor(this.state, originSessionId);
      const target = retired.rotatedOutTo ?? logical?.currentShell.sessionId ?? 'a newer shell';
      throw new SessionRotationError(
        'conflict',
        'SESSION_ROTATED_OUT',
        `Session ${originSessionId} was rotated out to ${target}; ${method} is rejected on the retired shell`,
      );
    }
  }

  private rotateSession(input: z.output<typeof sessionRotateSchema>): SessionRotationReceipt {
    const from = this.resolveOriginSessionId(input.fromOriginSessionId);
    const to = this.resolveOriginSessionId(input.toOriginSessionId);
    const requestDigest = createHash('sha256').update(JSON.stringify({
      fromOriginSessionId: from,
      toOriginSessionId: to,
      host: input.host,
      reason: input.reason ?? null,
    })).digest('hex');
    const rotations = this.state.sessionRotations ?? {};
    const existingByRequest = Object.values(rotations).find(record => record.clientRequestId === input.clientRequestId);
    if (existingByRequest) {
      if (existingByRequest.requestDigest !== requestDigest) {
        throw new SessionRotationError(
          'conflict',
          'IDEMPOTENCY_CONFLICT',
          `clientRequestId ${input.clientRequestId} was already used for a different session_rotate request`,
        );
      }
      return structuredClone(existingByRequest.receipt);
    }
    if (from === to) {
      throw new SessionRotationError('invalid', 'INVALID_PARAMS', 'fromOriginSessionId and toOriginSessionId must differ');
    }
    if (!this.sessions.hostNames().includes(input.host)) {
      throw new SessionRotationError('invalid', 'INVALID_PARAMS', `Unknown session host: ${input.host}`);
    }
    if (Object.hasOwn(rotations, from)) {
      throw new SessionRotationError('conflict', 'ALREADY_ROTATED', `Session ${from} was already rotated out to ${rotations[from]!.toOriginSessionId}`);
    }
    const predecessors = this.predecessorOriginsOf(from);
    if (predecessors.includes(to) || Object.hasOwn(rotations, to)) {
      throw new SessionRotationError('conflict', 'ROTATION_CYCLE', `Rotation from ${from} to ${to} would create a cycle or target a retired shell`);
    }
    if (predecessors.length + 1 > MAX_SESSION_ROTATION_DEPTH) {
      throw new SessionRotationError('conflict', 'ROTATION_CYCLE', `Session rotation succession depth exceeds maximum ${MAX_SESSION_ROTATION_DEPTH}`);
    }
    const bindingStatus = this.sessions.getBindingStatus(to);
    if (!bindingStatus.bound || !bindingStatus.binding || bindingStatus.binding.host !== input.host) {
      throw new SessionRotationError('conflict', 'TARGET_NOT_BOUND', `Target session ${to} must be bound to host ${input.host} before session_rotate`);
    }
    const targetHasJobs = this.ledger.hasActiveOwnershipForOrigin(to)
      || this.state.jobs.some(job => job.originSessionId === to)
      || (this.state.executionNotices ?? []).some(item => item.originSessionId === to && !item.processedAt)
      || this.state.notices.some(record => record.notice.originSessionId === to && !record.acknowledged);
    if (targetHasJobs) {
      throw new SessionRotationError('conflict', 'TARGET_NOT_EMPTY', `Target session ${to} must not own existing jobs, todos, or unacknowledged notices`);
    }
    validateRotateLogicalShell(this.state, from, to);

    const extraUnsettledJobIds = new Set<string>();
    for (const req of this.state.processRequests ?? []) {
      if (req.status !== 'pending') continue;
      if (this.ledger.ownerOriginOfJob(req.jobId) === from) {
        extraUnsettledJobIds.add(req.jobId);
        continue;
      }
      const ancestor = this.ancestorJobsOf(req.jobId).find(item => item.originSessionId === from);
      if (ancestor) extraUnsettledJobIds.add(ancestor.jobId);
    }
    for (const notice of this.state.executionNotices ?? []) {
      if (notice.originSessionId === from && !notice.processedAt) extraUnsettledJobIds.add(notice.jobId);
    }
    for (const record of this.state.notices) {
      if (record.acknowledged || record.notice.originSessionId !== from) continue;
      const wrapper = this.state.jobs.find(item => item.originSessionId === from && item.taskId === record.notice.taskId);
      if (wrapper?.ledgerJobId) extraUnsettledJobIds.add(wrapper.ledgerJobId);
    }

    const rotationId = randomUUID();
    const rotatedAt = new Date(this.now()).toISOString();
    const unsettledJobIds = new Set(this.ledger.listUnsettledJobIdsForOrigin(from, extraUnsettledJobIds));
    const ledgerResult = this.ledger.rotateOriginOwnership({
      fromOriginSessionId: from,
      toOriginSessionId: to,
      jobIds: unsettledJobIds,
      rotationId,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      now: rotatedAt,
    });
    const migratedJobSet = new Set(ledgerResult.migratedJobIds);

    for (const job of this.state.jobs) {
      if (job.originSessionId === from && job.ledgerJobId && migratedJobSet.has(job.ledgerJobId)) {
        job.originSessionId = to;
      }
    }
    let executionNoticesCount = 0;
    for (const notice of this.state.executionNotices ?? []) {
      if (notice.originSessionId === from && !notice.processedAt) {
        notice.originSessionId = to;
        executionNoticesCount += 1;
      }
    }
    let remoteNoticesCount = 0;
    for (const record of this.state.notices) {
      if (record.notice.originSessionId === from && !record.acknowledged) {
        record.notice.originSessionId = to;
        remoteNoticesCount += 1;
      }
    }
    let subscriptionsCount = 0;
    for (const sub of this.state.subscriptions ?? []) {
      if (sub.originSessionId === from && (sub.scope !== 'job' || !sub.jobId || migratedJobSet.has(sub.jobId))) {
        sub.originSessionId = to;
        subscriptionsCount += 1;
      }
    }
    for (const cancel of Object.values(this.state.executionCancellations ?? {})) {
      if (cancel.originSessionId === from && cancel.status !== 'completed') {
        cancel.originSessionId = to;
      }
    }
    let reviewerBindingsCount = 0;
    if (this.state.reviewerSessionBindings) {
      for (const [key, binding] of Object.entries({ ...this.state.reviewerSessionBindings })) {
        if (binding.originSessionId === from && migratedJobSet.has(binding.jobId)) {
          delete this.state.reviewerSessionBindings[key];
          this.state.reviewerSessionBindings[ledgerKey(to, binding.jobId)] = { ...binding, originSessionId: to };
          reviewerBindingsCount += 1;
        }
      }
    }
    const processRequestsCount = (this.state.processRequests ?? []).filter(
      req => req.status === 'pending' && migratedJobSet.has(req.jobId),
    ).length;

    const receipt: SessionRotationReceipt = {
      rotationId,
      fromOriginSessionId: from,
      toOriginSessionId: to,
      host: input.host,
      rotatedAt,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      migrated: {
        jobs: ledgerResult.migratedJobIds,
        todos: ledgerResult.migratedTodoCount,
        processRequests: processRequestsCount,
        executionNotices: executionNoticesCount,
        remoteNotices: remoteNoticesCount,
        subscriptions: subscriptionsCount,
        reviewerBindings: reviewerBindingsCount,
        cases: ledgerResult.migratedCaseCount,
        heartbeatMigrated: ledgerResult.heartbeatMigrated,
      },
      successionDepth: predecessors.length + 1,
    };
    const nextRotations = this.state.sessionRotations ?? (this.state.sessionRotations = {});
    nextRotations[from] = {
      rotationId,
      fromOriginSessionId: from,
      toOriginSessionId: to,
      host: input.host,
      clientRequestId: input.clientRequestId,
      requestDigest,
      rotatedAt,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      receipt,
    };
    let fromBinding: LogicalBackfillBinding | undefined;
    let toBinding: LogicalBackfillBinding | undefined;
    try {
      const bindings = this.sessions.listBindings();
      fromBinding = bindings.find(item => item.originSessionId === from);
      toBinding = bindings.find(item => item.originSessionId === to);
    } catch { /* fallback to origin ids */ }
    switchLogicalShellOnRotate(this.state, {
      fromOriginSessionId: from,
      toOriginSessionId: to,
      host: input.host,
      rotatedAt,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(fromBinding ? { fromBinding } : {}),
      ...(toBinding ? { toBinding } : {}),
    });
    this.save();
    this.flush();
    return structuredClone(receipt);
  }

  private async invokeMethod(method: string, params: unknown, options?: { executionQueryPollingGuard?: boolean }): Promise<unknown> {
    params = this.canonicalizeSessionParams(method, params);
    if (ROTATION_GUARDED_METHODS.has(method) && params && typeof params === 'object' && !Array.isArray(params)) {
      const origin = (params as { originSessionId?: unknown }).originSessionId;
      if (typeof origin === 'string' && origin.trim()) {
        this.assertNotRotatedOut(origin.trim(), method);
      }
    }
    if (Object.hasOwn(DISCOVERY_METHODS, method)) {
      if (!this.projectDiscovery) throw new Error('Project discovery is disabled; configure projectDiscovery in the trusted gateway configuration');
      return this.projectDiscovery.invoke(method, params);
    }
    if (Object.hasOwn(EXEMPLAR_METHODS, method)) {
      if (method === 'exemplar_get') return this.exemplars.get(params);
      if (method === 'exemplar_list') return this.exemplars.list(params);
      // PR-D1: freeze the authoritative gate facts next to the trajectory. The collector only READS.
      return this.exemplars.capture(
        params,
        (originSessionId, jobId) => this.lookupJobForExemplar(originSessionId, jobId),
        context => this.collectExemplarGateEvidence(context),
      );
    }
    if (Object.hasOwn(TARGET_METHODS, method)) {
      if (method === 'execution_target_probe') return this.probeTarget(z.object({ targetId: string }).strict().parse(params).targetId, { force: true });
      return this.targets.invoke(method, params);
    }
    if (method === 'execution_submit') return this.submitExecution(executionSubmitSchema.parse(params));
    if (method === 'workflow_list') {
      const parsed = workflowListSchema.parse(params);
      // An explicit projectRoot scopes the list to exactly that project.
      return this.workbenchWorkflowList([parsed.projectRoot], { isolated: parsed.projectRoot !== undefined });
    }
    if (method === 'workflow_get') {
      const parsed = workflowGetSchema.parse(params);
      return this.workbenchWorkflow(parsed.workflowId, [parsed.projectRoot], { isolated: parsed.projectRoot !== undefined });
    }
    if (method === 'case_open') {
      const { notifySessions, ...input } = caseOpenSchema.extend({ notifySessions: notifySessionsSchema }).strict().parse(params);
      // This channel is an agent's. It may not write that a person opened the case.
      if (input.createdBy?.kind === 'person') throw new Error('A person opens a case on the workbench page, not through this channel');
      this.validateSubscriptions(input.originSessionId, notifySessions, { scope: 'case', caseId: input.caseId, pendingCase: true });
      const opened = openCase(this.ledger, input);
      this.attachSubscriptions(opened.originSessionId, notifySessions, { scope: 'case', caseId: opened.caseId });
      return opened;
    }
    if (method === 'case_get') {
      const input = caseGetSchema.parse(params);
      const record = projectCase(this.ledger, input.originSessionId, input.caseId);
      if (!record) throw new CaseError('not_found', 'No such case');
      return record;
    }
    if (method === 'case_graph_get') {
      const input = caseGraphGetSchema.parse(params);
      return this.caseGraphView(requireCase(this.ledger, input.originSessionId, input.caseId));
    }
    if (method === 'case_graph_export_workflow') {
      const input = caseGraphExportWorkflowSchema.parse(params);
      const record = requireCase(this.ledger, input.originSessionId, input.caseId);
      return exportCaseGraphToTrialWorkflow({ caseRecord: record, workflowId: input.workflowId,
        ...(input.name ? { name: input.name } : {}), ...(input.description ? { description: input.description } : {}) });
    }
    if (method === 'case_node_append') {
      const input = caseNodeAppendSchema.parse(params);
      const record = requireCase(this.ledger, input.originSessionId, input.caseId);
      const graph = caseGraphFor(record);
      const fromNodeId = input.fromNodeId;
      const requestedAutonomy = input.autonomy ?? 'manual';
      if (requestedAutonomy !== 'manual' && !fromNodeId) throw new CaseDagError('invalid', `${requestedAutonomy} routing requires a source node`);
      if (fromNodeId && !Object.hasOwn(graph.nodes, fromNodeId)) throw new CaseDagError('not_found', `Unknown source node: ${fromNodeId}`);
      const source = fromNodeId ? graph.nodes[fromNodeId] : undefined;
      const sessionSlot = input.sessionSlot ?? source?.sessionSlot ?? 'executor';
      const requestKey = input.clientRequestId && !input.nodeId
        ? createHash('sha256').update(`case-node:${input.originSessionId}:${input.caseId}:${input.clientRequestId}`).digest('hex').slice(0, 32)
        : undefined;
      const nodeId = input.nodeId ?? (requestKey ? `node-${requestKey}` : `node-${randomUUID()}`);
      const proposalId = requestKey ? `proposal-${requestKey}` : `proposal-${randomUUID()}`;
      if (requestKey) {
        const existingNode = Object.hasOwn(graph.nodes, nodeId) ? graph.nodes[nodeId] : undefined;
        if (existingNode) {
          const view = this.caseGraphView(record);
          return { node: view.nodes.find(node => node.nodeId === nodeId), graph: view };
        }
        const existingProposal = graph.proposals.find(proposal => proposal.proposalId === proposalId);
        if (existingProposal) return { proposal: structuredClone(existingProposal), graph: this.caseGraphView(record) };
      }
      if (Object.hasOwn(graph.nodes, nodeId)) throw new CaseDagError('conflict', `Node ${nodeId} already exists`);
      const boundJob = input.jobId ? this.ledger.get(input.originSessionId, input.jobId) : undefined;
      if (boundJob && boundJob.caseId !== input.caseId) throw new CaseDagError('invalid', 'Job does not belong to this case');
      const rootRisk = input.riskLevel ?? 'medium';
      const riskRank = { low: 0, medium: 1, high: 2 };
      if (!fromNodeId && input.targetId !== undefined && (rootRisk === 'high'
        || (record.mandateEnvelope?.maxRisk && riskRank[rootRisk] > riskRank[record.mandateEnvelope.maxRisk])
        || (record.mandateEnvelope?.allowedTargets && !record.mandateEnvelope.allowedTargets.includes(input.targetId)))) {
        throw new CaseDagError('forbidden', 'Unsafe root nodes require a person-approved route proposal');
      }
      const candidate: CaseDagNode = { nodeId, brief: input.brief, dependsOn: [], action: input.action, sessionSlot,
        targetId: input.targetId, jobId: input.jobId, returnToSlot: input.returnToSlot, cycleKey: input.cycleKey,
        autonomy: requestedAutonomy, hasAutoGate: input.hasAutoGate, riskLevel: input.riskLevel,
        status: 'pending', createdAt: '', updatedAt: '' };
      const preview = fromNodeId ? createCaseRouteProposal(graph, { proposalId, fromNodeId, action: input.action,
        sessionSlot, returnToSlot: input.returnToSlot, targetId: input.targetId, roleId: input.roleId,
        title: input.title, brief: input.brief, requestedAutonomy, riskLevel: input.riskLevel }, record.mandateEnvelope) : undefined;
      const proposalRequired = requestedAutonomy === 'propose' || Boolean(preview?.proposal.requiresPerson)
        || (requestedAutonomy === 'auto' && !preview?.autoEligible);
      if (!fromNodeId && proposalRequired) throw new CaseDagError('forbidden', 'Unsafe root nodes require a person-approved route proposal');
      // A request that will become a proposal must not be rejected merely because it carried dispatch fields.
      if (input.dispatch && !proposalRequired) this.validateCaseDispatch(input.originSessionId, record, graph, candidate, input.input);
      let appended: CaseDagNode | undefined;
      let proposal: CaseRouteProposal | undefined;
      let updated = this.ledger.updateCase(input.originSessionId, input.caseId, next => {
        let current = caseGraphFor(next);
        if (!next.graph) next.graph = current;
        if (proposalRequired) {
          const created = createCaseRouteProposal(current, { proposalId, fromNodeId: fromNodeId!, action: input.action,
            sessionSlot, returnToSlot: input.returnToSlot, targetId: input.targetId, roleId: input.roleId,
            title: input.title, brief: input.brief, requestedAutonomy, riskLevel: input.riskLevel }, next.mandateEnvelope);
          current = created.graph; proposal = created.proposal; next.graph = current; return;
        }
        current = appendCaseNode(current, { ...candidate, nodeId, fromNodeId, title: input.title, brief: input.brief,
          dependsOn: [...new Set([...(fromNodeId ? [fromNodeId] : []), ...(input.dependsOn ?? [])])],
          roleId: input.roleId, replacesJobId: input.replacesJobId, autonomy: requestedAutonomy,
          hasAutoGate: input.hasAutoGate, riskLevel: input.riskLevel, returnToSlot: input.returnToSlot, cycleKey: input.cycleKey });
        if (boundJob) {
          const sessionId = boundJob.attempts.find(item => item.attemptId === boundJob.currentAttemptId)?.backendRunRef?.sessionId;
          current.sessionSlots[sessionSlot] = { ...current.sessionSlots[sessionSlot], jobId: boundJob.jobId,
            ...(sessionId ? { sessionId } : {}), updatedAt: new Date().toISOString() };
        }
        next.graph = current; appended = current.nodes[nodeId];
      }, { eventType: proposalRequired ? 'case.route_downgraded' : 'case.node_appended' });
      let dispatchError: string | undefined;
      if (input.dispatch && appended && appended.status !== 'blocked') {
        const dispatchNode = { ...appended, jobId: appended.jobId ?? updated.graph?.sessionSlots[sessionSlot]?.jobId };
        const outcome = await this.dispatchAndBindCaseNode(input.originSessionId, input.caseId, dispatchNode,
          input.input!, input.clientRequestId, input.initiatedBy);
        updated = outcome.record; dispatchError = outcome.error;
      }
      return { ...(appended ? { node: this.caseGraphView(updated).nodes.find(node => node.nodeId === nodeId) } : {}),
        ...(proposal ? { proposal: structuredClone(proposal) } : {}), ...(dispatchError ? { error: dispatchError } : {}),
        graph: this.caseGraphView(updated) };
    }
    if (method === 'case_route_propose') {
      const input = caseRouteProposeSchema.parse(params);
      let created: ReturnType<typeof createCaseRouteProposal> | undefined;
      const updated = this.ledger.updateCase(input.originSessionId, input.caseId, next => {
        const current = caseGraphFor(next);
        const source = current.nodes[input.fromNodeId];
        if (!source) throw new CaseDagError('not_found', `Unknown source node: ${input.fromNodeId}`);
        created = createCaseRouteProposal(current, { proposalId: `proposal-${randomUUID()}`, fromNodeId: input.fromNodeId,
          action: input.action, sessionSlot: input.sessionSlot ?? source.sessionSlot, returnToSlot: input.returnToSlot,
          targetId: input.targetId, roleId: input.roleId, title: input.title, brief: input.brief,
          requestedAutonomy: input.requestedAutonomy, riskLevel: input.riskLevel }, next.mandateEnvelope);
        next.graph = created.graph;
      }, { eventType: 'case.route_proposed' });
      return { proposal: structuredClone(created!.proposal), autoEligible: created!.autoEligible, graph: this.caseGraphView(updated) };
    }
    if (method === 'case_route_decide') {
      const input = caseRouteDecideSchema.parse(params);
      // /invoke is an agent channel: it may act as coach, never as a person or claim page/relay provenance.
      if (input.decidedBy.kind === 'person') throw new CaseDagError('forbidden', 'case_route_decide cannot claim decidedBy.kind="person" over RPC; use the workbench case route decision page');
      if (input.decidedBy.via !== undefined) throw new CaseDagError('forbidden', 'case_route_decide cannot claim decidedBy.via over RPC; only the workbench page records via="page"|"relay"');
      return this.decideCaseRoute(input);
    }
    if (method === 'execution_continue') {
      const input = executionContinueSchema.parse(params);
      let job = this.ledger.get(input.originSessionId, input.jobId);
      // A workflow is frozen when a job is created; a continue round can never re-seed it.
      if (input.input.workflowId !== undefined || input.input.workflowDigest !== undefined) {
        throw new Error('input.workflowId is only accepted on execution_submit, not on execution_continue');
      }
      // The atomic contract is frozen too. Split the stored freeze out of the previous attempt BEFORE the
      // caller's input is merged with it, validate the caller's own atomic fields here (not later, not
      // after a replay lookup), and pass the freeze down the INTERNAL `inheritedAtomicTask` channel.
      // A forged `input.atomicTask` therefore never reaches `submitExecution`, is refused with zero
      // orphan attempts, and can never overwrite the inherited contract.
      let attempt = job.attempts.find(item => item.attemptId === job.currentAttemptId)!;
      const storedAtomicTask = takeStoredAtomicTask(attempt.input as Record<string, unknown>);
      assertContinueAtomicTaskInput(input.input, storedAtomicTask.atomicTask);
      // P1: an explicit `undefined` must not mask an inherited value during the merge below, so drop
      // every undefined-valued key before merging the caller input over the stored attempt input.
      const continueInput = Object.fromEntries(Object.entries({
        ...input.input,
        ...(input.deliveryMode !== undefined ? { deliveryMode: input.deliveryMode } : {}),
      }).filter(([, value]) => value !== undefined)) as Record<string, unknown>;
      const replay = this.ledger.replay({ originSessionId: input.originSessionId, jobId: job.jobId,
        operation: 'continue', title: job.title, targetSnapshot: { targetId: job.targetId },
        input: continueInput, requestDigestInput: continueInput, clientRequestId: input.clientRequestId });
      if (replay) return { ...this.ledgerView(input.originSessionId, job.jobId), attemptId: replay.attempt.attemptId, requestedAttempt: replay.attempt };
      let canConvergeUnknown = false;
      if (job.unresolvedAttemptIds.length) {
        const wrapper = this.state.jobs.find(item => item.ledgerJobId === job.jobId && item.awaitingOptions);
        if (wrapper) await this.refresh(wrapper).catch(() => {});
        job = this.ledger.get(input.originSessionId, input.jobId);
        attempt = job.attempts.find(item => item.attemptId === job.currentAttemptId)!;
        canConvergeUnknown = continueInput.selectedOptions !== undefined
          && job.unresolvedAttemptIds.length === 1
          && job.unresolvedAttemptIds[0] === attempt.attemptId
          && canConvergeAwaitingOptionsSubmissionUnknown(attempt);
        if (job.unresolvedAttemptIds.length && !canConvergeUnknown) {
          throw new Error('Job has submission_unknown or unresolved attempts; reconcile before continuing');
        }
      }
      if (this.state.reportReviews?.[attempt.attemptId]) throw new Error('Report workflow continues only through its version-bound human review');
      const delivery = this.state.pptDeliveries.runs[attempt.attemptId];
      if (delivery) {
        this.assertDispatchOpen(input.originSessionId, job.jobId);
        const recovery = Object.keys(input.input).length ? pptDeliveryRecoveryInputSchema.safeParse(input.input) : undefined;
        if (recovery && !recovery.success) throw new Error('PPT recovery preserves the frozen input; use {} or {recoveryMode:"review_only",reviewTargetId,sourceSnapshotDirectory?}');
        const recoveryInput = recovery?.data;
        if (job.inFlightAttemptIds.length) throw new Error('PPT parent still has in-flight execution rounds');
        assertPptDeliveryRecoverable(delivery, recoveryInput);
        if (recoveryInput) {
          for (const childId of this.cancellationJobs(input.originSessionId, job.jobId, true)) {
            const child = this.ledger.get(input.originSessionId, childId);
            if (child.inFlightAttemptIds.length || child.unresolvedAttemptIds.length) throw new Error('PPT recovery has unresolved or running descendants');
          }
          const reviewer = this.targets.resolve(recoveryInput.reviewTargetId, { prompt: 'Independent review recovery preflight' });
          if (reviewer.target.binding.driver === 'ppt_delivery') throw new Error('Independent reviewer must be an A2A execution target');
        }
        const current = this.targets.resolve(job.targetId, storedAtomicTask.rest);
        if (!current.target.capabilities?.continue) throw new Error('PPT target does not enable checkpoint continuation');
        const snapshot = attempt.targetSnapshot;
        if (current.remote !== snapshot.remote || current.endpoint !== snapshot.endpoint || current.cwd !== snapshot.cwd
            || current.agentPreset !== snapshot.agentPreset || current.target.binding.roleId !== snapshot.roleId
            || current.target.binding.driver !== 'ppt_delivery') throw new Error('PPT checkpoint recovery cannot change its host or role');
        return this.submitExecution({ originSessionId: input.originSessionId, targetId: job.targetId, title: job.title,
          input: storedAtomicTask.rest, clientRequestId: input.clientRequestId, initiatedBy: input.initiatedBy },
          { jobId: job.jobId, deliveryRecovery: delivery, deliveryRecoveryInput: recoveryInput, requestDigestInput: input.input, acceptanceSupplied: false,
            ...(storedAtomicTask.atomicTask ? { inheritedAtomicTask: storedAtomicTask.atomicTask } : {}) });
      }
      const previous = this.state.jobs.find(item => item.attemptId === attempt.attemptId)
        ?? [...job.attempts].reverse().map(a => this.state.jobs.find(item => item.attemptId === a.attemptId)).find(Boolean);
      if (!previous && !((attempt.submissionStatus === 'known_not_submitted' || canConvergeUnknown) && attempt.targetSnapshot.provider === 'a2a')) {
        throw new Error('Continue is unsupported for this provider');
      }
      // A round queued behind a running one could not surface the running round's approvals, and the two would wait on each other.
      if (previous && job.inFlightAttemptIds.length) await this.refresh(previous);
      const current = this.ledger.get(input.originSessionId, job.jobId);
      if (current.attempts.some(item => current.inFlightAttemptIds.includes(item.attemptId) && item.executionStatus !== 'input_required' && !previous?.awaitingOptions))
        throw new Error('Job still has a running round; wait for it to end or cancel it before continuing');
      const resumingFromAwaitOptions = Boolean(
        (previous?.awaitingOptions && (attempt.executionStatus === 'input_required' || attempt.executionStatus === 'submitted' || attempt.executionStatus === 'working'))
        || canConvergeUnknown,
      );
      if (!resumingFromAwaitOptions && (typeof continueInput.prompt !== 'string' || !continueInput.prompt.trim())) {
        throw new Error('execution_continue requires a non-empty prompt unless resuming an awaiting_options task');
      }
      // P1: after merging, a continue round that omits `cwd`/`agentPreset` inherits the round's context
      // from the attempt snapshot (or the previous wrapper job) instead of dropping it — unless the
      // target itself pins `cwd` or a fixed role/preset.
      const inheritedRest = { ...storedAtomicTask.rest };
      delete inheritedRest.optionMode;
      delete inheritedRest.selectedOptions;
      const continueMerged = { ...inheritedRest, ...continueInput };
      const continueTarget = this.targets.resolve(job.targetId, continueMerged);
      const cwdFallback = typeof attempt.targetSnapshot?.cwd === 'string' ? attempt.targetSnapshot.cwd : previous?.cwd;
      const presetFallback = typeof attempt.targetSnapshot?.agentPreset === 'string' ? attempt.targetSnapshot.agentPreset : previous?.agentPreset;
      const continueDefaults: Record<string, unknown> = {
        ...(continueTarget.cwd === undefined && continueTarget.target.binding.cwd === undefined && typeof cwdFallback === 'string' ? { cwd: cwdFallback } : {}),
        ...(continueTarget.agentPreset === undefined && continueTarget.target.binding.agentPreset === undefined && typeof presetFallback === 'string' ? { agentPreset: presetFallback } : {}),
      };
      const inheritedStep = resumingFromAwaitOptions && attempt.stepId
        ? { stepId: attempt.stepId, sessionRole: (attempt.sessionRole ?? 'executor') as 'executor' | 'checker', stepAttemptIndex: attempt.stepAttemptIndex ?? 1 }
        : undefined;
      const submitted = await this.submitExecution({ originSessionId: input.originSessionId, targetId: job.targetId, title: job.title,
        input: { ...continueMerged, ...continueDefaults }, clientRequestId: input.clientRequestId, initiatedBy: input.initiatedBy },
        { jobId: job.jobId, ...(previous ? { previous } : {}), ...(resumingFromAwaitOptions ? { resumingFromAwaitOptions: true } : {}), ...(canConvergeUnknown ? { submissionUnknownConvergence: 'awaiting_options' as const } : {}), ...(inheritedStep ? { inheritedStep } : {}), requestDigestInput: continueInput, acceptanceSupplied: input.input.acceptance !== undefined,
          ...(storedAtomicTask.atomicTask ? { inheritedAtomicTask: storedAtomicTask.atomicTask } : {}) });
      reopenForContinue(this.ledger, input.originSessionId, job.jobId);
      return submitted;
    }
    if (method === 'execution_get') {
      const rawParams = params && typeof params === 'object' && !Array.isArray(params) ? params as Record<string, unknown> : {};
      const clientRequestId = typeof rawParams.clientRequestId === 'string' ? rawParams.clientRequestId : undefined;
      const { clientRequestId: _ignored, ...schemaParams } = rawParams;
      const originSessionId = typeof schemaParams.originSessionId === 'string' ? schemaParams.originSessionId : undefined;
      if (!schemaParams.jobId && clientRequestId && originSessionId) {
        const hit = this.findJobByClientRequestId(originSessionId, clientRequestId);
        if (hit) schemaParams.jobId = hit.jobId;
      }
      const input = executionGetSchema.parse(schemaParams);
      const resolvedJobId = input.jobId;
      if (!resolvedJobId) throw new Error(clientRequestId ? `No job found for clientRequestId ${clientRequestId}` : 'Job not found');
      const readable = this.resolveReadableJobOrigin(input.originSessionId, resolvedJobId);
      if (readable?.inherited) {
        return {
          ...this.ledgerView(readable.ownerOrigin, resolvedJobId, input.includeDelegationMirror ? { delegationMirror: true } : undefined),
          ...(clientRequestId ? { clientRequestId, requestLookup: this.findJobByClientRequestId(readable.ownerOrigin, clientRequestId) } : {}),
        };
      }
      const job = this.ledger.get(input.originSessionId, resolvedJobId);
      const raw = this.state.jobs.find(item => item.attemptId === job.currentAttemptId);
      const reminder = options?.executionQueryPollingGuard === true
        ? this.executionQueryPollingGuard(input.originSessionId, resolvedJobId) : undefined;
      if (reminder) {
        // A short-circuited read still counts as an explicit read for the job's polling backoff.
        if (raw) this.resetRefreshBackoff(raw);
        return { ...this.ledgerView(input.originSessionId, resolvedJobId, input.includeDelegationMirror ? { delegationMirror: true } : undefined),
          ...(clientRequestId ? { clientRequestId, requestLookup: this.findJobByClientRequestId(input.originSessionId, clientRequestId) } : {}),
          pollingReminder: reminder };
      }
      let outcome: 'progress' | 'unchanged' | 'failed' | undefined;
      if (raw) { this.resetRefreshBackoff(raw); outcome = await this.refresh(raw); }
      const view = this.ledgerView(input.originSessionId, resolvedJobId, input.includeDelegationMirror ? { delegationMirror: true } : undefined);
      // Failed refreshes never open a courtesy window: the next query must be able to retry at once.
      if (options?.executionQueryPollingGuard === true && outcome !== 'failed') {
        this.rememberExecutionQuery(input.originSessionId, resolvedJobId);
      }
      return {
        ...view,
        ...(clientRequestId ? { clientRequestId, requestLookup: this.findJobByClientRequestId(input.originSessionId, clientRequestId) } : {}),
      };
    }
    // Private worktree-isolation management; intentionally absent from the public manifest.
    if (method === 'isolation_get') {
      const input = executionJobSchema.parse(params);
      this.ledger.get(input.originSessionId, input.jobId);
      return { isolation: this.isolationViewForJob(input.jobId) ?? null };
    }
    if (method === 'isolation_cleanup') {
      const input = isolationCleanupSchema.parse(params);
      return { isolation: await this.cleanupWorktreeIsolation(input.originSessionId, input.jobId, { ...(input.force !== undefined ? { force: input.force } : {}), ...(input.note !== undefined ? { note: input.note } : {}) }) };
    }
    if (method === 'execution_cancel') {
      const input = executionCancelSchema.parse(params);
      return this.cancelExecution(input.originSessionId, input.jobId, input.cascade);
    }
    if (method === 'execution_list') {
      const rawList = params && typeof params === 'object' && !Array.isArray(params) ? params as Record<string, unknown> : {};
      const clientRequestId = typeof rawList.clientRequestId === 'string' ? rawList.clientRequestId : undefined;
      if (rawList.includePredecessors !== undefined && typeof rawList.includePredecessors !== 'boolean') {
        throw new Error('includePredecessors must be a boolean');
      }
      const includePredecessors = rawList.includePredecessors === true;
      const { clientRequestId: _ignored, includePredecessors: _ignoredPred, ...schemaParams } = rawList;
      const input = executionListSchema.parse(schemaParams);
      const origins = includePredecessors
        ? [input.originSessionId, ...this.predecessorOriginsOf(input.originSessionId)]
        : [input.originSessionId];
      const seenJobIds = new Set<string>();
      let jobs = origins.flatMap(origin => this.ledger.list(origin)).filter(job => {
        if (seenJobIds.has(job.jobId)) return false;
        seenJobIds.add(job.jobId);
        return (!input.targetId || job.targetId === input.targetId)
          && (!input.executionStatus || job.executionStatus === input.executionStatus);
      });
      if (includePredecessors) {
        jobs.sort((a, b) => (a.updatedAt === b.updatedAt ? (a.jobId < b.jobId ? -1 : 1) : (a.updatedAt < b.updatedAt ? 1 : -1)));
      }
      if (clientRequestId) {
        const hit = origins.map(origin => this.findJobByClientRequestId(origin, clientRequestId)).find(Boolean);
        jobs = hit ? jobs.filter(job => job.jobId === hit.jobId) : [];
      }
      return { jobs: jobs.slice(input.offset, input.offset + input.limit), total: jobs.length, offset: input.offset, limit: input.limit,
        ...(clientRequestId ? { clientRequestId, requestLookup: origins.map(origin => this.findJobByClientRequestId(origin, clientRequestId)).find(Boolean) } : {}) };
    }
    if (method === 'execution_events') {
      const rawEvents = params && typeof params === 'object' && !Array.isArray(params) ? params as Record<string, unknown> : {};
      if (rawEvents.includePredecessors !== undefined && typeof rawEvents.includePredecessors !== 'boolean') {
        throw new Error('includePredecessors must be a boolean');
      }
      const includePredecessors = rawEvents.includePredecessors === true;
      const { includePredecessors: _ignoredPred, ...schemaParams } = rawEvents;
      const input = executionEventsSchema.parse(schemaParams);
      if (input.jobId) {
        const ownerOrigin = input.jobId.startsWith(ASYNC_TODO_EVENT_JOB_PREFIX)
          ? input.originSessionId
          : (this.resolveReadableJobOrigin(input.originSessionId, input.jobId)?.ownerOrigin ?? input.originSessionId);
        const events = this.ledger.events(ownerOrigin, input.jobId, input.afterSequence), page = events.slice(0, input.limit);
        return { sourceId: this.ledger.sourceId, events: page, hasMore: events.length > page.length, nextSequence: page.at(-1)?.sequence };
      }
      if (!includePredecessors) {
        const events = this.ledger.events(input.originSessionId, input.jobId, input.afterSequence), page = events.slice(0, input.limit);
        return { sourceId: this.ledger.sourceId, events: page, hasMore: events.length > page.length, nextSequence: page.at(-1)?.sequence };
      }
      const seenEventIds = new Set<string>();
      const events = [input.originSessionId, ...this.predecessorOriginsOf(input.originSessionId)]
        .flatMap(origin => this.ledger.events(origin, undefined, input.afterSequence))
        .filter(event => {
          if (seenEventIds.has(event.eventId)) return false;
          seenEventIds.add(event.eventId);
          return true;
        })
        .sort((a, b) => a.sequence - b.sequence);
      const page = events.slice(0, input.limit);
      return { sourceId: this.ledger.sourceId, events: page, hasMore: events.length > page.length, nextSequence: page.at(-1)?.sequence };
    }
    if (method === 'step_decide') {
      const input = stepDecideSchema.parse(params);
      // RPC must never claim to be a person, nor claim a page/relay `via`; both only come from the workbench page.
      if (input.decidedBy.kind === 'person') throw new TicketError('step_decide cannot claim decidedBy.kind="person" over RPC; human step decisions must use the workbench page (decideWorkbenchStep)', 'forbidden');
      if (input.decidedBy.via !== undefined) throw new TicketError('step_decide cannot claim decidedBy.via over RPC; only the workbench page records via="page"|"relay"', 'forbidden');
      if (input.decision === 'approve' && this.isAsyncTodoJobId(input.originSessionId, input.jobId)) {
        throw new TicketError('step_decide(approve) is refused over RPC for every Async Todo job; a person must approve on the workbench page (or its trusted relay)', 'forbidden');
      }
      await decideStepApproval(this.ledger, this.stepAdapter(), input.originSessionId, input.jobId, input.stepId, {
        action: input.decision, decidedBy: this.stepDecider(input.decidedBy),
        ...(input.resultRevision ? { resultRevision: input.resultRevision } : {}),
        ...(input.resultDigest ? { resultDigest: input.resultDigest } : {}),
        ...(input.note ? { note: input.note } : {}) } as StepDecision);
      if (input.decision === 'cancel') {
        const afterCancel = this.ledger.get(input.originSessionId, input.jobId);
        if (afterCancel.executionStatus === 'canceled' && afterCancel.inFlightAttemptIds.length > 0) {
          await this.cancelExecution(input.originSessionId, input.jobId, false, input.note);
        }
      }
      this.emitStepJobProgressIfActive(input.originSessionId, input.jobId);
      this.emitAttemptFailedNoticeForLedgerJob(input.originSessionId, input.jobId);
      this.emitStepJobTerminalNoticeIfReady(input.originSessionId, input.jobId);
      this.flush();
      return this.ledgerView(input.originSessionId, input.jobId);
    }
    if (method === 'step_recover') {
      const input = stepRecoverSchema.parse(params);
      if (input.decidedBy.kind === 'person') throw new TicketError('step_recover cannot claim decidedBy.kind="person" over RPC; human recovery must use the workbench page (recoverWorkbenchStep)', 'forbidden');
      if (input.decidedBy.via !== undefined) throw new TicketError('step_recover cannot claim decidedBy.via over RPC; only the workbench page records via="page"|"relay"', 'forbidden');
      if (input.action === 'takeover_pass' && this.isAsyncTodoJobId(input.originSessionId, input.jobId)) {
        throw new TicketError('step_recover(takeover_pass) is refused over RPC for every Async Todo job (whatever allowHumanOverride says); only the workbench page or its trusted relay may take over', 'forbidden');
      }
      await recoverBlockedStep(this.ledger, this.stepAdapter(), input.originSessionId, input.jobId, input.stepId, {
        action: input.action, decidedBy: this.stepDecider(input.decidedBy),
        ...(input.role ? { role: input.role } : {}),
        ...(input.resultRevision ? { resultRevision: input.resultRevision } : {}),
        ...(input.resultDigest ? { resultDigest: input.resultDigest } : {}),
        ...(input.frozenArtifacts ? { frozenArtifacts: input.frozenArtifacts } : {}),
        ...(input.note ? { note: input.note } : {}) } as StepRecovery);
      this.emitStepJobProgressIfActive(input.originSessionId, input.jobId);
      this.emitAttemptFailedNoticeForLedgerJob(input.originSessionId, input.jobId);
      this.emitStepJobTerminalNoticeIfReady(input.originSessionId, input.jobId);
      this.flush();
      return this.ledgerView(input.originSessionId, input.jobId);
    }
    if (method === 'step_rollback') {
      // Rollback is person-only and only the authenticated workbench page injects a person; /invoke never runs it.
      stepRollbackSchema.parse(params);
      throw new TicketError('step_rollback 只能经认证工作台页面（rollbackWorkbenchStep）以 person 身份执行；/invoke 一律拒绝', 'forbidden');
    }
    // ---------------------------------------------------------------------------------------------
    // Async Todo PRIVATE branches (PR-C). They are reached only by name here: none of them is a key of
    // REMOTE_AGENT_METHODS / TARGET_METHODS / DISCOVERY_METHODS / EXEMPLAR_METHODS / TICKET_METHODS /
    // HANDOFF_METHODS, so none is published in capabilities, methods or the manifest (A36).
    // ---------------------------------------------------------------------------------------------
    if (method === 'async_todo_upsert') {
      const input = asyncTodoUpsertSchema.parse(params);
      this.assertAsyncTodoCoachClaim(input.decidedBy, 'async_todo_upsert');
      const normalizedItems = await this.normalizeAsyncTodoIssueIds(input.originSessionId, input.items, input.cwd);
      const result = this.ledger.upsertAsyncTodos(input.originSessionId, normalizedItems as TodoUpdateItemInput[], {
        ...(input.expectedBoardRevision !== undefined ? { expectedBoardRevision: input.expectedBoardRevision } : {}),
        ...(input.clientRequestId !== undefined ? { clientRequestId: input.clientRequestId } : {}),
        ...(input.decidedBy !== undefined ? { decidedBy: input.decidedBy } : {}),
      });
      // A board write is durable before the caller sees it: a replayed revision must be readable now.
      this.flush();
      return result;
    }
    if (method === 'async_todo_list') return this.asyncTodoList(asyncTodoListSchema.parse(params));
    if (method === 'async_todo_get') {
      const input = asyncTodoGetSchema.parse(params);
      return this.asyncTodoGet(input.originSessionId, input.todoId, {
        ...(input.caseId !== undefined ? { caseId: input.caseId } : {}),
        ...(input.rootTodoId !== undefined ? { rootTodoId: input.rootTodoId } : {}),
        ...(input.maxDepth !== undefined ? { maxDepth: input.maxDepth } : {}),
      });
    }
    if (method === 'async_todo_delete') {
      const input = asyncTodoDeleteSchema.parse(params);
      const deleted = this.ledger.softDeleteAsyncTodo(input.originSessionId, input.todoId, {
        ...(input.expectedBoardRevision !== undefined ? { expectedBoardRevision: input.expectedBoardRevision } : {}),
      });
      this.flush();
      return { boardRevision: deleted.boardRevision, todoId: input.todoId, deleted: true,
        item: this.asyncTodoProjection(input.originSessionId, deleted.item) };
    }
    if (method === 'async_todo_dispatch') return this.dispatchAsyncTodo(asyncTodoDispatchSchema.parse(params));
    if (method === 'async_todo_review') return this.asyncTodoReview(asyncTodoReviewSchema.parse(params));
    if (method === 'async_todo_watchdog_configure') {
      const input = asyncTodoWatchdogConfigureSchema.parse(params);
      this.assertAsyncTodoCoachClaim(input.decidedBy, 'async_todo_watchdog_configure');
      const port = resolveHeartbeatPort(this.ledger);
      if (!port) throw new AsyncTodoError('conflict', 'async_todo_watchdog_configure requires the execution heartbeat contract (39f5ef33); it is not available on this ledger');
      const current = port.getHeartbeatState(input.originSessionId);
      if (input.heartbeat === undefined) {
        // READ: no board write. A never-configured origin reports the resolved opt-in default.
        return { originSessionId: input.originSessionId, heartbeat: current.config,
          ...(current.state ? { state: current.state } : {}) };
      }
      // Gateway-level CAS guards. The authoritative concurrency guard is `expectedWindowStart` on
      // `recordHeartbeatNudge`; execution's configureHeartbeat deliberately does not move boardRevision.
      const boardRevision = this.ledger.getAsyncTodoBoard(input.originSessionId)?.boardRevision ?? 0;
      if (input.expectedBoardRevision !== undefined && input.expectedBoardRevision !== boardRevision) {
        throw new AsyncTodoError('conflict', `stale boardRevision: expected ${boardRevision}`);
      }
      if (input.expectedWindowStart !== undefined && current.state?.windowStart !== input.expectedWindowStart) {
        throw new AsyncTodoError('conflict', 'stale heartbeat windowStart');
      }
      const heartbeat: AsyncTodoHeartbeatConfig = {
        enabled: input.heartbeat.enabled,
        ...(input.heartbeat.quietGraceMs !== undefined ? { quietGraceMs: input.heartbeat.quietGraceMs } : {}),
        ...(input.heartbeat.maxNudges !== undefined ? { maxNudges: input.heartbeat.maxNudges } : {}),
        ...(input.heartbeat.intervalMs !== undefined ? { intervalMs: input.heartbeat.intervalMs } : {}),
      };
      const configured = port.configureHeartbeat(input.originSessionId, heartbeat, new Date(this.now()).toISOString());
      // The config is durable before the caller sees it: a later reconcile must already read it.
      this.flush();
      return { originSessionId: input.originSessionId, heartbeat: configured.config,
        ...(configured.state ? { state: configured.state } : {}) };
    }
    if (method === 'execution_review') {
      const { originSessionId, jobId, ...review } = executionReviewSchema.parse(params);
      // §5.4 item 4 acceptance boundary: NO caller may claim to be a person over RPC — for every job,
      // Async Todo or not (exactly like `step_decide`). The workbench page / trusted relay records person.
      if (review.decidedBy.kind === 'person') {
        throw new TicketError('execution_review cannot claim decidedBy.kind="person" over RPC; only the workbench page or its trusted relay records a person decision', 'forbidden');
      }
      if (review.decidedBy.via !== undefined) {
        throw new TicketError('execution_review cannot claim decidedBy.via over RPC; only the workbench page or its trusted relay records via="page"|"relay"', 'forbidden');
      }
      // EVERY Async Todo job (horizontal single-Todo `asyncTodoId` and vertical queue `asyncTodoQueueId`)
      // is reviewed through `async_todo_review`: that mutation writes `TodoItem.reviews` and recomputes
      // the lifecycle in the same transaction. The shared single-result acceptance would leave the Todo
      // active forever while the Watchdog keeps nudging it, so fail loudly here instead of silently
      // accepting a result the Todo board never sees.
      if (this.isAsyncTodoJobId(originSessionId, jobId)) {
        throw new TicketError(this.isAsyncTodoQueueJobId(originSessionId, jobId)
          ? 'execution_review is refused for a vertical Async Todo queue job; review each queue item through async_todo_review (workbench /acceptance writes the whole-contract acceptance)'
          : 'execution_review is refused for an Async Todo-bound job (asyncTodoId); review the bound Todo through async_todo_review', 'conflict');
      }
      const recorded = this.ledger.acceptance(originSessionId, jobId, review);
      // Persist the business decision BEFORE any ff-only merge can touch the target repository.
      this.flush();
      const isolation = review.reviewStatus === 'accepted' ? await this.finalizeWorktreeIsolation(originSessionId, jobId) : undefined;
      if (review.reviewStatus === 'accepted') continueByConvention(this.ledger, originSessionId, jobId);
      // A business acceptance/return is a durable decision: land it before the caller sees the result.
      this.flush();
      return { ...recorded, ...(isolation ? { isolation } : {}) };
    }
    if (Object.hasOwn(HANDOFF_METHODS, method)) {
      const result = invokeHandoff(this.ledger, method, params);
      // The bytes a handoff talks about are frozen once, so a later round of the source job cannot change them.
      if ((method === 'handoff_propose' || method === 'handoff_decide') && result && typeof result === 'object' && 'handoffId' in result) {
        const handoff = result as Handoff;
        await this.freezeHandoff(handoff);
        const origin = this.ledger.originOf(handoff.fromJobId);
        if (origin) this.fanoutSubscribers({
          originSessionId: origin, jobId: handoff.fromJobId, caseId: handoff.caseId, purpose: handoff.purpose, targetId: handoff.toTargetId,
          event: 'handoff',
          eventKey: method === 'handoff_propose' ? `handoff:propose:${handoff.handoffId}` : `handoff:decide:${handoff.handoffId}:${handoff.status}`,
          status: handoff.status, summary: handoff.reason,
          handoff: { handoffId: handoff.handoffId, status: handoff.status, purpose: handoff.purpose, toTargetId: handoff.toTargetId, ...(handoff.childJobId ? { childJobId: handoff.childJobId } : {}) },
        });
      }
      return result;
    }
    if (method === 'execution_result_submit') {
      const input = explicitSubmitPayloadSchema.parse(params);
      const current = input.via === 'cli' ? this.ledger.currentAttempt(input.jobId) : undefined;
      const attemptId = current?.attemptId ?? input.attemptId!;
      const sessionId = current ? current.sessionId : input.sessionId;
      const origin = this.ledger.executorOrigin(input.jobId, attemptId, sessionId ?? '');
      const recorded = this.ledger.recordExplicitSubmit(
        origin,
        input.jobId,
        { attemptId, ...(sessionId !== undefined ? { sessionId } : {}), ...(input.via ? { via: input.via } : {}) },
        {
          summary: input.summary,
          status: input.status,
          ...(input.artifacts ? { artifacts: input.artifacts } : {}),
          ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
        },
      );
      this.flush();
      return recorded;
    }
    if (method === 'ticket_proposal_decide') {
      const input = ticketProposalDecideSchema.parse(params);
      if (input.decidedBy.kind !== 'coach') {
        throw new TicketError('ticket_proposal_decide cannot claim decidedBy.kind="person"; human proposal decisions must use the workbench page or page relay', 'forbidden');
      }
      const job = this.ledger.get(input.originSessionId, input.jobId);
      if (input.expectedAttemptId !== undefined && input.expectedAttemptId !== job.currentAttemptId) {
        throw new TicketError('当前任务已进入新执行轮次，请刷新后再审批提议。', 'conflict');
      }
      const ticket = this.ledger.ticket(input.originSessionId, input.jobId);
      if (input.expectedRound !== undefined && input.expectedRound !== ticket.round) {
        throw new TicketError('当前质检单已进入新轮次，请刷新后再审批提议。', 'conflict');
      }
      const decidedBy = input.decidedBy;
      const settled = invokeTicket(this.ledger, 'ticket_proposal', {
        originSessionId: input.originSessionId, jobId: input.jobId, proposalId: input.proposalId,
        state: input.state, ...(input.note !== undefined ? { note: input.note } : {}),
        by: { kind: 'coach' as const, ...(decidedBy.agent !== undefined ? { agent: decidedBy.agent } : {}),
          ...(decidedBy.sessionId !== undefined ? { sessionId: decidedBy.sessionId } : {}) },
      }, { rejectPersonRpc: true });
      await this.scheduleAcceptedProposal(settled, input.jobId, input.proposalId);
      return settled;
    }
    if (method === 'ticket_submission_get') {
      const input = ticketSubmissionGetSchema.parse(params);
      const ticket = this.ledger.ticket(input.originSessionId, input.jobId);
      return projectTicketSubmission(ticket, this.state.reviewerSessionBindings, input.originSessionId, input.jobId);
    }
    if (method === 'reviewer_session_bind') {
      const input = reviewerSessionBindSchema.parse(params);
      const view = this.ledger.get(input.originSessionId, input.jobId);
      const parent = this.ancestorJobsOf(input.jobId)[0];
      assertReviewerBindAuthorized({
        bindByOriginSessionId: input.bindByOriginSessionId,
        jobOriginSessionId: view.originSessionId,
        parentOriginSessionId: parent?.originSessionId,
      });
      const resolved = this.sessions.resolveTarget({ host: input.reviewerHost, sessionId: input.reviewerSessionId });
      // M3 P0: reuse notification_subscribe as the reviewer authorization + delivery surface.
      const subscriptionInput = notifySubscriptionInputSchema.parse({
        scope: 'job', jobId: input.jobId,
        target: { host: resolved.host, sessionId: resolved.sessionId },
        role: 'observer', events: ['progress'],
      });
      const draft = materializeSubscription(input.originSessionId, subscriptionInput, { scope: 'job', jobId: input.jobId });
      const key = ledgerKey(input.originSessionId, input.jobId);
      const bindings = this.state.reviewerSessionBindings ?? {};
      const binding: ReviewerSessionBinding = {
        originSessionId: input.originSessionId, jobId: input.jobId,
        reviewerHost: resolved.host, reviewerSessionId: resolved.sessionId,
        boundByOriginSessionId: input.bindByOriginSessionId,
        boundAt: bindings[key]?.boundAt ?? new Date().toISOString(),
        subscriptionId: draft.subscriptionId,
      };
      this.attachSubscriptions(input.originSessionId, [subscriptionInput], { scope: 'job', jobId: input.jobId });
      bindings[key] = binding;
      this.state.reviewerSessionBindings = bindings;
      this.save();
      this.flush();
      const startupLedger = this.ledger.readonlyState();
      for (const job of Object.values(startupLedger.jobs)) {
        if (!job.steps?.length || ledgerTerminalStatuses.has(job.executionStatus)) continue;
        const current = startupLedger.attempts[job.currentAttemptId];
        if (current && ['failed', 'rejected'].includes(current.executionStatus)) {
          this.preExistingFailedCurrentAttempts.add(`${job.jobId}:${current.attemptId}`);
        }
      }
      return binding;
    }
    if (method === 'reviewer_session_get') {
      const input = reviewerSessionGetSchema.parse(params);
      this.ledger.get(input.originSessionId, input.jobId);
      const binding = this.state.reviewerSessionBindings?.[ledgerKey(input.originSessionId, input.jobId)];
      return {
        originSessionId: input.originSessionId, jobId: input.jobId, bound: Boolean(binding),
          ...(binding ? { binding: {
            reviewerHost: binding.reviewerHost, reviewerSessionId: binding.reviewerSessionId,
            boundByOriginSessionId: binding.boundByOriginSessionId, boundAt: binding.boundAt,
            subscriptionId: binding.subscriptionId,
          } } : {}),
      };
    }
    if (Object.hasOwn(TICKET_METHODS, method)) {
      // Fail closed: an RPC/agent caller must never settle a proposal as a person. `ticket_proposal` is the
      // one method a human decides (governance proposals are two-key, human-only), so only the workbench page
      // or its authenticated page relay may reach it as a person — they do it via decideWorkbenchProposal,
      // which calls invokeTicket directly and records via: 'page' | 'relay'. Passing rejectPersonRpc makes
      // invokeTicket parse the params first (malformed input → ZodError → HTTP 400) and then reject a schema-valid
      // by.kind === 'person' or an omitted `by` as forbidden (HTTP 403), so a real permission denial stays 403
      // while a bad body is 400. The coordinator MCP / DSH `ticket_proposal_decide` alias above maps its
      // `decidedBy` to an explicit coach `by` before reaching this same ticket path.
      const ticket = this.invokeGatewayTicketMethod(method, params);
      const body = params && typeof params === 'object' ? params as { originSessionId?: string; jobId?: string; status?: string; proposalId?: string } : {};
      // Any accepted proposal (via /invoke or workbench) schedules one open backlog row when workbench.projectRoot is configured.
      if (method === 'ticket_proposal' && body.jobId && body.proposalId) await this.scheduleAcceptedProposal(ticket, body.jobId, body.proposalId);
      if (method === 'ticket_close' && body.status === 'closed' && body.originSessionId && body.jobId) continueByConvention(this.ledger, body.originSessionId, body.jobId);
      return ticket;
    }
    if (method === 'execution_unwatch') {
      const input = executionUnwatchSchema.parse(params);
      this.ledger.unwatch(input.originSessionId, input.jobId, input.reason);
      return this.ledgerView(input.originSessionId, input.jobId);
    }
    if (method === 'execution_rewatch') {
      const input = executionJobSchema.parse(params);
      this.ledger.rewatch(input.originSessionId, input.jobId);
      return this.ledgerView(input.originSessionId, input.jobId);
    }
    if (method === 'execution_process_requests') {
      const input = executionJobSchema.parse(params);
      const readable = this.resolveReadableJobOrigin(input.originSessionId, input.jobId);
      this.ledger.get(readable?.ownerOrigin ?? input.originSessionId, input.jobId);
      // P0.5: a parent reads its whole delegation subtree, newest first, each row keeping its own
      // `requestId` and naming `sourceJobId` (the child that opened it).
      return { requests: this.processRequestsInSubtree(input.jobId) };
    }
    if (method === 'execution_process_answer') {
      const { originSessionId, jobId, requestId, ...answer } = processAnswerSchema.parse(params);
      // Fail closed: an MCP/RPC caller must never self-declare a human approval. Only the workbench page or its
      // authenticated page relay may answer as a person; otherwise a coach could bypass the escalation gate.
      if (answer.decidedBy?.kind === 'person') {
        throw new ProcessRequestError('forbidden', 'execution_process_answer cannot claim decidedBy.kind="person"; human approvals must use the workbench page or page relay');
      }
      this.ledger.get(originSessionId, jobId);
      // P0.5 §5.4 hard backstop: a `question` is a person-only decision. This entry can never BE the
      // workbench page (a `person` claim is refused just above), so every question answer that arrives
      // here is refused — coach, anonymous and any future agent caller alike.
      const stored = (this.state.processRequests ?? []).find(item => item.requestId === requestId && item.jobId === jobId);
      if (stored?.kind === 'question') throw new ProcessRequestError('forbidden', QUESTION_REQUIRES_PERSON);
      return (await this.answerProcessRequest(jobId, requestId, answer)).processRequests.find(request => request.requestId === requestId);
    }
    if (method === 'execution_pending_approvals') {
      return this.pendingApprovals(executionPendingApprovalsSchema.parse(params ?? {}));
    }
    if (method === 'execution_inbox') {
      const { originSessionId } = inboxSchema.parse(params);
      return { notices: this.state.executionNotices!.filter(item => item.originSessionId === originSessionId && !item.processedAt)
        .map(({ text: _text, ...notice }) => notice) };
    }
    if (method === 'execution_ack') {
      const input = ackSchema.parse(params), notice = this.state.executionNotices!.find(item => item.originSessionId === input.originSessionId && item.noticeId === input.noticeId);
      if (!notice) throw new Error('Execution notice not found in origin scope');
      notice.processedAt ??= new Date().toISOString(); this.save();
      this.sessions.acknowledgeMessage(input.originSessionId, notice.messageId);
      // PR-T1: an ack is the second half of the return hop. The trace clock records it once, and the
      // return window re-anchors on it so a router that wakes on the ack inherits the same trace.
      this.recordNoticeAck(notice.originSessionId, notice.noticeId, notice.processedAt);
      // An ack is a durable fact: land it before the caller sees success.
      this.flush();
      return { acknowledged: true, noticeId: notice.noticeId, processedAt: notice.processedAt };
    }
    if (method === 'remote_agent_preflight') {
      const { remote, originSessionId: _origin, ...input } = preflightSchema.parse(params);
      return this.preflight(remote, input);
    }
    if (method === 'remote_agent_model_catalog') {
      const { remote } = modelCatalogQuerySchema.parse(params);
      return this.modelCatalog(remote);
    }
    if (method === 'session_bind') {
      const binding = this.sessions.bind(sessionBindSchema.parse(params));
      if (ensureBoundLogicalSession(this.state, binding, new Date(this.now()).toISOString()).changed) {
        this.save();
        this.flush();
      }
      return binding;
    }
    // Private SuperAgent capability channel: intentionally absent from REMOTE_AGENT_METHODS / manifest.
    if (method === 'session_capability_declare') {
      const parsed = sessionCapabilityDeclareSchema.parse(params);
      const declared = this.sessions.declareCapabilities(parsed);
      const binding = this.sessions.getBindingStatus(parsed.originSessionId).binding;
      const synced = ensureBoundLogicalSession(this.state, {
        originSessionId: declared.originSessionId,
        host: binding?.host ?? parsed.host,
        sessionId: binding?.sessionId ?? parsed.sessionId,
        createdAt: binding?.createdAt ?? new Date(this.now()).toISOString(),
        capabilities: declared.capabilities,
      }, new Date(this.now()).toISOString());
      if (synced.changed) {
        this.save();
        this.flush();
      }
      return declared;
    }
    // Private unified logical-session RPCs: intentionally absent from REMOTE_AGENT_METHODS / manifest.
    if (method === 'session_logical_register') {
      return this.registerLogicalSessionRpc(sessionLogicalRegisterSchema.parse(params));
    }
    if (method === 'session_logical_get') {
      const { logicalSessionId } = sessionLogicalGetSchema.parse(params);
      const record = this.state.logicalSessions && Object.hasOwn(this.state.logicalSessions, logicalSessionId)
        ? this.state.logicalSessions[logicalSessionId] : undefined;
      if (!record) return { found: false, session: null };
      const projection = listLogicalSessions({ logicalSessions: { [logicalSessionId]: record } }, { limit: 1 })[0]!;
      return { found: true, session: projection };
    }
    if (method === 'session_logical_resolve') {
      const { sessionId } = sessionLogicalResolveSchema.parse(params);
      const aliasResolved = this.resolveAliasOrigin(sessionId);
      const resolved = resolveLogicalSession(this.state, sessionId, aliasResolved);
      if (!resolved) return { found: false, sessionId, session: null };
      return { found: true, ...resolved };
    }
    if (method === 'session_logical_list') {
      const filter = sessionLogicalListSchema.parse(params);
      return this.workbenchLogicalSessions(filter);
    }
    // Private SuperAgent rotation RPC: intentionally absent from REMOTE_AGENT_METHODS / manifest.
    if (method === 'session_rotate') {
      const result = this.rotateSession(sessionRotateSchema.parse(params));
      void this.reconcile().catch(() => {});
      return result;
    }
    // Private SuperAgent PM scope RPCs: intentionally absent from REMOTE_AGENT_METHODS / manifest.
    if (method === 'pm_scope_register') return this.pm.scopeRegister(params);
    if (method === 'pm_scope_update') return this.pm.scopeUpdate(params);
    if (method === 'pm_scope_archive') return this.pm.scopeArchive(params);
    if (method === 'pm_scope_list') return this.pm.scopeList(params);
    // Private PM tool RPCs: intentionally absent from REMOTE_AGENT_METHODS / manifest.
    if (method === 'pm_issue') {
      return this.pm.executeIssue(params, {
        capabilitiesOf: id => this.sessions.capabilitiesOf(id),
        workerInfoOf: id => this.workerPmInfoOf(id),
      });
    }
    if (method === 'pm_pr') {
      return this.pm.executePr(params, {
        capabilitiesOf: id => this.sessions.capabilitiesOf(id),
        workerInfoOf: id => this.workerPmInfoOf(id),
      });
    }
    // PRIVATE ops RPC: controlled host-entry migration. Deliberately absent from REMOTE_AGENT_METHODS
    // and the published /manifest (byte-exact snapshot); reachable only over loopback /invoke.
    if (method === 'session_host_migrate') {
      const result = this.sessions.migrateHost(sessionHostMigrateSchema.parse(params));
      void this.reconcile().catch(() => {});
      return result;
    }
    if (method === 'session_capability_get') {
      const { originSessionId } = sessionCapabilityGetSchema.parse(params);
      const direct = this.sessions.capabilitiesOf(originSessionId);
      if (direct) return { originSessionId, capabilities: direct };
      const resolved = resolveLogicalSession(this.state, originSessionId, this.resolveAliasOrigin(originSessionId));
      const fallback = resolved ? (this.sessions.capabilitiesOf(resolved.currentShell.sessionId) ?? resolved.capabilities ?? null) : null;
      return { originSessionId, capabilities: fallback };
    }
    if (method === 'session_send') {
      const input = sessionSendSchema.parse(params);
      if (isReservedMessageId(input.messageId)) {
        throw new Error(`The ${RESERVED_MESSAGE_ID_PREFIXES.join(', ')} message ID namespaces are reserved for task notifications`);
      }
      const result = this.sessions.enqueue(input);
      // PR-T1: a sender-named, non-reserved message is a cross-session hop when it has task context.
      if (input.fromSessionId) {
        this.recordCrossSessionMessage({ fromSessionId: input.fromSessionId, toSessionId: input.originSessionId,
          messageId: input.messageId, ...(input.correlation?.job_id ? { correlationJobId: input.correlation.job_id } : {}) });
      }
      void this.reconcile().catch(() => {});
      return result;
    }
    if (method === 'session_message_send') return this.sessionMessageSend(sessionMessageSendSchema.parse(params));
    if (method === 'session_message_reply') return this.sessionMessageReply(sessionMessageReplySchema.parse(params));
    if (method === 'session_message_inbox') return this.sessions.inbox(sessionMessageInboxSchema.parse(params));
    if (method === 'session_delivery_get') return this.sessions.get(sessionMessageSchema.parse(params));
    if (method === 'session_delivery_resolve') {
      const result = this.sessions.resolve(sessionResolveSchema.parse(params));
      void this.reconcile().catch(() => {});
      return result;
    }
    if (method === 'session_binding_get') {
      const { originSessionId } = sessionOriginSchema.parse(params);
      const direct = this.sessions.getBindingStatus(originSessionId);
      if (direct.bound) return direct;
      const record = logicalRecordFor(this.state, originSessionId);
      if (record && originSessionId === record.logicalSessionId && record.currentShell.sessionId !== originSessionId) {
        return this.sessions.getBindingStatus(record.currentShell.sessionId);
      }
      return direct;
    }
    if (method === 'session_alias_register') return this.registerSessionAliases(sessionAliasRegisterSchema.parse(params));
    if (method === 'session_alias_resolve') {
      const { sessionId } = sessionAliasResolveSchema.parse(params);
      const originSessionId = this.resolveOriginSessionId(sessionId);
      const record = this.state.sessionAliases?.[sessionId];
      return { sessionId, originSessionId, aliased: originSessionId !== sessionId, ...(record?.agent ? { agent: record.agent } : {}) };
    }
    if (method === 'notification_subscribe') {
      const input = notificationSubscribeSchema.parse(params);
      this.attachSubscriptions(input.originSessionId, [input], { scope: input.scope, jobId: input.jobId, caseId: input.caseId });
      const subscriptionId = materializeSubscription(input.originSessionId, input, { scope: input.scope, jobId: input.jobId, caseId: input.caseId }).subscriptionId;
      const subscription = (this.state.subscriptions ?? []).find(item => item.subscriptionId === subscriptionId);
      if (!subscription) throw new Error('Subscription was not recorded');
      return subscription;
    }
    if (method === 'notification_unsubscribe') {
      const input = notificationUnsubscribeSchema.parse(params);
      const list = this.state.subscriptions ?? [];
      const index = list.findIndex(item => item.subscriptionId === input.subscriptionId && item.originSessionId === input.originSessionId);
      if (index < 0) throw new Error('Subscription not found for this origin session');
      list.splice(index, 1);
      this.state.subscriptions = list;
      this.save();
      // Removing a subscription is a durable subscription change: land it before returning.
      this.flush();
      return { removed: true, subscriptionId: input.subscriptionId };
    }
    if (method === 'notification_subscriptions') {
      const input = notificationListSchema.parse(params);
      return { subscriptions: (this.state.subscriptions ?? []).filter(item => item.originSessionId === input.originSessionId
        && (!input.jobId || item.jobId === input.jobId) && (!input.caseId || item.caseId === input.caseId)) };
    }
    if (method === 'remote_agent_spawn') {
      const input = spawnSchema.parse(params);
      if (input.notificationTarget && !this.config.notificationTargets[input.notificationTarget]) throw new Error('Unknown notificationTarget');
      const { originSessionId, remote, clientRequestId, title, initiatedBy, notifySessions, ...fields } = input;
      const submitted = await this.submitExecution({ originSessionId, targetId: `host:${remote}`, input: fields, clientRequestId, title, initiatedBy, ...(notifySessions ? { notifySessions } : {}) });
      if ('error' in submitted) throw new Error(`${submitted.error}; jobId=${submitted.jobId}; attemptId=${submitted.attemptId}`);
      const raw = this.state.jobs.find(item => item.attemptId === submitted.attemptId);
      if (!raw) throw new Error(`Task admission unresolved; jobId=${submitted.jobId}; attemptId=${submitted.attemptId}`);
      return this.view(raw);
    }
    if (method === 'remote_agent_get' || method === 'remote_agent_cancel') {
      const input = taskSchema.parse(params);
      const job = this.state.jobs.find(value => value.remote === input.remote && value.taskId === input.taskId && value.originSessionId === input.originSessionId);
      if (!job) {
        // An archived job is a terminal cold record. Serve a read-only projection directly: refreshing,
        // observing or updating it would touch attempt facts that no longer live in the hot ledger (and would
        // crash on `Attempt not found`), and there is nothing to cancel on a finished task.
        const archived = this.findArchivedJob(input);
        if (!archived) throw new Error('Task not found for this origin session');
        return this.view(archived);
      }
      this.resetRefreshBackoff(job);
      if (method === 'remote_agent_cancel') {
        if (job.attemptId) this.ledger.requestCancellation(job.attemptId);
        const client = await this.client(job.remote, job.remoteEndpoint);
        this.update(job, await client.cancelTask(CancelTaskRequest.fromJSON({ id: job.taskId }), this.auth(job.remote)));
      } else {
        // The legacy A2A read shares the same courtesy window as `execution_get` when both address
        // the same unified job (`ledgerJobId` is that shared key; a legacy row without it falls back
        // to its task id). A repeated external poll returns the cached view plus the reminder.
        const keyJobId = job.ledgerJobId ?? `task:${job.taskId}`;
        const reminder = options?.executionQueryPollingGuard === true
          ? this.executionQueryPollingGuard(input.originSessionId, keyJobId) : undefined;
        if (reminder) return { ...this.view(job), pollingReminder: reminder };
        const outcome = await this.refresh(job);
        if (options?.executionQueryPollingGuard === true && outcome !== 'failed') {
          this.rememberExecutionQuery(input.originSessionId, keyJobId);
        }
      }
      return this.view(job);
    }
    if (method === 'remote_agent_message') {
      const input = messageSchema.parse(params), previous = this.job(input);
      this.resetRefreshBackoff(previous);
      if (previous.sessionState === 'deleted') throw new RemoteAgentError('SESSION_DELETED', 'Session was deleted');
      if (input.autoResume === false && (previous.sessionState === 'closed' || previous.sessionState === 'closing')) {
        throw new RemoteAgentError('SESSION_CLOSED', 'Session is closed');
      }
      if (!previous.ledgerJobId) throw new Error('Task has no unified job association');
      const record = this.ledger.get(input.originSessionId, previous.ledgerJobId);
      const target = this.targets.getTarget(record.targetId);
      const submitted = await this.submitExecution({ originSessionId: input.originSessionId, targetId: record.targetId,
        clientRequestId: input.clientRequestId, title: previous.title, initiatedBy: input.initiatedBy,
        input: { ...(target.kind === 'agent_host' ? { cwd: previous.cwd, ...(previous.agentPreset ? { agentPreset: previous.agentPreset } : {}) } : {}), prompt: input.prompt,
          ...(input.preflight ? { preflight: input.preflight } : {}), ...(input.resultContract ? { resultContract: input.resultContract } : {}),
          ...(input.roleId ? { roleId: input.roleId } : {}),
          ...(input.lifecycle ? { lifecycle: input.lifecycle } : previous.lifecycle ? { lifecycle: previous.lifecycle } : {}),
          ...(input.provider !== undefined ? { provider: input.provider } : {}), ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.reasoning !== undefined ? { reasoning: input.reasoning } : {}),
          ...(input.deliveryMode !== undefined ? { deliveryMode: input.deliveryMode } : {}),
          ...(previous.notificationTarget ? { notificationTarget: previous.notificationTarget } : {}) } }, { jobId: previous.ledgerJobId, previous });
      if ('error' in submitted) throw new Error(`${submitted.error}; jobId=${submitted.jobId}; attemptId=${submitted.attemptId}`);
      const raw = this.state.jobs.find(item => item.attemptId === submitted.attemptId);
      if (!raw) throw new Error(`Task admission unresolved; jobId=${submitted.jobId}; attemptId=${submitted.attemptId}`);
      return this.view(raw);
    }
    if (method === 'remote_agent_list' || method === 'remote_agent_inbox') {
      const { originSessionId } = inboxSchema.parse(params);
      return method === 'remote_agent_list' ? { tasks: this.state.jobs.filter(job => job.originSessionId === originSessionId).map(job => this.view(job)) } :
        { notices: this.state.notices.filter(record => record.notice.originSessionId === originSessionId && !record.acknowledged).map(record => record.notice) };
    }
    if (method === 'remote_agent_ack') {
      const input = ackSchema.parse(params);
      const notice = this.state.notices.find(record => record.notice.originSessionId === input.originSessionId && record.notice.noticeId === input.noticeId);
      if (!notice) throw new Error('Notice not found for this origin session');
      notice.acknowledged = true; this.save();
      this.sessions.acknowledgeNotice(input.originSessionId, input.noticeId);
      this.syncedAcknowledgedNotices.add(`${input.originSessionId}\0${input.noticeId}`);
      // PR-T1: mirror the execution-notice ack into the trace clock + return window.
      this.recordNoticeAck(input.originSessionId, input.noticeId, new Date(this.now()).toISOString());
      const acked = this.state.jobs.find(item => item.originSessionId === input.originSessionId && item.taskId === notice.notice.taskId);
      if (acked && oneShotShouldClose(acked.lifecycle, notice.notice.state, true)) this.releaseOneShot(acked);
      // An ack is a durable fact: land it before the caller sees success.
      this.flush();
      return { acknowledged: true, noticeId: input.noticeId };
    }
    if (method === 'remote_agent_close') {
      const input = closeSchema.parse(params);
      const present = [input.taskId, input.contextId, input.sessionId].filter(value => value !== undefined);
      if (present.length !== 1) throw new RemoteAgentError('SESSION_CONFLICT', 'Provide exactly one of taskId, contextId, or sessionId');
      if (input.mode === 'delete' && !this.config.sessionLifecycle.allowDelete) throw new RemoteAgentError('DELETE_DISABLED', 'Session delete is disabled on this gateway');
      return this.performClose(input, 'explicit');
    }
    if (method === 'remote_agent_sessions') {
      sessionsSchema.parse(params ?? {});
      return this.capacityReport(true);
    }
    // Step 2 rooms are PRIVATE local methods, exactly like Async Todo RPCs. They never enter
    // REMOTE_AGENT_METHODS / capabilities / the manifest, so the published contract stays byte-stable.
    if (method === 'room_create') {
      const input = roomCreateSchema.parse(params);
      const hosts = new Set(this.sessions.hostNames());
      if (!hosts.has(input.host) || input.members?.some(member => !hosts.has(member.host))) throw new RoomError('invalid', 'Room member host is not configured');
      return this.rooms.create(input);
    }
    if (method === 'room_members') {
      const input = roomMembersSchema.parse(params);
      if (input.action === 'add' && input.memberHost && !this.sessions.hostNames().includes(input.memberHost)) throw new RoomError('invalid', 'Room member host is not configured');
      return this.rooms.members(input);
    }
    if (method === 'room_post') {
      const input = roomPostSchema.parse(params);
      if (input.authorKind !== 'agent') throw new RoomError('forbidden', 'A person post must use the workbench page route');
      return this.rooms.post({ ...input, authorKind: 'agent' });
    }
    if (method === 'room_history') return this.rooms.history(roomHistorySchema.parse(params));
    throw new Error(`Unknown method: ${method}`);
  }
  /** Shared route decision state machine for the coach RPC and the person-only workbench page. */
  private async decideCaseRoute(input: z.output<typeof caseRouteDecideSchema>) {
    const record = requireCase(this.ledger, input.originSessionId, input.caseId);
    const graph = caseGraphFor(record);
    const pending = graph.proposals.find(proposal => proposal.proposalId === input.proposalId);
    if (!pending) throw new CaseDagError('not_found', `Unknown route proposal: ${input.proposalId}`);
    if (input.dispatch && input.decision === 'reject') throw new CaseDagError('invalid', 'reject cannot dispatch');
    if (input.dispatch) {
      const source = graph.nodes[pending.fromNodeId];
      const candidate: CaseDagNode = { nodeId: `node-${pending.proposalId}`, brief: input.briefOverride ?? pending.brief,
        dependsOn: [pending.fromNodeId], action: pending.action, sessionSlot: pending.sessionSlot, targetId: pending.targetId,
        riskLevel: pending.riskLevel, autonomy: pending.effectiveAutonomy, status: 'pending', createdAt: '', updatedAt: '' };
      this.validateCaseDispatch(input.originSessionId, record, graph, { ...candidate, hasAutoGate: source?.hasAutoGate }, input.input);
    }
    let decided: ReturnType<typeof decideCaseRouteProposal> | undefined;
    let updated = this.ledger.updateCase(input.originSessionId, input.caseId, next => {
      next.graph ??= caseGraphFor(next);
      decided = decideCaseRouteProposal(next.graph, { proposalId: input.proposalId, decision: input.decision,
        decidedBy: input.decidedBy, note: input.note, briefOverride: input.briefOverride,
        mandateEnvelope: record.mandateEnvelope });
      next.graph = decided.graph;
    }, { eventType: `case.route_${input.decision === 'approve' ? 'approved' : 'rejected'}` });
    let dispatchError: string | undefined;
    if (input.dispatch && decided?.node && decided.node.status !== 'blocked') {
      const node = { ...decided.node, jobId: decided.node.jobId ?? updated.graph?.sessionSlots[decided.node.sessionSlot]?.jobId };
      const outcome = await this.dispatchAndBindCaseNode(input.originSessionId, input.caseId, node, input.input!, input.clientRequestId);
      updated = outcome.record; dispatchError = outcome.error;
    }
    const graphView = this.caseGraphView(updated);
    return { proposal: structuredClone(decided!.proposal),
      ...(decided!.node ? { node: graphView.nodes.find(item => item.nodeId === decided!.node!.nodeId) } : {}),
      ...(dispatchError ? { error: dispatchError } : {}), graph: graphView };
  }
  /** Push events are hints. GetTask remains authoritative, including after missed callbacks. */
  async receivePush(event: unknown): Promise<void> {
    const value = z.object({ task: z.object({ id: string }).passthrough().optional(), statusUpdate: z.object({ taskId: string }).passthrough().optional(),
      artifactUpdate: z.object({ taskId: string }).passthrough().optional() }).passthrough().parse(event);
    const taskId = value.task?.id ?? value.statusUpdate?.taskId ?? value.artifactUpdate?.taskId;
    if (!taskId) throw new Error('Missing A2A event task ID');
    await Promise.allSettled(this.state.jobs.filter(job => job.taskId === taskId).map(job => this.refresh(job)));
  }
  private workbenchSource() {
    const config = this.config.workbench;
    if (!config) throw new Error('Workbench is not configured');
    const runs = Object.values(this.state.pptDeliveries.runs) as PptDeliveryRun[];
    const reportRuns = Object.values(this.state.reportReviews ?? {});
    const sessionByAttempt = new Map<string, string>();
    for (const raw of this.state.jobs) if (raw.attemptId && raw.sessionId) sessionByAttempt.set(raw.attemptId, raw.sessionId);
    return { ledger: this.ledger.readonlyState(), runs, reportRuns, reviews: [...runs.flatMap(run => run.humanReviews ?? []), ...reportRuns.flatMap(run => run.humanReviews)],
      processRequests: this.state.processRequests ?? [], actorId: config.reviewerId, ...(config.allowedOrigins ? { allowedOrigins: config.allowedOrigins } : {}),
      atomicTaskOutcome: (attemptId: string, executionStatus: string) => {
        const raw = this.state.jobs.find(item => item.attemptId === attemptId);
        return this.atomicTaskOutcomeOf(raw, executionStatus, raw?.task ? Task.fromJSON(raw.task) : undefined);
      },
      backendSessionIdForAttempt: (attemptId: string) => sessionByAttempt.get(attemptId),
      todoJobLookup: (originSessionId: string) => this.ledger.asyncTodoFactsLookup(originSessionId) };
  }
  private workbench<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.workbenchQueue.then(operation);
    this.workbenchQueue = run.then(() => {}, () => {});
    return run;
  }
  private writeProcessRequest(request: ProcessRequest): void {
    const items = this.state.processRequests ?? [];
    const index = items.findIndex(item => item.requestId === request.requestId);
    const next = items.slice();
    if (index < 0) next.push(request); else next[index] = request;
    this.state.processRequests = next;
    // T1: the timeline audit is redacted metadata only. Never persist raw toolDetail, argv or a person's
    // note here; the workbench card itself keeps the text a person must see to decide.
    const status = request.status;
    this.ledger.processEvent(request.jobId, request.attemptId, index < 0 ? 'process.opened' : status === 'expired' ? 'process.expired' : 'process.answered',
      redactPermissionAudit({
        requestId: request.requestId, jobId: request.jobId, attemptId: request.attemptId, kind: request.kind,
        toolTitle: request.toolTitle, toolDetail: request.toolDetail, toolKind: request.toolKind, argv: request.argv,
        paths: request.paths, risk: request.risk, escalation: request.escalation,
        outcome: request.answer?.outcome, decidedBy: request.answer?.decidedBy, note: request.answer?.note,
      }, this.auditRootForAttempt(request.attemptId)));
    this.save();
    // A process request (open/answer/expire) is a strong-persistence approval fact: land it before returning.
    this.flush();
    // Step-1: the SSE stream learns about the card (and its resolution) without polling. Published
    // AFTER the durable write so a frame can never describe a request that did not land.
    this.publishProcessRequestEvent(request, index < 0);
  }
  /**
   * Emit `process_request` when a request is opened and `process_request_resolved` when it is
   * answered, cancelled or expired. The ancestor origin sessions travel with the frame so a top-level
   * coach filters a multi-hop child's card correctly.
   */
  private publishProcessRequestEvent(request: ProcessRequest, opened: boolean): void {
    try {
      const job = this.ledger.readonlyState().jobs[request.jobId];
      if (!job) return;
      const ancestorOriginSessionIds = [...new Set(this.ancestorJobsOf(request.jobId).map(item => item.originSessionId))];
      const shared = { originSessionId: job.originSessionId, ancestorOriginSessionIds,
        jobId: request.jobId, sourceJobId: request.jobId };
      if (opened && request.status === 'pending') {
        const first = request.questions?.[0];
        const data = { ...shared, attemptId: request.attemptId, requestId: request.requestId, kind: request.kind,
          escalation: request.escalation === true, toolTitle: request.toolTitle ?? '',
          ...(request.toolDetail ? { toolDetail: redactEventText(request.toolDetail) } : {}),
          ...(first ? { question: first.question, ...(first.options?.length ? { options: first.options } : {}) } : {}),
          deadlineAt: request.deadlineAt };
        this.rooms.relayProcess({ name: 'process_request', originSessionId: job.originSessionId, sessionId: request.sessionId, data });
        this.workbenchEvents.publish({
          name: 'process_request', jobId: request.jobId, originSessionId: job.originSessionId,
          ancestorOriginSessionIds, sourceJobId: request.jobId, data,
        });
        return;
      }
      if (request.status === 'pending') return;
      const decidedByKind = request.answer?.decidedBy?.kind;
      // The resolved frame carries the same read-only answer preview as the subscriber notice, so a
      // page or a room that only listens to the event stream still shows what the person answered.
      const answerPreview = this.processAnswerPreview(request);
      const data = { ...shared, requestId: request.requestId, kind: request.kind, status: request.status,
        outcome: request.answer?.outcome ?? request.status, ...(decidedByKind ? { decidedByKind } : {}),
        ...(answerPreview ? { answerPreview } : {}) };
      this.rooms.relayProcess({ name: 'process_request_resolved', originSessionId: job.originSessionId, sessionId: request.sessionId, data });
      this.workbenchEvents.publish({
        name: 'process_request_resolved', jobId: request.jobId, originSessionId: job.originSessionId,
        ancestorOriginSessionIds, sourceJobId: request.jobId, data,
      });
    } catch { /* a frame is best-effort and must never change a durable decision */ }
  }
  /**
   * The answer a person gave, as one bounded read-only line. It is built from the recorded answer only
   * (never the prompt or the tool output) and is redacted exactly like the other person-facing event
   * text, so the SSE frame and the subscriber notice can never disagree.
   */
  private processAnswerPreview(request: ProcessRequest): string | undefined {
    if (request.kind !== 'question' || !request.answer) return undefined;
    const preview = answerPreviewFromAnswer(request.answer.answers, request.answer.answerDetails, request.questions ?? []);
    return preview ? redactEventText(preview) : undefined;
  }
  /**
   * Emit `task_updated` for the jobs a committed ledger write actually touched. Instead of scanning the
   * whole ledger, it walks only the ledger events appended since the last commit and publishes each
   * distinct job: creation, status change, result update, gate receipt and business acceptance all
   * append an event, so the incremental path sees exactly the same facts with O(new events) cost.
   */
  private publishTaskUpdates(next: LedgerState): void {
    if (this.closed) return;
    const events = next.events ?? [];
    const latest = events.length ? events[events.length - 1]!.sequence : 0;
    // No client has ever opened the stream: remember the watermark so the first real subscriber starts
    // from "now" instead of replaying the whole ledger history.
    if (!this.workbenchEvents.active) {
      if (latest > this.lastPublishedSequence) this.lastPublishedSequence = latest;
      return;
    }
    if (latest <= this.lastPublishedSequence) return;
    const changed = new Set<string>();
    // §6.5: the Todo board owns its events under a reserved pseudo-`jobId` (`async-todo:<origin>`), which
    // is NOT in `next.jobs`. It is recognised FIRST and published from `next.asyncTodos[origin]`, so the
    // ordinary branch below keeps its `if (!next.jobs[jobId]) continue` guard untouched.
    const boardHints = new Map<string, { todoId?: string; jobId?: string }>();
    for (let index = events.length - 1; index >= 0 && events[index]!.sequence > this.lastPublishedSequence; index -= 1) {
      const event = events[index]!;
      changed.add(event.jobId);
      if (!event.jobId.startsWith(ASYNC_TODO_EVENT_JOB_PREFIX)) continue;
      const origin = event.jobId.slice(ASYNC_TODO_EVENT_JOB_PREFIX.length);
      if (!origin) continue;
      const hint = boardHints.get(origin) ?? {};
      const data = event.data && typeof event.data === 'object'
        ? event.data as { todoId?: unknown; todoIds?: unknown; jobId?: unknown } : undefined;
      // A batch upsert names `todoIds`; a single-todo event names `todoId`. Only an unambiguous single
      // target is projected, so a batch never makes the frame look like it describes one todo.
      if (hint.todoId === undefined && typeof data?.todoId === 'string') hint.todoId = data.todoId;
      if (hint.todoId === undefined && Array.isArray(data?.todoIds) && data.todoIds.length === 1
        && typeof data.todoIds[0] === 'string') hint.todoId = data.todoIds[0] as string;
      if (hint.jobId === undefined && typeof data?.jobId === 'string') hint.jobId = data.jobId;
      boardHints.set(origin, hint);
    }
    this.lastPublishedSequence = latest;
    for (const jobId of changed) {
      const boardOrigin = jobId.startsWith(ASYNC_TODO_EVENT_JOB_PREFIX) ? jobId.slice(ASYNC_TODO_EVENT_JOB_PREFIX.length) : undefined;
      if (boardOrigin !== undefined) {
        this.emitAsyncTodoUpdate(next, boardOrigin, boardHints.get(boardOrigin));
        continue;
      }
      const job = next.jobs[jobId];
      if (!job) continue;
      const attempt = next.attempts[job.currentAttemptId];
      this.emitTaskUpdate(job, attempt, next.acceptances[jobId]?.at(-1));
      // PR-D Round 2 CR M1-3: a bound Job's own progress IS a Todo-board fact (lifecycle/readiness move
      // with it), and the board revision does not move for a Job-side write. Publish a compact
      // `todo_updated` for that origin so the page refreshes; the frame still passes the same
      // `workbenchAllowedOrigins()` gate, and the Watchdog's own nudge writes never reach this path.
      if (isAsyncTodoJob(job)) {
        const boundTodoId = job.asyncTodoId ?? (job.steps ?? []).find(step => typeof step.asyncTodoId === 'string')?.asyncTodoId;
        this.emitAsyncTodoUpdate(next, job.originSessionId,
          { ...(boundTodoId !== undefined ? { todoId: boundTodoId } : {}), jobId: job.jobId },
          `job:${job.jobId}:${job.executionStatus}:${attempt?.result?.resultRevision ?? ''}:${attempt?.result?.resultDigest ?? ''}`);
      }
    }
  }

  /**
   * Publish ONE `todo_updated` frame for an origin's board revision (§6.5, A30/A31).
   *
   * Three gates, in this order:
   *   1. the origin's OWN allow-list decision — re-read here instead of trusting any stale annotation,
   *      and `allowedOrigins: []` therefore publishes NOTHING (a hidden origin is never widened by an
   *      allowed ancestor);
   *   2. an existing board whose key really is that origin (the pseudo prefix is parsed, then verified);
   *   3. a per-revision signature, so a burst of board writes cannot emit the same frame twice.
   *
   * The payload is ids, lifecycle/readiness and counts only: no goal body, no prompt, no credential.
   * The Watchdog's own nudge write-back never appends a board event, so it can never reach this method.
   */
  private emitAsyncTodoUpdate(next: LedgerState, originSessionId: string, hint?: { todoId?: string; jobId?: string },
    dedupeSuffix?: string): void {
    const allowed = this.workbenchAllowedOrigins();
    if (allowed !== undefined && !allowed.has(originSessionId)) return;
    const boards = next.asyncTodos;
    const board = boards && Object.hasOwn(boards, originSessionId) ? boards[originSessionId] : undefined;
    if (!board || board.originSessionId !== originSessionId) return;
    const boardJobId = asyncTodoBoardJobId(originSessionId);
    // A board write is deduped by its revision; a Job-driven hint additionally names the exact Job fact
    // that moved, so two different Job transitions inside one board revision still both reach the page.
    const signature = dedupeSuffix === undefined ? `${board.boardRevision}` : `${board.boardRevision}|${dedupeSuffix}`;
    if (this.taskUpdateSignatures.get(boardJobId) === signature) return;
    this.taskUpdateSignatures.set(boardJobId, signature);
    const counts = { active: 0, parked_waiting: 0, blocked_human: 0, terminal: 0 };
    for (const todo of Object.values(board.items)) counts[todo.lifecycle] += 1;
    const todo = hint?.todoId !== undefined && Object.hasOwn(board.items, hint.todoId) ? board.items[hint.todoId] : undefined;
    try {
      this.workbenchEvents.publish({
        name: 'todo_updated',
        jobId: boardJobId,
        originSessionId,
        data: {
          originSessionId, boardRevision: board.boardRevision, total: Object.keys(board.items).length, counts,
          ...(todo ? {
            todoId: todo.todoId, lifecycle: todo.lifecycle,
            readiness: todoSnapshotReadiness(todo, board, this.asyncTodoFactsLookupOf(next, originSessionId)),
          } : {}),
          ...(todo?.jobs.length ? { jobId: todo.jobs[todo.jobs.length - 1]!.jobId } : hint?.jobId !== undefined ? { jobId: hint.jobId } : {}),
        },
      });
    } catch { /* a frame is best-effort and must never change a durable decision */ }
  }

  /** The Job-fact lookup a projection over an UNCOMMITTED-next state needs (publish path only). */
  private asyncTodoFactsLookupOf(state: LedgerState, originSessionId: string): (jobId: string) => ReturnType<typeof todoJobFactsOf> | undefined {
    return (jobId: string) => {
      const job = Object.hasOwn(state.jobs, jobId) ? state.jobs[jobId] : undefined;
      if (!job || job.originSessionId !== originSessionId) return undefined;
      const attempt = Object.hasOwn(state.attempts, job.currentAttemptId) ? state.attempts[job.currentAttemptId] : undefined;
      const raw = attempt ? this.state.jobs.find(item => item.attemptId === attempt.attemptId) : undefined;
      return todoJobFactsOf(job, attempt?.result, attempt, { awaitingOptions: Boolean(raw?.awaitingOptions) });
    };
  }
  /** Publish one job's current facts unless the last published signature already described them. */
  private emitTaskUpdate(job: LedgerJob, attempt: LedgerAttempt | undefined, acceptance: BusinessAcceptance | undefined): void {
    const receipt = this.gatewayJobFor(job.currentAttemptId)?.gatewayAtomicTaskReceipt;
    const signature = taskUpdateSignature(job, attempt, acceptance, receipt);
    if (this.taskUpdateSignatures.get(job.jobId) === signature) return;
    this.taskUpdateSignatures.set(job.jobId, signature);
    try { this.publishTaskUpdate(job, attempt, receipt); } catch { /* never fail a ledger write for a frame */ }
  }
  /**
   * The gateway-owned atomic gate receipt is written OUTSIDE the ledger (it is gateway state the worker
   * cannot write), so its readiness is pushed explicitly: a coordinator learns "the gate is measured"
   * immediately, without waiting for the next ledger mutation.
   */
  private publishTaskUpdateForAttempt(attemptId: string): void {
    if (this.closed || !this.workbenchEvents.active) return;
    try {
      const state = this.ledger.readonlyState();
      const job = Object.values(state.jobs).find(item => item.currentAttemptId === attemptId);
      if (!job) return;
      this.emitTaskUpdate(job, state.attempts[attemptId], state.acceptances[job.jobId]?.at(-1));
    } catch { /* best effort: a frame must never affect the gate decision */ }
  }
  /** One compact, secret-free `task_updated` frame: no prompt, no token, only a short result preview. */
  private publishTaskUpdate(job: LedgerJob, attempt: LedgerAttempt | undefined, receipt: AtomicTaskReceipt | undefined): void {
    let frozen: AtomicTaskFreeze | undefined;
    try { frozen = this.atomicTaskFreezeOf(job.currentAttemptId); } catch { frozen = undefined; }
    const outcome = frozen ? resolveAtomicTaskOutcome(frozen, job.executionStatus, receipt) : undefined;
    if (frozen && outcome?.gate.required && outcome.gate.reason !== 'script gate not measured yet') {
      this.noteTaskHealth(job.currentAttemptId, frozen.spec.id, this.gatewayJobFor(job.currentAttemptId)?.cwd ?? '', outcome.gate.passed === true, job.jobId);
    }
    let pendingProcessRequestCount = 0;
    try { pendingProcessRequestCount = this.subtreePendingProcessRequests(job.jobId).length; } catch { pendingProcessRequestCount = 0; }
    const summary = attempt?.result?.resultSummary;
    this.workbenchEvents.publish({
      name: 'task_updated', jobId: job.jobId, originSessionId: job.originSessionId,
      data: {
        originSessionId: job.originSessionId,
        jobId: job.jobId,
        attemptId: job.currentAttemptId,
        title: job.title ?? '',
        executionStatus: job.executionStatus,
        targetId: job.targetId,
        traceId: job.traceId ?? job.jobId,
        pendingProcessRequestCount,
        ...(frozen ? { atomicTaskId: frozen.spec.id } : {}),
        ...(outcome ? { atomicTaskGate: outcome.gate, suggestedNextStepCount: outcome.suggestedNextSteps.length } : {}),
        ...(summary ? { resultSummaryPreview: workbenchPreview(summary) } : {}),
      },
    });
  }
  /** The gateway's own wrapper job for one attempt (it holds the gateway-measured atomic gate receipt). */
  private gatewayJobFor(attemptId: string) { return this.state.jobs.find(item => item.attemptId === attemptId); }
  workbenchList(query: WorkbenchListQuery & { originSessionId?: string; includeDescendants?: boolean | '1' } = {}) {
    const { originSessionId, includeDescendants, ...rest } = query;
    if (!originSessionId) return listWorkbenchTasksFromSource(this.workbenchSource(), rest);
    // PR-Step1: an origin-scoped list still counts exactly, in ONE summary pass over the hot ledger
    // (without indexing ledger.events or paginating across all 4 filters).
    // `includeDescendants` widens the scope to the delegation chain below this origin, which is the
    // SAME chain the SSE scope and the approvals use: a panel that asks for "this session's
    // subtasks" must also see the tasks its own children dispatched.
    const lineageScope = includeDescendants === true || includeDescendants === '1'
      ? this.workbenchOriginJobIds(originSessionId)
      : undefined;
    const predicate = lineageScope
      ? (item: AcpTaskSummary) => lineageScope.has(item.jobId)
      : (item: AcpTaskSummary) => item.originSessionId === originSessionId;
    return listScopedWorkbenchTasksFromSource(this.workbenchSource(), predicate, rest);
  }
  /**
   * Every visible task owned by this origin session OR delegated below it, in one pass. The
   * delegation chain is the one `workbenchOriginJobIds` walks, so the rows, the SSE scope and the
   * snapshot counts all describe the SAME set.
   */
  private lineageWorkbenchTasks(originSessionId: string, filter: 'all' | 'pending' | 'working' | 'failed', scope?: Set<string>, limit?: number): AcpTaskSummary[] {
    const jobScope = scope ?? this.workbenchOriginJobIds(originSessionId);
    if (jobScope.size === 0) return [];
    return filterWorkbenchSummariesFromSource(this.workbenchSource(), item => jobScope.has(item.jobId), filter, limit);
  }
  /**
   * The job ids a coach's own origin may act on: jobs it owns, plus every job whose delegation ancestor
   * chain contains it. This is the same structural chain the process-request bubble-up walks.
   * Builds `sessionRunsBySession` ONCE per call so the walk stays O(attempts + jobs * depth).
   */
  private workbenchOriginJobIds(originSessionId: string): Set<string> {
    let state: LedgerState;
    try { state = this.ledger.readonlyState(); } catch { return new Set(); }
    const runs = this.sessionRunsBySession(state);
    const ids = new Set<string>();
    for (const job of Object.values(state.jobs)) {
      if (job.originSessionId === originSessionId) { ids.add(job.jobId); continue; }
      const seen = new Set<string>([job.jobId]);
      let current: LedgerJob | undefined = job;
      for (let hop = 0; hop < PROCESS_REQUEST_MAX_DELEGATION_HOPS; hop++) {
        const parent: LedgerJob | undefined = current ? this.structuralParentOf(state, current, runs) : undefined;
        if (!parent || seen.has(parent.jobId)) break;
        if (parent.originSessionId === originSessionId) { ids.add(job.jobId); break; }
        seen.add(parent.jobId);
        current = parent;
      }
    }
    return ids;
  }
  /** Cross-task summary of pending process requests, open ticket proposals and active tickets. */
  pendingApprovals(input: { originSessionId?: string; jobId?: string; includeResolved?: boolean; limit?: number } = {}) {
    const now = Date.now();
    const limit = Math.min(200, Math.max(1, Math.trunc(input.limit ?? 50)));
    const includeResolved = Boolean(input.includeResolved);
    const terminal = new Set(['completed', 'failed', 'canceled', 'rejected']);
    const snapshot = this.ledger.readonlyState();
    const matchesJob = (jobId: string, originSessionId?: string) => {
      if (input.jobId && jobId !== input.jobId) return false;
      if (input.originSessionId && originSessionId !== input.originSessionId) return false;
      return true;
    };
    const processRequests = (this.state.processRequests ?? [])
      .map(request => {
        const projected = projectProcessRequest(request, now);
        const owner = snapshot.jobs[request.jobId];
        return {
          ...projected,
          originSessionId: owner?.originSessionId ?? '',
          ...(owner?.title ? { title: owner.title } : {}),
          ...(owner?.executionStatus ? { executionStatus: owner.executionStatus } : {}),
          canAnswer: projected.status === 'pending' && Boolean(owner) && owner!.currentAttemptId === request.attemptId && !terminal.has(owner!.executionStatus),
        };
      })
      .filter(item => matchesJob(item.jobId, item.originSessionId) && (includeResolved || item.canAnswer))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const ticketEntries = Object.entries(snapshot.tickets ?? {})
      .map(([jobId, ticket]) => ({ jobId, ticket, owner: snapshot.jobs[jobId] }))
      .filter(entry => matchesJob(entry.jobId, entry.owner?.originSessionId));

    const ticketProposals = ticketEntries.flatMap(({ jobId, ticket, owner }) =>
      ticket.proposals
        .filter(proposal => includeResolved || proposal.state === 'open')
        .map(proposal => ({
          jobId,
          originSessionId: owner?.originSessionId ?? '',
          ...(owner?.title ? { title: owner.title } : {}),
          roleId: ticket.roleId,
          caseId: ticket.caseId,
          ticketStatus: ticket.status,
          round: ticket.round,
          ...structuredClone(proposal),
        })));

    const openTickets = ticketEntries
      .filter(({ ticket }) => includeResolved || ticket.status !== 'closed')
      .map(({ jobId, ticket, owner }) => ({
        jobId,
        originSessionId: owner?.originSessionId ?? '',
        ...(owner?.title ? { title: owner.title } : {}),
        roleId: ticket.roleId,
        caseId: ticket.caseId,
        status: ticket.status,
        round: ticket.round,
        pendingItemCount: ticket.items.filter(item => item.state === 'open' || item.state === 'reopened').length,
        openProposalCount: ticket.proposals.filter(proposal => proposal.state === 'open').length,
      }));

    return {
      counts: {
        pendingProcessRequests: processRequests.filter(item => item.canAnswer).length,
        openTicketProposals: ticketProposals.filter(item => item.state === 'open').length,
        activeTickets: openTickets.filter(item => item.status !== 'closed').length,
      },
      processRequests: processRequests.slice(0, limit),
      ticketProposals: ticketProposals.slice(0, limit),
      openTickets: openTickets.slice(0, limit),
    };
  }
  /** Who may decide each gate. A gate with nobody named belongs to the reviewer. */
  private gateReviewer(gate: 'handoff' | 'publish' | 'acceptance'): string {
    const config = this.config.workbench!;
    return config.gateReviewers?.[gate] ?? config.reviewerId;
  }
  /** The gates and their people, so the page can show who may press which button. */
  private gateReviewers() {
    return { handoff: this.gateReviewer('handoff'), publish: this.gateReviewer('publish'), acceptance: this.gateReviewer('acceptance') };
  }
  /** One thing is the first screen of the workbench: the cases this scope can see. */
  workbenchCaseList(query: { limit?: number; offset?: number } = {}) {
    const list = projectWorkbenchCaseList(this.workbenchSource());
    const offset = Math.max(0, Math.trunc(query.offset ?? 0)), limit = Math.min(200, Math.max(1, Math.trunc(query.limit ?? 50)));
    return { ...list, items: list.items.slice(offset, offset + limit), offset, limit,
      origins: [...new Set(list.items.map(item => item.originSessionId))], reviewers: this.gateReviewers() };
  }
  /** One case, in the scope this page may see. */
  workbenchCase(caseId: string, originSessionId?: string) {
    const found = projectWorkbenchCase(this.workbenchSource(), caseId, originSessionId);
    return { ...structuredClone(found), reviewers: this.gateReviewers() };
  }
  /** Complete runtime DAG for the same authorized case scope as the detail page. Read-only. */
  workbenchCaseGraph(caseId: string) {
    const scope = this.workbenchCase(caseId);
    return this.caseGraphView(requireCase(this.ledger, scope.originSessionId, caseId));
  }
  /** Preview a safe trial workflow without writing a workflow asset or changing the case. */
  exportWorkbenchCaseWorkflow(caseId: string, input: unknown) {
    const scope = this.workbenchCase(caseId);
    const parsed = caseWorkflowExportSchema.parse(input);
    const record = requireCase(this.ledger, scope.originSessionId, caseId);
    return exportCaseGraphToTrialWorkflow({ caseRecord: record, workflowId: parsed.workflowId,
      ...(parsed.name ? { name: parsed.name } : {}), ...(parsed.description ? { description: parsed.description } : {}) });
  }
  /** Open a thing from the page. The page's reviewer is its creator. */
  openWorkbenchCase(input: unknown) {
    return this.workbench(async () => {
      const config = this.config.workbench!;
      const parsed = z.object({ originSessionId: string, caseId: string.optional(), goal: z.string().trim().min(1).max(4000),
        title: z.string().trim().min(1).max(200).optional() }).strict().parse(input);
      return openCase(this.ledger, { ...parsed, createdBy: { kind: 'person', id: config.reviewerId } });
    });
  }
  /** Register a convention on a case, from the page. It states what may follow; it dispatches nothing. */
  async registerWorkbenchConvention(caseId: string, input: unknown) {
    return this.workbench(async () => {
      const scope = this.workbenchCase(caseId);
      const parsed = z.object({ fromPurpose: string.optional(), fromTargetId: string.optional(), toTargetId: string, toPurpose: string,
        when: z.enum(['acceptance_accepted', 'ticket_closed', 'fact_reached']), requireHuman: z.boolean().optional(),
        condition: z.object({ metric: string, operator: z.enum(['gte', 'lte', 'gt', 'lt']), value: z.number().finite() }).strict().optional() }).strict().parse(input);
      return offerConvention(this.ledger, { originSessionId: scope.originSessionId, caseId, ...parsed });
    });
  }
  /**
   * Accept or reject a handoff proposal. Only a person on the workbench page does this; the decision carries the
   * configured reviewer, and the bytes are frozen before the decision is written down.
   */
  async decideWorkbenchHandoff(caseId: string, handoffId: string, input: unknown, via: 'page' | 'relay' = 'page') {
    return this.workbench(async () => {
      const config = this.config.workbench!;
      const scope = this.workbenchCase(caseId);
      const decision = z.object({ decision: z.enum(['accept', 'reject']), note: z.string().trim().max(4000).optional() }).strict().parse(input);
      // A gate belongs to the person it names; the page may not decide it for someone else.
      const reviewer = this.gateReviewer('handoff');
      if (reviewer !== config.reviewerId) throw new Error(`这道交接关口的负责人是 ${reviewer}。`);
      const edge = scope.edges.find(item => item.handoffId === handoffId);
      if (!edge) throw new Error('Handoff not found in this case');
      const handoff = this.ledger.findHandoff(scope.originSessionId, handoffId);
      if (!handoff) throw new Error('Handoff not found');
      // Freeze first: a decision that cannot deliver the bytes is not written down.
      if (decision.decision === 'accept') await this.freezeHandoff(handoff);
      const decided = decideHandoff(this.ledger, { originSessionId: scope.originSessionId, handoffId,
        decision: decision.decision, ...(decision.note ? { note: decision.note } : {}),
        decidedBy: { kind: 'person', id: reviewer, via } }, { allowPerson: true, reviewerId: reviewer });
      this.noticeDecision(`${scope.title ?? scope.caseId} · 交接`,
        `${decision.decision === 'accept' ? '已接受' : '已拒绝'}交给 ${handoff.toTargetId}（${via === 'page' ? '网关页面' : '宿主转发'}）`,
        handoff.artifactRevision, handoff.artifactDigest);
      return { handoff: decided, case: this.workbenchCase(caseId) };
    });
  }
  /**
   * Approve or reject a case route as the configured person. The body cannot claim an actor or provenance;
   * both are injected here after the page/relay gate and reviewer ownership checks.
   */
  async decideWorkbenchCaseRoute(caseId: string, proposalId: string, input: unknown, via: 'page' | 'relay' = 'page') {
    return this.workbench(async () => {
      const config = this.config.workbench!;
      const scope = this.workbenchCase(caseId);
      const reviewer = this.gateReviewer('handoff');
      if (reviewer !== config.reviewerId) throw new Error(`这道路线关口的负责人是 ${reviewer}。`);
      const parsed = workbenchCaseRouteDecideSchema.parse(input);
      return this.decideCaseRoute({ originSessionId: scope.originSessionId, caseId, proposalId, ...parsed,
        decidedBy: { kind: 'person', id: reviewer, via } });
    });
  }
  /** Record that these bytes went out through a channel. Only a caller holding a credential may write this. */
  async recordWorkbenchReceipt(caseId: string, input: unknown, actor: { kind: 'person' | 'coach' | 'application'; id?: string; agent?: string }) {
    return this.workbench(async () => {
      // Publishing is a gate: a person who is not named for it may not register a receipt.
      const reviewer = this.gateReviewer('publish');
      if (actor.kind === 'person' && actor.id !== reviewer) throw new Error(`登记发布回执的负责人是 ${reviewer}。`);
      const scope = this.workbenchCase(caseId);
      const parsed = receiptRecordSchema.omit({ originSessionId: true, caseId: true, recordedBy: true }).parse(input);
      return recordReceipt(this.ledger, { ...parsed, originSessionId: scope.originSessionId, caseId, recordedBy: actor });
    });
  }
  /** Record a measured number. The gateway compares it with the case's thresholds and only proposes. */
  async recordWorkbenchFact(caseId: string, input: unknown, actor: { kind: 'person' | 'coach' | 'application'; id?: string; agent?: string }) {
    return this.workbench(async () => {
      const scope = this.workbenchCase(caseId);
      const parsed = factRecordSchema.omit({ originSessionId: true, caseId: true, recordedBy: true }).parse(input);
      const fact = recordFact(this.ledger, { ...parsed, originSessionId: scope.originSessionId, caseId, recordedBy: actor });
      const proposals = this.factProposals(scope.originSessionId, caseId);
      return { fact, proposals };
    });
  }
  /** A threshold that has been reached proposes the next hop. It never decides it and never dispatches. */
  private factProposals(originSessionId: string, caseId: string) {
    const facts = this.ledger.factsFor(originSessionId, caseId);
    const rules = this.ledger.conventionsFor(originSessionId).filter(rule => rule.caseId === caseId && rule.when === 'fact_reached' && rule.condition);
    const proposals = [];
    for (const rule of rules) {
      const reached = facts.some(fact => fact.metric === rule.condition!.metric
        && factSatisfied(fact.value, rule.condition!.operator, rule.condition!.value));
      if (!reached) continue;
      const proposal = proposeByFact(this.ledger, originSessionId, caseId, rule, `事实达到约定条件：${rule.condition!.metric} ${rule.condition!.operator} ${rule.condition!.value}`);
      if (proposal) proposals.push(proposal);
    }
    return proposals;
  }
  /** The frozen bytes of an accepted handoff. The digest is checked again on every read. */
  async workbenchCaseArtifact(caseId: string, handoffId: string, digest: string) {
    const scope = this.workbenchCase(caseId);
    const edge = scope.edges.find(item => item.handoffId === handoffId);
    const snapshot = edge?.snapshots?.find(item => item.digest === digest);
    if (!snapshot) throw new WorkbenchArtifactError(404, 'artifact-not-found');
    const content = await this.snapshots.read(snapshot.storedPath, digest);
    return { content, name: snapshot.name, ...(snapshot.mediaType ? { mediaType: snapshot.mediaType } : {}) };
  }
  workbenchAgents() {
    const residents = this.targets.listTargets().filter(target => target.kind === 'resident_agent').map(target => ({
      targetId: target.targetId, name: target.name, ...(target.binding.roleId ? { roleId: target.binding.roleId } : {}),
      ...(target.binding.agentPreset ? { agentPreset: target.binding.agentPreset } : {}),
      ...(target.lifecycle ? { lifecycle: target.lifecycle } : {}) }));
    const connections = this.targets.listConnections().filter(connection => connection.enabled && connection.provider === 'a2a')
      .map(connection => ({ connectionId: connection.connectionId, remote: connection.remote }));
    return { ...listWorkbenchAgentsFromSource(this.workbenchSource(), this.agents.snapshot(), residents), connections };
  }
  /**
   * Register every agents/*.md under a directory as a developing draft with its own path-agent target: cwd and preset
   * fixed to that directory and runtime, the file as the role. Each runtime (an ACP agent or a DSH-native preset) gets
   * its own draft `<name>@<runtime>` and target, so one directory can run on several. Registering the same runtime again
   * refreshes its drafts and targets.
   * The file is read here for its name and again by the execution host at dispatch, so both must see the same path.
   */
  registerWorkbenchAgentPath(input: unknown) {
    return this.workbench(async () => {
      // Either an ACP agent (preset oneagents-acp-<agent>) or a DSH-native preset such as standard, optionally with a fixed model.
      const parsed = z.object({ path: z.string().min(1).max(4096).refine(value => path.isAbsolute(value) && !value.includes('\0'), 'Expected an absolute local path'),
        acpAgent: z.string().trim().min(1).max(64).regex(agentNamePattern).optional(),
        agentPreset: z.string().trim().min(1).max(256).regex(/^[A-Za-z0-9][A-Za-z0-9.:_-]*$/).refine(value => !isAcpAgentPreset(value), 'Use acpAgent for ACP presets').optional(),
        provider: string.optional(), model: string.optional(), connectionId: string }).strict()
        .refine(value => (value.acpAgent === undefined) !== (value.agentPreset === undefined), 'Pass acpAgent or agentPreset')
        .refine(value => (value.provider === undefined) === (value.model === undefined) && !(value.acpAgent && value.provider), 'provider and model go together and only with agentPreset')
        .safeParse(input);
      if (!parsed.success) throw new AgentRegistryError(parsed.error.issues[0]?.message ?? 'Invalid path registration', 'invalid');
      let agents;
      try { agents = await listAgentFiles(parsed.data.path); }
      catch (error) { throw new AgentRegistryError(error instanceof Error ? error.message : String(error), 'invalid'); }
      if (!agents.length) throw new AgentRegistryError('No agent files under agents/', 'invalid');
      const connection = this.targets.listConnections().find(item => item.connectionId === parsed.data.connectionId);
      if (!connection?.enabled || connection.provider !== 'a2a') throw new AgentRegistryError('Unknown or disabled A2A connection', 'invalid');
      const cwd = realpathSync(parsed.data.path), scope = createHash('sha256').update(cwd).digest('hex').slice(0, 8);
      const { acpAgent, provider, model } = parsed.data, agentPreset = acpAgent ? `oneagents-acp-${acpAgent}` : parsed.data.agentPreset!;
      const runtime = acpAgent ? { acpAgent } : { agentPreset, ...(provider ? { provider, model: model! } : {}) }, runtimeKey = acpAgent ?? agentPreset, registered = [];
      for (const agent of agents) {
        // An existing draft keeps its target, including one registered before targets carried the runtime.
        const targetId = this.agents.pathDraft(agent.file, runtimeKey)?.targetId ?? `path:${scope}:${runtimeKey}:${agent.name}`, binding = { cwd, agentPreset, agentFile: agent.file, ...(provider ? { provider, model } : {}) };
        const fields = { kind: 'agent_host' as const, name: `${path.basename(cwd)}/${agent.name}@${runtimeKey}`, connectionId: connection.connectionId,
          ...(agent.description ? { description: agent.description } : {}), binding };
        const existing = this.targets.listTargets().find(item => item.targetId === targetId);
        try {
          if (existing) this.targets.invoke('execution_target_update', { targetId, patch: { ...fields, ...(existing.description && !agent.description ? { description: existing.description } : {}) } });
          else this.targets.invoke('execution_target_create', { targetId, ...fields });
        } catch (error) { throw new AgentRegistryError(error instanceof Error ? error.message : String(error), 'invalid'); }
        const draft = this.agents.registerPathDraft({ name: `${agent.name}@${runtimeKey}`, ...runtime, targetId,
          source: { path: cwd, file: agent.file }, ...(agent.description ? { description: agent.description } : {}) });
        registered.push({ agentId: draft.agentId, name: draft.name, targetId, file: agent.file });
      }
      return { registered, ...this.workbenchAgents() };
    });
  }
  createWorkbenchAgent(input: unknown) { return this.workbench(async () => ({ draft: this.agents.create(input), ...this.workbenchAgents() })); }
  updateWorkbenchAgent(agentId: string, input: unknown) { return this.workbench(async () => ({ draft: this.agents.update(agentId, input), ...this.workbenchAgents() })); }
  async publishWorkbenchAgent(agentId: string, input: unknown) {
    // Publishing is a gate too: it belongs to the person it names.
    const reviewer = this.gateReviewer('publish');
    if (reviewer !== this.config.workbench!.reviewerId) throw new Error(`发布放行的负责人是 ${reviewer}。`);
    return this.workbench(async () => ({ release: this.agents.publish(agentId, input), ...this.workbenchAgents() }));
  }
  /** The four gates a person still has to clear. `summary` drops the rows and keeps the counts. */
  workbenchApprovals(originSessionId?: string) {
    if (!originSessionId) return projectApprovals(this.workbenchSource());
    return projectApprovals(this.workbenchSource(), { jobIds: this.workbenchOriginJobIds(originSessionId) });
  }
  /**
   * The counts a fresh `GET /workbench/events` client starts from. Scoped by origin when the stream
   * asked for one, and computed from the same in-memory projections every other read uses.
   */
  /**
   * The ONE allowed-origin set every Step-1 read uses. Polarity is copied verbatim from
   * `workbench.ts` / `approvals-view.ts` / `case-view.ts`: a CONFIGURED list (even `[]`) restricts the
   * view, so `allowedOrigins: []` hides every origin instead of meaning "no restriction".
   */
  workbenchAllowedOrigins(): ReadonlySet<string> | undefined {
    const configured = this.config.workbench?.allowedOrigins;
    return configured !== undefined ? new Set(configured) : undefined;
  }
  workbenchEventSnapshot(originSessionId?: string) {
    const now = this.now();
    // The snapshot obeys the SAME whitelist as the REST projections: a hidden origin contributes no
    // counts, and a subscription that names a disallowed origin sees an empty stream (0/0).
    const allowed = this.workbenchAllowedOrigins();
    let jobs: LedgerJob[] = [];
    let lineageScope: Set<string> | undefined;
    try {
      const all = Object.values(this.ledger.readonlyState().jobs);
      const visible = allowed ? all.filter(job => allowed.has(job.originSessionId)) : all;
      if (originSessionId === undefined) jobs = visible;
      else if (allowed && !allowed.has(originSessionId)) jobs = [];
      else {
        lineageScope = this.workbenchOriginJobIds(originSessionId);
        jobs = visible.filter(job => lineageScope!.has(job.jobId));
      }
    } catch { jobs = []; }
    const activeTaskCount = jobs.filter(job => !ledgerTerminalStatuses.has(job.executionStatus)).length;
    const jobIds = new Set(jobs.map(job => job.jobId));
    const pendingApprovalCount = (this.state.processRequests ?? []).filter(request => {
      if (!jobIds.has(request.jobId)) return false;
      try { return projectProcessRequest(request, now).status === 'pending'; } catch { return false; }
    }).length;
    // A scoped subscriber also gets the task rows it would fetch over REST, in the SAME scope and
    // under the SAME allow-list, so the first frame can render the panel instead of leaving it
    // empty until a second round-trip lands. The scope is the delegation chain, exactly like the
    // counts above and like the SSE filter: a panel sees the tasks its own children dispatched.
    // An unscoped stream carries counts only: its task set is the whole gateway and must never be
    // pushed to every subscriber.
    let tasks: AcpTaskSummary[] = [];
    if (originSessionId !== undefined && (!allowed || allowed.has(originSessionId))) {
      try {
        tasks = this.lineageWorkbenchTasks(originSessionId, 'all', lineageScope, WORKBENCH_EVENT_SNAPSHOT_TASK_LIMIT);
      } catch { tasks = []; }
    }
    return { cursor: this.workbenchEvents.cursor, serverTime: new Date(now).toISOString(), activeTaskCount, pendingApprovalCount, tasks };
  }
  /**
   * The Async Todo Watchdog (§4.4, A23–A26). ONE pass over every origin's board, doing two independent
   * jobs per origin:
   *
   *   1. `on_wave_all` settlement: a wave whose members are ALL terminal wakes exactly once per terminal
   *      set, and a wave containing a `failed`/`canceled`/`unknown` member still settles (silence is a bug);
   *   2. an idle nudge: only when every §4.4 precondition holds at once.
   *
   * It NEVER changes a Todo lifecycle, never dispatches, never calls a host "is it idle?" RPC (there is
   * none — A25), and never trusts an absence of observations as proof of host idleness: it only reads
   * facts this process owns (board, bound Jobs/attempts, pending human work, the real owner FIFO head).
   */
  private async reconcileAsyncTodoWatchdog(): Promise<void> {
    if (this.closed) return;
    let boards: Record<string, AsyncTodoBoard> | undefined;
    try { boards = this.ledger.readonlyState().asyncTodos; } catch { return; }
    if (!boards) return;
    for (const originSessionId of Object.keys(boards)) {
      if (this.closed) break;
      // Each origin is isolated: one broken board must never stop another origin's wake-up.
      try { this.settleAsyncTodoWaves(originSessionId); }
      catch (error) { console.error(`[a2a-gateway] async todo wave settlement failed for ${originSessionId}: ${error instanceof Error ? error.message : String(error)}`); }
      try { this.maybeNudgeAsyncTodoBoard(originSessionId); }
      catch (error) { console.error(`[a2a-gateway] async todo watchdog nudge failed for ${originSessionId}: ${error instanceof Error ? error.message : String(error)}`); }
      // Scheme A phase 2: an INDEPENDENT heartbeat for empty-items boards. It shares only the
      // gateway-observable facts, never the todo watchdog's counters/state; one origin's failure is
      // contained here so it cannot stop the next origin's wake-up.
      try { this.maybeHeartbeatAsyncTodoBoard(originSessionId); }
      catch (error) { console.error(`[a2a-gateway] async todo heartbeat failed for ${originSessionId}: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }

  /**
   * Settle every `on_wave_all` wave of one origin whose members are ALL terminal (§4.2, A26).
   *
   * The wake is a `queue` notice to the OWNER with a redacted Snapshot, and its `messageId` is derived
   * from the dedupe key, so the same terminal set can never wake twice — while a member reaching a
   * different terminal status produces a new key and therefore one genuine new wake.
   */
  private settleAsyncTodoWaves(originSessionId: string): void {
    const board = this.ledger.getAsyncTodoBoard(originSessionId);
    if (!board) return;
    const waves = new Map<string, ReturnType<typeof todoWaveMembers>>();
    for (const todo of Object.values(board.items)) {
      if (todo.wakePolicy.scope !== 'on_wave_all' || todo.waveKey === undefined || todo.jobs.length === 0) continue;
      waves.set(todo.waveKey, todoWaveMembers(board, todo.waveKey));
    }
    if (!waves.size) return;
    const lookup = this.ledger.asyncTodoFactsLookup(originSessionId);
    for (const [waveKey, members] of waves) {
      if (members.length === 0) continue;
      const settled: { todoId: string; jobId: string; terminalStatus: string }[] = [];
      let complete = true;
      for (const todo of members) {
        const link = todo.jobs.find(candidate => candidate.active) ?? todo.jobs[todo.jobs.length - 1];
        const terminalStatus = link ? todoWaveTerminalStatus(lookup(link.jobId)) : undefined;
        if (link === undefined || terminalStatus === undefined) { complete = false; break; }
        settled.push({ todoId: todo.todoId, jobId: link.jobId, terminalStatus });
      }
      if (!complete) continue;
      const dedupeKey = todoWaveDedupeKey(waveKey, settled);
      if (board.waveSettlements !== undefined && Object.hasOwn(board.waveSettlements, dedupeKey)) continue;
      // Without a healthy store or a bound owner there is nobody to wake: the settlement stays UNSETTLED,
      // so it is retried on the next pass instead of being silently marked as delivered.
      if (!this.sessions.healthy || !this.sessions.hasBinding(originSessionId)) continue;
      const messageId = asyncTodoWaveMessageId(this.ledger.sourceId, originSessionId, dedupeKey);
      const settledAt = new Date(this.now()).toISOString();
      if (!this.sessions.hasDelivery(originSessionId, messageId)) {
        const snapshot = buildTodoSnapshot(board, lookup);
        const summaryStatuses = [...new Set(settled.map(member => member.terminalStatus))].sort().join('/');
        const text = [
          `[Async Todo 波次结算 · ${waveKey}]`,
          `波次成员 ${settled.length} 项已终态（${summaryStatuses}），请按需查 todo 验收。`,
          '',
          ...formatTodoSnapshotBlock(snapshot),
        ].join('\n');
        this.sessions.enqueue({
          originSessionId, messageId, mode: 'queue',
          notice: { form: 'notice', summary: `Async Todo 波次结算 · ${settled.length} 项（${summaryStatuses}）`.slice(0, 240) },
          text,
        });
        // S4: the wave-settlement wake is an OWNER wake too. Record the same quiet anchor so the
        // Watchdog waits a full quietGraceMs after it (not only after the member Job completions).
        this.ledger.recordAsyncTodoOwnerWake(originSessionId, settledAt);
      }
      this.ledger.settleAsyncTodoWave(originSessionId, {
        waveKey, dedupeKey,
        jobIds: settled.map(member => member.jobId),
        terminalStatuses: Object.fromEntries(settled.map(member => [member.jobId, member.terminalStatus])),
        settledAt,
      });
    }
  }

  /**
   * The idle nudge of one origin (§4.4). ALL eight preconditions must hold; the ordering is chosen so
   * the cheapest and most decisive facts are read first and the ledger is written LAST.
   *
   * On a nudge: one `queue` notice for the whole origin (never one per todo) with a redacted Snapshot,
   * a deterministic `messageId`, and a persisted `${epoch}:${nudgeIndex}` slot. NOTHING here touches
   * `board.updatedAt`/`boardRevision` — a nudge that refreshed the quiet clock would silence itself.
   */
  private maybeNudgeAsyncTodoBoard(originSessionId: string): void {
    // 1) A bound owner session on healthy storage; otherwise there is nothing to nudge.
    if (!this.sessions.healthy || !this.sessions.hasBinding(originSessionId)) return;
    const board = this.ledger.getAsyncTodoBoard(originSessionId);
    if (!board) return;
    const lookup = this.ledger.asyncTodoFactsLookup(originSessionId);
    // M1 (Round 2 CR): the lifecycle is re-projected HERE from live Job facts. The board's stored value is
    // a cache that a Job-side write may legitimately lag, and trusting it would turn a `person` gate or an
    // `input_required` Job into an `awaiting_acceptance` nudge.
    const lifecycles = new Map(Object.values(board.items)
      .map(todo => [todo.todoId, todoLiveLifecycle(todo, board, lookup)] as const));
    // M1 (Round 2 CR): a person/human wait of ANY todo in this origin suppresses the idle nudge outright —
    // an extra layer on top of §4.4 precondition 4 (which only sees Step/pending-request facts).
    if ([...lifecycles.values()].some(lifecycle => lifecycle === 'blocked_human')) return;
    // 5) At least one todo a person or the coach could act on now, whose policy still allows a nudge.
    //    (An omitted `nudgeWhenIdle` is the recorded default `true`; an explicit `false` opts out.)
    //    P1: a task STATE already reminded is excluded by its persisted per-task dedupe key. The key
    //    `(todoId, jobId, resultRevision, resultDigest, readiness)` is NOT cleared by a quiet-epoch
    //    reset, so the same state is never reminded twice; a new Job/result/readiness is a new state.
    const candidates: { todo: TodoItem; readiness: 'dispatchable' | 'awaiting_acceptance'; dedupeKey: string }[] = [];
    for (const todo of Object.values(board.items)) {
      if (lifecycles.get(todo.todoId) !== 'active') continue;
      const readiness = todoSnapshotReadiness(todo, board, lookup);
      if ((readiness !== 'dispatchable' && readiness !== 'awaiting_acceptance') || todo.wakePolicy.nudgeWhenIdle === false) continue;
      candidates.push({ todo, readiness, dedupeKey: this.asyncTodoNudgeDedupeKeyFor(todo, readiness, lookup) });
    }
    if (candidates.length === 0) return;
    // An OPEN breaker is final for this epoch: no new nudge and no replay, until real activity moves on.
    if (board.watchdog.circuitOpen === true) return;
    const nowMs = this.now();
    // 3) Nothing of this origin is running: no live Job status, no in-flight or unresolved attempt. A
    //    `completed`-but-not-yet-accepted Job is deliberately NOT "running" (A23).
    const runningStatuses = new Set(['submitted', 'working', 'input_required', 'auth_required']);
    // A clone-free read of the live state: the Watchdog must never pay a full `ledger.list()` clone here.
    let jobs: LedgerJob[];
    try { jobs = Object.values(this.ledger.readonlyState().jobs).filter(job => job.originSessionId === originSessionId); } catch { return; }
    if (jobs.some(job => runningStatuses.has(job.executionStatus))) return;
    if (jobs.some(job => job.inFlightAttemptIds.length > 0 || job.unresolvedAttemptIds.length > 0)) return;
    // 4) No pending human work: no awaiting-approval or blocked Step anywhere in the origin.
    if (jobs.some(job => (job.steps ?? []).some(step => step.status === 'awaiting_approval' || step.status === 'blocked'))) return;
    const jobIds = new Set(jobs.map(job => job.jobId));
    const pendingRequest = (this.state.processRequests ?? []).some(request => {
      if (!jobIds.has(request.jobId)) return false;
      try { return projectProcessRequest(request, nowMs).status === 'pending'; } catch { return false; }
    });
    if (pendingRequest) return;
    // 2) The REAL FIFO head is pushable: `dispatching`, an UNDUE `retrying`, `unknown` and `rejected`
    //    all suppress (only `blockedHeadError()`'s two states would be too narrow — A24).
    const head = this.sessions.ownerQueueHeadState(originSessionId, nowMs);
    if (head.blocked) return;
    // 7) Everything above is an OBSERVED fact of this process; no host-idle RPC is invented (A25).
    // S1 (Round 2 CR): a slot claimed but never enqueued (a crash between the two writes) is healed FIRST —
    // and BEFORE the budget/quiet gates, because it re-sends an ALREADY-claimed slot rather than spending
    // a new one. Checking the budget first would make `maxNudges = 1` lose that nudge permanently.
    if (this.replayPendingAsyncTodoNudge(originSessionId, board, lookup)) return;
    // P1: drop the task STATES already reminded (persisted dedupe key, never cleared by an epoch reset).
    // This runs AFTER the replay heal: a claimed-but-undelivered slot must still be re-sent even though
    // its task's dedupe key was recorded together with the slot.
    const freshCandidates = candidates.filter(candidate => board.watchdog.nudgeDedupe === undefined
      || !Object.hasOwn(board.watchdog.nudgeDedupe, candidate.dedupeKey));
    if (freshCandidates.length === 0) return;
    const quietGraceMs = Math.max(...freshCandidates.map(({ todo }) => todo.wakePolicy.quietGraceMs));
    // 8) The strictest budget of the FRESH candidates (not already in nudgeDedupe) governs the shared
    //    board counter, and quietGraceMs is their maximum; already-reminded states do not vote.
    const maxNudges = Math.min(...freshCandidates.map(({ todo }) => todo.wakePolicy.maxNudges));
    if (maxNudges <= 0) return;
    // 6) ONE quiet anchor = max(board.updatedAt, watchdog.quietSince, watchdog.lastOwnerWakeAt): the
    //    board's own last change, the last REAL business activity (a Job completion/result change does
    //    NOT move board.updatedAt — that was the P0 bug) and the last owner wake (a terminal notice
    //    must buy its own full quiet window). The nudge is in none of them, so it never refreshes the
    //    clock it reads. `lastNudgeAt` stays a separate check; the replay above never waits for it.
    const quietAnchor = asyncTodoQuietAnchor(board);
    if (!Number.isFinite(quietAnchor) || nowMs - quietAnchor < quietGraceMs) return;
    if (board.watchdog.lastNudgeAt !== undefined) {
      const sinceNudge = nowMs - Date.parse(board.watchdog.lastNudgeAt);
      if (!Number.isFinite(sinceNudge) || sinceNudge < quietGraceMs) return;
    }
    if (board.watchdog.nudgesInEpoch >= maxNudges) return;
    const epoch = board.watchdog.epoch;
    const nudgeIndex = board.watchdog.nudgesInEpoch + 1;
    const signature = computeTodoCandidateSignature(board, lookup);
    const generatedAt = new Date(nowMs).toISOString();
    const messageId = asyncTodoNudgeMessageId(this.ledger.sourceId, originSessionId, epoch, signature, nudgeIndex);
    const text = this.asyncTodoNudgeText(board.boardRevision, buildTodoSnapshot(board, lookup));
    const textSha256 = createHash('sha256').update(text, 'utf8').digest('hex');
    // The slot claim is the ONLY place `nudgesInEpoch` may move; a stale epoch or an occupied slot with
    // different bytes means "do not send", never "send anyway" (A24: the breaker opens for the epoch).
    const claim = this.ledger.recordAsyncTodoNudge(originSessionId, {
      epoch, nudgeIndex, boardRevision: board.boardRevision, generatedAt, textSha256, signature, messageId,
      dedupeKeys: freshCandidates.map(candidate => candidate.dedupeKey),
    });
    if (claim.outcome !== 'recorded' && claim.outcome !== 'duplicate') return;
    this.enqueueAsyncTodoNudge(originSessionId, messageId, board.boardRevision, text);
  }

  /**
   * The persisted per-task nudge dedupe key of ONE candidate state (§4.4/P1). The tuple is exactly
   * `(todoId, jobId, resultRevision, resultDigest, readiness)`; missing values are rendered as an empty
   * string by {@link todoNudgeDedupeKey}. Result identity prefers the queue aggregate delivery, else
   * the current attempt's result (carried on TodoJobFacts by the ledger lookup).
   */
  private asyncTodoNudgeDedupeKeyFor(
    todo: TodoItem, readiness: 'dispatchable' | 'awaiting_acceptance',
    lookup: ReturnType<JobLedger['asyncTodoFactsLookup']>,
  ): string {
    const link = todo.jobs.find(candidate => candidate.active) ?? todo.jobs[todo.jobs.length - 1];
    const facts = link ? lookup(link.jobId) : undefined;
    return todoNudgeDedupeKey({
      todoId: todo.todoId,
      ...(link ? { jobId: link.jobId } : {}),
      ...(facts?.resultRevision !== undefined ? { resultRevision: facts.resultRevision } : {}),
      ...(facts?.resultDigest !== undefined ? { resultDigest: facts.resultDigest } : {}),
      readiness,
    });
  }

  /** The ONE nudge body. A replay calls it with the FROZEN revision/snapshot so the bytes are identical. */
  private asyncTodoNudgeText(boardRevision: number, snapshot: TodoSnapshot): string {
    return [
      `[Async Todo 轻推 · board r${boardRevision}]`,
      '当前无运行中/待人工任务，存在可推进待办（不会自动派单）。',
      '',
      ...formatTodoSnapshotBlock(snapshot),
    ].join('\n');
  }

  /** Enqueue one nudge; a reused id with different bytes opens the epoch breaker instead of retrying. */
  private enqueueAsyncTodoNudge(originSessionId: string, messageId: string, boardRevision: number, text: string): void {
    try {
      this.sessions.enqueue({
        originSessionId, messageId, mode: 'queue',
        notice: { form: 'notice', summary: `Async Todo 轻推 · board r${boardRevision}`.slice(0, 240) },
        text,
      });
    } catch (error) {
      if (/already used for different content/i.test(error instanceof Error ? error.message : String(error))) {
        this.ledger.openAsyncTodoWatchdogCircuit(originSessionId);
      }
    }
  }

  /**
   * Heal a nudge slot that was CLAIMED but never delivered (Round 2 CR S1).
   *
   * The slot is written before `enqueue()`, so a crash in between leaves a slot whose `messageId` is not
   * in the delivery store. The next pass rebuilds the EXACT bytes the slot froze (`boardRevision` +
   * `generatedAt`) and re-sends them under the same id, which is what keeps `maxNudges` a promise rather
   * than a lottery. Any drift inside the epoch (a different board revision, or a different body for the
   * same frozen inputs) fails closed: the breaker opens and no new wake is invented.
   */
  private replayPendingAsyncTodoNudge(originSessionId: string, board: AsyncTodoBoard,
    lookup: ReturnType<JobLedger['asyncTodoFactsLookup']>): boolean {
    const nudgeIndex = board.watchdog.nudgesInEpoch;
    if (nudgeIndex < 1) return false;
    const slotKey = `${board.watchdog.epoch}:${nudgeIndex}`;
    const slot = Object.hasOwn(board.watchdog.nudgeSlots, slotKey) ? board.watchdog.nudgeSlots[slotKey] : undefined;
    if (!slot?.messageId || this.sessions.hasDelivery(originSessionId, slot.messageId)) return false;
    if (slot.boardRevision !== board.boardRevision) {
      this.ledger.openAsyncTodoWatchdogCircuit(originSessionId);
      return true;
    }
    const text = this.asyncTodoNudgeText(slot.boardRevision, buildTodoSnapshot(board, lookup, { generatedAt: slot.generatedAt }));
    if (createHash('sha256').update(text, 'utf8').digest('hex') !== slot.textSha256) {
      this.ledger.openAsyncTodoWatchdogCircuit(originSessionId);
      return true;
    }
    this.enqueueAsyncTodoNudge(originSessionId, slot.messageId, slot.boardRevision, text);
    return true;
  }

  // -------------------------------------------------------------------------------------------------
  // Scheme A phase 2 — session heartbeat (gateway only; execution owns the durable contract).
  //
  // A separate, opt-in wake for boards that have NO actionable business todo. It reuses the SAME
  // gateway-observable facts as the todo watchdog (healthy binding, pushable FIFO head, no running job,
  // no in-flight/unresolved attempt, no pending human work) but NEVER touches the todo budget. Quiet,
  // budget, dedupe, CAS and the circuit are the ledger's single source of truth: `recordHeartbeatNudge`
  // returns seven outcomes. When the execution contract is absent the whole path is a no-op.
  // -------------------------------------------------------------------------------------------------

  /** The ONLY heartbeat body. A replayed `duplicate` claim rebuilds identical bytes. */
  private asyncTodoHeartbeatText(boardRevision: number): string {
    return [
      `[Async Todo 会话心跳 · board r${boardRevision}]`,
      '检查进度：该会话已绑定且队列空闲，当前没有运行中的任务，也没有可推进的待办。',
      '本条只是进度检查提示，不会自动派单，也不会新增待办；如无需处理可忽略。',
    ].join('\n');
  }

  /** Enqueue one heartbeat; a reused id with different bytes opens the ledger's heartbeat circuit. */
  private enqueueAsyncTodoHeartbeat(originSessionId: string, messageId: string, boardRevision: number,
    text: string, port: HeartbeatLedgerPort): void {
    try {
      this.sessions.enqueue({
        originSessionId, messageId, mode: 'queue',
        notice: { form: 'notice', summary: `Async Todo 会话心跳 · board r${boardRevision} · 检查进度`.slice(0, 240) },
        text,
      });
    } catch (error) {
      if (/already used for different content/i.test(error instanceof Error ? error.message : String(error))) {
        port.openHeartbeatCircuit(originSessionId);
      }
    }
  }

  /**
   * One origin's heartbeat decision. Gateway preconditions come first, then the authoritative ledger
   * claim. `recorded` spends a fresh slot; `duplicate` means the slot was already claimed (e.g. a crash
   * before enqueue) and is re-sent under the SAME deterministic messageId, which `SessionDelivery`
   * makes idempotent. Every other outcome is a hard stop for this pass.
   */
  private maybeHeartbeatAsyncTodoBoard(originSessionId: string): void {
    const port = resolveHeartbeatPort(this.ledger);
    if (!port) return;
    const view = port.getHeartbeatState(originSessionId);
    if (!view.config.enabled) return; // opt-in, default off
    if (!this.sessions.healthy || !this.sessions.hasBinding(originSessionId)) return;
    const board = this.ledger.getAsyncTodoBoard(originSessionId);
    if (!board) return;
    // Suppression: a human wait of ANY todo in this origin silences the heartbeat outright, and an
    // actionable business todo belongs to the todo watchdog — the two must never double-send.
    // S2 (confirmed MVP semantics): the session heartbeat's ENABLE SWITCH is `heartbeat.enabled`; the
    // ordinary wake suppression still applies. A todo's `nudgeWhenIdle:false` is a todo-watchdog knob and
    // NEVER suppresses the session heartbeat — a todo that opted out of nudges is simply not part of the
    // todo watchdog's candidate set, so the heartbeat still fires. The board-level suppression below only
    // mirrors the todo watchdog's own candidates to avoid a double wake.
    const items = Object.values(board.items);
    if (items.length > 0) {
      const lookup = this.ledger.asyncTodoFactsLookup(originSessionId);
      const lifecycles = items.map(todo => todoLiveLifecycle(todo, board, lookup));
      if (lifecycles.some(lifecycle => lifecycle === 'blocked_human')) return;
      const actionable = items.some(todo => {
        if (todoLiveLifecycle(todo, board, lookup) !== 'active') return false;
        const readiness = todoSnapshotReadiness(todo, board, lookup);
        return (readiness === 'dispatchable' || readiness === 'awaiting_acceptance')
          && todo.wakePolicy.nudgeWhenIdle !== false;
      });
      if (actionable) return;
    }
    const nowMs = this.now();
    // The same live-job facts the todo watchdog reads: nothing running, no attempt in flight, no
    // awaiting-approval/blocked step, no pending process request.
    let jobs: LedgerJob[];
    try { jobs = Object.values(this.ledger.readonlyState().jobs).filter(job => job.originSessionId === originSessionId); } catch { return; }
    const runningStatuses = new Set(['submitted', 'working', 'input_required', 'auth_required']);
    if (jobs.some(job => runningStatuses.has(job.executionStatus))) return;
    if (jobs.some(job => job.inFlightAttemptIds.length > 0 || job.unresolvedAttemptIds.length > 0)) return;
    if (jobs.some(job => (job.steps ?? []).some(step => step.status === 'awaiting_approval' || step.status === 'blocked'))) return;
    const jobIds = new Set(jobs.map(job => job.jobId));
    const pendingRequest = (this.state.processRequests ?? []).some(request => {
      if (!jobIds.has(request.jobId)) return false;
      try { return projectProcessRequest(request, nowMs).status === 'pending'; } catch { return false; }
    });
    if (pendingRequest) return;
    // The real FIFO head must be pushable.
    if (this.sessions.ownerQueueHeadState(originSessionId, nowMs).blocked) return;
    // Quiet, budget, dedupe, circuit and window CAS are ALL decided by the ledger, not re-implemented here.
    const now = new Date(nowMs).toISOString();
    const windowStart = view.state?.windowStart;
    const dedupeKey = heartbeatWindowDedupeKey(windowStart ?? now);
    const claim = port.recordHeartbeatNudge(originSessionId, {
      now, dedupeKey,
      ...(windowStart !== undefined ? { expectedWindowStart: windowStart } : {}),
    });
    const acceptable: ReadonlySet<HeartbeatNudgeOutcome> = new Set(['recorded', 'duplicate']);
    if (!acceptable.has(claim.outcome)) return;
    const messageId = heartbeatMessageId(this.ledger.sourceId, originSessionId, dedupeKey);
    if (this.sessions.hasDelivery(originSessionId, messageId)) return;
    const text = this.asyncTodoHeartbeatText(board.boardRevision);
    this.enqueueAsyncTodoHeartbeat(originSessionId, messageId, board.boardRevision, text, port);
  }

  /**
   * Project roots that may hold `.1agents/workflows`. The caller's own working directory wins (a task in
   * an isolated worktree reads that worktree's workflow), then the configured project root, and the
   * remaining roots are discovered by walking up from the state directory and the process cwd.
   */
  private workflowRoots(extra: (string | undefined)[] = [], options: { isolated?: boolean } = {}): string[] {
    const explicit = extra.filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
    // An isolated read with nothing to isolate is a scope that matches nothing, never "the whole machine".
    // The schemas already refuse an empty `projectRoot`; this is the second gate for every other caller.
    if (options.isolated && explicit.length === 0) return [];
    // An explicit projectRoot is a scope, not a hint: the caller asked for THAT project's workflows only,
    // so the gateway's own discovery (other repos, the process cwd) must not leak into the answer.
    if (options.isolated && explicit.length > 0) {
      // Canonical paths keep the reported `roots` identical to the ones `readWorkflow` resolves against.
      return [...new Set(explicit.map(value => { try { return realpathSync(value); } catch { return value; } }))];
    }
    const seeds = [...explicit, this.config.workbench?.projectRoot, this.config.stateDirectory, process.cwd()]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
    const direct = [...explicit, ...(this.config.workbench?.projectRoot ? [this.config.workbench.projectRoot] : [])];
    // A project may hold `.1agents/workflows` without `.1agents/roles`, so both discovery rules run.
    const discovered = [...discoverProjectRoots(seeds), ...discoverWorkflowRoots(seeds)];
    return [...new Set([...direct, ...discovered])];
  }
  /** Jobs seeded from a workflow (all of them when no id is named), newest first. */
  private workflowJobs(workflowId?: string) {
    const jobs = Object.values(this.ledger.readonlyState().jobs)
      .filter(job => job.workflowRef && (workflowId === undefined || job.workflowRef.workflowId === workflowId));
    return jobs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  private static workflowJobView(job: LedgerJob) {
    return { jobId: job.jobId, title: job.title ?? null, executionStatus: job.executionStatus, updatedAt: job.updatedAt,
      workflowRef: job.workflowRef ?? null, currentStepId: job.currentStepId ?? null };
  }
  /** All discovered first-class workflows with their summary, lifecycle and job count. Read-only. */
  async workbenchWorkflowList(seeds: (string | undefined)[] = [], options: { isolated?: boolean } = {}) {
    const roots = this.workflowRoots(seeds, options);
    const { workflows, errors } = await listWorkflows(roots, this.workflowVersions);
    return {
      roots,
      workflows: workflows.map(record => ({ ...record, jobCount: this.workflowJobs(record.workflowId).length })),
      errors,
    };
  }
  /** One first-class workflow: full definition, lifecycle history and its most recent jobs. Read-only. */
  async workbenchWorkflow(workflowId: string, seeds: (string | undefined)[] = [], options: { isolated?: boolean } = {}) {
    const roots = this.workflowRoots(seeds, options);
    const record = await readWorkflow(roots, workflowId, this.workflowVersions);
    const jobs = this.workflowJobs(workflowId);
    return { workflow: { ...record, jobCount: jobs.length }, relatedJobs: jobs.slice(0, 20).map(job => RemoteAgentGateway.workflowJobView(job)) };
  }
  /**
   * A person publishes the current file bytes as `formal`. The store refuses every non-person actor,
   * and the gateway only calls it from the page/relay channels — never from `/invoke`.
   */
  async promoteWorkbenchWorkflow(workflowId: string, input: unknown, via: 'page' | 'relay') {
    const parsed = workflowPromoteSchema.parse(input);
    const roots = this.workflowRoots();
    const source = await readWorkflowSource(roots, workflowId, this.workflowVersions);
    await this.workflowVersions.promoteFormal(source, {
      decidedBy: { kind: 'person', id: this.config.workbench!.reviewerId, via },
      ...(parsed.evidence ? { evidence: parsed.evidence } : {}),
      ...(parsed.reproduceEvidence ? { reproduceEvidence: parsed.reproduceEvidence } : {}),
    });
    return this.workbenchWorkflow(workflowId);
  }
  /** A person rolls the formal pointer back to an already-stored snapshot; disk bytes stay untouched. */
  async rollbackWorkbenchWorkflow(workflowId: string, input: unknown, via: 'page' | 'relay') {
    const parsed = workflowRollbackSchema.parse(input);
    await this.workflowVersions.rollbackFormal(workflowId, {
      targetDigest: parsed.targetDigest,
      decidedBy: { kind: 'person', id: this.config.workbench!.reviewerId, via },
      reason: parsed.reason,
    });
    return this.workbenchWorkflow(workflowId);
  }
  /** Checklist, default workflow hint, gate and calibration for one role directory. The role id cannot leave `.1agents/roles`. */
  workbenchRoleRsi(roleId: string) {
    const root = this.config.workbench?.projectRoot;
    const roots = root ? [root] : discoverProjectRoots([this.config.stateDirectory, process.cwd()]);
    return readRoleRsi(roots, roleId);
  }
  /**
   * An accepted proposal is scheduled work, not a constraint: it lands in `docs/solutions/backlog.jsonl`
   * for the companion evolver. The root is only the configured project — guessing the process cwd would
   * write into whatever directory the gateway happened to start in. `sourceRef` keeps a replayed decision
   * from adding a second row. Because the ticket ledger has already recorded the settlement before this
   * runs, a non-directory `roleId` is omitted and a corrupt backlog file warns instead of breaking the RPC.
   */
  private async scheduleAcceptedProposal(ticket: Ticket, jobId: string, proposalId: string): Promise<void> {
    const repoRoot = this.config.workbench?.projectRoot;
    if (!repoRoot) return;
    const trimmedId = proposalId.trim();
    const proposal = ticket.proposals.find(item => item.id === trimmedId);
    if (!proposal || proposal.state !== 'accepted') return;
    const safeRoleId = isSafeBacklogRoleId(ticket.roleId) ? ticket.roleId.trim() : undefined;
    try {
      await enqueueAcceptedProposal({ repoRoot, jobId, ...(safeRoleId ? { roleId: safeRoleId } : {}), proposal });
    } catch (error) {
      // Ledger settlement is already durable; do not fail the RPC because of a broken docs/solutions/backlog.jsonl.
      console.warn(`Backlog enqueue skipped for job=${jobId} proposal=${trimmedId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  /**
   * Settle one ticket proposal as the person on the page. The body cannot name `by`: the route writes it,
   * so an agent holding the bearer token cannot claim a person decided.
   */
  async decideWorkbenchProposal(jobId: string, proposalId: string, input: unknown, via: 'page' | 'relay') {
    return this.workbench(async () => {
      const scope = this.workbenchTask(jobId);
      const parsed = z.object({ state: z.enum(['accepted', 'rejected', 'done']), note: z.string().trim().max(2000).optional(),
        expectedAttemptId: string.optional(), expectedRound: z.number().int().min(1).optional() }).strict().parse(input);
      // A card opened in an earlier execution round or QA-sheet round must not approve the new one by accident.
      if (parsed.expectedAttemptId !== undefined && parsed.expectedAttemptId !== scope.currentAttemptId) {
        throw new TicketError('当前任务已进入新执行轮次，请刷新后再审批提议。');
      }
      if (parsed.expectedRound !== undefined && scope.ticket?.round !== parsed.expectedRound) {
        throw new TicketError('当前质检单已进入新轮次，请刷新后再审批提议。');
      }
      const ticket = invokeTicket(this.ledger, 'ticket_proposal', { originSessionId: scope.originSessionId, jobId, proposalId,
        state: parsed.state, ...(parsed.note ? { note: parsed.note } : {}), by: { kind: 'person' as const, via } });
      await this.scheduleAcceptedProposal(ticket, jobId, proposalId);
      // A person's proposal decision is a durable approval: land it before the response is returned.
      this.flush();
      return { ticket, task: this.workbenchTask(jobId) };
    });
  }
  /** Host-owned checklist roots; the task's caller-supplied cwd is deliberately absent. */
  private trustedChecklistRoots(jobId: string): string[] {
    const job = this.ledger.readonlyState().jobs[jobId];
    const target = job ? this.targets.getTarget(job.targetId) : undefined;
    return [...new Set([target?.binding?.cwd, this.config.workbench?.projectRoot]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0))];
  }
  /**
   * The gateway's real step adapter. Companion-session turns dispatch over the same A2A transport the job
   * itself uses; deterministic script gates run against the local filesystem. `flush` lands every durable
   * step decision (approve / recover / rollback) before control returns.
   */
  private stepAdapter(): StepDriverAdapter {
    return {
      runRoleTurn: (input) => this.dispatchStepCompanionTurn(input),
      runScriptGate: (input) => runDefaultScriptGate({ ...input,
        runner: this.config.stepScriptRunner ?? createChecklistScriptRunner({ trustedRoots: (gateInput) => this.trustedChecklistRoots(gateInput.jobId) }) }),
      // The frozen package gate is measured HERE, by the gateway, from the pre-dispatch freeze only.
      runAtomicTaskGate: async input => runAtomicTaskScriptGate({
        frozenSpec: input.frozenSpec, cwd: input.cwd ?? '', executionStatus: 'completed',
      }),
      hasActiveChildJobs: (origin, jobId) => this.ledger.hasActiveChildJobs(origin, jobId),
      resolveRoleCompletionDefaults: (roleId, cwd) => this.readRoleCompletionDefaults(roleId, cwd),
      flush: () => { this.flush(); },
    };
  }
  /** Is this ledger job an Async Todo job? Read-only lookup; an unknown job answers `false`. */
  private isAsyncTodoJobId(originSessionId: string, jobId: string): boolean {
    try { return isAsyncTodoJob(this.ledger.get(originSessionId, jobId)); } catch { return false; }
  }
  /** Is this ledger job a VERTICAL queue job (`asyncTodoQueueId`)? An unknown job answers `false`. */
  private isAsyncTodoQueueJobId(originSessionId: string, jobId: string): boolean {
    try { return Boolean(this.ledger.get(originSessionId, jobId).asyncTodoQueueId); } catch { return false; }
  }
  /** Convert a validated RPC actor into a step decider (kind stays coach/application on /invoke). */
  private stepDecider(actor: z.output<typeof actorSchema>): StepDecider {
    return { kind: actor.kind, ...(actor.id ? { id: actor.id } : {}), ...(actor.agent ? { agent: actor.agent } : {}),
      ...(actor.sessionId ? { sessionId: actor.sessionId } : {}), ...(actor.via ? { via: actor.via } : {}) };
  }
  /**
   * Dispatch one companion-session turn (executor continuation for the next step, or a lazy checker /
   * evaluator session) as a new attempt under the SAME job. A brand-new session is opened when the slot has
   * no context yet; otherwise the recorded contextId resumes the same session.
   *
   * The turn is ASYNC: `returnImmediately` hands back the remote Task immediately, we persist it as a tracked
   * wrapper job (SQLite/JSON `a2a_jobs`), and return `pending` so `reconcile()` observes the terminal state
   * with backoff until it can resume the funnel. A real dev/vision turn takes 30s–20min and may sit in
   * `INPUT_REQUIRED` for a process approval, so a bounded synchronous wait can never be correct.
   */
  private async dispatchStepCompanionTurn(input: StepRoleTurnInput): Promise<StepRoleTurnResult> {
    const taskStateOf = (task: Task): string => wire(task).status?.state ?? 'TASK_STATE_UNSPECIFIED';
    const job = this.ledger.get(input.originSessionId, input.jobId);
    const currentAttempt = job.attempts.find(item => item.attemptId === job.currentAttemptId);
    // P1 (hidden Step 3+ model-route loss): the base input must come from the job's INITIAL `submit` attempt,
    // never `currentAttemptId`. By step 3 the current attempt is a `step_turn` (executor/checker) whose input
    // no longer carries the original provider/model/cwd/agentPreset, so reading it silently drops the route.
    const baseAttempt = job.attempts.find(item => item.operation === 'submit') ?? job.attempts[0];
    const baseInput = (baseAttempt?.input && typeof baseAttempt.input === 'object' ? baseAttempt.input : {}) as Record<string, unknown>;
    const step = job.steps?.find(item => item.stepId === input.stepId);
    // Route each companion slot from its own declaration first, then fall back to the job's base input.
    // The slot name ('checker' / 'evaluator') is NOT a host role id; only an explicitly configured
    // non-empty `roleId` may travel to the remote host, or it rejects the turn as `Unknown host role`.
    const slotConfig = job.stepWorkflow?.sessions?.[input.role];
    const slotProvider = typeof slotConfig?.provider === 'string' && slotConfig.provider.trim() ? slotConfig.provider : undefined;
    const slotModel = typeof slotConfig?.model === 'string' && slotConfig.model.trim() ? slotConfig.model : undefined;
    // S4 fail-closed BEFORE `ledger.prepare` (zero orphan attempt): a slot may declare provider+model together
    // or neither. A half-declared slot must never be spliced onto another source's other half.
    if ((slotProvider === undefined) !== (slotModel === undefined)) {
      return { status: 'failed', error: `companion slot '${input.role}' must declare provider and model together (got ${slotProvider === undefined ? 'model only' : 'provider only'})` };
    }
    const slotRoleId = typeof slotConfig?.roleId === 'string' && slotConfig.roleId.trim() ? slotConfig.roleId : undefined;
    const rawRoutingProfile = slotConfig?.routingProfile;
    if (rawRoutingProfile !== undefined && rawRoutingProfile !== 'worker' && rawRoutingProfile !== 'reviewer') {
      return { status: 'failed', error: `companion slot '${input.role}' has invalid routingProfile` };
    }
    const slotRoutingProfile = rawRoutingProfile as 'worker' | 'reviewer' | undefined;
    if (slotRoutingProfile && (slotProvider !== undefined || slotModel !== undefined)) {
      return { status: 'failed', error: `companion slot '${input.role}' routingProfile conflicts with provider/model` };
    }
    const pairedRoute = (provider: unknown, model: unknown): { provider: string; model: string } | undefined =>
      typeof provider === 'string' && provider.trim() && typeof model === 'string' && model.trim() ? { provider, model } : undefined;
    const slotRoute = slotProvider && slotModel ? { provider: slotProvider, model: slotModel } : undefined;
    // When the slot declares no route, merge the initial `submit` input with the target's fixed binding on a
    // PER-FIELD basis, exactly like a normal submit (gateway.ts ~1318): a pinned `provider` from the submit
    // input must survive even when only the `model` comes from the binding. (S4 still guards the slot itself.)
    const baseProvider = typeof baseInput.provider === 'string' && baseInput.provider.trim() ? baseInput.provider : undefined;
    const baseModel = typeof baseInput.model === 'string' && baseInput.model.trim() ? baseInput.model : undefined;
    let resolved;
    try {
      resolved = this.targets.resolve(job.targetId, {
        ...(baseInput.cwd !== undefined ? { cwd: baseInput.cwd } : {}),
        ...(baseInput.agentPreset !== undefined ? { agentPreset: baseInput.agentPreset } : {}),
        // A slot pair wins; otherwise pass the base-input halves individually (targets.resolve applies defaults).
        ...(slotRoute
          ? { provider: slotRoute.provider, model: slotRoute.model }
          : { ...(baseProvider ? { provider: baseProvider } : {}), ...(baseModel ? { model: baseModel } : {}) }),
        prompt: input.prompt,
      });
    } catch (error) {
      return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
    // A profile slot is resolved from the frozen role package, never from an arbitrary caller path.
    let slotRouting: RoutingSlotV2 | undefined;
    let peerActualEndpoint: RoutingEndpoint | undefined;
    if (slotRoutingProfile) {
      if (!slotRoleId || !resolved.cwd) return { status: 'failed', error: 'routingProfile requires a slot roleId and cwd' };
      try { assertSafeRoleId(slotRoleId); }
      catch (error) { return { status: 'failed', error: error instanceof Error ? error.message : String(error) }; }
      if (isAcpAgentPreset(resolved.agentPreset)) return { status: 'failed', error: 'routingProfile applies only to standard presets' };
      try {
        // routing.json authorizes a model route and its family, so it is host policy rather than task
        // data. Never resolve it from resolved.cwd: a caller-owned worktree could forge the family and
        // bypass the reviewer/executor cross-model invariant.
        let rolesRoot: string | undefined;
        for (const trustedRoot of [resolved.target.binding.cwd, this.config.workbench?.projectRoot]) {
          if (typeof trustedRoot !== 'string' || !trustedRoot.trim()) continue;
          try { rolesRoot = await realpath(path.join(trustedRoot, '.1agents', 'roles')); break; }
          catch { /* Try the next host-owned root; caller cwd is deliberately not a candidate. */ }
        }
        if (!rolesRoot) throw new Error('routingProfile requires a host-trusted .1agents/roles directory');
        const routingPath = path.join(rolesRoot, slotRoleId, 'routing.json');
        const info = await lstat(routingPath);
        if (!info.isFile() || info.isSymbolicLink()) throw new Error('routing.json must be a regular non-symlink file');
        const realRoutingPath = await realpath(routingPath);
        const rel = path.relative(path.join(rolesRoot, slotRoleId), realRoutingPath);
        if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error('routing.json escapes its role directory');
        slotRouting = normalizeRoleRouting(JSON.parse(await readFile(realRoutingPath, 'utf8')))[slotRoutingProfile];
      } catch (error) { return { status: 'failed', error: error instanceof Error ? error.message : String(error) }; }
      const candidates = [slotRouting.primary, ...slotRouting.fallbacks];
      if (slotRoutingProfile === 'reviewer' || candidates.some(candidate => candidate.readOnly === true)) {
        const workerAttempt = [...job.attempts].reverse().find(attempt => attempt.operation === 'submit' || attempt.sessionRole === 'executor');
        const actual = workerAttempt?.routing?.selected;
        const workerInput = workerAttempt?.input as Record<string, unknown> | undefined;
        if (actual) {
          try {
            peerActualEndpoint = { provider: actual.provider, model: actual.model, deliveryMode: deliveryModeSchema.parse(actual.deliveryMode ?? 'workspace_git'),
              ...(actual.readOnly !== undefined ? { readOnly: actual.readOnly } : {}), ...(actual.family ? { family: actual.family } : {}) };
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            return { status: 'failed', error: `Executor attempt has an invalid recorded deliveryMode: ${detail}` };
          }
        } else if (workerInput && typeof workerInput.provider === 'string' && typeof workerInput.model === 'string') {
          try {
            peerActualEndpoint = { provider: workerInput.provider, model: workerInput.model, deliveryMode: deliveryModeSchema.parse(workerInput.deliveryMode ?? 'workspace_git') };
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            return { status: 'failed', error: `Executor attempt has an invalid recorded deliveryMode: ${detail}` };
          }
        }
        if (!peerActualEndpoint) return { status: 'failed', error: 'routingProfile reviewer requires a recorded actual executor route' };
        try { selectDispatchCandidate({ slot: slotRouting, attemptedKeys: new Set(), peerActualEndpoint }); }
        catch (error) { return { status: 'failed', error: error instanceof Error ? error.message : String(error) }; }
      }
    }
    // Resolve the first profile candidate before prepare so the attempt's declared route matches the route
    // actually sent. Fallback hops are additionally frozen in routing.selected after a Task is accepted.
    let initialProfileRoute: RoutingEndpoint | undefined;
    if (slotRouting) {
      try { initialProfileRoute = selectDispatchCandidate({ slot: slotRouting, attemptedKeys: new Set(),
        ...(peerActualEndpoint ? { peerActualEndpoint } : {}) }).endpoint; }
      catch (error) { return { status: 'failed', error: error instanceof Error ? error.message : String(error) }; }
    }
    // Final bound pair: the slot pair, else the selected profile candidate, else field-by-field base/binding.
    // With no routingProfile this is exactly the legacy slotRoute ?? baseRoute behavior.
    const route = slotRoute ?? (initialProfileRoute
      ? pairedRoute(initialProfileRoute.provider, initialProfileRoute.model)
      : pairedRoute(baseProvider ?? resolved.target.binding.provider, baseModel ?? resolved.target.binding.model));
    const readOnly = slotRoutingProfile === 'reviewer' || Boolean(slotRouting && ([slotRouting.primary, ...slotRouting.fallbacks].some(candidate => candidate.readOnly === true)
      || (input.role === 'checker' && (slotConfig?.blind ?? true))));
    const baseA2aJob = baseAttempt ? this.state.jobs.find(item => item.attemptId === baseAttempt.attemptId) : undefined;
    const baseDeclaredResult = baseInput.resultContract && typeof baseInput.resultContract === 'object'
      ? baseInput.resultContract as A2AResultContract : undefined;
    const rawExecutorMode = input.role === 'executor' && !readOnly
      ? (baseInput.deliveryMode ?? baseDeclaredResult?.deliveryMode ?? baseAttempt?.routing?.selected?.deliveryMode ?? baseA2aJob?.deliveryMode)
      : undefined;
    const executorDeliveryMode = rawExecutorMode !== undefined ? deliveryModeSchema.safeParse(rawExecutorMode).data : undefined;
    const stepReadOnly = readOnly || (input.role === 'checker' && (slotConfig?.blind ?? true));
    const baseDispatchPrompt = readOnly ? input.prompt + '\n\n[Routing constraint: this turn must run read-only; do not modify repository files, commit, or push.]' : input.prompt;
    let prepared;
    try {
      prepared = this.ledger.prepare({
        originSessionId: input.originSessionId, jobId: input.jobId, targetSnapshot: this.targetSnapshot(resolved), operation: 'step_turn',
        input: { ...(resolved.cwd ? { cwd: resolved.cwd } : {}), ...(resolved.agentPreset ? { agentPreset: resolved.agentPreset } : {}),
          ...(route ? { provider: route.provider, model: route.model } : {}),
          ...(executorDeliveryMode ? { deliveryMode: executorDeliveryMode } : {}),
          ...(stepReadOnly ? { sandboxMode: 'read-only' as const } : {}),
          prompt: baseDispatchPrompt },
        stepId: input.stepId, sessionRole: input.role, stepAttemptIndex: step?.attemptCount ?? 1,
      });
    } catch (error) {
      return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
    const wantsStepJobDirectory = Boolean(
      resolved.cwd && (executorDeliveryMode === 'artifacts' || executorDeliveryMode === 'workspace_files'),
    );
    const stepJobDirectory = wantsStepJobDirectory && resolved.cwd
      ? resolveDefaultJobDirectory(resolved.cwd, job.jobId) : undefined;
    const stepManifestPath = stepJobDirectory
      ? path.posix.join(stepJobDirectory, `manifest-${prepared.attempt.attemptId}.json`) : undefined;
    const stepResultContract: A2AResultContract | undefined = executorDeliveryMode
      ? {
        ...(baseDeclaredResult ? { ...baseDeclaredResult } : { jobId: job.jobId }),
        jobId: job.jobId,
        deliveryMode: executorDeliveryMode,
        ...(stepManifestPath ? { artifactManifestPath: stepManifestPath } : {}),
      }
      : undefined;
    const dispatchPrompt = executorDeliveryMode
      ? baseDispatchPrompt + deliveryInstructions(executorDeliveryMode, stepJobDirectory, stepManifestPath)
      : baseDispatchPrompt;
    // Which context (if any) resumes the same companion session. A reset asks for a genuinely NEW session,
    // so it must never fall back to the dead attempt's contextId.
    const contextId = input.resetSession ? undefined : (input.role === 'executor'
      ? (job.sessions?.executor?.backendRunRef?.contextId as string | undefined) ?? (currentAttempt?.backendRunRef?.contextId as string | undefined)
      : (job.sessions?.[input.role]?.backendRunRef?.contextId as string | undefined));
    let routingRecord: AttemptRoutingRecord | undefined = route
      ? { selected: { provider: route.provider, model: route.model, ...(executorDeliveryMode ? { deliveryMode: executorDeliveryMode } : {}) }, fallbacks: [], elapsedMs: 0 }
      : undefined;
    try {
      const client = await this.client(resolved.remote, resolved.endpoint);
      this.ledger.markDispatching(prepared.attempt.attemptId);
      this.flush();
      const dispatchStartedAt = this.now();
      const attemptedKeys = new Set<string>();
      const fallbackEvents: NonNullable<AttemptRoutingRecord['fallbacks']> = [];
      let task: Task | undefined;
      let selectedRoute: RoutingEndpoint | undefined;
      let lastError: unknown;
      for (;;) {
        const routingSlot = slotRouting;
        let candidateProvider = route?.provider, candidateModel = route?.model;
        if (routingSlot) {
          let picked: ReturnType<typeof selectDispatchCandidate>;
          try { picked = selectDispatchCandidate({ slot: routingSlot, attemptedKeys, ...(peerActualEndpoint ? { peerActualEndpoint } : {}) }); }
          catch (error) { lastError = error; break; }
          const candidate = picked.endpoint;
          candidateProvider = candidate.provider; candidateModel = candidate.model;
          attemptedKeys.add(endpointKey(candidate));
          selectedRoute = candidate;
        }
        try {
          const candidateTask = await client.sendMessage(SendMessageRequest.fromJSON({
            message: { messageId: randomUUID(), role: 'ROLE_USER', ...(contextId ? { contextId } : {}), parts: [{ text: dispatchPrompt }] },
            metadata: { '1agents': { ...(contextId ? {} : { cwd: resolved.cwd, ...(resolved.agentPreset ? { agentPreset: resolved.agentPreset } : {}),
              ...(resolved.target.binding.agentFile ? { agentFile: resolved.target.binding.agentFile } : {}) }),
              ...(slotRoleId ? { roleId: slotRoleId } : {}),
              ...(stepJobDirectory ? { preflight: { jobDirectory: stepJobDirectory } } : {}),
              ...(stepResultContract ? { resultContract: stepResultContract } : {}),
              ...(candidateProvider && candidateModel ? { provider: candidateProvider, model: candidateModel } : {}),
              // Preserve the legacy blind-checker sandbox even when no routingProfile is declared.
              ...(stepReadOnly ? { sandboxMode: 'read-only' as const } : {}),
              execution: {
                jobId: job.jobId,
                attemptId: prepared.attempt.attemptId,
                originSessionId: job.originSessionId,
                traceId: job.traceId ?? job.jobId,
              } } },
            configuration: { returnImmediately: true },
          }), this.auth(resolved.remote));
          if (!('id' in candidateTask)) throw new Error('Remote did not return an A2A Task');
          const dispatchFailure = failureOf(candidateTask);
          const trigger = routingSlot && dispatchFailure ? classifyFallbackTrigger(dispatchFailure, routingSlot.fallbackOn) : undefined;
          if (!trigger) { task = candidateTask; break; }
          lastError = new Error(`Dispatch failed on ${candidateProvider}/${candidateModel} (${trigger}): ${dispatchFailure?.message ?? 'rejected'}`);
          const elapsedMs = this.now() - dispatchStartedAt;
          if (!routingSlot || elapsedMs > routingSlot.maxFallbackDurationMs) throw lastError;
          try {
            const next = selectDispatchCandidate({ slot: routingSlot, attemptedKeys, ...(peerActualEndpoint ? { peerActualEndpoint } : {}) });
            fallbackEvents.push({ from: `${candidateProvider}/${candidateModel}`, to: `${next.endpoint.provider}/${next.endpoint.model}`, trigger, elapsedMs });
          } catch (error) { lastError = error; break; }
        } catch (error) {
          const trigger = routingSlot ? classifyFallbackTrigger(error, routingSlot.fallbackOn) : undefined;
          if (!trigger || !routingSlot) throw error;
          lastError = error;
          const elapsedMs = this.now() - dispatchStartedAt;
          if (elapsedMs > routingSlot.maxFallbackDurationMs) throw error;
          try {
            const next = selectDispatchCandidate({ slot: routingSlot, attemptedKeys, ...(peerActualEndpoint ? { peerActualEndpoint } : {}) });
            fallbackEvents.push({ from: `${candidateProvider}/${candidateModel}`, to: `${next.endpoint.provider}/${next.endpoint.model}`, trigger, elapsedMs });
          } catch (nextError) { lastError = nextError; break; }
        }
      }
      if (!task) throw lastError ?? new Error('Routing fallback failed without accepted task');
      if (slotRouting && selectedRoute) routingRecord = { selected: { ...selectedRoute, deliveryMode: selectedRoute.deliveryMode }, fallbacks: fallbackEvents, elapsedMs: this.now() - dispatchStartedAt };
      if (!('id' in task)) throw new Error('Remote did not return an A2A Task');
      const meta = (task.metadata?.['1agents'] ?? {}) as { sessionId?: string };
      const backendRunRef = { provider: 'a2a', remote: resolved.remote, taskId: task.id,
        ...((task as { contextId?: string }).contextId ? { contextId: (task as { contextId?: string }).contextId } : {}),
        ...(meta.sessionId ? { sessionId: meta.sessionId } : {}) };
      // Persist the companion Task as a tracked wrapper job (SQLite/JSON `a2a_jobs`), then hand liveness to
      // `reconcile()` — no synchronous poll. `stepJobIncomplete` is true for this wrapper (it carries a
      // `ledgerJobId` with a step list), so accepting it never emits a duplicate per-step notice.
      this.accept(task, { remote: resolved.remote, remoteEndpoint: resolved.endpoint, originSessionId: input.originSessionId,
        cwd: resolved.cwd!, agentPreset: resolved.agentPreset, title: job.title, ledgerJobId: job.jobId,
        attemptId: prepared.attempt.attemptId,
        ...(executorDeliveryMode ? { deliveryMode: executorDeliveryMode } : {}),
        ...(routingRecord ? { routing: routingRecord } : {}) });
      const initialState = taskStateOf(task);
      if (failedStates.has(initialState)) {
        const resultMeta = (task.metadata?.['1agents'] as { result?: A2AResultMetadata } | undefined)?.result;
        const failureReason = sanitizeFailureReason(resultMeta?.failureReason);
        const emptyTurn = failureReason === 'empty-turn' || failureReason === 'missing-final-answer';
        const truncated = failureReason === 'max-tokens';
        return { status: 'failed', error: resultText(task) || `remote ${input.role} turn ${initialState}`,
          ...(meta.sessionId ? { sessionId: meta.sessionId } : {}), backendRunRef,
          ...(emptyTurn ? { emptyTurn: true } : {}), ...(truncated ? { truncated: true } : {}) };
      }
      if (terminal.has(initialState)) {
        const observed = this.resultObservation(task);
        if (observed.executionStatus === 'failed') {
          return {
            status: 'failed',
            error: observed.error?.message || resultText(task) || `remote ${input.role} turn failed`,
            ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
            backendRunRef,
          };
        }
        // Keep 100% compatibility with an immediate-completion mock: consume the finished task in place.
        const artifacts = this.stepTurnArtifacts(task);
        const resultMeta = (task.metadata?.['1agents'] as { result?: A2AResultMetadata } | undefined)?.result;
        return {
          status: 'completed',
          ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
          backendRunRef,
          outputText: resultText(task),
          ...(artifacts.length ? { artifacts } : {}),
          ...(resultMeta?.backgroundTasksPending ? { backgroundTasksPending: true } : {}),
        };
      }
      // SUBMITTED / WORKING / INPUT_REQUIRED: return immediately. `reconcile()` observes with backoff, survives
      // a gateway restart and mid-turn process approvals, then resumes the funnel once the turn is terminal.
      return { status: 'pending', ...(meta.sessionId ? { sessionId: meta.sessionId } : {}), backendRunRef };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try { this.ledger.knownNotSubmitted(prepared.attempt.attemptId, { executionStatus: 'failed', diagnostic: message.slice(0, 500) }); } catch { /* already accepted or unknown */ }
      if (/session|context|not found|lost|closed|expired/i.test(message)) return { status: 'session_lost', error: message };
      return { status: 'failed', error: message };
    } finally {
      if (prepared.supersededAttemptIds?.length) {
        const nowIso = new Date(this.now()).toISOString();
        let wrappersChanged = false;
        for (const supersededId of prepared.supersededAttemptIds) {
          if (this.settleSupersededWrapperJob(supersededId, nowIso)) wrappersChanged = true;
        }
        if (wrappersChanged) this.save();
      }
    }
  }
  /**
   * Map a finished companion turn's safe receipts into {@link FrozenStepArtifact}-shaped records: the host's
   * verified `resultArtifacts` (path/sha256/size/mediaType) plus any safe http(s) `artifactLinks`. A link
   * without a verified sha256 receives a deterministic URL digest so the page can still preview it by URL.
   * S5: every URL is normalised by {@link normalizeSafeHttpUrl} and the stored `url` is the normalised `href`.
   */
  private stepTurnArtifacts(task: Task): NonNullable<StepRoleTurnResult['artifacts']> {
    const observation = this.resultObservation(task);
    const artifacts: NonNullable<StepRoleTurnResult['artifacts']> = [];
    const seen = new Set<string>();
    for (const raw of observation.resultArtifacts ?? []) {
      const item = raw as { path?: unknown; sha256?: unknown; size?: unknown; mediaType?: unknown; url?: unknown };
      if (typeof item.path !== 'string' || !item.path) continue;
      if (typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)) continue;
      const key = `${item.path}:${item.sha256}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const url = normalizeSafeHttpUrl(item.url);
      artifacts.push({ path: item.path, digest: item.sha256,
        ...(typeof item.size === 'number' ? { size: item.size } : {}),
        ...(typeof item.mediaType === 'string' && item.mediaType ? { mediaType: item.mediaType } : {}),
        ...(url ? { url } : {}) });
    }
    for (const raw of observation.artifactLinks ?? []) {
      const link = raw as { name?: unknown; url?: unknown; mediaType?: unknown; sha256?: unknown };
      const url = normalizeSafeHttpUrl(link.url);
      if (!url) continue;
      if (artifacts.some(item => item.url === url)) continue;
      const digest = typeof link.sha256 === 'string' && /^[a-f0-9]{64}$/.test(link.sha256)
        ? link.sha256 : createHash('sha256').update(url).digest('hex');
      artifacts.push({ path: typeof link.name === 'string' && link.name ? link.name : url, digest,
        ...(typeof link.mediaType === 'string' && link.mediaType ? { mediaType: link.mediaType } : {}), url });
    }
    return artifacts;
  }
  /** Workbench page: approve / request_changes / cancel one awaiting_approval step as a person. */
  async decideWorkbenchStep(jobId: string, stepId: string, input: unknown, via: 'page' | 'relay') {
    return this.workbench(async () => {
      const scope = this.workbenchTask(jobId);
      const parsed = workbenchStepDecideSchema.parse(input);
      const reviewer = this.config.workbench!.reviewerId;
      // PR-T1: how long this step sat in `awaiting_approval` before a person decided it. Read BEFORE the
      // decision mutates the step, so the wait is measured against the real waiting start.
      // `startedAt` is when the step began RUNNING, not when it started waiting for a person. The
      // human-wait interval only exists while the step is actually `awaiting_approval`, so its anchor
      // is the step's `updatedAt` (the transition into that status), and it is undefined otherwise.
      const awaitingStep = scope.stepOrchestration?.steps.find(step => step.stepId === stepId);
      const awaitingSince = awaitingStep?.status === 'awaiting_approval' ? awaitingStep.updatedAt : undefined;
      await decideStepApproval(this.ledger, this.stepAdapter(), scope.originSessionId, jobId, stepId, {
        action: parsed.decision, decidedBy: { kind: 'person', id: reviewer, via },
        ...(parsed.resultRevision ? { resultRevision: parsed.resultRevision } : {}),
        ...(parsed.resultDigest ? { resultDigest: parsed.resultDigest } : {}),
        ...(parsed.note ? { note: parsed.note } : {}) });
      if (parsed.decision === 'cancel') {
        const afterCancel = this.ledger.get(scope.originSessionId, jobId);
        if (afterCancel.executionStatus === 'canceled' && afterCancel.inFlightAttemptIds.length > 0) {
          await this.cancelExecution(scope.originSessionId, jobId, false, parsed.note);
        }
      }
      this.recordHumanWait(scope.currentAttemptId, awaitingSince);
      this.emitStepJobProgressIfActive(scope.originSessionId, jobId);
      this.emitAttemptFailedNoticeForLedgerJob(scope.originSessionId, jobId);
      this.emitStepJobTerminalNoticeIfReady(scope.originSessionId, jobId);
      this.flush();
      return this.workbenchTask(jobId);
    });
  }
  /** Accumulate a person-blocked interval onto one attempt, ignoring anything that is not a real wait. */
  private recordHumanWait(attemptId: string | undefined, since: string | undefined): void {
    if (!attemptId || !since) return;
    try {
      const waitedMs = this.now() - Date.parse(since);
      if (Number.isFinite(waitedMs) && waitedMs > 0) {
        this.ledger.recordAttemptTiming(attemptId, { addHumanWaitMs: Math.max(0, Math.round(waitedMs)) });
      }
    } catch { /* human-wait telemetry is best-effort. */ }
  }
  /** Workbench page: one of the three blocked-step recovery actions as a person. */
  async recoverWorkbenchStep(jobId: string, stepId: string, input: unknown, via: 'page' | 'relay') {
    return this.workbench(async () => {
      const scope = this.workbenchTask(jobId);
      const parsed = workbenchStepRecoverSchema.parse(input);
      const reviewer = this.config.workbench!.reviewerId;
      await recoverBlockedStep(this.ledger, this.stepAdapter(), scope.originSessionId, jobId, stepId, {
        action: parsed.action, decidedBy: { kind: 'person', id: reviewer, via },
        ...(parsed.role ? { role: parsed.role } : {}),
        ...(parsed.resultRevision ? { resultRevision: parsed.resultRevision } : {}),
        ...(parsed.resultDigest ? { resultDigest: parsed.resultDigest } : {}),
        ...(parsed.frozenArtifacts ? { frozenArtifacts: parsed.frozenArtifacts } : {}),
        ...(parsed.note ? { note: parsed.note } : {}) });
      this.emitStepJobProgressIfActive(scope.originSessionId, jobId);
      this.emitAttemptFailedNoticeForLedgerJob(scope.originSessionId, jobId);
      this.emitStepJobTerminalNoticeIfReady(scope.originSessionId, jobId);
      this.flush();
      return this.workbenchTask(jobId);
    });
  }
  /** Workbench page: roll back to an earlier step as a person and re-lock the later steps. */
  async rollbackWorkbenchStep(jobId: string, stepId: string, input: unknown, via: 'page' | 'relay') {
    return this.workbench(async () => {
      const scope = this.workbenchTask(jobId);
      const parsed = z.object({ note: z.string().trim().max(4000).optional() }).strict().parse(input ?? {});
      const reviewer = this.config.workbench!.reviewerId;
      await rollbackStepTo(this.ledger, this.stepAdapter(), scope.originSessionId, jobId, stepId, { kind: 'person', id: reviewer, via }, parsed.note);
      this.emitStepJobProgressIfActive(scope.originSessionId, jobId);
      this.emitAttemptFailedNoticeForLedgerJob(scope.originSessionId, jobId);
      this.emitStepJobTerminalNoticeIfReady(scope.originSessionId, jobId);
      this.flush();
      return this.workbenchTask(jobId);
    });
  }
  workbenchTask(jobId: string) { return projectWorkbenchTask(this.workbenchSource(), jobId); }
  /**
   * `GET /workbench/todos`: the read-only Todo page of the allowed origins (§6.5). The whitelist is
   * applied inside the projection, so `allowedOrigins: []` is an empty page, never every board.
   */
  workbenchTodoList(query: WorkbenchTodoQuery = {}) { return listWorkbenchTodos(this.workbenchSource(), query); }
  /**
   * `GET /workbench/todos` enriched with fail-open readable session titles & workspace labels so the UI
   * can render human-readable group headings instead of raw 36-char UUIDs.
   */
  async workbenchTodoListEnriched(query: WorkbenchTodoQuery = {}) {
    const view = listWorkbenchTodos(this.workbenchSource(), query);
    // Strict allow-list boundary: ONLY enrich origins already authorized by `visibleTodoOrigins`
    // (`view.summary.visibleOrigins`). Never probe raw `query.originSessionId` directly, which would
    // turn `originMeta` into an existence oracle for hidden or out-of-scope sessions.
    const origins = new Set<string>(view.summary.visibleOrigins);
    for (const row of view.items) if (row.originSessionId) origins.add(row.originSessionId);
    if (origins.size === 0) return view;
    const sessionsDir = this.config.sessionTimeline?.sessionsDir;
    const coldBudget: TelemetryColdReadBudget = { active: true, used: 0, limit: TELEMETRY_COLD_READ_BUDGET };
    const originMeta: Record<string, { sessionTitle?: string; workspaceLabel?: string }> = {};
    for (const sessionId of origins) {
      try {
        const meta = await this.readSessionMetadataGated(sessionId, sessionsDir, coldBudget);
        const rawTitle = meta.title?.trim();
        const rawWorkspace = ((meta.cwd ? this.canonicalWorkspaceLabel(meta.cwd) : undefined) ?? meta.workspaceLabel)?.trim();
        const sessionTitle = rawTitle ? clipCodePoints(rawTitle, 120) : undefined;
        const workspaceLabel = rawWorkspace ? clipCodePoints(rawWorkspace, 120) : undefined;
        if (sessionTitle || workspaceLabel) {
          originMeta[sessionId] = {
            ...(sessionTitle ? { sessionTitle } : {}),
            ...(workspaceLabel ? { workspaceLabel } : {}),
          };
        }
      } catch { /* fail-open: fall back to short sessionId on the client */ }
    }
    return Object.keys(originMeta).length > 0 ? { ...view, originMeta } : view;
  }
  /**
   * `GET /workbench/todos/:todoId`: one read-only row, or `undefined` — which the route renders as 404
   * for a hidden origin, a foreign todo and an absent todo alike (no existence leak).
   */
  workbenchTodo(todoId: string, originSessionId?: string,
    options: { caseId?: string; rootTodoId?: string; maxDepth?: number } = {}) {
    return getWorkbenchTodo(this.workbenchSource(), todoId, originSessionId, options);
  }
  /**
   * PR-T1: the read-only topology projection of one trace — jobs, attempts, their immutable timing, the
   * recorded edges, the concurrency groups, the shape and each session's role profile.
   *
   * This is a pure read: it never mutates the ledger, never writes telemetry and never touches storage
   * health. PR-T3's `/workbench/telemetry/*` HTTP routes reuse exactly this method, so the numbers the
   * UI shows and the numbers the tests assert come from one implementation.
   */
  async projectTraceTopology(traceId: string): Promise<TraceTopologyProjection> {
    return this.projectTraceTopologyWithEdges(traceId, this.telemetry.query({ traceId }), inactiveColdReadBudget());
  }
  /**
   * The projection body, with the trace's edges supplied by the caller.
   *
   * Splitting this out is what lets the list/spectrum routes read the edge store ONCE for the whole
   * request and hand each trace its own slice, instead of issuing one filtered query per trace
   * (O(limit × total edges) reads). A single-trace caller passes exactly what the filtered query
   * returned, so both paths project the same input.
   */
  private async projectTraceTopologyWithEdges(
    traceId: string,
    edges: readonly TopologyEdge[],
    coldBudget: TelemetryColdReadBudget,
    pageIndex?: {
      jobsByTrace: ReadonlyMap<string, LedgerJob[]>;
      attemptsByJob: ReadonlyMap<string, LedgerAttempt[]>;
      workspaceCache: Map<string, ReturnType<typeof resolveCanonicalWorkspace>>;
    },
  ): Promise<TraceTopologyProjection> {
    const state = this.ledger.readonlyState();
    const jobs: LedgerJob[] = [];
    const attempts: LedgerAttempt[] = [];
    if (pageIndex) {
      for (const job of pageIndex.jobsByTrace.get(traceId) ?? []) {
        jobs.push(job);
        const list = pageIndex.attemptsByJob.get(job.jobId);
        if (list) attempts.push(...list);
      }
    } else {
      for (const job of Object.values(state.jobs)) {
        if ((job.traceId ?? job.jobId) !== traceId) continue;
        jobs.push(job);
        for (const attempt of Object.values(state.attempts)) if (attempt.jobId === job.jobId) attempts.push(attempt);
      }
    }
    // A cold job can still belong to the trace: the archive/backend is the read-only fallback.
    const coldJobIds = new Set<string>();
    for (const edge of edges) {
      for (const jobId of [edge.fromJobId, edge.toJobId]) if (jobId && !state.jobs[jobId]) coldJobIds.add(jobId);
    }
    for (const jobId of coldJobIds) {
      let summary: ReturnType<JobLedger['getJobSummary']>;
      try { summary = this.ledger.getJobSummary(jobId); } catch { summary = undefined; }
      if (!summary || (summary.traceId ?? summary.jobId) !== traceId) continue;
      jobs.push({ sourceId: this.ledger.sourceId, jobId: summary.jobId, originSessionId: summary.originSessionId,
        accessScopeRef: summary.originSessionId, originKind: 'session', originRef: summary.originSessionId,
        targetId: summary.targetId, currentAttemptId: summary.currentAttemptId, executionStatus: summary.executionStatus,
        inFlightAttemptIds: [], unresolvedAttemptIds: [], jobVersion: 0, createdAt: null, updatedAt: summary.updatedAt,
        provenance: 'native', ...(summary.title ? { title: summary.title } : {}),
        ...(summary.traceId ? { traceId: summary.traceId } : {}) } satisfies LedgerJob);
      const archived = this.ledger.findAttemptReadonly(summary.currentAttemptId);
      if (archived && archived.jobId === summary.jobId) attempts.push(archived);
    }
    return this.enrichTraceTopology(
      projectTraceTopologyView({ traceId, jobs, attempts, edges: [...edges] }),
      jobs, attempts, coldBudget, pageIndex?.workspaceCache,
    );
  }
  /**
   * PR-T7: attach display enrichment (workspace grouping, titles) to one projection.
   *
   * The pure projection has no session journal and no case store, so the workspace/title facts are
   * resolved here and mounted on the projection as OPTIONAL fields. `summarizeTraceTopology` then copies
   * them onto the list row, and `aggregateSessionSpectrum` pulls the per-session title/workspace from the
   * enriched `sessionProfiles`. Every read is fail-open: a missing journal, an unknown session or a
   * missing job case yields the fallback (ids / no group), never a throw.
   */
  private async enrichTraceTopology(
    projection: TraceTopologyProjection,
    jobs: readonly LedgerJob[],
    attempts: readonly LedgerAttempt[],
    coldBudget: TelemetryColdReadBudget,
    workspaceCache?: Map<string, ReturnType<typeof resolveCanonicalWorkspace>>,
  ): Promise<TraceTopologyProjection> {
    // PR-T10: an explicit `sessionsDir` is forwarded ONLY when configured. Passing a default directory
    // here would pin `@1agents/session-reader` to that one DSH root and hide every other host it knows
    // (DSH cold archive, Claude Code, Codex, Antigravity, Grok).
    const sessionsDir = this.config.sessionTimeline?.sessionsDir;
    // ---- coordinator session ----------------------------------------------------------------
    // Same deterministic choice the UI panel makes: most work routed out, then highest coordination
    // share, then id order. Falls back to the earliest root job's origin when there is no profile.
    const coordinator = ((): string | undefined => {
      const profiles = [...projection.sessionProfiles]
        .sort((a, b) => b.routedOutCount - a.routedOutCount || b.routerRatio - a.routerRatio
          || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));
      if (profiles.length > 0) return profiles[0]!.sessionId;
      const rootJob = [...jobs].sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || a.jobId.localeCompare(b.jobId))[0];
      return rootJob?.originSessionId;
    })();

    // ---- candidate cwds, in priority order --------------------------------------------------
    // Read metadata through a request-scoped cold-read gate: the list/spectrum page caps cold (not-yet
    // cached) session-log reads, so more than a handshake of session logs is never decompressed per
    // request. Warm (cached) sessions pass through freely; the single-trace detail route does NOT
    // activate the budget and always reads in full. The gate is threaded through as a value, never as
    // instance state, so concurrent requests cannot spend each other's budget (PR-T10).
    const readMeta = (sessionId: string): Promise<SessionTimelineMetadata> => this.readSessionMetadataGated(sessionId, sessionsDir, coldBudget);
    const coordinatorMeta = coordinator === undefined ? {} : await readMeta(coordinator);
    const cwdOfJob = (job: LedgerJob): string | undefined => {
      const attempt = attempts.find(item => item.jobId === job.jobId);
      const snap = attempt?.targetSnapshot && typeof attempt.targetSnapshot.cwd === 'string' ? attempt.targetSnapshot.cwd : undefined;
      const inputCwd = attempt?.input && typeof (attempt.input as { cwd?: unknown } | null)?.cwd === 'string'
        ? (attempt.input as { cwd: string }).cwd : undefined;
      return job.stepRuntime?.cwd ?? snap ?? inputCwd;
    };
    // Priority 1: the coordinator session's own DSH `cwd`; then each root job's cwd; then the rest.
    const rootJobs = [...jobs].filter(job => !job.parentJobRef)
      .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || a.jobId.localeCompare(b.jobId));
    const nonRoot = jobs.filter(job => job.parentJobRef !== undefined)
      .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || a.jobId.localeCompare(b.jobId));
    const candidates: string[] = [];
    if (coordinatorMeta?.cwd) candidates.push(coordinatorMeta.cwd);
    for (const job of rootJobs) { const cwd = cwdOfJob(job); if (cwd) candidates.push(cwd); }
    for (const job of nonRoot) { const cwd = cwdOfJob(job); if (cwd) candidates.push(cwd); }

    // ---- workspace resolution ----------------------------------------------------------------
    // Resolve every candidate cwd; the FIRST resolvable workspace wins as the trace's group. Any
    // DISTINCT source worktree folded into that chosen workspace counts toward `mergedWorktreeCount`
    // (deduped by the NORMALIZED SOURCE cwd, so many distinct worktrees never collapse to one).
    let workspacePath: string | undefined, workspaceLabel: string | undefined;
    let mergedWorktreeCount = 0;
    const foldedWorktrees = new Set<string>();
    for (const cwd of candidates) {
      let workspace = workspaceCache?.get(cwd);
      if (!workspace) {
        workspace = resolveCanonicalWorkspace(cwd);
        workspaceCache?.set(cwd, workspace);
      }
      if (!workspace.workspacePath) continue;
      if (workspacePath === undefined) {
        workspacePath = workspace.workspacePath;
        workspaceLabel = workspace.workspaceLabel ?? workspace.workspacePath;
      }
      if (workspace.isWorktree && workspace.workspacePath === workspacePath) {
        foldedWorktrees.add(normalizedWorktreeKey(cwd));
      }
    }
    mergedWorktreeCount = foldedWorktrees.size;
    // PR-T10: the reader already folds the coordinator's `cwd` onto its main workspace with pure fs. That
    // answer is used ONLY when the candidate fold above produced nothing — it must never add or remove a
    // candidate, because `mergedWorktreeCount` counts the DISTINCT source worktrees folded into the chosen
    // workspace and would change if the candidate list did.
    if (workspacePath === undefined && coordinatorMeta.workspacePath) {
      workspacePath = coordinatorMeta.workspacePath;
      workspaceLabel = coordinatorMeta.workspaceLabel ?? coordinatorMeta.workspacePath;
    }

    // ---- title -------------------------------------------------------------------------------
    // Priority: (1) the trace's Case title, (2) earliest root job's title, (3) coordinator session title.
    let title: string | undefined;
    const caseJob = jobs.find(job => job.caseId !== undefined);
    if (caseJob?.caseId) {
      try {
        const record = projectCase(this.ledger, caseJob.originSessionId, caseJob.caseId);
        if (record?.title) title = record.title;
      } catch { /* ignored */ }
    }
    if (title === undefined) {
      const titledRoot = rootJobs.find(job => job.title) ?? [...jobs].find(job => job.title);
      if (titledRoot?.title) title = titledRoot.title;
    }
    if (title === undefined && coordinatorMeta?.title) title = coordinatorMeta.title;

    // ---- session titles ----------------------------------------------------------------------
    // The coordinator session, every peer/collaborator touched by a `cross_session_msg` edge, and every
    // job's origin session: keep only the ones with a non-empty title.
    const sessionsToTitle = new Set<string>();
    if (coordinator) sessionsToTitle.add(coordinator);
    for (const edge of projection.edges) {
      if (edge.kind === 'cross_session_msg') {
        if (edge.fromSessionId) sessionsToTitle.add(edge.fromSessionId);
        if (edge.toSessionId) sessionsToTitle.add(edge.toSessionId);
      }
    }
    for (const job of jobs) if (job.originSessionId) sessionsToTitle.add(job.originSessionId);
    const sessionTitles: Record<string, string> = {};
    for (const sessionId of sessionsToTitle) {
      const meta = sessionId === coordinator ? coordinatorMeta : await readMeta(sessionId);
      if (meta.title) sessionTitles[sessionId] = meta.title;
    }

    // ---- per-session workspace on the profiles (so the spectrum row is not a bare id) ---------
    // Attribute each candidate cwd to the session that owns the job it came from, FIRST write wins and
    // empty keys are never stored. A single cwd→session pass (one `cwdOfJob` per job) replaces the
    // previous per-candidate linear scan of every job.
    const sessionCwd = new Map<string, string>();
    for (const job of jobs) {
      if (!job.originSessionId) continue;
      const cwd = cwdOfJob(job);
      if (cwd) sessionCwd.set(job.originSessionId, sessionCwd.get(job.originSessionId) ?? cwd);
    }
    if (coordinatorMeta?.cwd && coordinator) sessionCwd.set(coordinator, sessionCwd.get(coordinator) ?? coordinatorMeta.cwd);
    const workspaceBySession = new Map<string, { workspacePath: string; workspaceLabel: string }>();
    for (const [sessionId, cwd] of sessionCwd) {
      if (!sessionId) continue;
      // PR-T17: same request-level workspace cache as the candidate fold above. Resolving a cwd costs a
      // pure-fs walk; a page with many sessions sharing one repo must not repeat it per session.
      let workspace = workspaceCache?.get(cwd);
      if (!workspace) {
        workspace = resolveCanonicalWorkspace(cwd);
        workspaceCache?.set(cwd, workspace);
      }
      if (!workspace.workspacePath) continue;
      if (!workspaceBySession.has(sessionId)) {
        workspaceBySession.set(sessionId, {
          workspacePath: workspace.workspacePath,
          workspaceLabel: workspace.workspaceLabel ?? workspace.workspacePath,
        });
      }
    }
    const sessionProfiles = projection.sessionProfiles.map(profile => {
      const enriched: (typeof profile) & { sessionTitle?: string; workspacePath?: string; workspaceLabel?: string } = { ...profile };
      const ws = workspaceBySession.get(profile.sessionId);
      if (ws) { enriched.workspacePath = ws.workspacePath; enriched.workspaceLabel = ws.workspaceLabel; }
      const sessionTitle = sessionTitles[profile.sessionId];
      if (sessionTitle) enriched.sessionTitle = sessionTitle;
      return enriched;
    });

    return {
      ...projection,
      sessionProfiles,
      ...(title === undefined ? {} : { title }),
      ...(workspacePath === undefined ? {} : { workspacePath }),
      ...(workspaceLabel === undefined ? {} : { workspaceLabel }),
      ...(mergedWorktreeCount > 0 ? { mergedWorktreeCount } : {}),
      ...(coordinator === undefined ? {} : { coordinatorSessionId: coordinator }),
      ...(coordinatorMeta?.title === undefined ? {} : { coordinatorSessionTitle: coordinatorMeta.title }),
      ...(Object.keys(sessionTitles).length > 0 ? { sessionTitles } : {}),
    };
  }
  /**
   * PR-T3: every trace the gateway currently knows about, newest activity first, as list rows.
   *
   * "Knows about" is the union of two read-only sources: the ledger's live jobs and the telemetry
   * edges, because an edge-only trace (all of whose jobs were archived) still has a topology worth
   * opening. The trace identity of a job is `traceId ?? jobId`, exactly the rule
   * {@link projectTraceTopology} uses, so the list can never name a trace the detail route 404s on.
   *
   * Each row is a {@link summarizeTraceTopology} of the same projection the detail route returns: no
   * number here is computed a second way. The limit bounds how many traces are PROJECTED (each one
   * reads its own edges), so a large ledger cannot turn one list request into unbounded work.
   */
  async workbenchTelemetryTraces(query: { limit?: number } = {}) {
    const page = await this.telemetryProjectionPage(query);
    return { traces: page.summaries, total: page.total, limit: page.limit };
  }
  /**
   * PR-T17: O(1) revision fingerprint for the projection page.
   *
   * The page reads three mutable sources — the hot ledger, the edge store, and the case store (a case
   * title outranks the root job's) — so the key is built from the counters those three keep:
   *
   *   - `nextSequence` / `events.length` move on every ledger event, which is exactly the write set that
   *     can change a row (prepare, status transition, timing back-fill, rework, case update);
   *   - `telemetryEdgeEpoch` moves on every ACCEPTED edge append, including one written straight to the
   *     store instead of through {@link recordEdge};
   *   - the case count and newest case `updatedAt` cover a case write that records no job event;
   *   - `limit` decides which traces are projected at all, so two page sizes are two pages.
   *
   * Deliberately NOT a full `Object.values(state.jobs)` scan: that would put the O(N) cost back into
   * every warm read, which is the work this cache exists to avoid.
   */
  private telemetryPageCacheKey(limit: number): string {
    const state = this.ledger.readonlyState();
    const cases = Object.values(state.cases ?? {});
    let maxCaseUpdated = '';
    for (const record of cases) {
      const u = String(record.updatedAt ?? '');
      if (u > maxCaseUpdated) maxCaseUpdated = u;
    }
    return [limit, this.telemetryEdgeEpoch, this.telemetryLedgerEpoch, state.nextSequence, state.events.length,
      cases.length, maxCaseUpdated].join('|');
  }

  /**
   * The projection page behind both list routes, memoized per revision.
   *
   * The cached value is never handed out directly: a caller may sort, annotate or otherwise mutate the
   * arrays it receives, and a shared object would then poison every later request inside the TTL. Each
   * caller gets its own deep-enough copy of the (limit-bounded) page.
   */
  private async telemetryProjectionPage(query: { limit?: number }): Promise<TelemetryProjectionPage> {
    const limit = Math.min(TELEMETRY_TRACE_LIST_MAX, Math.max(1, Math.trunc(query.limit ?? TELEMETRY_TRACE_LIST_DEFAULT)));
    const nowMs = this.now();
    const cacheKey = this.telemetryPageCacheKey(limit);
    const cached = this.telemetryPageCache.get(cacheKey);
    if (cached && cached.expiresAt > nowMs) {
      // Refresh the LRU position: eviction below drops the least RECENTLY used entry, not the oldest one.
      this.telemetryPageCache.delete(cacheKey);
      this.telemetryPageCache.set(cacheKey, cached);
      return cloneTelemetryProjectionPage(cached.value);
    }
    if (cached) this.telemetryPageCache.delete(cacheKey);
    const pending = this.telemetryPageInFlight.get(cacheKey);
    // A coalesced waiter shares the computation but never the result object.
    if (pending) return cloneTelemetryProjectionPage(await pending);

    const task = (async () => {
      // ONE edge read for the whole request.
      const edgesByTrace = groupEdgesByTrace(this.telemetry.query({}));
      const activity = this.telemetryTraceActivity(edgesByTrace);
      const total = activity.size;
      const ranked = [...activity.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, limit);
      // PR-T17: pre-index jobsByTrace and attemptsByJob once in O(jobs + attempts) instead of rescanning
      // the full ledger inside every trace projection, and share a workspace resolution cache across the page.
      const state = this.ledger.readonlyState();
      const jobsByTrace = new Map<string, LedgerJob[]>();
      for (const job of Object.values(state.jobs)) {
        const key = job.traceId ?? job.jobId;
        const bucket = jobsByTrace.get(key);
        if (bucket) bucket.push(job);
        else jobsByTrace.set(key, [job]);
      }
      const attemptsByJob = new Map<string, LedgerAttempt[]>();
      for (const attempt of Object.values(state.attempts)) {
        const bucket = attemptsByJob.get(attempt.jobId);
        if (bucket) bucket.push(attempt);
        else attemptsByJob.set(attempt.jobId, [attempt]);
      }
      const pageIndex = {
        jobsByTrace,
        attemptsByJob,
        workspaceCache: new Map<string, ReturnType<typeof resolveCanonicalWorkspace>>(),
      };
      const coldBudget: TelemetryColdReadBudget = { active: true, used: 0, limit: TELEMETRY_COLD_READ_BUDGET };
      const projected: TraceTopologyProjection[] = [];
      for (const [traceId] of ranked) {
        projected.push(await this.projectTraceTopologyWithEdges(traceId, edgesByTrace.get(traceId) ?? [], coldBudget, pageIndex));
      }
      const summaries = projected.map(summarizeTraceTopology).sort(compareTraceSummaryRecency);
      const value: TelemetryProjectionPage = { summaries, projections: projected, total, limit };
      this.storeTelemetryProjectionPage(cacheKey, value);
      return value;
    })();

    this.telemetryPageInFlight.set(cacheKey, task);
    try {
      return cloneTelemetryProjectionPage(await task);
    } finally {
      this.telemetryPageInFlight.delete(cacheKey);
    }
  }

  /**
   * Insert one page into the bounded cache, dropping expired entries first and then the least recently
   * used one. Without the expiry sweep a burst of distinct `limit` values could evict a live page while
   * keeping several dead ones.
   */
  private storeTelemetryProjectionPage(cacheKey: string, value: TelemetryProjectionPage): void {
    const nowMs = this.now();
    for (const [key, entry] of this.telemetryPageCache) {
      if (entry.expiresAt <= nowMs) this.telemetryPageCache.delete(key);
    }
    this.telemetryPageCache.delete(cacheKey);
    while (this.telemetryPageCache.size >= TELEMETRY_PAGE_CACHE_MAX_ENTRIES) {
      const oldestKey = this.telemetryPageCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.telemetryPageCache.delete(oldestKey);
    }
    this.telemetryPageCache.set(cacheKey, { expiresAt: nowMs + TELEMETRY_PAGE_CACHE_TTL_MS, value });
  }
  /**
   * PR-T3: one trace's full topology, or `undefined` when this gateway has never seen the id.
   *
   * Reuses {@link projectTraceTopology} verbatim, so the HTTP answer and the in-process projection are
   * the same object shape. `undefined` (not an empty projection) is what makes the route's 404 honest:
   * an unknown trace and a trace whose jobs all vanished are different answers.
   */
  async workbenchTelemetryTrace(traceId: string): Promise<TraceTopologyProjection | undefined> {
    const id = telemetryTraceIdSchema.parse(traceId);
    // The detail route projects exactly one trace, so its own filtered edge read IS the one read. A single
    // detail view does NOT activate the cold-read budget: it is one explicit user action, not a fan-out.
    const edges = this.telemetry.query({ traceId: id });
    if (!this.telemetryTraceActivity(groupEdgesByTrace(edges)).has(id)) return undefined;
    return this.projectTraceTopologyWithEdges(id, edges, inactiveColdReadBudget());
  }
  /**
   * PR-T3: the cross-trace session role spectrum over the recent traces the list route would show.
   *
   * Folds each trace's `sessionProfiles` with {@link aggregateSessionSpectrum}, so a session's numbers
   * are sums of the per-trace projections and `routerRatio` is recomputed from the summed durations
   * rather than averaged over traces. Read-only like the rest of the family.
   */
  async workbenchTelemetrySessions(query: { limit?: number } = {}) {
    const page = await this.telemetryProjectionPage(query);
    const summaryById = new Map(page.summaries.map(summary => [summary.traceId, summary] as const));
    const inputs: SessionSpectrumInput[] = page.projections.map(projection => ({
      traceId: projection.traceId,
      // Every projection has a summary: they came from the same page.
      summary: summaryById.get(projection.traceId)!,
      sessionProfiles: projection.sessionProfiles,
    }));
    const spectrum = aggregateSessionSpectrum(inputs);
    return { ...spectrum, totals: summarizeSessionSpectrum(spectrum), limit: page.limit, availableTraces: page.total };
  }
  /**
   * Every trace id this gateway can currently answer for, mapped to its newest known activity in ms.
   *
   * Both sources are already fail-open: `ledger.readonlyState()` is in-memory and `telemetry.query()`
   * degrades to `[]` on a read failure, so an unavailable telemetry sink narrows the list instead of
   * failing the request. Identifiers and timestamps only — nothing here can carry prompt text, tool
   * arguments or a credential.
   *
   * PR-T5: the ranking timestamp is the trace's own BUSINESS activity, never `job.updatedAt`.
   *
   * `job.updatedAt` is bumped by every ledger event on the job — including the background reconcile
   * poll that re-observes a task which has not moved. That made the ranking a function of how often the
   * gateway happened to poll: an old, still-open `single_hop` job whose `updatedAt` was refreshed a
   * minute ago outranked a genuinely newer multi-hop trace, so a small `?limit` (e.g. `limit=8`) hid the
   * newest work. It also contradicted {@link compareTraceSummaryRecency}, which orders on
   * `endedAt → lastEdgeAt → startedAt` — the same three business anchors used here:
   *
   *   - per attempt, `terminalAt ?? dispatchedAt ?? preparedAt` (write-once timing anchors, so a
   *     reconcile can never move them);
   *   - the job's `createdAt` when it has no attempt timing at all;
   *   - plus `edge.recordedAt`, so an edge-only trace (its jobs archived) still ranks by its hops.
   *
   * The value is only used to RANK ids before the projection budget is spent; the list is then sorted
   * by `compareTraceSummaryRecency`, so the two orderings agree on every trace that has a projection.
   */
  private telemetryTraceActivity(edgesByTrace: ReadonlyMap<string, readonly TopologyEdge[]>): Map<string, number> {
    const activity = new Map<string, number>();
    const note = (traceId: string, at: number): void => {
      if (!Number.isFinite(at)) return;
      const current = activity.get(traceId);
      if (current === undefined || at > current) activity.set(traceId, at);
    };
    const state = this.ledger.readonlyState();
    // Newest business timestamp per job, from the attempts' write-once anchors only.
    const jobActivity = new Map<string, number>();
    for (const attempt of Object.values(state.attempts)) {
      const timing = attempt.timing;
      const at = Date.parse(timing?.terminalAt ?? timing?.dispatchedAt ?? timing?.preparedAt ?? attempt.createdAt ?? '');
      if (!Number.isFinite(at)) continue;
      const current = jobActivity.get(attempt.jobId);
      if (current === undefined || at > current) jobActivity.set(attempt.jobId, at);
    }
    // Every live job counts even when it has no timestamp: the trace exists, so it must be listable.
    for (const job of Object.values(state.jobs)) {
      const traceId = job.traceId ?? job.jobId;
      if (!activity.has(traceId)) activity.set(traceId, Number.NEGATIVE_INFINITY);
      note(traceId, jobActivity.get(job.jobId) ?? Date.parse(job.createdAt ?? ''));
    }
    // An edge-only trace (its jobs archived) still belongs here; the edges are already in memory.
    for (const [traceId, edges] of edgesByTrace) {
      if (!activity.has(traceId)) activity.set(traceId, Number.NEGATIVE_INFINITY);
      for (const edge of edges) note(traceId, Date.parse(edge.recordedAt));
    }
    return activity;
  }
  /**
   * PR-T5: the read-only turn timeline of one coordinator session.
   *
   * Reads the session log for `sessionId` through `@1agents/session-reader` (PR-T10), keeps STRUCTURED
   * METADATA only (turn/step numbers, usage counters, tool-call counts, todo counts) and anchors the A2A
   * jobs this session dispatched to the turn that was running at the time. Prompt bodies, assistant text,
   * tool arguments and tool results are never parsed, never retained and never returned — see
   * `session-timeline.ts`.
   *
   * `sessionsDir` is forwarded only when the operator configured one. Left unset, the reader searches
   * every host it supports (DSH hot store, DSH cold archive, Claude Code, Codex, Antigravity, Grok);
   * passing a default DSH directory would silently narrow that search to one root.
   *
   * Fail-open by contract: an unknown session, an unreadable or oversized log, or a decompression failure
   * answers `available: false` with a reason, never an exception. It writes nothing: no ledger mutation,
   * no telemetry edge, no flush.
   */
  async workbenchSessionTimeline(sessionId: string): Promise<SessionTimeline> {
    const config = this.config.sessionTimeline;
    const sessionsDir = config?.sessionsDir;
    const jobs: TimelineJobInput[] = [];
    // Group attempts by jobId in one pass so per-job lookups are O(1) instead of O(jobs × attempts).
    const attemptsByJob = new Map<string, LedgerAttempt[]>();
    try {
      const state = this.ledger.readonlyState();
      for (const attempt of Object.values(state.attempts)) {
        const bucket = attemptsByJob.get(attempt.jobId) ?? [];
        bucket.push(attempt);
        attemptsByJob.set(attempt.jobId, bucket);
      }
    } catch { /* a ledger read failure just means "no dispatch facts"; the journal still renders. */ }

    // PR-T13: read telemetry edges once and reuse for both `review_of` gate attribution and cross-session messages.
    let allEdges: readonly TopologyEdge[] = [];
    try { allEdges = this.telemetry.query({}); } catch { allEdges = []; }
    const reviewJobsByTarget = new Map<string, string[]>();
    for (const edge of allEdges) {
      if (edge.kind === 'review_of' && edge.fromJobId && edge.toJobId) {
        const list = reviewJobsByTarget.get(edge.fromJobId) ?? [];
        if (!list.includes(edge.toJobId)) list.push(edge.toJobId);
        reviewJobsByTarget.set(edge.fromJobId, list);
      }
    }
    const approvalsByJob = new Map<string, Array<{ status: string; outcome?: string }>>();
    try {
      for (const req of this.state.processRequests ?? []) {
        const list = approvalsByJob.get(req.jobId) ?? [];
        list.push({ status: req.status, outcome: req.answer?.outcome });
        approvalsByJob.set(req.jobId, list);
      }
    } catch { /* fail-open */ }

    const classifyFailureReason = (
      status: string,
      latest: LedgerAttempt | undefined,
      durationMs: number | undefined,
    ): TimelineFailureReason | undefined => {
      if (status !== 'failed' && status !== 'canceled' && status !== 'rejected') return undefined;
      const cat = latest?.error?.category;
      if (cat === 'timeout' || cat === 'cancelled' || cat === 'auth' || cat === 'quota'
        || cat === 'permission' || cat === 'rate_limit' || cat === 'budget') {
        return cat;
      }
      const unwatchedReason = latest?.unwatched?.reason?.toLowerCase() ?? '';
      if (unwatchedReason.includes('timeout')) return 'timeout';
      if (unwatchedReason.includes('cancel')) return 'cancelled';
      // 24h stale-job reaper timeout (86,400,000 ms) marks the job failed without an error.category.
      if (status === 'failed' && durationMs !== undefined && durationMs >= 86_000_000) return 'timeout';
      if (status === 'canceled') return 'cancelled';
      if (status === 'rejected') return 'rejected';
      return 'unknown';
    };

    const classifyGate = (
      job: LedgerJob,
      attemptBucket: LedgerAttempt[],
      state: ReturnType<JobLedger['readonlyState']>,
    ): SessionTimelineGate => {
      const kinds: TimelineGateKind[] = [];
      const reviewJobIds = reviewJobsByTarget.get(job.jobId) ?? [];
      if (reviewJobIds.length > 0) kinds.push('review');
      const acceptances = state.acceptances?.[job.jobId] ?? [];
      const hasReportReview = attemptBucket.some(a => Boolean(this.state.reportReviews?.[a.attemptId]));
      if (acceptances.length > 0 || hasReportReview) kinds.push('acceptance');
      const approvals = approvalsByJob.get(job.jobId) ?? [];
      if (approvals.length > 0) kinds.push('approval');
      if (job.stepWorkflow || (job.steps && job.steps.length > 0)) kinds.push('workflow');

      const attempts = attemptBucket.length > 1 ? attemptBucket.length : undefined;
      const reviewRounds = reviewJobIds.length > 0 ? reviewJobIds.length : undefined;
      if (kinds.length === 0) {
        return { status: 'none', kinds, ...(attempts !== undefined ? { attempts } : {}) };
      }

      let hasPending = false;
      let hasRejected = false;
      let hasPassed = false;

      if (acceptances.length > 0) {
        const latestAcc = acceptances[acceptances.length - 1]!;
        if (latestAcc.reviewStatus === 'pending') hasPending = true;
        else if (latestAcc.reviewStatus === 'changes_requested') hasRejected = true;
        else if (latestAcc.reviewStatus === 'accepted') hasPassed = true;
      }
      for (const req of approvals) {
        if (req.status === 'pending') hasPending = true;
        else if (req.outcome === 'rejected') hasRejected = true;
        else if (req.outcome === 'approved') hasPassed = true;
      }
      if (reviewJobIds.length > 0) {
        const reviewJobs = reviewJobIds.map(id => state.jobs[id]).filter((item): item is LedgerJob => Boolean(item));
        if (reviewJobs.some(rj => !TERMINAL.has(rj.executionStatus))) {
          hasPending = true;
        } else if (reviewJobs.length > 0) {
          const latestReview = [...reviewJobs].sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''))).at(-1)!;
          if (latestReview.executionStatus === 'completed') hasPassed = true;
          else hasRejected = true;
        }
      }
      if (kinds.includes('workflow') && !hasPending && !hasRejected && !hasPassed) {
        if (job.executionStatus === 'completed') hasPassed = true;
        else if (job.executionStatus === 'failed' || job.executionStatus === 'rejected' || job.executionStatus === 'canceled') hasRejected = true;
        else hasPending = true;
      }

      const status: TimelineGateStatus = hasPending ? 'pending'
        : (hasRejected && !hasPassed) ? 'rejected'
        : hasPassed ? 'passed'
        : 'pending';
      return {
        status,
        kinds,
        ...(reviewRounds !== undefined ? { reviewRounds } : {}),
        ...(attempts !== undefined ? { attempts } : {}),
      };
    };

    const TERMINAL: ReadonlySet<string> = new Set(['completed', 'failed', 'canceled', 'rejected']);
    const latestAttemptOf = (jobId: string, currentAttemptId?: string): LedgerAttempt | undefined => {
      const bucket = attemptsByJob.get(jobId);
      if (!bucket || bucket.length === 0) return undefined;
      if (currentAttemptId) {
        const current = bucket.find(attempt => attempt.attemptId === currentAttemptId);
        if (current) return current;
      }
      return [...bucket].sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || 0)
        .at(-1);
    };
    const classifyBranch = (job: LedgerJob, attemptsForJob: LedgerAttempt[]): TimelineBranchKind => {
      // review: purpose says so, or the attempt routed to a reviewer slot. A read-only SANDBOX alone is
      // NOT a review: a worker exploration round narrowed with `input.sandboxMode` still reads as a
      // dispatch (or a rework), and must not be relabelled merely because it could not write.
      for (const attempt of attemptsForJob) {
        const inputSlot = attempt?.input && typeof attempt.input === 'object' && attempt.input !== null
          ? (attempt.input as { routingSlot?: unknown }).routingSlot : undefined;
        if (inputSlot === 'reviewer') return 'review';
      }
      // Word-boundary match: `preview`/`reviewer` substrings in an unrelated purpose must not count.
      if (job.purpose !== undefined && /\breview\b/i.test(job.purpose)) return 'review';
      // rework: more than one attempt, or it literally replaces a prior job.
      if (attemptsForJob.length > 1 || job.replacesJobRef) return 'rework';
      return 'dispatch';
    };
    try {
      const state = this.ledger.readonlyState();
      for (const job of Object.values(state.jobs)) {
        if (job.originSessionId !== sessionId) continue;
        const attemptBucket = attemptsByJob.get(job.jobId) ?? [];
        const latest = latestAttemptOf(job.jobId, job.currentAttemptId);
        const sessionLike = latest as LedgerAttempt & { sessionId?: string };
        const childSessionId = latest?.backendRunRef?.sessionId ?? sessionLike.sessionId;
        const terminalAt = latest?.timing?.terminalAt;
        const noticeDeliveredAt = latest?.timing?.noticeDeliveredAt;
        const noticeAckedAt = latest?.timing?.noticeAckedAt;
        const terminal = TERMINAL.has(job.executionStatus);
        // PR-T11: prefer `noticeAckedAt` (when the coordinator actually consumed the completion notice)
        // over `noticeDeliveredAt` (when the gateway merely enqueued it). If no ack timestamp exists yet,
        // mark `deferSameTurnReturn` so a queued notice that landed before `forkTurn` ended advances to
        // `N+1` instead of rendering as a spurious same-turn loop.
        const completedAt = noticeAckedAt ?? noticeDeliveredAt ?? terminalAt ?? (terminal ? (job.updatedAt ?? undefined) : undefined);
        const deferSameTurnReturn = !noticeAckedAt && completedAt !== undefined;
        let durationMs: number | undefined;
        if (latest?.timing) {
          const startText = latest.timing.dispatchedAt ?? latest.timing.preparedAt;
          const endText = terminalAt ?? noticeDeliveredAt;
          const startMs = Number.isFinite(Date.parse(startText)) ? Date.parse(startText) : Number.NaN;
          const endMs = endText === undefined ? Number.NaN
            : Number.isFinite(Date.parse(endText)) ? Date.parse(endText) : Number.NaN;
          if (Number.isFinite(startMs) && Number.isFinite(endMs)) durationMs = Math.max(0, endMs - startMs);
        }
        const branchKind = classifyBranch(job, attemptBucket);
        const failureReason = classifyFailureReason(job.executionStatus, latest, durationMs);
        const gate = classifyGate(job, attemptBucket, state);
        jobs.push({
          jobId: job.jobId,
          ...(job.traceId ? { traceId: job.traceId } : {}),
          ...(job.title ? { title: job.title } : {}),
          executionStatus: job.executionStatus,
          ...(job.createdAt ? { createdAt: job.createdAt } : {}),
          ...(childSessionId ? { childSessionId } : {}),
          ...(completedAt ? { completedAt } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(deferSameTurnReturn ? { deferSameTurnReturn: true } : {}),
          branchKind,
          ...(failureReason ? { failureReason } : {}),
          gate,
        });
      }
    } catch { /* a ledger read failure just means "no dispatch facts"; the journal still renders. */ }

    // ---- PR-T9: cross-session messages this session exchanged, plus peer titles.
    // PR-T10: peer-title lookups get their own small request-local allowance (16 COLD reads), separate from
    // the list/spectrum page budget — a single timeline row must not be able to fan out into unbounded
    // metadata reads, and warm entries stay free.
    const messages: TimelineMessageInput[] = [];
    let peerColdBudget = 16;
    try {
      const related = allEdges.filter(edge => edge.kind === 'cross_session_msg'
        && (edge.fromSessionId === sessionId || edge.toSessionId === sessionId));
      // `has()` (not `get() !== undefined`) so a peer with NO title is a NEGATIVE hit: it is remembered
      // and never re-read, while a title-less result stays distinguishable from "not looked up yet".
      const peerTitleCache = new Map<string, string | undefined>();
      const peerTitle = async (id: string | undefined): Promise<string | undefined> => {
        if (!id) return undefined;
        if (peerTitleCache.has(id)) return peerTitleCache.get(id);
        let title: string | undefined;
        // A WARM metadata entry costs no cold-read budget; only a genuinely cold log read is charged.
        const cached = sessionMetadataIsCached(id, sessionsDir);
        if (cached || peerColdBudget > 0) {
          if (!cached) peerColdBudget -= 1;
          title = (await readDshSessionMetadata(id, sessionsDir ? { sessionsDirectory: sessionsDir } : {})).title;
        }
        peerTitleCache.set(id, title);
        return title;
      };
      const seen = new Set<string>();
      for (const edge of related) {
        // A single timeline row must never be able to fan out into an unbounded badge list.
        if (messages.length >= WORKBENCH_TIMELINE_MAX_MESSAGES) break;
        const outgoing = edge.fromSessionId === sessionId;
        const peerSessionId = outgoing ? edge.toSessionId : edge.fromSessionId;
        if (!peerSessionId) continue;
        // Only include messages that carry a messageId (a raw edge with none is a topology artifact,
        // not a real cross-session message the panel can route on).
        if (!edge.messageId) continue;
        const key = `${edge.messageId}:${String(edge.recordedAt)}:${peerSessionId}:${outgoing ? 'out' : 'in'}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const peerTitleText = await peerTitle(peerSessionId);
        messages.push({
          messageId: edge.messageId,
          direction: outgoing ? 'out' : 'in',
          peerSessionId,
          ...(peerTitleText ? { peerSessionTitle: peerTitleText } : {}),
          ...(edge.recordedAt ? { sentAt: edge.recordedAt } : {}),
          ...(edge.latencyMs !== undefined ? { latencyMs: edge.latencyMs } : {}),
        });
      }
    } catch { /* telemetry failure means "no cross-session messages", never a failed request. */ }

    const timeline = await buildSessionTimeline({
      sessionId,
      jobs,
      messages,
      // Forward the directory ONLY when it was explicitly configured: the reader's default is an
      // all-host search, and an explicit directory would pin it to this one DSH root.
      ...(sessionsDir ? { sessionsDirectory: sessionsDir } : {}),
      ...(config?.maxBytes === undefined ? {} : { maxBytes: config.maxBytes }),
    });
    // ---- PR-T9/T10: attach the session title & workspace label so drill-down breadcrumbs are readable.
    // Prefer 1ACP's `resolveCanonicalWorkspace(meta.cwd)` so deleted historical worktrees collapse to the
    // exact same `workspaceLabel` as the trace list; fall back to the reader's `workspaceLabel` when `cwd`
    // is absent.
    const meta = await this.readSessionMetadataGated(sessionId, sessionsDir, inactiveColdReadBudget());
    const title = timeline.sessionTitle ?? meta.title;
    if (title) timeline.sessionTitle = title;
    const label = (meta.cwd ? this.canonicalWorkspaceLabel(meta.cwd) : undefined)
      ?? meta.workspaceLabel;
    if (label) timeline.workspaceLabel = label;
    return timeline;
  }
  /** `resolveCanonicalWorkspace(cwd).workspaceLabel`, fail-open: a bad path never fails a timeline. */
  private canonicalWorkspaceLabel(cwd: string): string | undefined {
    try { return resolveCanonicalWorkspace(cwd).workspaceLabel || undefined; }
    catch { return undefined; }
  }
  /**
   * PR-T19: the read-only mid-flight handoff packet for one coordinator session.
   *
   * A session that takes over mid-task needs four facts and nothing else: where the predecessor stopped,
   * which A2A jobs it left in flight, what a person still has to decide, and which worktree holds the
   * uncommitted work. `session-handoff.ts` owns the projection; this method only gathers the A2A-side
   * facts and hands them over.
   *
   * STRICTLY READ-ONLY. Every source below is a projection over in-memory state:
   *   - `ledger.readonlyState()` — the live hot state, never cloned, never mutated;
   *   - `pendingApprovals()` — a projection over `readonlyState()` plus the process-request/ticket maps;
   *   - `sessions.inbox()` — a projection over the delivery store's own read paths. Its `requireWritable()`
   *     guard refuses only when the store is closed or unhealthy, which is caught here and degrades to
   *     "no inbox facts"; it never mutates and never persists.
   * No `flush()`, no telemetry append, no `save()`, no `git` command that changes a repository.
   *
   * Fail-open by contract, like the timeline: an unknown session, an unreadable journal, a missing `git`
   * binary or an unhealthy delivery store each degrade one section (or answer `available: false` with a
   * machine reason). The packet is always returned.
   */
  async workbenchSessionHandoff(
    sessionId: string,
    options: { recentTurns?: number; recentJobs?: number; includeWorkspace?: boolean } = {},
  ): Promise<SessionHandoffPacket> {
    const config = this.config.sessionTimeline;
    const sessionsDir = config?.sessionsDir;
    // PR-T19 M3: ONE normalized identity, used by all three reads.
    //
    // The ledger stores whichever spelling the caller dispatched under, and the DSH directory is
    // `session-<uuid>` while 1ACP's own `suggestedOriginSessionId` prefers that prefixed form. Matching
    // `jobs` by a normalized set but `approvals`/`inbox` by exact equality produced a self-contradictory
    // packet ("jobs in flight, but zero approvals and an empty inbox") for the very spelling this packet
    // recommends. Every read below therefore matches the SAME candidate set.
    const identity = new Set(sessionIdCandidates(sessionId));
    const matchesSession = (value: string | undefined): boolean => {
      if (!value) return false;
      if (identity.has(value)) return true;
      // `sessionIdCandidates` is total for valid ids, but a ledger row may hold any string; normalize it
      // the same way rather than assuming the row was written in a shape we recognise.
      return identity.has(resolveSessionHandoffId(value)) || identity.has(bareSessionId(value));
    };
    const jobs: SessionHandoffJobFacts[] = [];
    // M2: an unread section must SAY it was unread. Silently returning an empty list turns "the delivery
    // store is down" into "nothing is waiting for you", which is the one lie a takeover packet cannot
    // afford. Each read below records its own failure; the first one wins the reason.
    let ledgerAvailable = true;
    let ledgerReason: string | undefined;
    const noteUnreadable = (reason: string): void => {
      ledgerAvailable = false;
      ledgerReason ??= reason;
    };
    try {
      const state = this.ledger.readonlyState();
      // One pass over attempts so a job's execution cwd and child session cost O(1) each, not O(attempts).
      const attemptsByJob = new Map<string, LedgerAttempt[]>();
      for (const attempt of Object.values(state.attempts)) {
        const bucket = attemptsByJob.get(attempt.jobId) ?? [];
        bucket.push(attempt);
        attemptsByJob.set(attempt.jobId, bucket);
      }
      for (const job of Object.values(state.jobs)) {
        if (!matchesSession(job.originSessionId)) continue;
        const bucket = attemptsByJob.get(job.jobId) ?? [];
        const current = job.currentAttemptId ? bucket.find(attempt => attempt.attemptId === job.currentAttemptId) : undefined;
        const latest = current ?? [...bucket].sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''))).at(-1);
        const snapshotCwd = latest?.targetSnapshot && typeof latest.targetSnapshot.cwd === 'string' ? latest.targetSnapshot.cwd : undefined;
        const inputCwd = latest?.input && typeof (latest.input as { cwd?: unknown } | null)?.cwd === 'string'
          ? (latest.input as { cwd: string }).cwd : undefined;
        const cwd = job.stepRuntime?.cwd ?? snapshotCwd ?? inputCwd;
        const sessionLike = latest as (LedgerAttempt & { sessionId?: string }) | undefined;
        const childSessionId = latest?.backendRunRef?.sessionId ?? sessionLike?.sessionId;
        const acceptance = (state.acceptances?.[job.jobId] ?? []).at(-1);
        const gateStatus: SessionHandoffJobFacts['gateStatus'] = acceptance
          ? acceptance.reviewStatus === 'accepted' ? 'passed'
            : acceptance.reviewStatus === 'changes_requested' ? 'rejected' : 'pending'
          : 'none';
        const resultSummary = latest?.result?.resultSummary;
        jobs.push({
          jobId: job.jobId,
          ...(job.title ? { title: job.title } : {}),
          targetId: job.targetId,
          ...(cwd ? { cwd } : {}),
          executionStatus: job.executionStatus,
          ...(childSessionId ? { childSessionId } : {}),
          updatedAt: job.updatedAt,
          ...(job.createdAt ? { createdAt: job.createdAt } : {}),
          inFlightAttemptIds: job.inFlightAttemptIds,
          unresolvedAttemptIds: job.unresolvedAttemptIds,
          ...(typeof resultSummary === 'string' && resultSummary.trim() ? { resultSummary } : {}),
          gateStatus,
          ...(acceptance ? { reviewStatus: acceptance.reviewStatus } : {}),
        });
      }
    } catch { noteUnreadable('ledger_unavailable'); }

    let approvals: SessionHandoffApprovalFacts =
      { pendingProcessRequests: 0, openTicketProposals: 0, activeTickets: 0, items: [] };
    try {
      // M3: one query per candidate spelling, merged and deduped. A single exact query would miss every
      // row stored under the other spelling; the merge keeps the three counts honest.
      const seenItems = new Set<string>();
      const items: SessionHandoffApprovalItem[] = [];
      let pendingProcessRequests = 0, openTicketProposals = 0, activeTickets = 0;
      for (const candidate of identity) {
        const queue = this.pendingApprovals({ originSessionId: candidate, includeResolved: false, limit: 50 });
        pendingProcessRequests += queue.counts.pendingProcessRequests;
        openTicketProposals += queue.counts.openTicketProposals;
        activeTickets += queue.counts.activeTickets;
        for (const item of queue.processRequests) {
          const key = `process_request:${item.requestId}`;
          if (seenItems.has(key)) continue;
          seenItems.add(key);
          items.push({ kind: 'process_request', id: item.requestId, jobId: item.jobId,
            ...(item.title ? { title: item.title } : {}),
            ...(item.toolTitle ?? item.planContent ?? item.questions?.[0]?.question ? { summary: item.toolTitle ?? item.planContent ?? item.questions![0]!.question } : {}) });
        }
        for (const item of queue.ticketProposals) {
          const key = `ticket_proposal:${item.jobId}:${item.id}`;
          if (seenItems.has(key)) continue;
          seenItems.add(key);
          items.push({ kind: 'ticket_proposal', id: item.id, jobId: item.jobId,
            ...(item.title ? { title: item.title } : {}), ...(item.text ? { summary: item.text } : {}) });
        }
      }
      approvals = { pendingProcessRequests, openTicketProposals, activeTickets, items };
    } catch { noteUnreadable('approvals_unavailable'); }

    const inbox: SessionHandoffInboxMessage[] = [];
    try {
      // M3 again, and `messageId` dedupes across the candidate spellings: one thread must not be counted
      // twice just because both `session-<uuid>` and `<uuid>` were queried.
      const seenMessages = new Set<string>();
      for (const candidate of identity) {
        const view = this.sessions.inbox({ sessionId: candidate, pendingOnly: true, direction: 'received', limit: 50 });
        for (const item of view.items) {
          if (seenMessages.has(item.messageId)) continue;
          seenMessages.add(item.messageId);
          inbox.push({
            messageId: item.messageId,
            direction: item.direction === 'received' ? 'in' : 'out',
            peerSessionId: item.fromSessionId,
            ...(item.summary ? { summary: item.summary } : item.preview ? { summary: item.preview } : {}),
            expectsReply: item.expectsReply,
            createdAt: item.createdAt,
          });
        }
      }
    } catch { noteUnreadable('inbox_unavailable'); }

    return buildSessionHandoffPacket(sessionId, {
      jobs, approvals, inbox, ledgerAvailable, ...(ledgerReason ? { ledgerReason } : {}),
    }, {
      // Forward the directory ONLY when it was explicitly configured. Left unset, `session-handoff.ts`
      // searches the DSH hot store AND the cold archive through the reader's own `dshPaths()` — never a
      // `defaultSessionsDirectory()` fallback, which would ignore `DSH_SESSIONS_DIR` and hide every
      // cold-archived session (the PR-T10 invariant).
      ...(sessionsDir ? { sessionsDirectory: sessionsDir } : {}),
      ...(options.recentTurns === undefined ? {} : { recentTurns: options.recentTurns }),
      ...(options.recentJobs === undefined ? {} : { recentJobs: options.recentJobs }),
      ...(options.includeWorkspace === undefined ? {} : { includeWorkspace: options.includeWorkspace }),
    });
  }
  /**
   * One metadata read through a request-scoped cold-read budget (PR-T7 M3, made concurrency-safe in T10).
   *
   * A WARM reader-cache entry is free; a COLD read is charged once against `budget`. When the budget is
   * spent (or inactive) the caller gets `{}` and must fall back to ids. `budget` is a value owned by one
   * request, never gateway state, so concurrent requests cannot spend each other's allowance.
   */
  private async readSessionMetadataGated(
    sessionId: string,
    sessionsDir: string | undefined,
    budget: TelemetryColdReadBudget,
  ): Promise<SessionTimelineMetadata> {
    if (budget.active && !sessionMetadataIsCached(sessionId, sessionsDir)) {
      if (budget.used >= budget.limit) return {};
      budget.used += 1;
    }
    return readDshSessionMetadata(sessionId, {
      ...(sessionsDir ? { sessionsDirectory: sessionsDir } : {}),
    });
  }
  /** Read-only transcript from the stored A2A history of the job's attempts; the same scope check as the task detail. */
  workbenchChat(jobId: string, query: { limit?: number; before?: number } = {}) {
    this.workbenchTask(jobId);
    return pageChat(chatItems(this.state.jobs.filter(job => job.ledgerJobId === jobId)), query);
  }
  /** Only the dedicated HTTP workbench calls this; it is deliberately absent from the agent tool catalogue. */
  async decideWorkbenchReview(jobId: string, reviewId: string, input: unknown) {
    return this.workbench(async () => {
      if (this.closed) throw new Error('Gateway is closed');
      const scope = this.workbenchTask(jobId), config = this.config.workbench!;
      await this.advancingDeliveries.get(scope.currentAttemptId);
      const report = this.state.reportReviews?.[scope.currentAttemptId];
      if (report) return this.decideReportReview(report, reviewId, input);
      const run = this.state.pptDeliveries.runs[scope.currentAttemptId] as PptDeliveryRun | undefined;
      const review = run?.humanReviews?.find(item => item.reviewId === reviewId && item.jobId === jobId);
      if (!run || !review) throw new Error('Review not found in authorized task');
      const decision = humanReviewDecisionSchema.parse(input);
      const replay = review.history.some(item => item.clientRequestId === decision.clientRequestId);
      if (!replay && (run.cancellationRequestedAt || ['completed', 'failed', 'canceled'].includes(run.executionStatus))) {
        throw new HumanReviewError('already_decided', 'Task is no longer awaiting a human decision');
      }
      let currentDigest = run.scriptDigest ?? '';
      if (!replay && review.revision === scriptRevisionName(run)) {
        try { currentDigest = createHash('sha256').update(readFileSync(path.join(scriptDirectory(run), 'slide-script.json'))).digest('hex'); }
        catch { throw new HumanReviewError('version_conflict', 'The reviewed content snapshot is unavailable'); }
      }
      const result = decideHumanReview(review, decision, { id: config.reviewerId,
        ...(config.reviewerName ? { displayName: config.reviewerName } : {}), source: '1agents-web' },
      { attemptId: scope.currentAttemptId, revision: scriptRevisionName(run), digest: currentDigest });
      if (!result.idempotent) {
        const nextRun = { ...run, humanReviews: run.humanReviews!.map(item => item.reviewId === reviewId ? result.review : item) };
        const nextDeliveries = { ...this.state.pptDeliveries, runs: { ...this.state.pptDeliveries.runs, [run.attemptId]: nextRun } };
        atomicJson(this.stateFile, { ...this.state, pptDeliveries: nextDeliveries });
        this.state.pptDeliveries = nextDeliveries;
      }
      const current = this.state.pptDeliveries.runs[run.attemptId] as PptDeliveryRun;
      if (current.humanReviews?.some(item => item.resume?.status === 'pending')) void this.advanceDelivery(current).catch(() => {});
      return this.workbenchTask(jobId);
    });
  }
  /**
   * T2: the feature flag and dry-run are off unless explicitly enabled in the process environment.
   * Roots are the attempting job's own cwd plus the owner-declared readOnlyPaths; no project-wide
   * allow-rules file and no ambient filesystem roots are consulted.
   */
  private readonlyPolicyConfigFor(attempt: { input: unknown; targetSnapshot?: unknown }): ReadOnlyPolicyConfig {
    const flag = (value: string | undefined) => value === '1' || value?.toLowerCase() === 'true';
    const input = attempt.input;
    const snapshot = attempt.targetSnapshot as { cwd?: unknown } | undefined;
    const snapshotCwd = typeof snapshot?.cwd === 'string' ? snapshot.cwd : undefined;
    const inputCwd = input && typeof input === 'object' && typeof (input as { cwd?: unknown }).cwd === 'string'
      ? (input as { cwd: string }).cwd : undefined;
    const cwd = snapshotCwd ?? inputCwd;
    return {
      enabled: flag(process.env.ONEAGENTS_A2A_READONLY_AUTO_ALLOW),
      dryRun: flag(process.env.ONEAGENTS_A2A_READONLY_DRY_RUN),
      roots: [...(cwd ? [cwd] : []), ...declaredReadOnlyPaths(input)],
    };
  }
  /**
   * The audit root for one attempt: the attempt's own cwd (target snapshot, else its declared
   * input), never the gateway process cwd. A relative audit path must be relative to the
   * workspace the request actually ran in.
   */
  private auditRootForAttempt(attemptId: string): string {
    try {
      const attempt = this.ledger.getAttempt(attemptId);
      const snapshot = attempt.targetSnapshot as { cwd?: unknown } | undefined;
      if (typeof snapshot?.cwd === 'string' && snapshot.cwd) return snapshot.cwd;
      const input = attempt.input as { cwd?: unknown } | undefined;
      if (typeof input?.cwd === 'string' && input.cwd) return input.cwd;
    } catch { /* The attempt may be pruned; fall back to the gateway's own cwd. */ }
    return process.cwd();
  }
  /** Records a question or plan approval against the running attempt. The workbench token never travels in A2A metadata. */
  async openProcessRequest(jobId: string, input: unknown, options?: { isAborted?: () => boolean }) {
    return this.workbench(async () => {
      if (this.closed) throw new Error('Gateway is closed');
      const scope = this.workbenchTask(jobId);
      const parsed = processRequestCreateSchema.parse(input);
      if (parsed.jobId !== jobId) throw new ProcessRequestError('invalid', 'Process request job does not match the task');
      let attempt;
      try { attempt = this.ledger.getAttempt(parsed.attemptId); }
      catch { throw new ProcessRequestError('invalid', 'Process request attempt was not found'); }
      if (attempt.jobId !== jobId || attempt.attemptId !== scope.currentAttemptId) throw new ProcessRequestError('invalid', 'Process request attempt is not current');
      if (['completed', 'failed', 'canceled', 'rejected'].includes(scope.executionStatus)) throw new ProcessRequestError('already_decided', 'Task is no longer running');
      // Idempotency FIRST: a replayed requestId must resolve to the recorded request, and a
      // conflicting requestId must be refused BEFORE the policy layer can decide anything.
      if (parsed.requestId) {
        const existing = this.state.processRequests?.find(item => item.requestId === parsed.requestId);
        if (existing) {
          if (!sameProcessRequest(existing, parsed)) throw new ProcessRequestError('idempotency_conflict', 'requestId conflicts with a recorded process request');
          return projectProcessRequest(existing);
        }
        const auto = this.autoDecisions.get(parsed.requestId);
        if (auto && auto.request.jobId === jobId && auto.expiresAt > Date.now()) {
          if (!sameProcessRequest(auto.request, parsed)) throw new ProcessRequestError('idempotency_conflict', 'requestId conflicts with a recorded policy decision');
          return auto.request;
        }
      }
      // T2: evaluate before any card, notification or coach notice is created. A policy decision writes
      // only a redacted ledger audit (never a pending process request) and returns an already-answered
      // view so the waiting caller can resolve locally. Every failure branch stays on the human path.
      if (parsed.kind === 'permission') {
        const preliminary = createProcessRequest(parsed);
        const decision = await evaluateReadOnlyPermission(preliminary, this.readonlyPolicyConfigFor(attempt));
        if (decision.action !== 'escalate') {
          this.ledger.processEvent(jobId, attempt.attemptId, decision.action === 'allow' ? 'process.auto_allowed' : 'process.auto_allow_dry_run',
            { ...redactPermissionAudit({
              requestId: preliminary.requestId, jobId, attemptId: attempt.attemptId, kind: 'permission',
              toolTitle: preliminary.toolTitle, toolDetail: preliminary.toolDetail, toolKind: preliminary.toolKind,
              argv: preliminary.argv, paths: preliminary.paths, risk: preliminary.risk, escalation: preliminary.escalation,
              outcome: decision.action === 'allow' ? 'approved' : undefined,
              decidedBy: decision.action === 'allow' ? { kind: 'policy' } : undefined,
            }, this.auditRootForAttempt(attempt.attemptId)), reason: decision.reason });
          if (decision.action === 'allow') {
            const answered = answerProcessRequest(preliminary, {
              clientRequestId: `auto-policy:${preliminary.requestId}`, outcome: 'approved', decidedBy: { kind: 'policy' },
            }).request;
            this.rememberAutoDecision(answered);
            return answered;
          }
        }
      }
      const config = this.config.workbench;
      const created = createProcessRequest(parsed, undefined, config ? config.requestTimeoutMinutes * 60_000 : undefined);
      // After the slow workbench queue gives us the lock, the caller may already be gone.
      // Do not persist an orphan pending card, notify the desktop or enqueue a coach notice for it.
      if (options?.isAborted?.()) throw new ProcessRequestError('invalid', 'Client disconnected before the process request was recorded');
      this.writeProcessRequest(created);
      if (config?.desktopNotifications) {
        const what = created.kind === 'permission' ? `工具「${created.toolTitle}」等待批准` : created.kind === 'plan' ? '计划等待批准' : '问题等待回答';
        notifyDesktop(`任务工作台 · ${scope.title}`.slice(0, 120), `${what}，${config.requestTimeoutMinutes} 分钟内处理`.slice(0, 240), config.publicBaseUrl);
      }
      const noticePayload = {
        originSessionId: scope.originSessionId,
        jobId: created.jobId,
        attemptId: created.attemptId,
        requestId: created.requestId,
        title: scope.title,
        kind: created.kind,
        ...(created.toolTitle ? { toolTitle: created.toolTitle } : {}),
        ...(created.toolDetail ? { toolDetail: redactEventText(created.toolDetail) } : {}),
        ...(created.escalation ? { escalation: true } : {}),
        ...(created.planContent ? { planContent: created.planContent } : {}),
        ...(created.questions ? { questions: created.questions } : {}),
        deadlineAt: created.deadlineAt,
      };
      const rawJob = this.state.jobs.find(item => item.attemptId === created.attemptId);
      // The wakeup names its context: which job, which remote A2A task, and which approval is waiting,
      // so the receiving session can tell this `steer` apart from an unrelated chat turn.
      const correlation: MessageCorrelation = {
        job_id: created.jobId,
        ...(rawJob?.taskId ? { a2a_task_id: rawJob.taskId } : {}),
        pending_approval_id: created.requestId,
      };
      // P0.5 §5.4: a pending question/permission bubbles up the whole delegation chain, so a leaf task
      // never buries its human decision under a deep child session. Cycle-safe and hop-capped.
      const ancestors = this.ancestorJobsOf(created.jobId);
      const delegationChain = ancestors.map(item => ({ jobId: item.jobId, originSessionId: item.originSessionId }));
      const notifyOrigins = config?.notifyOriginOnProcessRequest !== false && this.sessions.healthy;
      if (notifyOrigins && this.sessions.hasBinding(scope.originSessionId)) {
        try {
          this.sessions.enqueue({
            originSessionId: scope.originSessionId,
            messageId: `process-request:${created.requestId}`,
            mode: 'steer',
            notice: { form: 'notice', summary: formatProcessRequestSummary(noticePayload) },
            text: formatProcessRequestNotice(noticePayload),
            correlation,
          });
        } catch { /* Best-effort origin wakeup must not hide the durable workbench request. */ }
      }
      if (notifyOrigins) {
        // One steer per DIFFERENT bound ancestor origin session: the direct parent already has one, and a
        // chain that reuses the same origin must not be woken twice for the same request.
        const notified = new Set([scope.originSessionId]);
        for (const ancestor of ancestors) {
          const origin = ancestor.originSessionId;
          if (notified.has(origin) || !this.sessions.hasBinding(origin)) continue;
          notified.add(origin);
          try {
            // Addressed TO the ancestor (its jobId is the hop target), but it names the task that
            // actually waits (`sourceJobId`), so the answer route and the reader are never misled.
            const ancestorPayload = { ...noticePayload, originSessionId: origin, jobId: ancestor.jobId,
              sourceJobId: created.jobId, ancestors: delegationChain };
            // SHOULD-2: the correlation must describe the ANCESTOR's own remote A2A task. Reusing the
            // leaf's `a2a_task_id` here would route the receiving session to the wrong task.
            const ancestorTaskId = this.state.jobs.find(item => item.attemptId === ancestor.currentAttemptId)?.taskId;
            this.sessions.enqueue({
              originSessionId: origin,
              messageId: `process-request:${created.requestId}:ancestor:${origin}`,
              mode: 'steer',
              notice: { form: 'notice', summary: formatProcessRequestSummary(ancestorPayload) },
              text: formatProcessRequestNotice(ancestorPayload),
              correlation: { job_id: ancestor.jobId, ...(ancestorTaskId ? { a2a_task_id: ancestorTaskId } : {}),
                pending_approval_id: created.requestId },
            });
          } catch { /* One unreachable ancestor must not stop the others. */ }
        }
        void this.sessions.reconcile().catch(() => {});
      }
      // Subscriber copies are deduplicated ACROSS the owner copy and every ancestor copy, so a session
      // subscribed at two levels of the chain still receives one notice.
      const subscriberTargets = new Set<string>();
      try {
        this.fanoutSubscribers({
          originSessionId: scope.originSessionId, jobId: created.jobId, caseId: scope.caseId, purpose: scope.purpose, targetId: scope.targetId,
          event: 'process_request', eventKey: `process:${created.requestId}`, status: created.kind, title: scope.title,
          summary: created.kind === 'permission' ? created.toolTitle : created.kind,
          processRequest: { requestId: created.requestId, kind: created.kind },
        }, subscriberTargets);
      } catch { /* Subscriber copies are optional and must not hide the durable request. */ }
      for (const ancestor of ancestors) {
        try {
          this.fanoutSubscribers({
            originSessionId: ancestor.originSessionId, jobId: ancestor.jobId, targetId: ancestor.targetId,
            ...(ancestor.caseId ? { caseId: ancestor.caseId } : {}), ...(ancestor.purpose ? { purpose: ancestor.purpose } : {}),
            event: 'process_request', eventKey: `process:${created.requestId}:ancestor:${ancestor.jobId}`, status: created.kind,
            ...(ancestor.title ? { title: ancestor.title } : {}),
            summary: created.kind === 'permission' ? created.toolTitle : created.kind,
            processRequest: { requestId: created.requestId, kind: created.kind },
            sourceJobId: created.jobId,
          }, subscriberTargets);
        } catch { /* Each ancestor copy is independent and optional. */ }
      }
      return created;
    });
  }
  /**
   * Remember one policy decision. The map is deliberately bounded: it lives only for the
   * lifetime of the waiting caller (the same window as the request it answers), and it is
   * capped so a long-lived gateway cannot grow it without limit. It is NOT persisted: a
   * restart drops the answered views and the caller falls back to the durable ledger audit.
   */
  private rememberAutoDecision(request: ProcessRequest): void {
    const now = Date.now();
    for (const [key, entry] of this.autoDecisions) {
      if (entry.expiresAt <= now) this.autoDecisions.delete(key);
    }
    while (this.autoDecisions.size >= AUTO_DECISION_LIMIT) {
      const oldest = this.autoDecisions.keys().next();
      if (oldest.done) break;
      this.autoDecisions.delete(oldest.value);
    }
    this.autoDecisions.set(request.requestId, { request, expiresAt: now + AUTO_DECISION_TTL_MS });
  }
  processRequest(jobId: string, requestId: string) {
    // A policy-approved request deliberately skipped the pending-card queue; its answered view is
    // served from memory so a caller that polls after `open` resolves without a human decision.
    const auto = this.autoDecisions.get(requestId);
    if (auto && auto.request.jobId === jobId) {
      if (auto.expiresAt <= Date.now()) { this.autoDecisions.delete(requestId); }
      else return auto.request;
    }
    const request = this.workbenchTask(jobId).processRequests.find(item => item.requestId === requestId);
    if (!request) throw new ProcessRequestError('not_found', 'Process request not found in authorized task');
    return request;
  }
  /** Completes the stored request. The caller must still finish the original userQuestions wait; this does not send another prompt. */
  async answerProcessRequest(jobId: string, requestId: string, input: unknown) {
    let stop: { origin: string; reason: string } | undefined;
    const task = await this.workbench(async () => {
      if (this.closed) throw new Error('Gateway is closed');
      const scope = this.workbenchTask(jobId);
      const stored = this.state.processRequests?.find(item => item.requestId === requestId && item.jobId === jobId);
      if (!stored) throw new ProcessRequestError('not_found', 'Process request not found in authorized task');
      const parsed = processRequestAnswerSchema.parse(input);
      const replay = stored.answer?.clientRequestId === parsed.clientRequestId;
      if (!replay) {
        // Fail closed on a stale card: the request's attempt is no longer the running one, or the page's
        // expected attempt/round no longer matches the live scope. A recorded idempotent replay skips this.
        if (scope.currentAttemptId !== stored.attemptId) throw new ProcessRequestError('stale', 'This process request belongs to a superseded attempt');
        if (parsed.expectedAttemptId !== undefined && parsed.expectedAttemptId !== scope.currentAttemptId) {
          throw new ProcessRequestError('stale', 'This process request attempt does not match the current attempt');
        }
        if (parsed.expectedRound !== undefined && scope.ticket?.round !== parsed.expectedRound) {
          throw new ProcessRequestError('stale', 'This process request round does not match the current ticket round');
        }
      }
      if (stored.status === 'pending' && Date.parse(stored.deadlineAt) <= Date.now() && stored.answer?.clientRequestId !== parsed.clientRequestId) {
        this.writeProcessRequest(expireProcessRequest(stored));
        if (this.sessions.healthy) try { this.sessions.acknowledgeProcessRequest(scope.originSessionId, requestId); } catch {}
        throw new ProcessRequestError('expired', 'This process request has expired');
      }
      let result;
      try { result = answerProcessRequest(stored, parsed); }
      catch (error) {
        if (error instanceof ProcessRequestError && error.code === 'expired' && stored.status === 'pending') {
          this.writeProcessRequest(expireProcessRequest(stored));
          if (this.sessions.healthy) try { this.sessions.acknowledgeProcessRequest(scope.originSessionId, requestId); } catch {}
        }
        throw error;
      }
      if (!result.idempotent) {
        this.writeProcessRequest(result.request);
        if (this.sessions.healthy) try { this.sessions.acknowledgeProcessRequest(scope.originSessionId, requestId); } catch {}
        // P0.5: a multi-hop bubble-up left the same warning in every ancestor session. Clearing only the
        // direct parent would leave stale "waiting" cards above it, so every ancestor copy is acknowledged.
        if (this.sessions.healthy) {
          for (const ancestor of this.ancestorJobsOf(stored.jobId)) {
            try { this.sessions.acknowledgeMessage(ancestor.originSessionId, `process-request:${requestId}:ancestor:${ancestor.originSessionId}`); } catch {}
          }
        }
        // PR-T1: the round was blocked on a person from `createdAt` until now. That wait is not execution
        // time, so it is accumulated and later subtracted from `executionMs`.
        const waitedMs = Date.parse(result.request.answer?.at ?? '') - Date.parse(stored.createdAt);
        if (Number.isFinite(waitedMs) && waitedMs > 0) {
          this.ledger.recordAttemptTiming(stored.attemptId, { addHumanWaitMs: Math.max(0, Math.round(waitedMs)) });
        }
      }
      const view = this.workbenchTask(jobId);
      // P0.5: one `process_request_resolved` per real decision (an idempotent replay broadcasts nothing),
      // fanned out to this task's subscribers AND its ancestors', so an external consumer such as the
      // :3082 page can clear/disable the inline card the moment a person answers.
      if (!result.idempotent) {
        const kind = result.request.kind, outcome = result.request.answer?.outcome ?? result.request.status;
        const decidedByKind = result.request.answer?.decidedBy?.kind;
        const summary = `${kind} ${outcome}${decidedByKind ? ` (${decidedByKind})` : ''}`;
        const answerPreview = this.processAnswerPreview(result.request);
        const targets = new Set<string>();
        const emit = (scopeOf: { originSessionId: string; jobId: string; caseId?: string; purpose?: string; targetId?: string; title?: string }) => {
          this.fanoutSubscribers({
            originSessionId: scopeOf.originSessionId, jobId: scopeOf.jobId, targetId: scopeOf.targetId,
            ...(scopeOf.caseId ? { caseId: scopeOf.caseId } : {}), ...(scopeOf.purpose ? { purpose: scopeOf.purpose } : {}),
            event: 'process_request_resolved', eventKey: `process-resolved:${requestId}`, status: result.request.status,
            ...(scopeOf.title ? { title: scopeOf.title } : {}), summary,
            processRequest: { requestId, kind, ...(result.request.answer?.outcome ? { outcome: result.request.answer.outcome } : {}),
              ...(decidedByKind ? { decidedByKind } : {}), ...(answerPreview ? { answerPreview } : {}) },
            sourceJobId: stored.jobId,
          }, targets);
        };
        try { emit({ originSessionId: view.originSessionId, jobId, caseId: view.caseId, purpose: view.purpose, targetId: view.targetId, title: view.title }); }
        catch { /* The decision is already durable; a subscriber copy is optional. */ }
        for (const ancestor of this.ancestorJobsOf(stored.jobId)) {
          try {
            emit({ originSessionId: ancestor.originSessionId, jobId: ancestor.jobId, caseId: ancestor.caseId,
              purpose: ancestor.purpose, targetId: ancestor.targetId, title: ancestor.title });
          } catch { /* Each ancestor copy is independent. */ }
        }
      }
      if (parsed.stopTask && !result.idempotent) stop = { origin: view.originSessionId,
        reason: `人工拒绝工具调用并停止任务${stored.toolTitle ? `（${stored.toolTitle.slice(0, 200)}）` : ''}${parsed.note ? `：${parsed.note}` : ''}` };
      return view;
    });
    // Recorded first, so the waiting agent sees the rejection before the cancel lands.
    if (!stop) return task;
    await this.cancelExecution(stop.origin, jobId, undefined, stop.reason);
    return this.workbenchTask(jobId);
  }
  /** A follow-up keeps its session's policy. A new task without one is one-shot. */
  private jobLifecycle(value: unknown, previous?: SessionLifecycle): SessionLifecycle {
    if (value === undefined && previous) return previous;
    return normalizeLifecycle(value, this.config.sessionLifecycle.persistentIdleTtlSeconds);
  }
  /**
   * P3. A persistent ACP session closes once the host confirms it is attached and idle and its
   * last turn ended more than idleTtlSeconds ago. Busy, INPUT_REQUIRED and unknown status stay open.
   */
  private async reconcileIdleSessions(): Promise<void> {
    const policy = this.config.sessionLifecycle;
    const now = this.now();
    if (now - this.idleScannedAt < policy.idleScanIntervalMs) return;
    this.idleScannedAt = now;
    const contexts = new Map<string, Job[]>();
    for (const job of this.state.jobs) {
      const key = `${job.originSessionId}\0${job.remote}\0${job.contextId}`;
      contexts.set(key, [...(contexts.get(key) ?? []), job]);
    }
    for (const jobs of contexts.values()) {
      if (this.closed) return;
      for (const job of jobs) if (taskState(job) === 'TASK_STATE_INPUT_REQUIRED') this.alertInputRequired(job, now);
      if (jobs.some(job => !terminal.has(taskState(job)))) continue;
      const job = jobs.at(-1)!;
      if (!isAcpAgentPreset(job.agentPreset) || !job.sessionId || job.sessionState === 'closed' || job.sessionState === 'closing' || job.sessionState === 'deleted') continue;
      const lifecycle = job.lifecycle ?? legacyLifecycle(policy.persistentIdleTtlSeconds);
      if (lifecycle.mode !== 'persistent' || lifecycle.idleTtlSeconds === 0) continue;
      const ttlMs = lifecycle.idleTtlSeconds * 1000;
      const endedAt = Date.parse(Task.fromJSON(job.task).status?.timestamp ?? '');
      if (!Number.isFinite(endedAt) || now - endedAt < ttlMs) continue;
      let status: { attached?: unknown; activeTurn?: unknown; lastUsedAt?: unknown };
      try { status = await this.postSession(job.remote, 'status', { sessionId: job.sessionId, contextId: job.contextId }, job.remoteEndpoint); }
      catch { continue; }
      if (status.attached !== true || status.activeTurn !== false) continue;
      const lastUsedAt = typeof status.lastUsedAt === 'string' ? Date.parse(status.lastUsedAt) : Number.NaN;
      if (Number.isFinite(lastUsedAt) && now - lastUsedAt < ttlMs) continue;
      // A context that already deferred a close waits out its backoff instead of retrying every scan.
      if (!this.contextCloseDue(job, 'idle-ttl')) continue;
      try { await this.performClose({ originSessionId: job.originSessionId, remote: job.remote, contextId: job.contextId }, 'idle-ttl'); }
      catch (error) {
        const code = error instanceof RemoteAgentError ? error.code : 'REMOTE_UNAVAILABLE';
        // A busy context is not a close failure: the session must stay open for the live job. The
        // close waits with a backoff and the context warns at most once a minute.
        if (code === 'SESSION_BUSY') {
          this.busyCloseDefers += 1;
          this.backoffContextClose(job, 'idle-ttl');
          this.warnContextClose(job, 'idle-ttl', code);
          continue;
        }
        this.countContextCloseFailure(job, 'idle-ttl');
        this.backoffContextClose(job, 'idle-ttl');
        this.warnContextClose(job, 'idle-ttl', code);
      }
    }
  }
  /** Warns once per INPUT_REQUIRED turn after the alert window. The process is never closed for this. */
  private alertInputRequired(job: Job, now: number): void {
    const since = Task.fromJSON(job.task).status?.timestamp ?? '';
    const sinceMs = Date.parse(since);
    if (!Number.isFinite(sinceMs) || now - sinceMs < this.config.sessionLifecycle.inputRequiredAlertSeconds * 1000) return;
    const key = `${job.taskId}\0${since}`;
    if (this.inputRequiredAlerts.has(key)) return;
    this.inputRequiredAlerts.set(key, { ...(job.sessionId ? { sessionId: job.sessionId } : {}), contextId: job.contextId, since });
    console.warn(`A2A input required for too long session=${job.sessionId ?? ''} context=${job.contextId} task=${job.taskId} since=${since}`);
  }
  /** Read-only lifecycle counts for /health. Close reasons and resumes are counted per context from saved jobs. */
  lifecycleReport() {
    const contexts = new Map<string, Job[]>();
    for (const job of this.state.jobs) {
      const key = `${job.originSessionId}\0${job.remote}\0${job.contextId}`;
      contexts.set(key, [...(contexts.get(key) ?? []), job]);
    }
    const closeReasons: Record<CloseReason, number> = { explicit: 0, 'one-shot': 0, 'idle-ttl': 0 };
    let resumes = 0;
    let busy = 0, processReleasePending = 0;
    for (const jobs of contexts.values()) {
      if (jobs.some(job => !terminal.has(taskState(job)))) busy += 1;
      const last = jobs.at(-1)!;
      if (last.closeReason) closeReasons[last.closeReason] += 1;
      if (last.processReleased === 'pending') processReleasePending += 1;
      for (const job of jobs) if (Task.fromJSON(job.task).metadata?.['1agents']?.resumed === true) resumes += 1;
    }
    const current = [...this.inputRequiredAlerts.entries()].filter(([key]) => {
      const job = this.state.jobs.find(item => item.taskId === key.split('\0')[0]);
      return job !== undefined && taskState(job) === 'TASK_STATE_INPUT_REQUIRED' && Task.fromJSON(job.task).status?.timestamp === key.split('\0')[1];
    }).map(([, alert]) => alert);
    return { busy, inputRequiredAlerts: current, closeReasons, resumes, closeFailures: this.closeFailures, busyCloseDefers: this.busyCloseDefers, processReleasePending };
  }
  private taskAcknowledged(job: Job, state: string): boolean {
    return this.state.notices.some(record => record.acknowledged === true && record.notice.taskId === job.taskId
      && record.notice.originSessionId === job.originSessionId && record.notice.state === state);
  }
  /**
   * Schedules ONE automatic close per CONTEXT, not per terminal job.
   *
   * A close is a context-wide decision: the session is shared by every job of the context, so it
   * closes only when EVERY job in it reached a terminal state. One INPUT_REQUIRED job still needs
   * the session, so the gateway must neither close it nor fight that job with a close request.
   *
   * Before, every terminal job of the same context queued its OWN close. Each attempt hit the
   * context-wide busy check and failed with SESSION_BUSY, which the old error path counted and
   * printed once per reconcile round — a fixed log line every 3s per stuck context.
   */
  private releaseOneShots(): void {
    const contexts = new Map<string, Job[]>();
    for (const job of this.state.jobs) {
      const key = `${job.originSessionId}\0${job.remote}\0${job.contextId}`;
      contexts.set(key, [...(contexts.get(key) ?? []), job]);
    }
    for (const jobs of contexts.values()) {
      if (this.closed) return;
      const states = jobs.map(job => taskState(job));
      if (!contextAllowsClose(states)) continue;
      const candidate = [...jobs].reverse().find(job => oneShotShouldClose(job.lifecycle, taskState(job), this.taskAcknowledged(job, taskState(job)), states));
      if (candidate) this.releaseOneShot(candidate);
    }
    this.pruneContextCloseState();
  }
  private releaseOneShot(job: Job): void {
    if (this.automaticCloseStopped.has(job.remote)) return;
    if (job.closeReason || job.sessionState === 'closed' || job.sessionState === 'closing' || job.sessionState === 'deleted') return;
    // The context gate: one live job in the context keeps the whole session open.
    if (!contextAllowsClose(this.contextStates(job))) return;
    const key = `${job.originSessionId}\0${job.remote}\0${job.contextId}\0one-shot`;
    if (this.closingSessions.has(key)) return;
    if (!this.contextCloseDue(job, 'one-shot')) return;
    const operation = this.finishClose(job).finally(() => {
      if (this.closingSessions.get(key) === operation) this.closingSessions.delete(key);
    });
    this.closingSessions.set(key, operation);
  }
  /**
   * The automatic one-shot close.
   *
   * SESSION_BUSY is NOT a close failure: the context still has a live job, so the session must stay
   * open for it. The close is deferred with an exponential backoff and the context warns at most
   * once a minute, instead of counting a failure and printing a line on every reconcile round.
   */
  private async finishClose(job: Job): Promise<void> {
    try {
      await this.performClose({ originSessionId: job.originSessionId, remote: job.remote, contextId: job.contextId }, 'one-shot');
      this.contextCloseState.delete(this.contextCloseKey(job));
    } catch (error) {
      const code = error instanceof RemoteAgentError ? error.code : 'REMOTE_UNAVAILABLE';
      if (code === 'SESSION_BUSY') {
        this.busyCloseDefers += 1;
        this.backoffContextClose(job, 'one-shot');
        this.warnContextClose(job, 'one-shot', code);
        return;
      }
      if (code === 'UNSUPPORTED') this.automaticCloseStopped.add(job.remote);
      else this.countContextCloseFailure(job, 'one-shot');
      this.backoffContextClose(job, 'one-shot');
      // The host has no such session, so there is nothing left to close. Record it once; retrying every reconcile never succeeds.
      if (code === 'SESSION_NOT_FOUND') {
        this.markClosed(this.jobsForClose({ originSessionId: job.originSessionId, remote: job.remote, contextId: job.contextId }), 'one-shot', 'pending');
      }
      this.warnContextClose(job, 'one-shot', code);
    }
  }
  /** The bookkeeping key of a context. A close is a context-wide decision, so its bookkeeping is too. */
  private contextCloseKey(job: Job): string {
    return `${job.originSessionId}\0${job.remote}\0${job.contextId}`;
  }
  /** The jobs of the context of `job`. */
  private contextJobs(job: Job): Job[] {
    return this.jobsForClose({ originSessionId: job.originSessionId, remote: job.remote, contextId: job.contextId });
  }
  /** Every task state in the context of `job`. */
  private contextStates(job: Job): string[] {
    return this.contextJobs(job).map(item => taskState(item));
  }
  /** A signature of the context's job states. When it changes, the old backoff no longer applies. */
  private contextSignature(job: Job): string {
    return this.contextJobs(job).map(item => `${item.taskId}\0${taskState(item)}`).sort().join('|');
  }
  /**
   * The bookkeeping record of a context. A changed job-state signature starts a fresh record, so the
   * next round re-evaluates the context instead of waiting out a backoff meant for the old situation.
   */
  private contextCloseRecord(job: Job): { signature: string; lastWarnAt: number; reasons: Map<CloseReason, { attempts: number; nextAt: number; counted: boolean }> } {
    const key = this.contextCloseKey(job);
    const signature = this.contextSignature(job);
    const state = this.contextCloseState.get(key);
    if (state && state.signature === signature) return state;
    // The warn throttle is per context, so it survives a state change; the backoff does not.
    const fresh = { signature, lastWarnAt: state?.lastWarnAt ?? Number.NEGATIVE_INFINITY, reasons: new Map<CloseReason, { attempts: number; nextAt: number; counted: boolean }>() };
    this.contextCloseState.set(key, fresh);
    return fresh;
  }
  /** The per-reason record inside a context record. */
  private contextReasonRecord(job: Job, reason: CloseReason): { attempts: number; nextAt: number; counted: boolean } {
    const record = this.contextCloseRecord(job);
    let reasonState = record.reasons.get(reason);
    if (!reasonState) {
      reasonState = { attempts: 0, nextAt: 0, counted: false };
      record.reasons.set(reason, reasonState);
    }
    return reasonState;
  }
  /** True when this context may try another automatic close now. */
  private contextCloseDue(job: Job, reason: CloseReason): boolean {
    const state = this.contextCloseState.get(this.contextCloseKey(job));
    if (!state) return true;
    if (state.signature !== this.contextSignature(job)) return true;
    const reasonState = state.reasons.get(reason);
    return !reasonState || this.now() >= reasonState.nextAt;
  }
  /** Waits before the next automatic close attempt of this context. */
  private backoffContextClose(job: Job, reason: CloseReason): number {
    const reasonState = this.contextReasonRecord(job, reason);
    reasonState.attempts += 1;
    reasonState.nextAt = this.now() + this.closeBackoffMs(reasonState.attempts);
    return reasonState.attempts;
  }
  /**
   * Counts a real close failure ONCE per episode. The episode ends when the context's job states
   * change, so a permanently broken context cannot inflate the counter on every reconcile round.
   */
  private countContextCloseFailure(job: Job, reason: CloseReason): void {
    const reasonState = this.contextReasonRecord(job, reason);
    if (reasonState.counted) return;
    reasonState.counted = true;
    this.closeFailures += 1;
  }
  /** At most one line per context per minute: a stuck context cannot flood the log. */
  private warnContextClose(job: Job, reason: CloseReason, code: string): void {
    const record = this.contextCloseRecord(job);
    const now = this.now();
    if (now - record.lastWarnAt < this.closeWarnIntervalMs) return;
    record.lastWarnAt = now;
    const attempts = record.reasons.get(reason)?.attempts ?? 0;
    console.warn(`A2A session close failed reason=${reason} session=${job.sessionId ?? ''} context=${job.contextId} task=${job.taskId} code=${code}${attempts > 1 ? ` attempts=${attempts}` : ''}`);
  }
  /** Exponential backoff for an automatic close that could not run yet. */
  private closeBackoffMs(attempts: number): number {
    return Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 10 * 60_000);
  }
  /** Drops the bookkeeping of contexts that no longer have jobs, so the map cannot grow for ever. */
  private pruneContextCloseState(): void {
    if (this.contextCloseState.size < 256) return;
    const live = new Set(this.state.jobs.map(job => this.contextCloseKey(job)));
    for (const key of this.contextCloseState.keys()) if (!live.has(key)) this.contextCloseState.delete(key);
  }
  private jobsForClose(input: { originSessionId: string; remote: string; taskId?: string; contextId?: string; sessionId?: string }): Job[] {
    const owned = this.state.jobs.filter(job => job.originSessionId === input.originSessionId && job.remote === input.remote);
    const sessionOf = (job: Job): string | undefined => job.sessionId ?? (Task.fromJSON(job.task).metadata?.['1agents']?.sessionId as string | undefined);
    if (input.taskId) {
      const job = owned.find(item => item.taskId === input.taskId);
      return job ? owned.filter(item => item.contextId === job.contextId) : [];
    }
    if (input.contextId) return owned.filter(item => item.contextId === input.contextId);
    return owned.filter(item => sessionOf(item) === input.sessionId);
  }
  private markClosed(jobs: Job[], reason: CloseReason, processReleased: true | 'pending', deleted = false): void {
    const closedAt = new Date().toISOString();
    const sessionState = deleted ? 'deleted' : processReleased === true ? 'closed' : 'closing';
    for (const job of jobs) {
      job.sessionState = sessionState;
      job.closedAt = closedAt;
      job.closeReason = reason;
      job.processReleased = processReleased;
    }
    this.save();
  }
  private async performClose(input: { originSessionId: string; remote: string; taskId?: string; contextId?: string; sessionId?: string; mode?: 'close' | 'delete'; force?: boolean }, reason: CloseReason) {
    const deleting = input.mode === 'delete';
    const jobs = this.jobsForClose(input);
    if (!jobs.length) throw new RemoteAgentError('SESSION_NOT_FOUND', 'Session not found for this origin session');
    const contexts = new Set(jobs.map(job => job.contextId));
    if (contexts.size !== 1) throw new RemoteAgentError('SESSION_CONFLICT', 'Session identifier matches more than one context');
    const contextId = jobs[0]!.contextId;
    if (jobs.every(job => job.sessionState === 'deleted' || (!deleting && (job.sessionState === 'closed' || job.sessionState === 'closing')))) {
      const sample = jobs[0]!;
      return { remote: input.remote, contextId, sessionId: sample.sessionId, state: sample.sessionState === 'deleted' ? 'deleted' as const : 'closed' as const, alreadyClosed: true,
        processReleased: sample.processReleased ?? 'pending', canceledTaskIds: [] as string[], ...(sample.agentPreset?.startsWith('oneagents-acp-') ? { acp: true } : sample.agentPreset ? { acp: false } : {}) };
    }
    const busy = jobs.filter(job => !terminal.has(taskState(job)));
    const canceledTaskIds: string[] = [];
    // SESSION_BUSY is a normal outcome, not a failure: the context still has a live job that needs
    // the session. An explicit close reports it to the caller; the automatic paths (one-shot, idle)
    // treat it as a deferral — no failure count, no per-round log, an exponential backoff — and the
    // close is retried once the context's job states change.
    if (busy.length && !input.force) throw new RemoteAgentError('SESSION_BUSY', 'Session is busy');
    if (busy.length && input.force) {
      for (const job of busy) {
        if (job.attemptId) this.ledger.requestCancellation(job.attemptId);
        try {
          const client = await this.client(job.remote, job.remoteEndpoint);
          this.update(job, await client.cancelTask(CancelTaskRequest.fromJSON({ id: job.taskId }), this.auth(job.remote)));
          canceledTaskIds.push(job.taskId);
        } catch (error) {
          if (error instanceof RemoteAgentError) throw error;
          if (!terminal.has(taskState(job))) throw new RemoteAgentError('SESSION_BUSY', 'Session is busy');
        }
      }
    }
    const sessionId = jobs.map(job => job.sessionId).find((value): value is string => typeof value === 'string' && value.length > 0);
    const state = deleting ? 'deleted' as const : 'closed' as const;
    if (!sessionId) {
      this.markClosed(jobs, reason, true, deleting);
      return { remote: input.remote, contextId, state, alreadyClosed: false, processReleased: true as const, canceledTaskIds, acp: false };
    }
    const result = await this.postSession(input.remote, deleting ? 'delete' : 'close', { sessionId, contextId }, jobs[0]!.remoteEndpoint) as { processReleased?: unknown; acp?: unknown; alreadyClosed?: unknown };
    const processReleased = result.processReleased === true ? true : 'pending';
    this.markClosed(jobs, reason, processReleased, deleting);
    return { remote: input.remote, contextId, sessionId, state, alreadyClosed: result.alreadyClosed === true,
      processReleased, canceledTaskIds, ...(typeof result.acp === 'boolean' ? { acp: result.acp } : {}) };
  }
  private async postSession(remote: string, action: 'close' | 'status' | 'delete', body: unknown, pinnedEndpoint?: string): Promise<Record<string, unknown>> {
    const configured = this.config.remotes[remote];
    const config = configured ? { ...configured, url: pinnedEndpoint ?? configured.url } : undefined;
    if (!config) throw new RemoteAgentError('REMOTE_UNAVAILABLE', 'Unknown remote');
    const client = await this.client(remote, config.url), card = await client.getAgentCard(this.auth(remote));
    const endpoint = card.supportedInterfaces.find(value => value.protocolBinding === 'JSONRPC')?.url;
    if (!endpoint) throw new RemoteAgentError('REMOTE_UNAVAILABLE', 'Remote does not advertise a JSONRPC endpoint');
    const url = new URL(endpoint);
    if (url.origin !== new URL(config.url).origin || url.username || url.password) throw new RemoteAgentError('REMOTE_UNAVAILABLE', 'Session endpoint must use the configured remote origin');
    url.pathname = `${url.pathname.replace(/\/$/, '')}/sessions/${action}`; url.search = ''; url.hash = '';
    const controller = new AbortController(); this.controllers.add(controller);
    try {
      const response = await fetch(url, { method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.token}` },
        body: JSON.stringify(body), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]) });
      const payload = await response.json().catch(() => ({})) as { error?: unknown; processReleased?: unknown; acp?: unknown; alreadyClosed?: unknown };
      if (response.status === 501 || payload.error === 'UNSUPPORTED') throw new RemoteAgentError('UNSUPPORTED', `Remote host does not support session ${action}`);
      if (!response.ok) {
        const code = payload.error === 'SESSION_NOT_FOUND' || payload.error === 'SESSION_BUSY' || payload.error === 'SESSION_CONFLICT' || payload.error === 'REMOTE_UNAVAILABLE'
          ? payload.error : 'REMOTE_UNAVAILABLE';
        throw new RemoteAgentError(code, code === 'SESSION_NOT_FOUND' ? 'Session not found for this origin session' : 'Remote session close failed');
      }
      return payload;
    } finally { this.controllers.delete(controller); }
  }
  /** Read-only ledger view. strict requests fail when the directory is unset or the ledger cannot be read. */
  async capacityReport(strict = false): Promise<(CapacityInspection & { processSlot: CapacityInspection['processSlot'] & { headWaitMs: number } }) | undefined> {
    if (!this.config.capacityDirectory) {
      if (strict) throw new Error('ACP capacity directory is not configured');
      return;
    }
    try {
      const governor = new CapacityGovernor({ directory: this.config.capacityDirectory });
      const queue = new CapacityQueue({ directory: this.config.capacityDirectory });
      const report = await governor.inspect();
      return { ...report, processSlot: { ...report.processSlot, headWaitMs: await queue.headWaitMs('process') } };
    } catch (error) {
      if (!strict) return;
      throw new Error(error instanceof Error && error.message.startsWith('ACP capacity') ? error.message : 'ACP capacity state is unavailable');
    }
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true; clearInterval(this.timer);
    // Step-1: a direct `new RemoteAgentGateway(...).close()` (tests, embedded use) must also end every
    // SSE stream, or the process keeps a live socket and a heartbeat timer forever.
    this.workbenchEvents.close();
    this.rooms?.close();
    await this.pm.close();
    // Exit is a durability boundary: persist any pending coalesced write before releasing storage. Best-effort:
    // a state directory already removed (teardown) must not turn close() into a throw.
    try { this.flush(); } catch { /* storage already gone */ }
    for (const controller of this.controllers) controller.abort();
    await this.projectDiscovery?.close();
    await this.workbenchQueue;
    // Close the session-delivery store (and its private SQLite connection, when enabled) BEFORE the
    // storage lease is released, so the durability boundary is still owned while the DB is checkpointed.
    await this.sessions.close();
    await Promise.allSettled([...this.refreshing.values(), ...this.operations, ...this.advancingDeliveries.values(), ...(this.reconciling ? [this.reconciling] : [])]);
    // Delivery promises release their controllers after abort; HTTP requests
    // may have already succeeded, so any retry keeps the stable notice ID.
    try { this.flush(); } catch { /* storage already gone */ }
    // Close the storage backend (checkpointing and closing gateway.sqlite) BEFORE releasing the lease so the
    // durability boundary is still owned while the database is finalized.
    try { this.storage.close(); } catch { /* best effort on teardown */ }
    this.lease.close();
  }
}

async function body(req: IncomingMessage): Promise<unknown> {
  let length = 0; const chunks: Buffer[] = [];
  for await (const data of req) {
    length += data.length;
    if (length > 1024 * 1024) throw new Error('Request body too large');
    chunks.push(Buffer.from(data));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function json(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data));
}
const ARTIFACT_TYPES: Record<string, string> = { md: 'text/markdown', txt: 'text/plain', csv: 'text/csv', json: 'application/json', html: 'text/html',
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav' };
/** The manifest's media type when well formed, else one from the extension; text is always served as UTF-8. */
function artifactContentType(name: string, declared?: string): string {
  const type = declared && /^[a-z0-9][\w.+-]*\/[\w.+-]+$/i.test(declared) ? declared.toLowerCase()
    : ARTIFACT_TYPES[path.extname(name).slice(1).toLowerCase()] ?? 'application/octet-stream';
  return type.startsWith('text/') ? `${type}; charset=utf-8` : type;
}
function authenticated(req: IncomingMessage, token: string): boolean {
  const expected = Buffer.from(`Bearer ${token}`), supplied = Buffer.from(req.headers.authorization ?? '');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
/** Publishing, review decisions and handoff decisions are a person's acts, made on the workbench page. */
const PAGE_ONLY_ROUTES = [/^\/workbench\/agents\/[^/]+\/publish$/, /^\/workbench\/tasks\/[^/]+\/reviews\/[^/]+\/decisions$/, /^\/workbench\/tasks\/[^/]+\/continue$/, /^\/workbench\/tasks\/[^/]+\/acceptance$/,
  /^\/workbench\/cases\/[^/]+\/handoffs\/[^/]+\/decisions$/, /^\/workbench\/cases\/[^/]+\/routes\/[^/]+\/decisions$/,
  /^\/workbench\/tasks\/[^/]+\/ticket\/proposals\/[^/]+$/,
  /^\/workbench\/tasks\/[^/]+\/steps\/[^/]+\/decide$/, /^\/workbench\/tasks\/[^/]+\/steps\/[^/]+\/recover$/, /^\/workbench\/tasks\/[^/]+\/steps\/[^/]+\/rollback$/,
  /^\/workbench\/workflows\/[^/]+\/versions\/promote$/, /^\/workbench\/workflows\/[^/]+\/versions\/rollback$/,
  /^\/workbench\/rooms\/[^/]+\/posts$/, /^\/workbench\/activity\/decisions\/[^/]+$/,
  /^\/workbench\/pm\//];

/**
 * PR-T3 read-only telemetry routes: how many traces one request may project, and the default.
 *
 * Each listed trace is projected on its own (its edges are read per trace), so this is the request's
 * work bound, not just a page size. The cap keeps a 20k-job ledger from turning one GET into 20k
 * projections; the total count is still reported so the page can say what it did not show.
 */
const TELEMETRY_TRACE_LIST_MAX = 200;
const TELEMETRY_TRACE_LIST_DEFAULT = 50;
/** Hard cap on COLD (not-yet-cached) session-metadata reads a list/spectrum request may make. */
const TELEMETRY_COLD_READ_BUDGET = 24;
/** PR-T17: how many distinct revision pages the projection cache keeps, and how long each lives. */
const TELEMETRY_PAGE_CACHE_MAX_ENTRIES = 8;
const TELEMETRY_PAGE_CACHE_TTL_MS = 10_000;

/**
 * PR-T17: one memoized projection pass, shared by `/traces` and `/sessions`.
 *
 * `projections` is the exact object array both routes derive from, so the list row and the spectrum row
 * can never be computed two different ways. Never hand a caller the cached instance: use
 * {@link cloneTelemetryProjectionPage}.
 */
interface TelemetryProjectionPage {
  summaries: TraceSummary[];
  projections: TraceTopologyProjection[];
  total: number;
  limit: number;
}

/**
 * A caller-owned copy of a cached page.
 *
 * `structuredClone` would throw on the projection's non-cloneable members if any were ever added, and a
 * JSON round-trip would drop `undefined`-valued keys the contract relies on being ABSENT. Both are wrong
 * here, so the clone is explicit: arrays are new, and every nested object/array inside a projection is
 * copied one level deep, which is all the routes ever mutate (sorting `traces`, annotating rows).
 */
function cloneTelemetryProjectionPage(page: TelemetryProjectionPage): TelemetryProjectionPage {
  return {
    summaries: page.summaries.map(summary => ({
      ...summary,
      ...(summary.sessionTitles ? { sessionTitles: { ...summary.sessionTitles } } : {}),
    })),
    projections: page.projections.map(projection => cloneTraceTopologyProjection(projection)),
    total: page.total,
    limit: page.limit,
  };
}

/** Deep-enough copy of one projection: new arrays and new plain objects at every level, no shared rows. */
function cloneTraceTopologyProjection(projection: TraceTopologyProjection): TraceTopologyProjection {
  return {
    ...projection,
    nodes: projection.nodes.map(node => ({
      ...node,
      attempts: node.attempts.map(attempt => ({ ...attempt, durations: { ...attempt.durations },
        ...(attempt.timing ? { timing: { ...attempt.timing } } : {}),
        ...(attempt.metrics ? { metrics: { ...attempt.metrics } } : {}) })),
    })),
    edges: projection.edges.map(edge => ({ ...edge })),
    concurrencyGroups: projection.concurrencyGroups.map(group => ({ ...group, jobIds: [...group.jobIds] })),
    timingSummary: { ...projection.timingSummary },
    sessionProfiles: projection.sessionProfiles.map(profile => ({ ...profile })),
    ...(projection.sessionTitles ? { sessionTitles: { ...projection.sessionTitles } } : {}),
  };
}

/**
 * One request's cold-metadata allowance (PR-T10).
 *
 * A plain mutable value, deliberately NOT gateway state: session metadata reads became async, so an
 * instance-level counter would be shared by every in-flight request and two concurrent
 * `/workbench/telemetry/traces` calls would spend — and reset — each other's budget. Each page creates
 * its own; a single-trace detail view passes {@link inactiveColdReadBudget}.
 */
interface TelemetryColdReadBudget {
  active: boolean;
  used: number;
  limit: number;
}

/** The "no budget" value: unlimited reads, nothing charged. Used by single-trace detail paths. */
function inactiveColdReadBudget(): TelemetryColdReadBudget {
  return { active: false, used: 0, limit: 0 };
}
/**
 * How many cross-session messages ONE session timeline may carry.
 *
 * A long-lived coordinator can exchange thousands of messages with its peers; the branch tree only has
 * room to badge a handful per row, and an unbounded list would both bloat the response and make the
 * per-request peer-title reads unbounded. The oldest-to-newest store order is preserved, so the cap
 * keeps the EARLIEST exchanges — the ones that shaped the session — rather than an arbitrary slice.
 */
const WORKBENCH_TIMELINE_MAX_MESSAGES = 200;

/**
 * PR-D1: how many scoped jobs one gate-evidence read may materialize.
 *
 * `LedgerJobView` clones a job's attempts and acceptance history, so an unbounded walk over a large
 * ledger would make a diagnostic GET expensive. 120 comfortably covers a coordinator session; the
 * packet itself keeps only the newest 40 in `jobs` and reports the rest as `truncatedJobs`.
 */
const GATE_EVIDENCE_MAX_SCANNED_JOBS = 120;
/** How many distinct traces one gate-evidence read may query telemetry for. */
const GATE_EVIDENCE_MAX_TRACES = 50;
/** Character budgets for the in-process trajectory behind `/distill-evidence`. */
const DISTILL_TRAJECTORY_BRIEF_MAX_CHARS = 24_000;
const DISTILL_TRAJECTORY_FULL_MAX_CHARS = 96_000;

/** One bounded, redacted trajectory for the dual-source distill route. */
export interface DistillTrajectoryProjection {
  schemaVersion: string;
  view: 'handoff' | 'brief' | 'full';
  redacted: boolean;
  redactionCount: number;
  session: {
    id: string;
    provider: string;
    workspace?: string;
    title?: string;
    createdAt?: string;
    updatedAt?: string;
    sizeBytes?: number;
  };
  stats: SessionTrajectory['stats'];
  goal: string;
  deliverables: string[];
  pitfalls: string[];
  delegations: DelegationRecord[];
  truncated: boolean;
  charBudget: number;
  charCount: number;
  /** Already redacted and character-budgeted by the reader. */
  markdown: string;
}

/** The dual-source answer: redacted trajectory + authoritative gate evidence. */
export interface SessionDistillEvidence {
  schemaVersion: 1;
  sessionId: string;
  trajectory?: DistillTrajectoryProjection;
  /** Machine code, present only when the trajectory was requested but unreadable. */
  trajectoryUnavailableReason?: string;
  /** `true` when the caller asked for ledger-only evidence (`includeTrajectory=false`). */
  trajectorySkipped?: true;
  gateEvidence: GateEvidencePacket;
}

/**
 * Copy the reader's trajectory into the route's bounded shape.
 *
 * `turns`/`steps`/`todos`/`messages`/`commits` are intentionally NOT copied: the redacted `markdown`
 * already carries the process outline, and the structured gate facts come from the ledger, so
 * duplicating them here would only inflate the response.
 */
function projectDistillTrajectory(trajectory: SessionTrajectory): DistillTrajectoryProjection {
  const session = trajectory.session;
  return {
    schemaVersion: trajectory.schemaVersion,
    view: trajectory.view,
    redacted: trajectory.redacted,
    redactionCount: trajectory.redactionCount,
    session: {
      id: session.id,
      provider: session.provider,
      ...(session.workspace ? { workspace: session.workspace } : {}),
      ...(session.title ? { title: session.title } : {}),
      ...(session.createdAt ? { createdAt: session.createdAt } : {}),
      ...(session.updatedAt ? { updatedAt: session.updatedAt } : {}),
      ...(session.sizeBytes === undefined ? {} : { sizeBytes: session.sizeBytes }),
    },
    stats: trajectory.stats,
    goal: trajectory.goal,
    deliverables: trajectory.deliverables,
    pitfalls: trajectory.pitfalls,
    // CR-M2: never echo the reader's array verbatim. The reader redacts rendered `title`/`purpose` but
    // NOT the structured `jobId`, so a credential copied out of a tool result would otherwise reach the
    // HTTP response (and any log in front of it). Reuse the frozen pack's ONE whitelist instead.
    delegations: sanitizeDelegations(trajectory.delegations),
    truncated: trajectory.truncated,
    charBudget: trajectory.charBudget,
    charCount: trajectory.charCount,
    markdown: trajectory.markdown,
  };
}

/** Render the dual-source answer as one Markdown document (trajectory first, gate evidence second). */
export function formatSessionDistillEvidenceMarkdown(evidence: SessionDistillEvidence): string {
  const lines: string[] = [];
  lines.push('# 会话双源蒸馏证据', '');
  lines.push(`- 会话：\`${evidence.sessionId}\``);
  lines.push(`- schemaVersion：${evidence.schemaVersion}`);
  lines.push('');
  lines.push('## 源一：脱敏轨迹（@1agents/session-reader）', '');
  if (evidence.trajectory) {
    lines.push(`- view：${evidence.trajectory.view}；redacted：${evidence.trajectory.redacted ? '是' : '否'}；脱敏命中：${evidence.trajectory.redactionCount}`);
    if (evidence.trajectory.session.title) lines.push(`- 标题：${evidence.trajectory.session.title}`);
    if (evidence.trajectory.session.workspace) lines.push(`- 工作区：${evidence.trajectory.session.workspace}`);
    lines.push('', evidence.trajectory.markdown, '');
  } else if (evidence.trajectorySkipped) {
    lines.push('_（本次未请求轨迹：`includeTrajectory=false`）_', '');
  } else {
    lines.push(`_（轨迹不可用：${evidence.trajectoryUnavailableReason ?? 'unknown'}）_`, '');
  }
  lines.push('## 源二：门禁证据（1ACP 权威账本）', '');
  lines.push(formatGateEvidenceMarkdown(evidence.gateEvidence));
  return lines.join('\n');
}

/**
 * Bucket an already-read edge list by `traceId`, preserving the store's own order inside each bucket.
 *
 * The telemetry store returns edges oldest-first, and `projectTraceTopology` sorts by `recordedAt`
 * anyway, so grouping must not reorder: this is a pure partition, not a second sort. One read feeds
 * every trace in the request, which is what removes the per-trace store scan.
 */
function groupEdgesByTrace(edges: readonly TopologyEdge[]): Map<string, TopologyEdge[]> {
  const byTrace = new Map<string, TopologyEdge[]>();
  for (const edge of edges) {
    const bucket = byTrace.get(edge.traceId);
    if (bucket) bucket.push(edge); else byTrace.set(edge.traceId, [edge]);
  }
  return byTrace;
}
/** A workflow read/decision failure keeps its status (400/403/404/409); anything else stays a 500. */
function workflowErrorReply(res: ServerResponse, error: unknown): void {
  if (error instanceof WorkflowError) return void json(res, error.status, { error: 'workflow_error', message: error.message });
  if (error instanceof z.ZodError) return void json(res, 400, { error: 'Invalid workbench parameters' });
  throw error;
}
function relayedFromPage(req: IncomingMessage, secret: string | undefined): boolean {
  if (!secret) return false;
  const expected = Buffer.from(secret), supplied = Buffer.from(String(req.headers['x-workbench-page-relay'] ?? ''));
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
async function listen(server: http.Server, port: number, host: string): Promise<number> {
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  return (server.address() as AddressInfo).port;
}
/** Only a missing bind address is retried. A busy port or a permission error is a bad configuration. */
export function isRetryableCallbackBindError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'EADDRNOTAVAIL';
}
/** Keeps trying `bind` after EADDRNOTAVAIL. Any other error rejects without another sleep. */
export async function retryCallbackBind(options: {
  bind: () => Promise<void>;
  signal: AbortSignal;
  onPending: (error: unknown, at: string) => void;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  initialDelayMs?: number;
  maxDelayMs?: number;
}): Promise<void> {
  const sleep = options.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
  let waitMs = options.initialDelayMs ?? 1000;
  const maxDelayMs = options.maxDelayMs ?? 30_000;
  for (;;) {
    options.signal.throwIfAborted();
    try {
      await options.bind();
      return;
    } catch (error) {
      if (!isRetryableCallbackBindError(error)) throw error;
      options.onPending(error, new Date().toISOString());
      await sleep(waitMs, options.signal);
      waitMs = Math.min(waitMs * 2, maxDelayMs);
    }
  }
}
async function stop(server: http.Server): Promise<void> {
  server.closeIdleConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}
// The node rejects the whole registration when a method descriptor breaks its
// contract, and its HTTP reason hides the offending method. Mirror the rule
// here so the operator learns which method to fix.
export function methodContractViolations(methods: Record<string, { description?: unknown; parameters?: unknown; returns?: unknown }>): string[] {
  return Object.entries(methods).flatMap(([name, method]) => {
    const description = typeof method?.description === 'string' ? method.description.trim() : '';
    const parameters = method?.parameters as { type?: unknown } | undefined;
    if (!description) return [`method "${name}" requires a non-empty description`];
    if (!parameters || typeof parameters !== 'object' || parameters.type !== 'object') {
      return [`method "${name}" parameters must be an object schema with type: "object"`];
    }
    // `returns` stays optional, but a declared one must be a real object schema.
    // dsh-superagent validates the value against it with a light Draft 2020-12
    // subset that never expands `$ref`, so a reference is a broken contract.
    if (method.returns !== undefined) {
      const returns = method.returns;
      if (!isPlainSchemaObject(returns) || Object.keys(returns).length === 0 || returns.type !== 'object') {
        return [`method "${name}" returns must be a non-empty object schema with type: "object"`];
      }
      const reference = firstSchemaReference(returns);
      if (reference) return [`method "${name}" returns must not use ${reference}; consumers do not expand schema references`];
    }
    return [];
  });
}

function isPlainSchemaObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** The first `$ref` / `$defs` / `definitions` key anywhere in a schema, as a dotted path. */
function firstSchemaReference(schema: unknown, at = ''): string | undefined {
  if (!isPlainSchemaObject(schema)) return Array.isArray(schema) ? schema.flatMap((item, index) => firstSchemaReference(item, `${at}[${index}]`)).find(Boolean) : undefined;
  for (const [key, value] of Object.entries(schema)) {
    const path = at ? `${at}.${key}` : key;
    if (key === '$ref' || key === '$defs' || key === 'definitions') return path;
    const nested = firstSchemaReference(value, path);
    if (nested) return nested;
  }
  return undefined;
}

/**
 * The L0 0.10.0 `Service` this gateway reports — to the local DreamMate node through `POST /services`
 * and to anyone reading `GET /manifest` — built from one definition so the two can never disagree.
 *
 * It carries the *real* listening port (including the ephemeral one a `port: 0` test binds), the
 * method contracts with their `returns`, and nothing else: no remote URL, token, cookie or state path.
 */
export interface GatewayServiceManifest {
  id: 'a2a-gateway';
  name: string;
  kind: 'agent_runtime';
  execution: 'http';
  /** The port the HTTP server really bound, never the configured `0` of a test. */
  port: number;
  reachability: 'localhost';
  health: string;
  access: { protocol: 'http'; base_url: string; endpoint: string }[];
  capabilities: string[];
  methods: Record<string, { description: string; parameters: Record<string, unknown>; returns?: Record<string, unknown> }>;
  metadata: { local_only_methods: string[] };
}

export function buildGatewayServiceManifest(port: number): GatewayServiceManifest {
  return {
    id: 'a2a-gateway',
    name: 'DSH 远端智能体',
    kind: 'agent_runtime',
    execution: 'http',
    port,
    reachability: 'localhost',
    health: '/health',
    access: [{ protocol: 'http', base_url: `http://127.0.0.1:${port}`, endpoint: '/invoke' }],
    capabilities: Object.keys(REMOTE_AGENT_METHODS),
    methods: REMOTE_AGENT_METHODS,
    metadata: { local_only_methods: [...Object.keys(TARGET_METHODS), ...Object.keys(DISCOVERY_METHODS), ...Object.keys(EXEMPLAR_METHODS)] },
  };
}

/**
 * Human-readable, redacted description of Zod issues for the `/invoke` 400 response.
 *
 * The issue shape follows Zod v4 (the pinned dependency), NOT the v3 shape:
 *   - `invalid_type` carries `expected` only; a MISSING required field is only visible in `message`
 *     ("...received undefined"), because v4 dropped `issue.received`.
 *   - an enum failure is `invalid_value` with the allowed `values` (v3 used `invalid_enum_value`
 *     plus `issue.options`).
 *   - a string-format failure is `invalid_format` with `format` (v3 used `invalid_string` plus
 *     `issue.validation`).
 *   - `too_small` / `too_big` carry `origin` plus `minimum` / `maximum` (v3 used `issue.type`).
 *
 * The output names the field path, whether a value is MISSING, the allowed enum values and the
 * violated bound. It never echoes a caller-supplied VALUE: `issue.input` is never read, and any
 * caller string value that appears inside a developer-authored custom message is masked.
 */
interface InvokeIssueLike {
  path: readonly PropertyKey[];
  code: string;
  message?: string;
  expected?: unknown; values?: unknown; format?: unknown;
  origin?: unknown; minimum?: unknown; maximum?: unknown; keys?: unknown; divisor?: unknown;
}
/** The noun a bound violation talks about, per Zod v4 `origin`. */
function boundNoun(origin: unknown): string {
  switch (String(origin)) {
    case 'string': return 'string length';
    case 'array': return 'array length';
    case 'set': return 'set size';
    case 'number': case 'int': return 'number';
    case 'bigint': return 'bigint';
    case 'date': return 'date';
    case 'file': return 'file size';
    default: return String(origin);
  }
}
/**
 * Mask EVERY caller-provided string that appears in a diagnostic before it is returned. Values are
 * applied longest-first so a long value is fully masked before any of its substrings is considered.
 */
function maskCallerValues(text: string, callerValues: readonly string[]): string {
  let masked = text;
  for (const value of callerValues) {
    if (value.length >= 4 && masked.includes(value)) masked = masked.split(value).join('[redacted]');
  }
  return masked;
}
/**
 * Render all Zod v4 issues, then mask EACH detail and cap the assembled text only afterwards.
 * Truncating before masking can leave a long caller value partially echoed, so the order is fixed:
 * render -> mask (full text) -> truncate. This covers `custom` messages, `unrecognized_keys` names
 * and any future code path that quotes caller input; the field path itself is kept intact.
 */
export function describeInvokeIssues(issues: readonly InvokeIssueLike[], callerValues: readonly string[] = [], limit = 6, maxChars = 1200): string {
  const describe = (issue: InvokeIssueLike): [string, string] => {
    const path = issue.path.length ? issue.path.map(key => String(key)).join('.') : '<root>';
    switch (issue.code) {
      case 'invalid_type': {
        // Zod v4 has no `received`; a missing required field only shows up in the message.
        const missing = typeof issue.message === 'string' && /received undefined/i.test(issue.message);
        return [path, `expected ${String(issue.expected)}${missing ? ' (missing)' : ''}`];
      }
      case 'invalid_value':
        return [path, `expected one of ${Array.isArray(issue.values) ? issue.values.map(value => JSON.stringify(value) ?? String(value)).join(' | ') : ''}`];
      case 'invalid_format':
        return [path, `invalid format (${String(issue.format)})`];
      case 'too_small':
        return [path, `${boundNoun(issue.origin)} below minimum ${String(issue.minimum)}`];
      case 'too_big':
        return [path, `${boundNoun(issue.origin)} above maximum ${String(issue.maximum)}`];
      case 'unrecognized_keys':
        // Do NOT truncate the key here: masking must see the full caller-provided value first.
        return [path, `unexpected field(s) ${Array.isArray(issue.keys) ? issue.keys.slice(0, 8).map(key => String(key)).join(', ') : ''}`];
      case 'not_multiple_of':
        return [path, `not a multiple of ${String(issue.divisor)}`];
      case 'invalid_union':
        return [path, 'no union member matched'];
      case 'custom':
        return [path, typeof issue.message === 'string' ? issue.message : 'custom validation failed'];
      default:
        return [path, issue.code];
    }
  };
  const rendered = issues.slice(0, limit)
    .map(issue => {
      const [path, detail] = describe(issue);
      return `${path}: ${maskCallerValues(detail, callerValues)}`;
    })
    .join('；');
  const suffix = issues.length > limit ? `；另有 ${issues.length - limit} 项` : '';
  return `${rendered}${suffix}`.slice(0, maxChars);
}

/**
 * Collect caller-supplied STRING values AND OBJECT KEYS from one request so no echoed detail can
 * leak a prompt, a token or a hostile key name. Strategy: recurse through arrays and objects to
 * depth 16, collect up to 256 distinct strings of length >= 4 (shorter strings cannot carry a
 * prompt/token and would corrupt schema diagnostics), and return them longest-first so a long value
 * is masked before any of its substrings. Nothing here is logged or returned verbatim.
 */
export function collectCallerStrings(params: unknown, limit = 256, maxDepth = 16): string[] {
  const found = new Set<string>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > maxDepth || found.size >= limit) return;
    if (typeof value === 'string') { if (value.length >= 4) found.add(value); return; }
    if (Array.isArray(value)) { for (const item of value) visit(item, depth + 1); return; }
    if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        if (key.length >= 4) found.add(key);
        visit(item, depth + 1);
      }
    }
  };
  visit(params, 0);
  return [...found].sort((a, b) => b.length - a.length);
}

export async function serveA2AGateway(input: A2AGatewayConfig, options: { report?: boolean; now?: () => number;
  /** SSE hub tuning for `GET /workbench/events`; tests pin a small budget, production keeps the defaults. */
  workbenchEvents?: { bufferSize?: number; maxStreams?: number; heartbeatMs?: number };
  /** Step 2 room debounce; tests set 0, production uses 2,000 ms. */
  roomDebounceMs?: number;
  onInvokeRejected?: (audit: { status: 400; method: string; originSessionId?: string; kind: string; issues?: { path: string; code: string }[]; summary?: string }) => void } = {}) {
  const gateway = new RemoteAgentGateway(input, { ...(options.now ? { now: options.now } : {}),
    ...(options.workbenchEvents ? { workbenchEvents: options.workbenchEvents } : {}),
    ...(options.roomDebounceMs !== undefined ? { roomDebounceMs: options.roomDebounceMs } : {}),
    ...(options.onInvokeRejected ? { onInvokeRejected: options.onInvokeRejected } : {}) });
  const workbenchUi = gateway.config.workbench ? new WorkbenchUi(gateway.config.workbench.token) : undefined;
  const callbackHealth: { state?: 'pending' | 'listening' } = {};
  // Only known after `listen()`; `GET /manifest` reports the port the socket really bound.
  let manifestPort: number | undefined;
  const server = http.createServer((req, res) => { void (async () => {
    // P1: the catch-all below must be able to name the rejected method without ever reading raw params or
    // a prompt. Only the method string and a derived originSessionId are captured for the redacted audit.
    let rejectedMethod: string | undefined;
    let rejectedOriginSessionId: string | undefined;
    // Caller string values kept ONLY to mask a value that a developer-authored custom message may
    // quote. They are never logged and never returned in the body.
    let rejectedCallerStrings: string[] = [];
    try {
      if (req.method === 'GET' && req.url === '/health') {
        const slots = await gateway.capacityReport();
        const healthy = gateway.storageHealthy && gateway.sessions.healthy;
        // The reconcile watchdog is a DEGRADATION signal, not a liveness failure: a stalled main loop reports
        // `degraded` in the body while only unavailable storage/session delivery may flip the HTTP status to 503.
        const reconcile = gateway.reconcileHealth();
        return json(res, healthy ? 200 : 503, {
          // Degraded is the reconcile verdict too (stall OR a repeated phase timeout), not just the liveness one.
          status: healthy && reconcile.status === 'ok' ? 'ok' : 'degraded', service: 'a2a-gateway', remotes: Object.keys(gateway.config.remotes),
          sessionDelivery: gateway.sessions.healthy ? 'ok' : 'storage-unavailable',
          ...(healthy ? {} : { storage: 'storage-unavailable' }),
          reconcile,
          sessionDeliveryStats: gateway.sessions.summary(),
          ...(slots ? { taskSlot: slots.taskSlot, processSlot: slots.processSlot } : {}),
          sessions: gateway.lifecycleReport(),
          ...(callbackHealth.state === 'pending' ? { callback: 'pending' } : {}) });
      }
      const url = new URL(req.url ?? '/', 'http://localhost');
      // Read-only service manifest: the same definition the DreamMate node gets, no credential in it.
      if (url.pathname === '/manifest') {
        if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
        if (manifestPort === undefined) return json(res, 503, { error: 'Gateway is starting' });
        return json(res, 200, buildGatewayServiceManifest(manifestPort));
      }
      const page = url.pathname === WORKBENCH_UI_PATH || url.pathname.startsWith(`${WORKBENCH_UI_PATH}/`);
      if (page || url.pathname.startsWith('/workbench/')) {
        if (!gateway.config.workbench || !workbenchUi) return json(res, 503, { error: 'Workbench is not configured' });
        // Workbench mutations (approvals, review/proposal decisions, receipts, facts, acceptances, ...) must be
        // durable before the client sees success: flush the pending coalesced write (which throws on failure)
        // before emitting any 2xx for a non-GET request. A failed flush propagates to the route's error handling.
        const reply = (status: number, data: unknown) => {
          if (req.method !== 'GET' && status >= 200 && status < 300) gateway.flush();
          return json(res, status, data);
        };
        // The page reaches the same routes as the bearer API once its own login and origin checks pass.
        let pathname = url.pathname;
        if (page) {
          const routed = await workbenchUi.handle(req, res, url);
          if (!routed) return;
          pathname = routed.route;
        } else {
          if (gateway.config.workbench.token && !authenticated(req, gateway.config.workbench.token)) return json(res, 401, { error: 'Unauthorized' });
          if (req.headers.origin) return json(res, 403, { error: 'Use the authenticated workbench page' });
          if (req.method === 'POST' && PAGE_ONLY_ROUTES.some(route => route.test(pathname)) && !relayedFromPage(req, gateway.config.workbench.pageRelaySecret)) {
            return json(res, 403, { error: 'page_action_required', message: '发布、验收决定、继续任务和规范提议只能由人在工作台页面发起。' });
          }
        }
        if (req.method === 'GET' && pathname === '/workbench/tasks') {
          const query = z.object({ filter: z.enum(['all', 'pending', 'working', 'failed']).optional(),
            // Step-1: a read-only origin scope. Present, only the tasks this origin session owns are
            // listed; pagination and `total` describe the scoped set, never the global one.
            originSessionId: z.string().min(1).max(512).optional(),
            // `includeDescendants=1` widens the scope to the delegation chain below this origin, so
            // a panel that lists "this session's subtasks" also sees the tasks its children dispatched.
            includeDescendants: z.enum(['0', '1']).optional(),
            limit: z.coerce.number().int().min(1).max(200).optional(), offset: z.coerce.number().int().min(0).optional() }).strict().parse(Object.fromEntries(url.searchParams));
          return reply(200, gateway.workbenchList({ ...query, includeDescendants: query.includeDescendants === '1' }));
        }
        // ---------------------------------------------------------------------------------------
        // PR-D read-only Todo view (§6.5, §7.5). Same authentication and cross-origin guard as every
        // other `/workbench/*` read, and BOTH routes apply `workbenchAllowedOrigins()` FIRST: a
        // configured empty allow-list answers an empty page (and a 404 for a detail) — never "all
        // origins". No browser WRITE route is added: Todo plan edits stay on the private Layer B RPC,
        // and a person's release still goes through the existing step decide/recover and
        // process-request answer routes.
        // ---------------------------------------------------------------------------------------
        if (pathname === '/workbench/todos' || /^\/workbench\/todos\/[^/]+$/.test(pathname)) {
          if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
          try {
            if (pathname === '/workbench/todos') {
              // Strict query: an unknown key, a bogus lifecycle and an out-of-range bound are all 400,
              // never a silent clamp that would make a caller believe it saw the whole board.
              const query = z.object({
                originSessionId: z.string().min(1).max(512).optional(),
                lifecycle: todoLifecycleSchema.optional(),
                caseId: z.string().min(1).max(512).optional(),
                // S1: the read-only derived relation projection. `rootTodoId` expands one component,
                // `maxDepth` caps that expansion (it only applies with a root) and `todoIds` is an
                // explicit id filter. None of them may widen the origin allow-list.
                rootTodoId: z.string().min(1).max(512).optional(),
                todoIds: z.string().max(20000).optional(),
                maxDepth: z.coerce.number().int().min(0).max(64).optional(),
                limit: z.coerce.number().int().min(1).max(WORKBENCH_TODO_LIMIT_MAX).optional(),
                offset: z.coerce.number().int().min(0).optional(),
              }).strict().parse(Object.fromEntries(url.searchParams));
              const { todoIds: rawTodoIds, ...rest } = query;
              const todoIds = parseTodoIdList(rawTodoIds);
              return reply(200, await gateway.workbenchTodoListEnriched({
                ...rest,
                ...(todoIds !== undefined ? { todoIds } : {}),
              }));
            }
            const query = z.object({
              originSessionId: z.string().min(1).max(512).optional(),
              caseId: z.string().min(1).max(512).optional(),
              rootTodoId: z.string().min(1).max(512).optional(),
              maxDepth: z.coerce.number().int().min(0).max(64).optional(),
            })
              .strict().parse(Object.fromEntries(url.searchParams));
            let todoId: string;
            try { todoId = decodeURIComponent(pathname.slice('/workbench/todos/'.length)); }
            catch { return json(res, 400, { error: 'invalid_todo_id', message: 'todoId is not valid percent-encoding' }); }
            // A hidden origin, a todo owned by another origin and a todo that never existed are ONE
            // answer: 404. The route must not be usable to probe what lives outside the allow-list.
            const view = gateway.workbenchTodo(todoId, query.originSessionId, {
              ...(query.caseId !== undefined ? { caseId: query.caseId } : {}),
              ...(query.rootTodoId !== undefined ? { rootTodoId: query.rootTodoId } : {}),
              ...(query.maxDepth !== undefined ? { maxDepth: query.maxDepth } : {}),
            });
            if (!view) return json(res, 404, { error: 'not_found', message: 'No async todo in the authorized scope' });
            return reply(200, view);
          } catch (error) {
            if (error instanceof z.ZodError) return json(res, 400, { error: 'Invalid workbench parameters' });
            throw error;
          }
        }
        // ---------------------------------------------------------------------------------------
        // Step 2 rooms. GET is a snapshot/SSE stream; only the authenticated page (or its trusted relay)
        // can post as a person. These are workbench routes, never /manifest methods.
        // ---------------------------------------------------------------------------------------
        const roomRoute = /^\/workbench\/rooms\/([^/]+)(\/events|\/posts)?$/.exec(pathname);
        if (roomRoute) {
          try {
            let roomId: string;
            try { roomId = decodeURIComponent(roomRoute[1]!); }
            catch { return json(res, 400, { error: 'invalid_room_id', message: 'roomId is not valid percent-encoding' }); }
            const action = roomRoute[2] ?? '';
            if (action === '/events') {
              if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
              const query = z.object({ afterEventId: z.string().regex(/^(0|[1-9][0-9]{0,15})$/).optional() }).strict().parse(Object.fromEntries(url.searchParams));
              const headerRaw = typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'].trim() : '';
              const headerValid = /^(0|[1-9][0-9]{0,15})$/.test(headerRaw);
              const invalidHeader = query.afterEventId === undefined && headerRaw !== '' && !headerValid;
              const afterEventId = query.afterEventId === undefined ? (headerValid ? Number(headerRaw) : undefined) : Number(query.afterEventId);
              const opened = gateway.rooms.openEvents(req, res, roomId, afterEventId, invalidHeader);
              if (opened === 'missing') return json(res, 404, { error: 'not_found', message: 'Room not found' });
              if (opened === 'too_many_streams') return json(res, 503, { error: 'too_many_streams', message: 'Too many concurrent room event streams' });
              return undefined;
            }
            if (action === '/posts') {
              if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
              if (url.search) return json(res, 400, { error: 'Invalid workbench parameters' });
              const input = z.object({ sessionId: z.string().min(1).max(512), host: z.string().min(1).max(128),
                text: z.string().min(1).max(16 * 1024), messageId: z.string().min(1).max(512).optional() }).strict().parse(await body(req));
              return reply(200, gateway.rooms.post({ roomId, ...input, authorKind: 'person' }));
            }
            if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
            if (url.search) return json(res, 400, { error: 'Invalid workbench parameters' });
            return reply(200, gateway.rooms.snapshot(roomId));
          } catch (error) {
            if (error instanceof RoomError) {
              const status = error.code === 'not_found' ? 404 : error.code === 'forbidden' ? 403 : error.code === 'conflict' || error.code === 'full' ? 409 : 400;
              return json(res, status, { error: error.code, message: error.message });
            }
            if (error instanceof z.ZodError) return json(res, 400, { error: 'Invalid workbench parameters' });
            throw error;
          }
        }
        // ---------------------------------------------------------------------------------------
        // PM Issue & PR Workbench routes (acp-pm/v1 MVP UI). GET is available to both authenticated
        // page and bearer API; POST writes are protected by PAGE_ONLY_ROUTES so only a human on the
        // workbench page can author person-attributed Issue/PR actions.
        // ---------------------------------------------------------------------------------------
        if (pathname.startsWith('/workbench/pm/')) {
          try {
            if (pathname === '/workbench/pm/scopes') {
              if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
              const query = z.object({
                includeArchived: z.enum(['0', '1']).optional(),
                rootScope: z.string().min(1).max(4096).optional(),
              }).strict().parse(Object.fromEntries(url.searchParams));
              return reply(200, await gateway.pm.workbenchScopes({
                includeArchived: query.includeArchived === '1',
                ...(query.rootScope ? { rootScope: query.rootScope } : {}),
              }));
            }
            if (pathname === '/workbench/pm/issues') {
              if (req.method === 'GET') {
                const query = z.object({
                  scopeRoot: z.string().min(1).max(4096).optional(),
                  scopeMode: z.enum(['self', 'children', 'subtree']).optional(),
                  state: z.enum(['open', 'closed', 'all']).optional(),
                  kind: z.enum(['task', 'requirement', 'bug', 'discussion']).optional(),
                  includeArchived: z.enum(['0', '1']).optional(),
                  limit: z.coerce.number().int().min(1).max(100).optional(),
                  offset: z.coerce.number().int().min(0).optional(),
                }).strict().parse(Object.fromEntries(url.searchParams));
                return reply(200, await gateway.pm.workbenchIssues({
                  ...query,
                  includeArchived: query.includeArchived === '1',
                }));
              }
              if (req.method === 'POST') {
                const input = z.object({
                  scopeRoot: z.string().min(1).max(4096),
                  title: z.string().min(1).max(200),
                  kind: z.enum(['task', 'requirement', 'bug', 'discussion']).optional(),
                  body: z.string().max(8192).optional(),
                  labels: z.array(z.string().min(1).max(64)).max(20).optional(),
                  acceptanceCriteria: z.array(z.string().min(1).max(500)).max(50).optional(),
                  parentIssueId: z.string().min(1).max(128).nullable().optional(),
                  idempotencyKey: z.string().min(1).max(128).optional(),
                }).strict().parse(await body(req));
                return reply(201, await gateway.pm.workbenchIssueCreate(input));
              }
              return json(res, 405, { error: 'Method not allowed' });
            }
            const issueDetail = /^\/workbench\/pm\/issues\/([^/]+)(\/comments|\/state)?$/.exec(pathname);
            if (issueDetail) {
              let issueId: string;
              try { issueId = decodeURIComponent(issueDetail[1]!); }
              catch { return json(res, 400, { error: 'invalid_issue_id', message: 'issueId is not valid percent-encoding' }); }
              const sub = issueDetail[2] ?? '';
              if (!sub) {
                if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
                const query = z.object({ scopeRoot: z.string().min(1).max(4096).optional() }).strict().parse(Object.fromEntries(url.searchParams));
                return reply(200, await gateway.pm.workbenchIssueGet(issueId, query.scopeRoot));
              }
              if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
              if (sub === '/comments') {
                const input = z.object({
                  scopeRoot: z.string().min(1).max(4096).optional(),
                  summary: z.string().min(1).max(1600),
                  body: z.string().max(8192).optional(),
                  refs: z.array(z.string().min(1).max(128)).max(20).optional(),
                  idempotencyKey: z.string().min(1).max(128).optional(),
                }).strict().parse(await body(req));
                return reply(200, await gateway.pm.workbenchIssueComment(issueId, input));
              }
              if (sub === '/state') {
                const input = z.object({
                  action: z.enum(['close', 'reopen']),
                  scopeRoot: z.string().min(1).max(4096).optional(),
                  summary: z.string().min(1).max(1600).optional(),
                  body: z.string().max(8192).optional(),
                }).strict().parse(await body(req));
                const { action, ...rest } = input;
                return reply(200, await gateway.pm.workbenchIssueState(issueId, action, rest));
              }
            }
            if (pathname === '/workbench/pm/prs') {
              if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
              const query = z.object({
                scopeRoot: z.string().min(1).max(4096).optional(),
                scopeMode: z.enum(['self', 'children', 'subtree']).optional(),
                state: z.enum(['draft', 'open', 'changes_requested', 'approved', 'merged', 'closed', 'all']).optional(),
                kind: z.enum(['code', 'artifacts', 'report']).optional(),
                includeArchived: z.enum(['0', '1']).optional(),
                limit: z.coerce.number().int().min(1).max(100).optional(),
                offset: z.coerce.number().int().min(0).optional(),
              }).strict().parse(Object.fromEntries(url.searchParams));
              return reply(200, await gateway.pm.workbenchPrs({
                ...query,
                includeArchived: query.includeArchived === '1',
              }));
            }
            const prDetail = /^\/workbench\/pm\/prs\/([^/]+)(\/comments|\/reviews|\/merge|\/close)?$/.exec(pathname);
            if (prDetail) {
              let prId: string;
              try { prId = decodeURIComponent(prDetail[1]!); }
              catch { return json(res, 400, { error: 'invalid_pr_id', message: 'prId is not valid percent-encoding' }); }
              const sub = prDetail[2] ?? '';
              if (!sub) {
                if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
                const query = z.object({ scopeRoot: z.string().min(1).max(4096).optional() }).strict().parse(Object.fromEntries(url.searchParams));
                return reply(200, await gateway.pm.workbenchPrGet(prId, query.scopeRoot));
              }
              if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
              if (sub === '/comments') {
                const input = z.object({
                  scopeRoot: z.string().min(1).max(4096).optional(),
                  summary: z.string().min(1).max(1600),
                  body: z.string().max(8192).optional(),
                  refs: z.array(z.string().min(1).max(128)).max(20).optional(),
                  idempotencyKey: z.string().min(1).max(128).optional(),
                }).strict().parse(await body(req));
                return reply(200, await gateway.pm.workbenchPrComment(prId, input));
              }
              if (sub === '/reviews') {
                const input = z.object({
                  scopeRoot: z.string().min(1).max(4096).optional(),
                  verdict: z.enum(['comment', 'request_changes', 'approve']),
                  summary: z.string().min(1).max(1600),
                  body: z.string().max(8192).optional(),
                  expectedRevision: z.number().int().min(1),
                  expectedDeliveryDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
                  idempotencyKey: z.string().min(1).max(128).optional(),
                }).strict().parse(await body(req));
                return reply(200, await gateway.pm.workbenchPrReview(prId, input));
              }
              if (sub === '/merge') {
                const input = z.object({
                  scopeRoot: z.string().min(1).max(4096).optional(),
                  summary: z.string().min(1).max(1600).optional(),
                  body: z.string().max(8192).optional(),
                  expectedRevision: z.number().int().min(1),
                  expectedDeliveryDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
                  autoCloseIssues: z.boolean().optional(),
                  idempotencyKey: z.string().min(1).max(128).optional(),
                }).strict().parse(await body(req));
                return reply(200, await gateway.pm.workbenchPrMerge(prId, input));
              }
              if (sub === '/close') {
                const input = z.object({
                  scopeRoot: z.string().min(1).max(4096).optional(),
                  summary: z.string().min(1).max(1600).optional(),
                  body: z.string().max(8192).optional(),
                  expectedRevision: z.number().int().min(1).optional(),
                  idempotencyKey: z.string().min(1).max(128).optional(),
                }).strict().parse(await body(req));
                return reply(200, await gateway.pm.workbenchPrClose(prId, input));
              }
            }
            return json(res, 404, { error: 'not_found', message: 'No PM workbench route' });
          } catch (error) {
            if (isPmError(error)) return json(res, pmErrorHttpStatus(error.code), error.toJSON());
            if (error instanceof z.ZodError) return json(res, 400, { error: 'Invalid workbench parameters' });
            throw error;
          }
        }
        // ---------------------------------------------------------------------------------------
        // Step-1 read-only SSE stream. Same authentication as every other `/workbench/*` route (bearer
        // token, or the logged-in same-origin page) and the same cross-origin guard; it only READS:
        // no ledger write, no telemetry append, no flush. The response is never ended here — the hub
        // owns it until the client goes away or `server.close()` closes every stream.
        // ---------------------------------------------------------------------------------------
        if (pathname === WORKBENCH_EVENTS_PATH) {
          if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
          const query = z.object({
            originSessionId: z.string().min(1).max(512).optional(),
            jobId: z.string().min(1).max(512).optional(),
            // A positive-integer cursor string; a malformed one is a 400, never a silent clamp.
            afterEventId: z.string().regex(/^[1-9][0-9]{0,15}$/).optional(),
            includeSnapshot: z.enum(['0', '1']).optional(),
          }).strict().parse(Object.fromEntries(url.searchParams));
          const headerCursor = req.headers['last-event-id'];
          const headerRaw = typeof headerCursor === 'string' ? headerCursor.trim() : '';
          const headerValid = /^[1-9][0-9]{0,15}$/.test(headerRaw);
          // A malformed `Last-Event-ID` is NOT silently ignored: the client's position is unknown, so
          // the stream answers `resync_required` (reason `cursor_invalid`) and skips the replay. An
          // explicit, valid `?afterEventId=` is authoritative and wins over the broken header.
          const invalidHeaderCursor = query.afterEventId === undefined && headerRaw !== '' && !headerValid;
          // An explicit query cursor wins over the reconnection header.
          const afterEventId = query.afterEventId === undefined ? (headerValid ? Number(headerRaw) : undefined) : Number(query.afterEventId);
          // M1: the same origin whitelist every other `/workbench/*` read uses, passed into the hub so a
          // hidden origin can never be delivered (not even via `?jobId=` or an explicit `?originSessionId=`).
          const allowedOrigins = gateway.workbenchAllowedOrigins();
          const opened = gateway.workbenchEvents.open(req, res, {
            filter: {
              ...(query.originSessionId ? { originSessionId: query.originSessionId } : {}),
              ...(query.jobId ? { jobId: query.jobId } : {}),
              ...(allowedOrigins ? { allowedOrigins } : {}),
            },
            ...(afterEventId === undefined ? {} : { afterEventId }),
            ...(invalidHeaderCursor ? { forceResync: true } : {}),
            includeSnapshot: query.includeSnapshot !== '0',
            snapshot: () => gateway.workbenchEventSnapshot(query.originSessionId),
          });
          if (opened === 'too_many_streams') {
            return json(res, 503, { error: 'too_many_streams', message: 'Too many concurrent workbench event streams' });
          }
          if (opened === 'closed') return json(res, 503, { error: 'gateway_closing', message: 'The gateway is shutting down' });
          return;
        }
        // ---------------------------------------------------------------------------------------
        // PR-T3 read-only telemetry. Every route below is a GET, authenticated exactly like the rest
        // of /workbench/* (bearer token, or the logged-in same-origin page), and it only READS: no
        // ledger write, no telemetry append, no flush and no storage-health change. The projection is
        // `projectTraceTopology`, the same function the in-process API returns.
        // ---------------------------------------------------------------------------------------
        if (pathname === '/workbench/logical-sessions') {
          if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
          const query = z.object({
            kind: z.enum(LOGICAL_SESSION_KINDS).optional(),
            resident: z.enum(['0', '1', 'true', 'false']).optional(),
            roleKind: sessionCapabilityRoleKindSchema.optional(),
            originSessionId: z.string().trim().min(1).max(256).optional(),
            status: z.enum(['active', 'retired']).optional(),
            limit: z.coerce.number().int().min(1).max(200).optional(),
          }).strict().parse(Object.fromEntries(url.searchParams));
          return reply(200, gateway.workbenchLogicalSessions({
            ...(query.kind !== undefined ? { kind: query.kind } : {}),
            ...(query.resident !== undefined ? { resident: query.resident === '1' || query.resident === 'true' } : {}),
            ...(query.roleKind !== undefined ? { roleKind: query.roleKind } : {}),
            ...(query.originSessionId !== undefined ? { originSessionId: query.originSessionId } : {}),
            ...(query.status !== undefined ? { status: query.status } : {}),
            ...(query.limit !== undefined ? { limit: query.limit } : {}),
          }));
        }
        if (pathname === '/workbench/telemetry/traces' || pathname.startsWith('/workbench/telemetry/traces/')
          || pathname === '/workbench/telemetry/sessions') {
          if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
          const query = z.object({ limit: z.coerce.number().int().min(1).max(TELEMETRY_TRACE_LIST_MAX).optional() })
            .strict().parse(Object.fromEntries(url.searchParams));
          if (pathname === '/workbench/telemetry/traces') return reply(200, await gateway.workbenchTelemetryTraces(query));
          if (pathname === '/workbench/telemetry/sessions') return reply(200, await gateway.workbenchTelemetrySessions(query));
          const raw = pathname.slice('/workbench/telemetry/traces/'.length);
          // One path segment only: a slash inside the id is not a trace route at all.
          if (!raw || raw.includes('/')) return json(res, 404, { error: 'No workbench route' });
          let traceId: string;
          try { traceId = decodeURIComponent(raw); }
          catch { return json(res, 400, { error: 'invalid_trace_id', message: 'traceId is not valid percent-encoding' }); }
          let projection: TraceTopologyProjection | undefined;
          try { projection = await gateway.workbenchTelemetryTrace(traceId); }
          catch (error) {
            if (error instanceof z.ZodError) return json(res, 400, { error: 'invalid_trace_id', message: 'traceId must be a printable identifier' });
            throw error;
          }
          if (!projection) return json(res, 404, { error: 'trace_not_found', message: 'No telemetry trace with this id' });
          return reply(200, projection);
        }
        // ---------------------------------------------------------------------------------------
        // PR-T5 read-only coordinator-session timeline. Same credential and same read-only contract as
        // the routes above: one GET, no ledger write, no telemetry append, no flush. An unusable
        // sessionId is a 400 (it is a path segment, so it is validated BEFORE any filesystem access);
        // an unknown or unreadable journal is a 200 with `available: false`, because "this session has
        // no readable journal" is a normal answer the panel renders, not a failed request.
        // ---------------------------------------------------------------------------------------
        if (pathname.startsWith('/workbench/telemetry/sessions/')) {
          if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
          const raw = pathname.slice('/workbench/telemetry/sessions/'.length);
          // PR-T19: `<sessionId>/handoff` is the mid-flight handoff packet; `<sessionId>/timeline` is the
          // turn timeline. Anything else under this prefix is not a session route at all.
          // PR-T19: `<sessionId>/handoff` is the mid-flight handoff packet; `<sessionId>/timeline` is the
          // turn timeline; PR-D1 adds `<sessionId>/distill-evidence` (trajectory + gate evidence).
          // Anything else under this prefix is not a session route at all.
          const suffix = raw.endsWith('/handoff') ? '/handoff'
            : raw.endsWith('/timeline') ? '/timeline'
              : raw.endsWith('/distill-evidence') ? '/distill-evidence'
                : undefined;
          if (!suffix) return json(res, 404, { error: 'No workbench route' });
          const encoded = raw.slice(0, -suffix.length);
          // Exactly one path segment, never empty: `/sessions//timeline` and `/sessions/a/b/timeline`
          // are not session routes.
          if (!encoded || encoded.includes('/')) return json(res, 400, { error: 'invalid_session_id', message: 'sessionId must be one path segment' });
          let sessionId: string;
          try { sessionId = decodeURIComponent(encoded); }
          catch { return json(res, 400, { error: 'invalid_session_id', message: 'sessionId is not valid percent-encoding' }); }
          if (!isValidSessionId(sessionId)) {
            return json(res, 400, { error: 'invalid_session_id', message: 'sessionId must be a printable identifier without separators' });
          }
          if (suffix === '/handoff') {
            // The handoff query is strict: an unknown key or an out-of-range bound is a 400, never a
            // silent clamp, so a caller that asked for 50 turns learns it is not supported.
            const query = z.object({
              recentTurns: z.coerce.number().int().min(SESSION_HANDOFF_MIN_TURNS).max(SESSION_HANDOFF_MAX_TURNS).optional(),
              recentJobs: z.coerce.number().int().min(SESSION_HANDOFF_MIN_JOBS).max(SESSION_HANDOFF_MAX_JOBS).optional(),
              includeWorkspace: z.enum(['0', '1', 'true', 'false']).optional(),
              format: z.enum(['json', 'markdown']).optional(),
            }).strict().parse(Object.fromEntries(url.searchParams));
            const packet = await gateway.workbenchSessionHandoff(sessionId, {
              ...(query.recentTurns === undefined ? {} : { recentTurns: query.recentTurns }),
              ...(query.recentJobs === undefined ? {} : { recentJobs: query.recentJobs }),
              ...(query.includeWorkspace === undefined ? {} : { includeWorkspace: query.includeWorkspace === '1' || query.includeWorkspace === 'true' }),
            });
            // `format=markdown` is the copy-paste form a resuming session reads; JSON stays the default so
            // the page and any programmatic caller keep one contract.
            if (query.format === 'markdown') {
              const markdown = formatSessionHandoffMarkdown(packet);
              res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'no-store' });
              return void res.end(markdown);
            }
            return reply(200, packet);
          }
          if (suffix === '/distill-evidence') {
            // PR-D1. The query is strict for the same reason the handoff query is: an unknown key or an
            // unsupported enum value is a 400, never a silent fallback to a default shape.
            const query = z.object({
              format: z.enum(['json', 'markdown']).optional(),
              includeTrajectory: z.enum(['0', '1', 'true', 'false']).optional(),
              trajectoryView: z.enum(['brief', 'full']).optional(),
            }).strict().parse(Object.fromEntries(url.searchParams));
            const evidence = await gateway.workbenchSessionDistillEvidence(sessionId, {
              ...(query.includeTrajectory === undefined
                ? {} : { includeTrajectory: query.includeTrajectory === '1' || query.includeTrajectory === 'true' }),
              ...(query.trajectoryView === undefined ? {} : { trajectoryView: query.trajectoryView }),
            });
            if (query.format === 'markdown') {
              res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'no-store' });
              return void res.end(formatSessionDistillEvidenceMarkdown(evidence));
            }
            return reply(200, evidence);
          }
          if (url.search) return json(res, 400, { error: 'Invalid workbench parameters' });
          return reply(200, await gateway.workbenchSessionTimeline(sessionId));
        }
        if (pathname === '/workbench/birth') {
          if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
          const query = z.object({ cwd: z.string().min(1).max(4096), limit: z.coerce.number().int().min(1).max(4).default(4) }).strict().parse({
            cwd: url.searchParams.get('cwd'), ...(url.searchParams.get('limit') ? { limit: url.searchParams.get('limit') } : {}),
          });
          return reply(200, gateway.workspaceBirthView(query.cwd, query.limit));
        }
        if (pathname === '/workbench/task-health') {
          if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
          const query = z.object({ cwd: z.string().min(1).max(4096).optional(), atomicTaskId: z.string().min(1).max(512).optional() }).strict().parse({
            ...(url.searchParams.get('cwd') ? { cwd: url.searchParams.get('cwd') } : {}),
            ...(url.searchParams.get('atomicTaskId') ? { atomicTaskId: url.searchParams.get('atomicTaskId') } : {}),
          });
          return reply(200, gateway.workspaceTaskHealthView(query));
        }
        if (pathname === '/workbench/activity') {
          if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
          const query = z.object({
            cwd: z.string().min(1).max(4096).optional(),
            archiveAfterMs: z.coerce.number().int().positive().optional(),
          }).strict().parse({
            ...(url.searchParams.get('cwd') ? { cwd: url.searchParams.get('cwd') } : {}),
            ...(url.searchParams.get('archiveAfterMs') ? { archiveAfterMs: url.searchParams.get('archiveAfterMs') } : {}),
          });
          const residentCwds = url.searchParams.getAll('residentCwd');
          return reply(200, gateway.workspaceActivityView({ ...(query.cwd ? { cwd: query.cwd } : {}), residentCwds, ...(query.archiveAfterMs !== undefined ? { archiveAfterMs: query.archiveAfterMs } : {}) }));
        }
        if (pathname === '/workbench/activity/decisions' && req.method === 'GET') {
          if (url.search) return json(res, 400, { error: 'Invalid workbench parameters' });
          return reply(200, gateway.workspaceDecisionsView());
        }
        const activityDecision = /^\/workbench\/activity\/decisions\/([^/]+)$/.exec(pathname);
        if (activityDecision) {
          if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
          if (url.search) return json(res, 400, { error: 'Invalid workbench parameters' });
          try { return reply(200, gateway.decideWorkspaceActivity(decodeURIComponent(activityDecision[1]!), await body(req), page ? 'page' : 'relay')); }
          catch (error) {
            const status = typeof error === 'object' && error && 'status' in error && typeof error.status === 'number' ? error.status : error instanceof z.ZodError ? 400 : 500;
            if (status === 500) throw error;
            return json(res, status, { error: error instanceof Error ? error.message : 'Workspace decision failed' });
          }
        }
        if (pathname === '/workbench/approvals') {
          if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
          const query = z.object({ summary: z.literal('1').optional(),
            // Step-1: only what belongs to this origin — the jobs it owns plus its whole delegation
            // subtree (a request whose ancestor chain contains the origin counts as its own).
            originSessionId: z.string().min(1).max(512).optional() }).strict().parse(Object.fromEntries(url.searchParams));
          const view = gateway.workbenchApprovals(query.originSessionId);
          if (query.summary !== '1') return reply(200, view);
          const { items: _items, ...summary } = view;
          return reply(200, summary);
        }
        const roleRsi = /^\/workbench\/roles\/([^/]+)\/rsi$/.exec(pathname);
        if (roleRsi) {
          if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
          if (url.search) return json(res, 400, { error: 'Invalid workbench parameters' });
          try { return reply(200, await gateway.workbenchRoleRsi(decodeURIComponent(roleRsi[1]!))); }
          catch (error) {
            if (error instanceof RoleRsiError) return json(res, error.status, { error: error.status === 400 ? 'invalid_role' : 'not_found', message: error.message });
            throw error;
          }
        }
        if (pathname === '/workbench/workflows') {
          if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
          if (url.search) return json(res, 400, { error: 'Invalid workbench parameters' });
          try { return reply(200, await gateway.workbenchWorkflowList()); }
          catch (error) { return workflowErrorReply(res, error); }
        }
        const workflowRoute = /^\/workbench\/workflows\/([^/]+)(.*)$/.exec(pathname);
        if (workflowRoute) {
          let workflowId: string;
          try { workflowId = decodeURIComponent(workflowRoute[1]!); }
          catch { return json(res, 400, { error: 'invalid_workflow_id' }); }
          const rest = workflowRoute[2] ?? '';
          try {
            if (rest === '' && req.method === 'GET') {
              if (url.search) return json(res, 400, { error: 'Invalid workbench parameters' });
              return reply(200, await gateway.workbenchWorkflow(workflowId));
            }
            // PAGE_ONLY_ROUTES has already admitted only the page or a relayed page request here.
            const writer = page ? 'page' as const : 'relay' as const;
            if (rest === '/versions/promote' && req.method === 'POST') return reply(200, await gateway.promoteWorkbenchWorkflow(workflowId, await body(req), writer));
            if (rest === '/versions/rollback' && req.method === 'POST') return reply(200, await gateway.rollbackWorkbenchWorkflow(workflowId, await body(req), writer));
            return json(res, 404, { error: 'No workbench route' });
          } catch (error) { return workflowErrorReply(res, error); }
        }
        if (pathname === '/workbench/cases') {
          if (req.method === 'GET') {
            const query = z.object({ limit: z.coerce.number().int().min(1).max(200).optional(), offset: z.coerce.number().int().min(0).optional() }).strict().parse(Object.fromEntries(url.searchParams));
            return reply(200, gateway.workbenchCaseList(query));
          }
          if (req.method === 'POST') {
            if (url.search) return json(res, 400, { error: 'Invalid workbench parameters' });
            try { return reply(200, await gateway.openWorkbenchCase(await body(req))); }
            catch (error) {
              if (error instanceof CaseError) return json(res, error.code === 'conflict' ? 409 : error.code === 'not_found' ? 404 : 400, { error: error.code, message: error.message });
              if (error instanceof z.ZodError) return json(res, 400, { error: 'Invalid workbench parameters' });
              throw error;
            }
          }
          return json(res, 405, { error: 'Method not allowed' });
        }
        const caseRoute = /^\/workbench\/cases\/([^/]+)(.*)$/.exec(pathname);
        if (caseRoute) {
          const caseId = decodeURIComponent(caseRoute[1]!), rest = caseRoute[2] ?? '';
          const handoffDecision = /^\/handoffs\/([^/]+)\/decisions$/.exec(rest);
          const routeDecision = /^\/routes\/([^/]+)\/decisions$/.exec(rest);
          const handoffArtifact = /^\/handoffs\/([^/]+)\/artifacts\/([a-f0-9]{64})$/.exec(rest);
          try {
            if (rest === '' && req.method === 'GET') return reply(200, gateway.workbenchCase(caseId));
            if (rest === '/graph' && req.method === 'GET') {
              if (url.search) return json(res, 400, { error: 'Invalid workbench parameters' });
              return reply(200, gateway.workbenchCaseGraph(caseId));
            }
            if (rest === '/export-workflow' && req.method === 'POST') {
              if (url.search) return json(res, 400, { error: 'Invalid workbench parameters' });
              return reply(200, gateway.exportWorkbenchCaseWorkflow(caseId, await body(req)));
            }
            if (rest === '/conventions' && req.method === 'POST') return reply(200, await gateway.registerWorkbenchConvention(caseId, await body(req)));
            // A page writes as the person on it; a bearer call is the application holding the workbench credential.
            const writer = page ? { kind: 'person' as const, id: gateway.config.workbench!.reviewerId }
              : { kind: 'application' as const, agent: 'workbench-api' };
            if (rest === '/receipts' && req.method === 'POST') return reply(200, await gateway.recordWorkbenchReceipt(caseId, await body(req), writer));
            if (rest === '/facts' && req.method === 'POST') return reply(200, await gateway.recordWorkbenchFact(caseId, await body(req), writer));
            if (handoffDecision && req.method === 'POST') {
              // Only a person on the page decides a handoff; the A2A channel may not write that a person agreed.
              if (!page && !relayedFromPage(req, gateway.config.workbench.pageRelaySecret)) return json(res, 403, { error: 'page_action_required', message: '交接的接受和拒绝只能由人在工作台页面发起。' });
              return reply(200, await gateway.decideWorkbenchHandoff(caseId, decodeURIComponent(handoffDecision[1]!), await body(req), page ? 'page' : 'relay'));
            }
            if (routeDecision && req.method === 'POST') {
              // PAGE_ONLY_ROUTES admitted only the authenticated page or a verified page relay.
              return reply(200, await gateway.decideWorkbenchCaseRoute(caseId, decodeURIComponent(routeDecision[1]!), await body(req), page ? 'page' : 'relay'));
            }
            if (handoffArtifact && req.method === 'GET') {
              if (url.search) return json(res, 404, { error: 'No workbench route' });
              const file = await gateway.workbenchCaseArtifact(caseId, decodeURIComponent(handoffArtifact[1]!), handoffArtifact[2]!);
              res.writeHead(200, { 'Content-Type': artifactContentType(file.name, file.mediaType), 'Content-Length': file.content.length,
                'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=3600',
                'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`,
                'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'" });
              return void res.end(file.content);
            }
            return json(res, 404, { error: 'No workbench route' });
          } catch (error) {
            if (error instanceof WorkbenchArtifactError) return json(res, error.status, { error: error.code });
            if (error instanceof WorkflowError) return json(res, error.status, { error: 'workflow_error', message: error.message });
            if (error instanceof CaseError) return json(res, error.code === 'conflict' ? 409 : error.code === 'not_found' ? 404 : 400, { error: error.code, message: error.message });
            if (error instanceof CaseDagError) return json(res, error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : error.code === 'forbidden' ? 403 : 400,
              { error: error.code, message: error.message });
            if (error instanceof z.ZodError) return json(res, 400, { error: 'Invalid workbench parameters' });
            if (error instanceof SnapshotError) return json(res, error.code === 'changed' ? 409 : 404, { error: error.code, message: error.message });
            return json(res, 404, { error: error instanceof Error ? error.message : 'Case not found' });
          }
        }
        if (pathname === '/workbench/agents/register-path') {
          if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
          if (url.search) return json(res, 400, { error: 'Invalid workbench parameters' });
          try { return reply(200, await gateway.registerWorkbenchAgentPath(await body(req))); }
          catch (error) {
            if (error instanceof AgentRegistryError) return json(res, error.code === 'conflict' ? 409 : 400, { error: error.code, message: error.message });
            throw error;
          }
        }
        const agentCreate = req.method === 'POST' && pathname === '/workbench/agents';
        const agentChange = /^\/workbench\/agents\/([^/]+)\/(settings|publish)$/.exec(pathname);
        if (pathname === '/workbench/agents' || agentChange) {
          if (url.search) return json(res, 400, { error: 'Invalid workbench parameters' });
        }
        if (req.method === 'GET' && pathname === '/workbench/agents') return reply(200, gateway.workbenchAgents());
        if (agentCreate || agentChange) {
          if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
          try {
            const payload = await body(req);
            if (agentCreate) return reply(200, await gateway.createWorkbenchAgent(payload));
            const agentId = decodeURIComponent(agentChange![1]!), action = agentChange![2];
            return reply(200, await (action === 'publish' ? gateway.publishWorkbenchAgent(agentId, payload) : gateway.updateWorkbenchAgent(agentId, payload)));
          } catch (error) {
            if (error instanceof AgentRegistryError) {
              const status = error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 400;
              return json(res, status, { error: error.code, message: error.message });
            }
            if (error instanceof z.ZodError) return json(res, 400, { error: 'Invalid workbench parameters' });
            throw error;
          }
        }
        const chat = /^\/workbench\/tasks\/([^/]+)\/chat$/.exec(pathname);
        if (chat) {
          if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
          const query = z.object({ limit: z.coerce.number().int().min(1).max(200).optional(), before: z.coerce.number().int().min(0).optional() }).strict().parse(Object.fromEntries(url.searchParams));
          try { return reply(200, gateway.workbenchChat(decodeURIComponent(chat[1]!), query)); }
          catch (error) { return json(res, 404, { error: error instanceof Error ? error.message : 'Task not found' }); }
        }
        const artifact = /^\/workbench\/tasks\/([^/]+)\/artifacts\/([a-f0-9]{64})$/.exec(pathname);
        if (artifact) {
          if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
          if (url.search) return json(res, 404, { error: 'No workbench route' });
          try {
            const file = await gateway.workbenchArtifact(decodeURIComponent(artifact[1]!), artifact[2]!);
            // Agent-written bytes: never sniffed, and a sandboxed document with no script or network even when opened directly.
            res.writeHead(200, { 'Content-Type': artifactContentType(file.name, file.mediaType), 'Content-Length': file.content.length,
              'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=3600',
              'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`,
              'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'" });
            return void res.end(file.content);
          } catch (error) {
            if (error instanceof WorkbenchArtifactError) return json(res, error.status, { error: error.code });
            return json(res, 404, { error: error instanceof Error ? error.message : 'Task not found' });
          }
        }
        if (url.search) return json(res, 404, { error: 'No workbench route' });
        const route = /^\/workbench\/tasks\/([^/]+)(.*)$/.exec(pathname);
        if (!route) return json(res, 404, { error: 'No workbench route' });
        const jobId = decodeURIComponent(route[1]!), rest = route[2] ?? '';
        // Only the DSH host opens process requests; the page can read and answer them.
        if (page && rest === '/process-requests') return json(res, 403, { error: 'browser_action_required', message: 'Process requests are opened by the execution host.' });
        const review = /^\/reviews\/([^/]+)\/decisions$/.exec(rest);
        const answer = /^\/process-requests\/([^/]+)\/answers$/.exec(rest);
        const one = /^\/process-requests\/([^/]+)$/.exec(rest);
        const proposal = /^\/ticket\/proposals\/([^/]+)$/.exec(rest);
        const stepAction = /^\/steps\/([^/]+)\/(decide|recover|rollback)$/.exec(rest);
        try {
          if (rest === '' && req.method === 'GET') return reply(200, gateway.workbenchTask(jobId));
          if (rest === '/refresh' && req.method === 'POST') return reply(200, await gateway.refreshWorkbenchTask(jobId));
          if (rest === '/continue' && req.method === 'POST') {
            const { prompt } = workbenchContinueSchema.parse(await body(req));
            gateway.workbenchTask(jobId);
            try { return reply(200, await gateway.continueWorkbenchTask(jobId, prompt)); }
            catch (error) { return json(res, 409, { error: 'continue_refused', message: error instanceof Error ? error.message : String(error) }); }
          }
          if (rest === '/acceptance' && req.method === 'POST') {
            const { note } = workbenchAcceptSchema.parse(await body(req));
            gateway.workbenchTask(jobId);
            try { return reply(200, await gateway.acceptWorkbenchTask(jobId, note, page ? 'page' : 'relay')); }
            catch (error) { return json(res, 409, { error: 'accept_refused', message: error instanceof Error ? error.message : String(error) }); }
          }
          if (review && req.method === 'POST') return reply(200, await gateway.decideWorkbenchReview(jobId, decodeURIComponent(review[1]!), await body(req)));
          if (proposal && req.method === 'POST') {
            if (!page && !relayedFromPage(req, gateway.config.workbench.pageRelaySecret)) return json(res, 403, { error: 'page_action_required', message: '规范提议只能由人在工作台页面发起。' });
            return reply(200, await gateway.decideWorkbenchProposal(jobId, decodeURIComponent(proposal[1]!), await body(req), page ? 'page' : 'relay'));
          }
          if (rest === '/process-requests' && req.method === 'POST') {
            // Node 22: `req.destroyed` is true after the body is read, so it cannot detect a client that
            // left during a slow queue. A response `close` before it finished means the client is gone.
            let clientClosed = false;
            res.on('close', () => { if (!res.writableEnded) clientClosed = true; });
            let opened;
            try {
              opened = await gateway.openProcessRequest(jobId, await body(req), { isAborted: () => clientClosed });
            } catch (error) {
              if (clientClosed) return; // the client is gone: write no response and leave no orphan request
              throw error;
            }
            if (clientClosed) return;
            return reply(200, opened);
          }
          // The page, here or relayed by its host, always answers as a person; only the gateway's own callers name a coach.
          if (answer && req.method === 'POST') {
            const input = await body(req), asPerson = page || relayedFromPage(req, gateway.config.workbench.pageRelaySecret);
            // The page and its authenticated relay are the only channels that may answer as a person. A plain
            // workbench bearer token (any other gateway caller) must never forge `decidedBy.kind === 'person'`,
            // or it could self-approve a sandbox-bypass gate. Omitted `decidedBy` or `kind === 'coach'` is fine.
            if (!asPerson) {
              const claimed = input && typeof input === 'object' ? (input as { decidedBy?: { kind?: unknown } }).decidedBy : undefined;
              if (claimed && typeof claimed === 'object' && (claimed.kind === 'person' || claimed.kind === 'policy' || claimed.kind === 'system')) {
                throw new ProcessRequestError('forbidden', 'Only the workbench page or page relay can answer as a person, and policy/system identities are gateway-internal');
              }
              return reply(200, await gateway.answerProcessRequest(jobId, decodeURIComponent(answer[1]!), input));
            }
            return reply(200, await gateway.answerProcessRequest(jobId, decodeURIComponent(answer[1]!), { ...(input as object), decidedBy: { kind: 'person' } }));
          }
          if (one && req.method === 'GET') return reply(200, gateway.processRequest(jobId, decodeURIComponent(one[1]!)));
          if (stepAction && req.method === 'POST') {
            // Step-level human actions are page-only (PAGE_ONLY_ROUTES already admitted page or a verified
            // pageRelaySecret). `via` records which channel really carried the person's decision.
            const stepId = decodeURIComponent(stepAction[1]!), action = stepAction[2]!;
            const payload = await body(req), via = page ? ('page' as const) : ('relay' as const);
            if (action === 'decide') return reply(200, await gateway.decideWorkbenchStep(jobId, stepId, payload, via));
            if (action === 'recover') return reply(200, await gateway.recoverWorkbenchStep(jobId, stepId, payload, via));
            return reply(200, await gateway.rollbackWorkbenchStep(jobId, stepId, payload, via));
          }
          if (rest === '' || rest === '/refresh' || rest === '/continue' || rest === '/acceptance' || review || answer || one || proposal || stepAction || rest === '/process-requests') return json(res, 405, { error: 'Method not allowed' });
          return json(res, 404, { error: 'No workbench route' });
        } catch (error) {
          if (error instanceof HumanReviewError) return json(res, error.code === 'forbidden' ? 403 : 409, { error: error.code, message: error.message });
          if (error instanceof ProcessRequestError) {
            const status = error.code === 'forbidden' ? 403 : error.code === 'not_found' ? 404 : error.code === 'invalid' ? 400 : 409;
            return json(res, status, { error: error.code, message: error.message });
          }
          if (error instanceof TicketError) return json(res, error.code === 'forbidden' ? 403 : 409, { error: error.code === 'forbidden' ? 'forbidden' : 'conflict', message: error.message });
          if (error instanceof TicketSubmissionError) {
            const status = error.code === 'forbidden' ? 403 : error.code === 'blocked' ? 409 : 409;
            return json(res, status, { error: error.code, message: error.message });
          }
          // A step transition that is illegal for the step's current state is a 409 conflict; an unknown
          // step id is a 404. A parameter-validation failure (missing candidate / note / artifacts) is a
          // 400 bad request, never a missing route.
          if (error instanceof StepOrchestrationError) {
            if (/unknown step/i.test(error.message)) return json(res, 404, { error: 'not_found', message: error.message });
            if (STEP_REQUEST_PARAM_ERROR.test(error.message)) return json(res, 400, { error: 'invalid_step_request', message: error.message });
            return json(res, 409, { error: 'conflict', message: error.message });
          }
          if (error instanceof z.ZodError) return json(res, 400, { error: 'Invalid workbench parameters' });
          // A malformed percent-encoding in a URL segment (`decodeURIComponent`) is a bad request, not a
          // missing route: an invalid `%`-encoded stepId must answer 400 exactly like an invalid jobId.
          if (error instanceof URIError) return json(res, 400, { error: 'invalid_step_request', message: error.message });
          // Defense in depth behind the schema refinement: a plain parameter-validation error thrown by
          // `decideStepApproval` / `recoverBlockedStep` is a 400, never the generic 404 below.
          if (error instanceof Error && STEP_REQUEST_PARAM_ERROR.test(error.message)) {
            return json(res, 400, { error: 'invalid_step_request', message: error.message });
          }
          return json(res, 404, { error: error instanceof Error ? error.message : 'Task not found' });
        }
      }
      if (req.method !== 'POST' || req.url !== '/invoke') return json(res, 404, { error: 'No route' });
      // Local tools are trusted. The separate tailnet receiver below never exposes /invoke.
      if (req.headers.origin) return json(res, 403, { error: 'Browser-origin invocation is not allowed' });
      const request = z.object({ method: string.optional(), capability: string.optional(), params: z.unknown() }).parse(await body(req));
      rejectedMethod = request.method ?? request.capability;
      const requiresSuperAgentToken = rejectedMethod === 'session_capability_declare'
        || rejectedMethod === 'session_rotate'
        || (rejectedMethod !== undefined && PM_SCOPE_METHODS.has(rejectedMethod))
        || (rejectedMethod === 'session_logical_register'
          && request.params !== null && typeof request.params === 'object' && !Array.isArray(request.params)
          && ((request.params as { kind?: unknown }).kind === 'resident'
            || ((request.params as { capabilities?: unknown }).capabilities !== undefined
              && (request.params as { capabilities?: unknown }).capabilities !== null)));
      if (requiresSuperAgentToken) {
        const expected = Buffer.from(process.env[gateway.config.superagentCapabilityTokenEnv] ?? '');
        const supplied = Buffer.from(String(req.headers['x-1agents-superagent-token'] ?? ''));
        if (expected.length === 0 || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
          return json(res, 403, { error: 'superagent_capability_auth_required', message: 'A valid SuperAgent capability token is required' });
        }
      }
      // Derive the origin session for the audit WITHOUT keeping or logging the params themselves.
      const params = request.params;
      rejectedOriginSessionId = params && typeof params === 'object' && !Array.isArray(params)
        && typeof (params as { originSessionId?: unknown }).originSessionId === 'string'
        ? (params as { originSessionId: string }).originSessionId : undefined;
      rejectedCallerStrings = collectCallerStrings(params);
      // `/invoke` is the agent-facing query boundary: repeated single-job reads are short-circuited
      // for 30 seconds with a friendly reminder. In-process `gateway.invoke(...)` callers do not opt
      // into it. The RSI CLI and the task tools' internal batch/review reads send the explicit
      // bypass header because they need the original on-demand refresh semantics.
      const freshQuery = req.headers[EXECUTION_QUERY_POLLING_BYPASS_HEADER] === '1';
      return json(res, 200, await gateway.invoke(request.method ?? request.capability ?? '', request.params,
        { executionQueryPollingGuard: !freshQuery }));
    } catch (error) {
      // Align /invoke with the workbench: deterministic policy/parameter failures are 4xx, never retryable 5xx.
      if ((error instanceof ProcessRequestError || error instanceof HumanReviewError || error instanceof TicketError) && error.code === 'forbidden') {
        return json(res, 403, { error: 'forbidden', message: error.message });
      }
      if (error instanceof TicketSubmissionError) {
        const status = error.code === 'forbidden' ? 403 : 409;
        return json(res, status, { error: error.code, message: error.message });
      }
      if (error instanceof RoomError) {
        const status = error.code === 'not_found' ? 404 : error.code === 'forbidden' ? 403 : error.code === 'conflict' || error.code === 'full' ? 409 : 400;
        return json(res, status, { error: error.code, message: error.message });
      }
      if (error instanceof SessionRotationError) {
        const status = error.code === 'forbidden' ? 403 : error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 400;
        return json(res, status, { error: error.reasonCode, message: error.message });
      }
      if (error instanceof LogicalSessionError) {
        return json(res, error.status, { error: error.code, message: error.message });
      }
      if (error instanceof CaseError) return json(res, error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 400,
        { error: error.code, message: error.message });
      // Async Todo private RPCs (PR-C): the class decides the status, and a CAS conflict answers the
      // LATEST boardRevision so the caller can retry against the right version instead of re-reading.
      if (error instanceof AsyncTodoError) {
        const status = error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : error.code === 'limit' ? 413 : 400;
        const boardRevision = rejectedOriginSessionId === undefined ? undefined : gateway.latestAsyncTodoBoardRevision(rejectedOriginSessionId);
        return json(res, status, { error: error.code, message: error.message,
          ...(status === 409 && boardRevision !== undefined ? { boardRevision } : {}) });
      }
      if (error instanceof CaseDagError) return json(res, error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : error.code === 'forbidden' ? 403 : 400,
        { error: error.code, message: error.message });
      if (isPmError(error)) {
        return json(res, pmErrorHttpStatus(error.code), {
          error: error.code,
          message: error.message,
          retryable: false,
          ...(error.details ? { details: error.details } : {}),
        });
      }
      // P1: a deterministic 400 gets ONE redacted audit line. It names the status/method/originSessionId/
      // kind and — for a ZodError only — `issues: [{ path, code }]`. It never carries the prompt, the raw
      // params, a token, a secret or a header. An optional `onInvokeRejected` lets a host record it too.
      const isZod = error instanceof z.ZodError;
      const issues = isZod
        ? error.issues.map(issue => ({ path: issue.path.join('.') || '<root>', code: String(issue.code) }))
        : undefined;
      const kind = isZod ? 'schema' : error instanceof Error ? error.name : 'unknown';
      // S8: a non-Zod Error previously logged only `kind:"Error"`, which cannot distinguish an
      // unavailable target from a transport/network/auth failure. Add a redacted message summary
      // derived from error.message only — never from params, prompt, headers or the raw body.
      const summary = isZod ? undefined : redactForLog(error instanceof Error ? error.message : error);
      try {
        // S8: bound the audit fields so a hostile request cannot flood logs with a megabyte-long method
        // or origin id. Nothing here is derived from the prompt/params/headers.
        const audit = { status: 400 as const,
          method: (rejectedMethod ?? '<unknown>').slice(0, 128),
          ...(rejectedOriginSessionId !== undefined ? { originSessionId: rejectedOriginSessionId.slice(0, 256) } : {}),
          kind, ...(issues ? { issues } : {}), ...(summary ? { summary } : {}) };
        console.error(`[a2a-gateway] invoke.rejected ${JSON.stringify(audit)}`);
        gateway.onInvokeRejected?.(audit);
      } catch { /* auditing must never change the response */ }
      return json(res, 400, isZod
        ? { error: 'Invalid method parameters', message: `参数校验失败：${describeInvokeIssues(error.issues as readonly InvokeIssueLike[], rejectedCallerStrings)}`, ...(issues ? { issues } : {}) }
        : (error instanceof DispatchPreflightError
          ? { error: error.message, code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) }
          : { error: error instanceof Error ? error.message : 'Invocation failed' }));
    } finally {
      // Workbench/bearer routes mutate state directly; persist any pending coalesced write once the request is done.
      try { gateway.flush(); } catch { /* best effort at the request boundary */ }
    }
  })(); });
  const callbackServers = new Set<http.Server>();
  const callbackAbort = new AbortController();
  let callbackPort: number | undefined;
  let automationServer: http.Server | undefined;
  let automationPort: number | undefined;
  const callbackHandler = gateway.config.callback ? (req: IncomingMessage, res: ServerResponse) => { void (async () => {
    const callback = gateway.config.callback!;
    if (!authenticated(req, callback.token)) return json(res, 401, { error: 'Unauthorized' });
    if (req.method !== 'POST' || req.url !== new URL(callback.url).pathname) return json(res, 404, { error: 'No route' });
    try { const event = await body(req); json(res, 202, { accepted: true }); void gateway.receivePush(event).catch(() => {}); }
    catch { json(res, 400, { error: 'Invalid A2A event' }); }
  })(); } : undefined;
  const bindCallback = async (): Promise<void> => {
    if (!gateway.config.callback || !callbackHandler) return;
    if (callbackAbort.signal.aborted) throw callbackAbort.signal.reason ?? new Error('callback stopped');
    const receiver = http.createServer(callbackHandler);
    callbackServers.add(receiver);
    try {
      callbackPort = await listen(receiver, gateway.config.callback.port, gateway.config.callback.host);
      if (callbackAbort.signal.aborted) {
        await stop(receiver);
        throw callbackAbort.signal.reason ?? new Error('callback stopped');
      }
      callbackHealth.state = 'listening';
    } catch (error) {
      callbackServers.delete(receiver);
      receiver.close(() => {});
      throw error;
    }
  };
  try {
    const port = await listen(server, gateway.config.port, '127.0.0.1');
    manifestPort = port;
    if (gateway.config.callback) {
      const callback = gateway.config.callback;
      try {
        await bindCallback();
      } catch (error) {
        if (!isRetryableCallbackBindError(error)) throw error;
        callbackHealth.state = 'pending';
        console.error(`[a2a-gateway] ${new Date().toISOString()} callback listen pending: ${callback.host}:${callback.port} ${error instanceof Error ? error.message : String(error)}`);
        void retryCallbackBind({
          bind: bindCallback,
          signal: callbackAbort.signal,
          onPending: (cause, at) => console.error(`[a2a-gateway] ${at} callback listen pending: ${callback.host}:${callback.port} ${cause instanceof Error ? cause.message : String(cause)}`),
        }).catch(cause => {
          if (callbackAbort.signal.aborted) return;
          console.error(`[a2a-gateway] ${new Date().toISOString()} callback listen failed: ${cause instanceof Error ? cause.message : String(cause)}`);
        });
      }
    }
    if (gateway.config.automation && gateway.automation) {
      automationServer = createAutomationServer(gateway.automation);
      automationPort = await listen(automationServer, gateway.config.automation.port, gateway.config.automation.host);
    }
    const entry = buildGatewayServiceManifest(port);
    const contractViolations = methodContractViolations(REMOTE_AGENT_METHODS);
    if (contractViolations.length) console.error(`[a2a-gateway] DreamMate registration contract violated: ${contractViolations.join('; ')}`);
    const registration = options.report === false ? undefined : await reportAndHoldRegistration(entry);
    if (registration && !registration.ok) console.error(`[a2a-gateway] DreamMate registration failed: ${registration.reason ?? 'unknown reason'}`);
    // Node's directory is ephemeral. Re-report after a Node restart; this never registers new execution targets.
    let lastDreamMateReason: string | undefined;
    const reporting = options.report === false ? undefined : setInterval(() => {
      void reportToAgent(entry).then(result => {
        if (!result.ok) {
          const reason = result.reason ?? 'unknown reason';
          if (reason !== lastDreamMateReason) {
            lastDreamMateReason = reason;
            console.error(`[a2a-gateway] ${new Date().toISOString()} DreamMate re-registration failed: ${reason}`);
          }
        } else {
          if (lastDreamMateReason !== undefined) {
            console.error(`[a2a-gateway] ${new Date().toISOString()} DreamMate re-registration recovered`);
            lastDreamMateReason = undefined;
          }
        }
      }).catch(error => {
        const msg = error instanceof Error ? error.message : String(error);
        if (msg !== lastDreamMateReason) {
          lastDreamMateReason = msg;
          console.error(`[a2a-gateway] ${new Date().toISOString()} DreamMate re-registration error: ${msg}`);
        }
      });
    }, 15_000);
    reporting?.unref();
    let closing: Promise<void> | undefined;
    return { gateway, port, callbackPort, automationPort, registration, close: async () => {
      closing ??= (async () => {
        if (reporting) clearInterval(reporting);
        callbackAbort.abort();
        // Stop the Reader before draining HTTP requests that may be awaiting a scan.
        await gateway.projectDiscovery?.close();
        // Step-1: end every open SSE response and clear the heartbeat BEFORE `server.close()`, which
        // would otherwise wait forever on a stream nobody closes.
        gateway.workbenchEvents.close();
        gateway.rooms?.close();
        // Stop accepting requests and drain their ledger writes while this instance
        // still owns the storage lease. Automation continuations and its admission
        // queue can outlive the gateway operation they awaited.
        await Promise.all([stop(server), ...[...callbackServers].map(item => stop(item)), ...(automationServer ? [stop(automationServer)] : [])]);
        await gateway.close();
      })();
      await closing;
    } };
  } catch (error) {
    callbackAbort.abort();
    gateway.workbenchEvents.close();
    gateway.rooms?.close();
    await Promise.all([stop(server), ...[...callbackServers].map(item => stop(item)), ...(automationServer ? [stop(automationServer)] : [])]);
    await gateway.close(); throw error;
  }
}
