/** Shared A2A 1.0 server, persistent state and host-independent executor interfaces. */
export { createA2AServer } from './server.js';
export type { A2AServerOptions } from './server.js';
export { isBypassOrEscalationRequest } from '../execution/process-request.js';
export { A2AResubmitError } from './resubmit.js';
export { WorkbenchUi, WORKBENCH_UI_PATH, isAgentRequest, sameOriginBrowser, serveWorkbenchPage } from './workbench-ui.js';
export type { A2AResubmission, A2AResubmitCode, A2ASessionTask } from './resubmit.js';
export { FileA2AStore } from './store.js';
export type { A2AAcpConfigOption, A2AAcpConfigOptionChoice, A2AAcpModeOption, A2AAcpOptionItem, A2AAcpOptions, A2ABackend, A2ACloseResult, A2AOptionCatalog, A2AOptionCatalogInput, A2AOptionMode, A2APrepareInput, A2ARunResult, A2ASelectedOptions, A2ASessionStatus, A2ATarget, A2APreflightInput, A2APreflightRequirements, A2APreflightReport, A2ARoleSkills } from './types.js';
export { bindA2AExecution, currentA2AExecution, unbindA2AExecution } from './execution-binding.js';
export type { A2AExecutionRef } from './execution-binding.js';
export { A2ADispatchRejectedError, a2aRoleSkillsSchema } from './types.js';
export type { A2AExecutionOptions } from './executor.js';
export { a2aPreflightInputSchema, a2aPreflightRequirementsSchema, a2aPreflightReportSchema, A2APreflightError, runA2APreflight } from './preflight.js';
export { a2aModelCatalogSchema } from './model-catalog.js';
export type { A2AModelCatalog } from './model-catalog.js';
export {
  a2aOptionCatalogSchema,
  classifyUnknownPresetError,
  DEFAULT_OPTION_CATALOG_CACHE_TTL_MS,
  DEFAULT_OPTION_CATALOG_TIMEOUT_MS,
  DispatchPreflightError,
  migrateAcpOptionId,
  MODEL_ALIAS_CANONICAL,
  OptionCatalogCache,
  optionCatalogCacheKey,
  resolveAcpOptionChoice,
  resolveStandardCatalogModel,
  validateDispatchOptionsAgainstCatalog,
} from './dispatch-preflight.js';
export type {
  DispatchPreflightErrorCode,
  OptionCatalogLookupResult,
  ValidateDispatchOptionsInput,
  ValidateDispatchOptionsResult,
} from './dispatch-preflight.js';
export { a2aResultContractSchema, A2AResultValidationError, clearHostUsage, createA2AResultMetadata, hostCostUsd, MAX_HOST_COST_USD, recordHostUsage, sanitizeHostUsage, saveA2AResultMetadata, takeHostUsage } from './result-metadata.js';
export type { A2AHostUsage, A2AResultContract, A2AVerifiedArtifact, A2AResultMetadata, A2AGitDelivery } from './result-metadata.js';
export { RemoteAgentGateway, serveA2AGateway, REMOTE_AGENT_METHODS, buildGatewayServiceManifest, methodContractViolations, EXECUTION_QUERY_POLLING_BYPASS_HEADER } from './gateway.js';
export type { A2AGatewayConfig, GatewayServiceManifest, RemoteAgentNotice } from './gateway.js';
export { METHOD_RETURNS, CORE_RETURNS_METHODS, TICKET_RETURNS, attachMethodReturns } from './method-returns.js';
export type { JsonSchema } from './method-returns.js';
export { runExecutorTicket } from '../execution/ticket-executor.js';
export type { ExecutorTicketArgs, ExecutorTicketChannel, ExecutorTicketScope, ExecutorTicketTool } from '../execution/ticket-executor.js';
export { countPendingGovernanceProposals, projectDelegationMirror, toL0ExecutionStatus } from '../execution/delegation-mirror.js';
export type {
  DelegationMirror, L0ExecutionStatus, L0LifecycleMode, L0ReviewStatus, ProjectDelegationMirrorParams,
} from '../execution/delegation-mirror.js';
export { ProjectRoleDiscovery, DISCOVERY_METHODS, projectDiscoveryConfigSchema } from '../execution/project-discovery.js';
export { ExemplarStore, EXEMPLAR_METHODS, exemplarConfigSchema, exemplarCaptureSchema, exemplarGetSchema, exemplarListSchema, ExemplarError } from '../execution/exemplar.js';
export type { ExemplarConfig, ExemplarConfigInput, ExemplarCaptureInput, ExemplarErrorCode, ExemplarObservedCost, ExemplarRecord, ExemplarSignalArtifact, ExemplarSourceRecord, ExemplarSummary, JobLookupContext } from '../execution/exemplar.js';
export { A2AAutomation } from './automation.js';
export type { A2AAutomationConfig, AutomationRun, AutomationRunStatus } from './automation.js';
export { DirectoryLease, isStorageBusy } from './lease.js';
export { CapacityGovernor, CapacityError } from '../capacity.js';
export { CapacityQueue } from '../capacity-queue.js';
export type { CapacityOptions, CapacityLease, CapacitySnapshot } from '../capacity.js';
export { SessionDelivery, formatSessionMessageMetadata, messagePreview, sessionHostMigrateSchema } from './session-delivery.js';
export type { SessionBinding, SessionCapabilities, SessionDeliveryReceipt, SessionDeliveryStatus, SessionHostMigration, SessionMessageReplyState, SessionMessageThreadSummary, SessionMessageInboxResult, SessionMessageInboxInput, ResolvedSessionMessageReply } from './session-delivery.js';
export { sessionHostSchema, deliverSessionMessage, messageCorrelationSchema, SessionDeliveryError, isBareUuid, normalizeSessionIdForHost } from './session-hosts.js';
export type { MessageCorrelation, SessionDeliveryMode, SessionHost, SessionNoticeMeta } from './session-hosts.js';
export { formatNoticeSummary, formatProcessRequestNotice, formatProcessRequestSummary, formatSubscriberNotice, formatSubscriberNoticeSummary } from './notices.js';
export type { ProcessRequestNotice } from './notices.js';
export { detectStandaloneProviderErrorText } from '../execution/turn-anomaly.js';
export type { StandaloneProviderErrorMatch } from '../execution/turn-anomaly.js';
export {
  classifyTurnCompletionAttribution,
  completionPolicyPatchSchema,
  completionPolicySchema,
  decideCompletionAction,
  DEFAULT_COMPLETION_POLICY,
  ON_BACKGROUND_PENDING_MODES,
  ON_EMPTY_TURN_MODES,
  ON_MISSING_SUBMIT_MODES,
  ON_PROVIDER_ERROR_MODES,
  resolveCompletionPolicy,
  TURN_COMPLETION_ATTRIBUTIONS,
} from '../execution/completion-policy.js';
export type {
  CompletionDecision,
  CompletionDecisionInput,
  CompletionPolicy,
  CompletionPolicyPatch,
  TurnCompletionAttribution,
  TurnCompletionAttributionInput,
} from '../execution/completion-policy.js';
export { EXPLICIT_SUBMIT_STATUSES, explicitSubmitPayloadSchema } from '../execution/explicit-submit.js';
export type { ExplicitSubmissionRecord, ExplicitSubmitPayload, ExplicitSubmitStatus } from '../execution/explicit-submit.js';
// S1 read-only derived Todo relations. The gateway PM maps these into A2A/workbench responses;
// no gateway schema or contract accepts these non-authoritative values.
export {
  deriveTodoRelations, TODO_RELATION_SOURCE, TODO_RELATION_READ_ONLY, TODO_RELATION_AUTHORITATIVE,
  TODO_RELATION_CONTRACT_ELIGIBLE, TODO_RELATION_GATE_ELIGIBLE,
} from '../execution/todo-relations.js';
export type {
  DeriveTodoRelationsQuery, DerivedTodoBlockedBy, DerivedTodoBlockedReason, DerivedTodoDiagnostic,
  DerivedTodoDiagnosticCode, DerivedTodoHints, DerivedTodoRelationAggregate, DerivedTodoRelationEdge,
  DerivedTodoRelationField, DerivedTodoRelationKind, DerivedTodoRelationRow, DerivedTodoRelationView,
  TodoRelationSource,
} from '../execution/todo-relations.js';
export {
  A2A_APPROVAL_MCP_SERVER_NAME,
  A2A_APPROVAL_MCP_SERVICE_ID,
  A2A_APPROVAL_MCP_TOOLS,
  createA2AApprovalMcpHandler,
  runA2AApprovalMcpStdio,
} from './approval-mcp.js';
export type { A2AApprovalMcpOptions, JsonRpcRequest, JsonRpcResponse, McpToolCallResult, McpToolDefinition } from './approval-mcp.js';
