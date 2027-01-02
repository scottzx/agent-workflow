/** Read projections of the ACP execution ledger, separate from ProjectItem. */
export type AcpTaskFilter = 'all' | 'pending' | 'working' | 'failed';
export type AcpReviewAction = 'comment' | 'approve' | 'changes_requested' | 'cancel';
export type AcpReviewStatus = 'pending' | 'approved' | 'changes_requested' | 'superseded' | 'canceled';

export interface AcpJobRef {
    sourceId: string;
    jobId: string;
}
/** Safe identity fields from the execution attempt's frozen target snapshot. */
export interface AcpExecution {
    kind: 'temporary' | 'resident' | 'workflow' | 'unknown';
    targetId: string;
    targetName?: string;
    roleId?: string;
    agentPreset?: string;
    presetStatus: 'recorded' | 'host_default' | 'unknown' | 'not_applicable';
    service?: string;
    serviceInfo?: {
        kind: 'a2a' | 'gateway_workflow' | 'activepieces' | 'unknown';
        source: 'backend_run' | 'target_snapshot' | 'workflow_run' | 'unrecorded';
        host?: string;
        port?: number;
        locality?: 'loopback' | 'network';
        connectionAlias?: string;
    };
    provider?: string;
    connectionId?: string;
}
export interface AcpTaskSummary {
    jobId: string;
    sourceId: string;
    title?: string;
    originSessionId: string;
    parentJobRef?: AcpJobRef;
    parentAttemptId?: string;
    purpose?: string;
    caseId?: string;
    targetId: string;
    execution?: AcpExecution;
    executionStatus: string;
    displayStatus?: string;
    phase?: string;
    createdAt?: string | null;
    updatedAt: string;
    stale?: boolean;
    reviewStatus?: AcpReviewStatus;
    currentAttemptId: string;
    progressSummary?: string;
    pendingReviewId?: string;
    pendingProcessRequestId?: string;
    channel?: 'trial' | 'formal' | 'standalone';
    agentId?: string;
    agentName?: string;
    agentPhase?: 'developing' | 'published';
    resultRevision?: string;
    inFlightAttemptIds?: string[];
    unresolvedAttemptIds?: string[];
    businessAcceptance?: AcpBusinessAcceptance;
    blockedTools?: string[];
    canContinue?: boolean;
    canAccept?: boolean;
    pendingHandoffId?: string;
    ticketSummary?: AcpTicketSummary;
    /** Multi-step progress: 1-based current step, total, status and gate/block facts. Absent on single-step legacy jobs. */
    stepProgress?: AcpStepProgress;
}

// ---------------------------------------------------------------------------------------------
// Step-by-step gated orchestration (Phase 3 workbench projection). All fields mirror the backend
// `step-orchestration.ts` contracts; a single-step legacy task simply omits `stepProgress` /
// `stepOrchestration`, so no existing view changes.
// ---------------------------------------------------------------------------------------------
export type AcpStepStatus = 'locked' | 'running' | 'checking' | 'awaiting_approval' | 'passed' | 'blocked' | 'canceled';
export type AcpGateStage = 'script' | 'checklist' | 'rubric';
export type AcpBlockedReason = 'bounce_limit_exceeded' | 'session_lost' | 'gate_error';
export type AcpCompanionRole = 'executor' | 'checker' | 'evaluator';

export interface AcpStepGateReceipt {
    stage: AcpGateStage;
    outcome: 'pass' | 'bounce' | 'skipped' | 'warning';
    observedAt: string;
    note?: string;
}

export interface AcpRubricWarning {
    stage: 'rubric';
    reason: 'bounce' | 'session_lost' | 'gate_error' | 'observe';
    message: string;
    observedAt: string;
}

export interface AcpHumanGateReceipt {
    decidedBy: { kind: 'person' | 'coach' | 'application'; id?: string; agent?: string; sessionId?: string; via?: 'page' | 'relay' };
    outcome: 'approved' | 'changes_requested' | 'takeover_passed';
    observedAt: string;
    note?: string;
}

export interface AcpStepGateReceipts {
    script?: AcpStepGateReceipt;
    checklist?: AcpStepGateReceipt;
    rubric?: AcpStepGateReceipt;
    rubricWarning?: AcpRubricWarning;
    human?: AcpHumanGateReceipt;
}

export interface AcpFrozenArtifact {
    path: string;
    digest: string;
    size?: number;
    mediaType?: string;
    /** A safe http(s) preview / online-video link for this artifact. */
    url?: string;
}

export interface AcpStepGates {
    script?: { checks?: string[]; maxBounces?: number; [key: string]: unknown };
    checklist?: { checklistRefs?: string[]; maxRevisions?: number; [key: string]: unknown };
    rubric?: { dimensions?: string[]; enforcement?: 'observe' | 'block'; maxBounces?: number; threshold?: number; [key: string]: unknown };
    humanGate?: boolean;
    [key: string]: unknown;
}

export interface AcpStepDecision {
    kind: 'person' | 'coach' | 'application';
    id?: string;
    agent?: string;
    sessionId?: string;
    via?: 'page' | 'relay';
}

export interface AcpStepRecord {
    stepId: string;
    title: string;
    dependsOn: string[];
    submitMode: 'turn_end' | 'ticket_submit';
    status: AcpStepStatus;
    gateStage?: AcpGateStage;
    attemptCount: number;
    scriptBounceCount: number;
    qaRevisionCount: number;
    rubricBounceCount: number;
    gates?: AcpStepGates;
    blockedReason?: AcpBlockedReason;
    blockedSessionRole?: AcpCompanionRole;
    blockedDetail?: string;
    gateReceipts: AcpStepGateReceipts;
    frozenArtifacts?: AcpFrozenArtifact[];
    resultRevision?: string;
    resultDigest?: string;
    decidedBy?: AcpStepDecision;
    startedAt?: string;
    passedAt?: string;
    updatedAt: string;
}

export interface AcpCompanionSessionUsage {
    inputTokens?: number;
    outputTokens?: number;
    elapsedMs?: number;
    [key: string]: unknown;
}

export interface AcpCompanionBackendRunRef {
    provider?: string;
    remote?: string;
    taskId?: string;
    contextId?: string;
    sessionId?: string;
    flowRunId?: string;
    [key: string]: unknown;
}

/** Mirrors the real `LedgerTargetSnapshot` (`ledger.ts`): a frozen copy of the resolved target, not a
 *  display alias. It has no `targetName`/`targetKind` field — route/label facts come from `targetId`,
 *  `roleId`, `provider` and (for the run) `backendRunRef`. */
export interface AcpCompanionTargetSnapshot {
    targetId?: string;
    configVersion?: number;
    targetConfigVersion?: number;
    connectionId?: string;
    connectionVersion?: number;
    provider?: string;
    roleId?: string;
    [key: string]: unknown;
}

export interface AcpCompanionSessionRef {
    sessionId?: string;
    backendRunRef?: AcpCompanionBackendRunRef;
    targetSnapshot?: AcpCompanionTargetSnapshot;
    status: 'idle' | 'active' | 'lost' | 'closed';
    resetCount: number;
    updatedAt?: string;
    usage?: AcpCompanionSessionUsage;
}

export interface AcpStepOrchestration {
    currentStepId?: string;
    steps: AcpStepRecord[];
    sessions?: Partial<Record<AcpCompanionRole, AcpCompanionSessionRef>>;
}

export interface AcpStepProgress {
    currentIndex: number;
    total: number;
    currentStepId?: string;
    currentStepTitle?: string;
    currentStatus?: AcpStepStatus;
    gateStage?: AcpGateStage;
    blockedReason?: AcpBlockedReason;
    blockedSessionRole?: AcpCompanionRole;
}

export interface AcpApprovalStepGate {
    stepId: string;
    stepTitle: string;
    stepIndex: number;
    totalSteps: number;
    mode: 'awaiting_approval' | 'blocked';
    blockedReason?: AcpBlockedReason;
    blockedSessionRole?: AcpCompanionRole;
    blockedDetail?: string;
    resultRevision?: string;
    resultDigest?: string;
    gateReceipts: AcpStepGateReceipts;
    frozenArtifacts?: AcpFrozenArtifact[];
}

export interface AcpBusinessAcceptance {
    attemptId: string;
    resultRevision: string;
    resultDigest: string;
    reviewStatus: 'pending' | 'accepted' | 'changes_requested';
    note?: string;
    recordedAt: string;
    decidedBy?: { kind: 'person' | 'coach'; agent?: string; sessionId?: string };
}

export interface AcpTaskList {
    items: AcpTaskSummary[];
    total: number;
    counts: Record<AcpTaskFilter, number>;
    offset: number;
    limit: number;
}

export interface AcpArtifact {
    path?: string;
    url?: string;
    mediaType?: string;
    sha256?: string;
}
export interface AcpAttempt {
    attemptId: string;
    jobId: string;
    previousAttemptId?: string;
    targetId?: string;
    execution?: AcpExecution;
    executionStatus: string;
    submissionStatus?: string;
    backendRunRef?: { remote?: string; taskId?: string; contextId?: string; sessionId?: string };
    createdAt?: string | null;
    updatedAt?: string;
    checkedAt?: string;
    stale?: boolean;
    diagnostic?: string;
    phase?: string;
    result?: {
        resultSummary?: string;
        resultRevision?: string;
        artifactLinks?: AcpArtifact[];
        resultAvailable?: boolean;
    };
}

export interface AcpReviewEvent {
    action: AcpReviewAction;
    note?: string;
    actor: { id: string; displayName?: string; source: string };
    at: string;
}
export interface AcpScriptSlide {
    title: string;
    message: string;
    body: string[];
    visual: string;
    sources: string[];
    facts: string[];
    notes: string;
}
export interface AcpReview {
    reviewId: string;
    jobId: string;
    status: AcpReviewStatus;
    revision: string;
    digest: string;
    attemptId: string;
    authorAttemptId?: string;
    title?: string;
    createdAt: string;
    updatedAt?: string;
    preview: { title: string; slides: AcpScriptSlide[]; kind?: 'markdown'; markdown?: string; reportPath?: string };
    history: AcpReviewEvent[];
    canReview?: boolean;
    resumeStatus?: 'pending' | 'applied' | 'processing' | 'completed' | 'failed';
    resumeError?: string;
}
export interface AcpProgressStage {
    stage: string;
    name: string;
    status: string;
    jobId?: string;
    attemptId?: string;
    planned?: boolean;
}
export interface AcpProgress {
    stage?: string;
    phase?: string;
    executionStatus?: string;
    stages: AcpProgressStage[];
    completedStages?: string[];
    remainingStages?: string[];
    availableResults?: {
        revision: string;
        artifacts: AcpArtifact[];
        deliveryReady?: boolean;
        independentReview?: string;
    }[];
    executionElapsedMs?: number;
    humanWaitingMs?: number;
    updatedAt?: string;
}
export interface AcpTaskEvent {
    eventId: string;
    type: string;
    observedAt: string;
    attemptId?: string;
    data?: unknown;
}
export interface AcpDependency {
    from: string;
    to?: string;
    kind: 'parent' | 'depends_on' | 'replaces' | 'handoff';
    label?: string;
    handoffId?: string;
    status?: 'proposed' | 'accepted' | 'taken' | 'rejected';
}
export interface AcpProcessQuestion {
    id: string;
    question: string;
    header?: string;
    options?: { label: string; description?: string }[];
    multiSelect?: boolean;
    /** The option that asks for free text ("其他/请说明"); inferred by the gateway when absent. */
    otherOptionLabel?: string;
}
export interface AcpProcessRequest {
    requestId: string;
    jobId: string;
    attemptId: string;
    kind: 'question' | 'plan' | 'permission';
    questions?: AcpProcessQuestion[];
    planContent?: string;
    toolTitle?: string;
    toolDetail?: string;
    toolKind?: 'read' | 'write' | 'shell' | 'network' | 'unknown';
    argv?: string[];
    paths?: string[];
    risk?: 'low' | 'medium' | 'high';
    status: 'pending' | 'answered' | 'cancelled' | 'expired';
    deadlineAt: string;
    canAnswer?: boolean;
    answer?: { clientRequestId: string; outcome: string; answers?: Record<string, string | string[]>;
        answerDetails?: Record<string, { value: string | string[]; otherText?: string }>; note?: string; stopTask?: true;
        decidedBy?: { kind: 'person' | 'coach' | 'policy' | 'system'; agent?: string; sessionId?: string } };
}
export interface AcpAgentOption {
    id: string;
    value: string;
    model?: true;
}
export interface AcpAgentRow {
    agentId: string;
    name: string;
    phase: 'developing' | 'published';
    origin: 'draft' | 'release' | 'resident';
    acpAgent?: string;
    roleId?: string;
    targetId?: string;
    agentPreset?: string;
    provider?: string;
    model?: string;
    modeId?: string;
    options: AcpAgentOption[];
    /** Set when the row was registered from a directory's agents/*.md. */
    source?: { path: string; file: string };
    description?: string;
    releaseName?: string;
    sourceAgentId?: string;
    counterpartId?: string;
    taskCount: number;
    pendingCount: number;
}
export interface AcpAgentCatalog {
    developing: AcpAgentRow[];
    published: AcpAgentRow[];
    /** A2A connections a path registration can dispatch through. */
    connections?: { connectionId: string; remote: string }[];
}
/** Either acpAgent, or a DSH-native agentPreset with an optional fixed provider and model. */
export interface AcpAgentPathInput {
    path: string;
    connectionId: string;
    acpAgent?: string;
    agentPreset?: string;
    provider?: string;
    model?: string;
}
export interface AcpAgentDraftInput {
    name?: string;
    acpAgent?: string;
    roleId?: string;
    targetId?: string;
    modeId?: string;
    options?: AcpAgentOption[];
}
export interface AcpProcessAnswerInput {
    clientRequestId: string;
    outcome: 'accepted' | 'cancelled' | 'approved' | 'rejected' | 'abandoned';
    answers?: Record<string, string | string[]>;
    answerDetails?: Record<string, { value: string | string[]; otherText?: string }>;
    note?: string;
    stopTask?: true;
    /** Fail-closed guard: the attempt the card belongs to, so an old-round tap is refused. */
    expectedAttemptId?: string;
    /** Fail-closed guard: the ticket round the person saw when opening the card. */
    expectedRound?: number;
}
export interface AcpTaskDetail extends AcpTaskSummary {
    /** What the task was asked to do (the first attempt's prompt), Markdown. */
    description?: string;
    attempts: AcpAttempt[];
    children: AcpTaskSummary[];
    ancestors?: AcpTaskSummary[];
    progress?: AcpProgress;
    reviews: AcpReview[];
    processRequests?: AcpProcessRequest[];
    events: AcpTaskEvent[];
    dependencies?: AcpDependency[];
    legalNext?: { conventionId: string; toTargetId: string; purpose: string; requireHuman: boolean; when: 'acceptance_accepted' | 'ticket_closed'; achieved: boolean }[];
    artifacts?: { revision: string; digest?: string; artifacts: unknown[] }[];
    ticket?: AcpTicket;
    workflowRun?: { nodes: AcpWorkflowNode[] };
    /** Full multi-step orchestration state (steps, gate receipts, frozen artifacts, 3 companion sessions). Absent on single-step legacy jobs. */
    stepOrchestration?: AcpStepOrchestration;
}
export interface AcpDecisionInput {
    action: AcpReviewAction;
    revision: string;
    digest: string;
    clientRequestId: string;
    note?: string;
}

/** A task's DSH session as seen by the DSH host that embeds the page. */
export interface AcpDshSession {
    available: boolean;
    sessionId?: string;
    task?: { taskId: string; jobId?: string; state: string; running: boolean; resubmittable: boolean };
}

export interface AcpCaseActor {
    kind: 'person' | 'coach';
    id?: string;
    agent?: string;
    sessionId?: string;
    /** `page` is the gateway's own page session; `relay` is a host forwarding with the shared secret. */
    via?: 'page' | 'relay';
}

/** One thing: its goal, its tasks and what waits for a person. */
export interface AcpCaseSummary {
    caseId: string;
    originSessionId: string;
    goal: string;
    title?: string;
    createdAt: string;
    createdBy?: AcpCaseActor;
    updatedAt: string;
    legacy?: boolean;
    taskCount: number;
    pendingCount: number;
    artifactSpace?: string;
    lastActivityAt: string;
}

/** An edge on the canvas: it happened, or it is only proposed. */
export interface AcpCaseEdge {
    handoffId: string;
    fromJobId: string;
    fromAttemptId: string;
    toTargetId: string;
    purpose: string;
    status: 'proposed' | 'accepted' | 'taken' | 'rejected';
    happened: boolean;
    artifactRevision: string;
    artifactDigest: string;
    reason: string;
    note?: string;
    decidedBy?: AcpCaseActor;
    childJobId?: string;
    snapshots?: { digest: string; name: string; size: number; mediaType?: string }[];
    createdAt: string;
    updatedAt: string;
}

/** A standing convention: what may follow this thing, and whether a person has to confirm. */
export interface AcpCaseConvention {
    conventionId: string;
    fromPurpose?: string;
    fromTargetId?: string;
    toTargetId: string;
    toPurpose: string;
    when: 'acceptance_accepted' | 'ticket_closed' | 'fact_reached';
    requireHuman: boolean;
    achieved: boolean;
    condition?: { metric: string; operator: string; value: number };
    recordedAt: string;
}

export interface AcpInboxItem {
    kind: 'review' | 'process_request' | 'handoff' | 'proposal' | 'step_gate';
    id: string;
    caseId?: string;
    jobId: string;
    title: string;
    summary: string;
    revision?: string;
    digest?: string;
    createdAt: string;
    canDecide: boolean;
    channel?: 'trial' | 'formal' | 'standalone';
    proposalId?: string;
    proposalKind?: 'locked' | 'check' | 'role' | 'qa' | 'eval_change' | 'permission_escalation' | 'promote_formal';
    text?: string;
    evidence?: string;
    roleId?: string;
    /** Present only on a `step_gate` item: the step-level facts needed to release or recover one step. */
    stepGate?: AcpApprovalStepGate;
}

export interface AcpCaseArtifact {
    revision: string;
    digest?: string;
    jobId: string;
    artifacts: AcpArtifact[];
}

export interface AcpCaseReceipt {
    receiptId: string;
    channel: string;
    remoteId: string;
    artifactDigest: string;
    artifactRevision?: string;
    url?: string;
    publishedAt: string;
}

export interface AcpCaseFact {
    factId: string;
    metric: string;
    value: number;
    unit?: string;
    source: string;
    observedAt: string;
}

export interface AcpCaseDetail extends AcpCaseSummary {
    tasks: AcpTaskSummary[];
    edges: AcpCaseEdge[];
    conventions: AcpCaseConvention[];
    artifacts: AcpCaseArtifact[];
    receipts: AcpCaseReceipt[];
    facts: AcpCaseFact[];
    inbox: AcpInboxItem[];
}

/** One immutable runtime-DAG node, enriched by the gateway with live execution/review facts. */
export interface AcpCaseDagNode {
    nodeId: string;
    title?: string;
    brief: string;
    dependsOn: string[];
    action: 'continue' | 'handoff';
    sessionSlot: string;
    targetId?: string;
    roleId?: string;
    jobId?: string;
    replacesJobId?: string;
    autonomy: 'manual' | 'propose' | 'auto';
    hasAutoGate?: boolean;
    riskLevel?: 'low' | 'medium' | 'high';
    returnToSlot?: string;
    cycleKey?: string;
    status: 'pending' | 'running' | 'awaiting_route' | 'passed' | 'blocked' | 'canceled';
    frozenArtifacts?: unknown[];
    gateSummary?: string;
    createdAt: string;
    updatedAt: string;
    executionStatus?: string;
    reviewStatus?: 'pending' | 'accepted' | 'changes_requested' | string;
    pendingApprovalId?: string | null;
}

export interface AcpCaseDagEdge {
    edgeId: string;
    fromNodeId: string;
    toNodeId: string;
    action: 'continue' | 'handoff';
    autonomy: 'manual' | 'propose' | 'auto';
    returnToSlot?: string;
    createdAt: string;
}

export interface AcpCaseRouteProposal {
    proposalId: string;
    fromNodeId: string;
    action: 'continue' | 'handoff';
    targetId?: string;
    roleId?: string;
    sessionSlot: string;
    returnToSlot?: string;
    brief: string;
    title?: string;
    requestedAutonomy: 'manual' | 'propose' | 'auto';
    effectiveAutonomy: 'propose' | 'manual';
    downgradeReason?: string;
    requiresPerson?: boolean;
    riskLevel?: 'low' | 'medium' | 'high';
    status: 'pending' | 'approved' | 'rejected';
    createdNodeId?: string;
    decidedBy?: AcpCaseActor;
    decisionNote?: string;
    createdAt: string;
    updatedAt: string;
}

export interface AcpCaseGraph {
    caseId: string;
    goal: string;
    title?: string;
    graphVersion: number;
    lastEventSeq: number;
    activeNodeIds: string[];
    pendingRouteProposalCount: number;
    externalRef?: { ticketId?: string; mandateId?: string; delegatorId?: string };
    mandateEnvelope?: {
        allowedTargets?: string[];
        writeScope?: { ownedPaths?: string[]; forbiddenPaths?: string[] };
        maxCycles?: number;
        allowAutoHandoff?: boolean;
        maxRisk?: 'low' | 'medium' | 'high';
    };
    maxCycles: number;
    cycleCounts: Record<string, number>;
    sessionSlots: Record<string, { jobId?: string; sessionId?: string; targetId?: string; updatedAt: string }>;
    edges: AcpCaseDagEdge[];
    proposals: AcpCaseRouteProposal[];
    nodes: AcpCaseDagNode[];
}

export interface AcpCaseWorkflowDefinition {
    schemaVersion: 2;
    id?: string;
    version?: string;
    name?: string;
    description?: string;
    sessions?: Partial<Record<AcpCompanionRole, { roleId?: string; routingProfile?: string; blind?: boolean; rubricPath?: string; provider?: string; model?: string }>>;
    steps: Array<{
        id: string;
        title: string;
        dependsOn?: string[];
        submitMode?: 'turn_end' | 'ticket_submit';
        promptTemplate?: string;
        injectArtifactsFrom?: string[];
        requiredArtifacts?: string[];
        gates?: AcpStepGates;
    }>;
}

export interface AcpCaseWorkflowExport {
    workflow: AcpCaseWorkflowDefinition;
    json: string;
    digest: string;
    lifecycle: 'trial';
    suggestedPath: string;
    summary: {
        exportedFromCaseId: string;
        sourceGraphVersion: number;
        exportedNodeIds: string[];
        downgradedEdgeCount: number;
        allHumanGated: true;
        linearizedFromBranching: boolean;
        droppedInjections: { stepId: string; nodeIds: string[] }[];
        skippedNodeIds: string[];
    };
}

export interface AcpCaseRouteDecisionInput {
    decision: 'approve' | 'reject';
    note?: string;
    briefOverride?: string;
}

export interface AcpCaseWorkflowExportInput {
    workflowId: string;
    name?: string;
    description?: string;
}

export interface AcpCaseList {
    items: AcpCaseSummary[];
    total: number;
    counts: { all: number; pending: number };
    offset: number;
    limit: number;
    origins: string[];
}

export interface AcpHandoffDecisionInput {
    decision: 'accept' | 'reject';
    note?: string;
}

export interface AcpConventionInput {
    fromPurpose?: string;
    fromTargetId?: string;
    toTargetId: string;
    toPurpose: string;
    when: 'acceptance_accepted' | 'ticket_closed' | 'fact_reached';
    requireHuman?: boolean;
    condition?: { metric: string; operator: 'gte' | 'lte' | 'gt' | 'lt'; value: number };
}

export interface AcpTicketSummary {
    status: string;
    round: number;
    selfCheckDone: number;
    selfCheckTotal: number;
    openMust: number;
    openProposals: number;
    mismatches: number;
}

export interface AcpTicketLog {
    round: number;
    by: string;
    action: string;
    note?: string;
}

export interface AcpCrossCheck {
    kind: 'self_vs_program' | 'self_vs_qa';
    checkId: string;
    claimedState: string;
    claimedNote?: string;
    actualVerdict: 'fail' | 'disagree';
    actualNote?: string;
}

export interface AcpTicketItem {
    id: string;
    source: 'qa' | 'program';
    raisedInRound: number;
    severity: 'must' | 'should';
    where: string;
    problem: string;
    suggestion?: string;
    checkId?: string;
    state: string;
    log: AcpTicketLog[];
    crossCheck?: AcpCrossCheck;
}

export interface AcpTicketProposal {
    id: string;
    kind: 'check' | 'role' | 'qa' | 'locked' | 'eval_change' | 'permission_escalation' | 'promote_formal';
    text: string;
    evidence?: string;
    raisedInRound: number;
    state: 'open' | 'accepted' | 'rejected' | 'done';
    note?: string;
    by?: { kind: 'person' | 'coach'; agent?: string; sessionId?: string; via?: 'page' | 'relay' };
}

export interface AcpTicketSelfCheck {
    id: string;
    kind: 'self' | 'self_and_qa' | 'program';
    severity: 'must' | 'should';
    rule: string;
    evidenceHint?: string;
    state: 'pending' | 'pass' | 'na';
    checkedInRound?: number;
    note?: string;
    log: AcpTicketLog[];
}

export interface AcpTicket {
    roleId: string;
    caseId: string;
    status: string;
    round: number;
    selfChecks?: AcpTicketSelfCheck[];
    items: AcpTicketItem[];
    proposals: AcpTicketProposal[];
    history: { round: number; by: string; action: string; verdict?: string; scores?: Record<string, number>; summary?: string; note?: string }[];
}

export interface AcpWorkflowNode {
    round?: number;
    nodeId?: string;
    status?: 'completed' | 'failed' | 'skipped' | string;
    cached?: boolean;
    skipReason?: string;
    error?: string;
    startedAt?: string;
    finishedAt?: string;
    inputDigest?: string;
}

export type AcpApprovalKind = 'process_request' | 'step_gate' | 'review' | 'handoff' | 'proposal';

export interface AcpApprovalItem {
    kind: AcpApprovalKind;
    id: string;
    jobId: string;
    originSessionId: string;
    caseId?: string;
    channel: 'trial' | 'formal' | 'standalone';
    title: string;
    summary: string;
    createdAt: string;
    updatedAt: string;
    canDecide: boolean;
    deadlineAt?: string;
    revision?: string;
    digest?: string;
    roleId?: string;
    proposalId?: string;
    proposalKind?: AcpTicketProposal['kind'];
    text?: string;
    evidence?: string;
    processRequest?: AcpProcessRequest;
    /** Present only on a `step_gate` item: the step-level facts needed to release or recover one step. */
    stepGate?: AcpApprovalStepGate;
    handoff?: {
        handoffId: string;
        toTargetId: string;
        purpose: string;
        reason: string;
        artifactRevision: string;
        artifactDigest: string;
        snapshots?: { digest: string; name: string; size: number; mediaType?: string }[];
    };
}

export interface AcpApprovalCounts {
    process_request: number;
    step_gate: number;
    review: number;
    handoff: number;
    proposal: number;
}

export interface AcpApprovals {
    totalPending: number;
    counts: AcpApprovalCounts;
    latestCreatedAt: string | null;
    items?: AcpApprovalItem[];
}

export interface AcpRoleRsi {
    roleId: string;
    version: { commit?: string; dirty: boolean };
    checklist: unknown;
    /** The role's recommended first-class workflow (`.1agents/workflows/<id>.json`), or null when it names none. */
    defaultWorkflowId?: string | null;
    gate: {
        ready?: boolean;
        reasons?: string[];
        error?: string;
        required?: number;
        l1Mismatches?: number;
        devRuns?: unknown[];
        testCases?: { caseId: string; kind: string; result: string }[];
        calibration?: { required: boolean; status: string; checksDigest?: string; falsePositives?: number };
    };
    calibration: {
        passed?: boolean;
        calibratedAt?: string;
        falsePositives?: unknown[];
        positiveSamples?: number;
        negativeSamples?: number;
        checksDigest?: string;
        role?: { commit?: string; dirty?: boolean };
    } | null;
}

export interface AcpChatPage {
    items: { id: string; createdAt: number; kind: 'user' | 'assistant_text'; content: string }[];
    hasMore: boolean;
    nextCursor?: string;
    total: number;
}

/**
 * First-class workflow projection (`gateway.workbenchWorkflowList` / `workbenchWorkflow`).
 *
 * These mirror `packages/service/src/execution/workflows.ts` one-for-one: the page never re-derives
 * a digest, a lifecycle or a summary — it renders the gateway's answer.
 */
export interface AcpWorkflowGitVersion {
    commit?: string;
    dirty: boolean;
}

export interface AcpWorkflowSummary {
    totalSteps: number;
    humanGateCount: number;
    autoPassCount: number;
    /** Declared companion-session slots, in executor / checker / evaluator order. */
    sessions: string[];
}

export type AcpWorkflowVersionLifecycle = 'trial' | 'formal';

/** Who registered, promoted or rolled back a snapshot. Only a person may do the last two. */
export interface AcpWorkflowVersionActor {
    kind: 'person' | 'coach' | 'agent' | 'application';
    id?: string;
    via?: string;
}

export interface AcpWorkflowVersionEntry {
    versionId: string;
    digest: string;
    version?: string;
    lifecycle: AcpWorkflowVersionLifecycle;
    createdAt: string;
    createdBy: AcpWorkflowVersionActor;
    evidence?: string;
    reproduceEvidence?: string;
    reproduceEvidenceDigest?: string;
    /** The exact file bytes at snapshot time; the version store re-checks its digest on every load. */
    content: string;
}

export interface AcpWorkflowLifecycle {
    /** `formal` only when the current file bytes are exactly the digest the formal pointer names. */
    currentLifecycle: AcpWorkflowVersionLifecycle;
    versions: AcpWorkflowVersionEntry[];
    formalDigest: string | null;
}

export interface AcpWorkflowRecord {
    workflowId: string;
    name: string;
    description: string;
    version: string | null;
    /** SHA-256 of the UTF-8 file bytes. */
    digest: string;
    relativePath: string;
    gitVersion: AcpWorkflowGitVersion;
    summary: AcpWorkflowSummary;
    lifecycle: AcpWorkflowLifecycle;
    /** The parsed `schemaVersion: 2` body; `parseWorkflowBlueprint` narrows it for display. */
    workflow: unknown;
    /** Jobs created from this workflow (all time, newest first is not implied). */
    jobCount: number;
}

/** A file under `.1agents/workflows` that could not be read: reported, never silently hidden. */
export interface AcpWorkflowListError {
    projectRoot: string;
    workflowId?: string;
    message: string;
}

export interface AcpWorkflowList {
    roots: string[];
    workflows: AcpWorkflowRecord[];
    errors: AcpWorkflowListError[];
}

/** One job frozen against a workflow version; `workflowRef.digest` is the bytes it ran with. */
export interface AcpWorkflowRelatedJob {
    jobId: string;
    title: string | null;
    executionStatus: string;
    updatedAt: string;
    workflowRef: { workflowId?: string; version?: string; digest: string; source: 'file' | 'inline' } | null;
    currentStepId: string | null;
}

export interface AcpWorkflowDetail {
    workflow: AcpWorkflowRecord;
    relatedJobs: AcpWorkflowRelatedJob[];
}

// -------------------------------------------------------------------------------------------------
// PR-T3 read-only telemetry (the /workbench/telemetry/* routes)
//
// These mirror `TraceSummary` / `TraceTopologyProjection` / `SessionSpectrum` from
// `src/execution/topology-telemetry.ts`. The page never recomputes a number: it renders what the
// gateway projected. Every optional field means "the host did not report it" — never zero.
// -------------------------------------------------------------------------------------------------

export type AcpTraceShape = 'single_hop' | 'sequential' | 'parallel_fanout' | 'rework_loop' | 'hybrid_dag';
export type AcpTopologyEdgeKind = 'decompose' | 'return_to_router' | 'reroute' | 'handoff' | 'cross_session_msg' | 'review_of';
export type AcpTopologyConfidence = 'explicit' | 'inferred';

/** One row of `GET /workbench/telemetry/traces`. */
export interface AcpTraceSummary {
    traceId: string;
    startedAt?: string;
    endedAt?: string;
    traceWallMs?: number;
    jobs: number;
    attempts: number;
    maxConcurrency: number;
    shape: AcpTraceShape;
    /** Child execution ms per wall-clock ms. */
    parallelSpeedup?: number;
    /** Child spend per wall-clock ms, in USD/ms. */
    costSpeedup?: number;
    totalTokens: number;
    totalCostUsd?: number;
    sessions: number;
    openAttempts: number;
    lastEdgeAt?: string;
    /** Display enrichment (PR-T7). Optional so older gateways / tests without it keep working. */
    title?: string;
    workspacePath?: string;
    workspaceLabel?: string;
    mergedWorktreeCount?: number;
    coordinatorSessionId?: string;
    coordinatorSessionTitle?: string;
    sessionTitles?: Record<string, string>;
}

export interface AcpTraceList {
    traces: AcpTraceSummary[];
    /** How many traces the gateway knows about, including the ones beyond `limit`. */
    total: number;
    limit: number;
}

/** The six-segment clock of one attempt, in ms. Absent means "no anchor", never zero. */
export interface AcpAttemptDurations {
    queueMs?: number;
    executionMs?: number;
    humanWaitMs: number;
    noticeDeliveryMs?: number;
    noticeAckMs?: number;
    totalMs?: number;
}

export interface AcpAttemptTiming {
    preparedAt: string;
    dispatchedAt?: string;
    workingStartedAt?: string;
    terminalAt?: string;
    noticeDeliveredAt?: string;
    noticeAckedAt?: string;
    humanWaitMs?: number;
}

/** Authoritative host usage for one round (PR-T2). Absent when the host measured nothing. */
export interface AcpAttemptMetrics {
    tokens?: number;
    cachedTokens?: number;
    outputTokens?: number;
    costUsd?: number;
    maxConcurrency?: number;
    sampledAt?: string;
}

export interface AcpTraceAttemptNode {
    attemptId: string;
    executionStatus: string;
    submissionStatus: string;
    sessionId?: string;
    previousAttemptId?: string;
    timing?: AcpAttemptTiming;
    durations: AcpAttemptDurations;
    metrics?: AcpAttemptMetrics;
}

export interface AcpTraceJobNode {
    jobId: string;
    traceId: string;
    originSessionId: string;
    executionStatus: string;
    targetId: string;
    title?: string;
    parentJobId?: string;
    createdAt?: string;
    updatedAt: string;
    attempts: AcpTraceAttemptNode[];
}

export interface AcpTopologyEdge {
    edgeId: string;
    traceId: string;
    kind: AcpTopologyEdgeKind;
    confidence: AcpTopologyConfidence;
    fromSessionId?: string;
    fromJobId?: string;
    fromAttemptId?: string;
    toSessionId?: string;
    toJobId?: string;
    toAttemptId?: string;
    noticeId?: string;
    messageId?: string;
    handoffId?: string;
    latencyMs?: number;
    recordedAt: string;
}

export interface AcpConcurrencyGroup {
    key: string;
    scope: 'origin' | 'parent';
    jobIds: string[];
    startMs: number;
    endMs: number;
    maxConcurrency: number;
}

export interface AcpTraceTimingSummary {
    jobs: number;
    attempts: number;
    earliestPreparedAt?: string;
    latestTerminalAt?: string;
    traceWallMs?: number;
    queueMs: number;
    executionMs: number;
    humanWaitMs: number;
    noticeDeliveryMs: number;
    noticeAckMs: number;
    openAttempts: number;
}

export interface AcpSessionRoleProfile {
    sessionId: string;
    executedAttempts: number;
    executedMs: number;
    executedTokens: number;
    executedCostUsd?: number;
    routedOutCount: number;
    delegatedMs: number;
    delegatedCostUsd?: number;
    routerRatio: number;
    /** Display enrichment (PR-T7). Optional. */
    sessionTitle?: string;
    workspacePath?: string;
    workspaceLabel?: string;
}

/** `GET /workbench/telemetry/traces/:traceId` — the same projection the in-process API returns. */
export interface AcpTraceTopology {
    traceId: string;
    nodes: AcpTraceJobNode[];
    edges: AcpTopologyEdge[];
    concurrencyGroups: AcpConcurrencyGroup[];
    maxConcurrency: number;
    shape: AcpTraceShape;
    parallelSpeedup?: number;
    costSpeedup?: number;
    totalCostUsd?: number;
    totalTokens: number;
    timingSummary: AcpTraceTimingSummary;
    sessionProfiles: AcpSessionRoleProfile[];
    /** Display enrichment (PR-T7). Optional. */
    title?: string;
    workspacePath?: string;
    workspaceLabel?: string;
    mergedWorktreeCount?: number;
    coordinatorSessionId?: string;
    coordinatorSessionTitle?: string;
    sessionTitles?: Record<string, string>;
}

/** One session in the cross-trace spectrum. */
export interface AcpSessionSpectrumEntry {
    sessionId: string;
    traces: number;
    executedAttempts: number;
    executedMs: number;
    executedTokens: number;
    executedCostUsd?: number;
    routedOutCount: number;
    delegatedMs: number;
    delegatedCostUsd?: number;
    routerRatio: number;
    lastSeenAt?: string;
    /** Display enrichment (PR-T7). Optional. */
    sessionTitle?: string;
    workspacePath?: string;
    workspaceLabel?: string;
}

export interface AcpSessionSpectrumTotals {
    sessions: number;
    executedAttempts: number;
    executedMs: number;
    executedTokens: number;
    executedCostUsd?: number;
    routedOutCount: number;
    delegatedMs: number;
    delegatedCostUsd?: number;
    routerRatio: number;
}

/** `GET /workbench/telemetry/sessions`. */
export interface AcpSessionSpectrum {
    sessions: AcpSessionSpectrumEntry[];
    totals: AcpSessionSpectrumTotals;
    traces: number;
    traceIds: string[];
    limit: number;
    availableTraces: number;
}

// -------------------------------------------------------------------------------------------------
// PR-T5 read-only coordinator-session timeline (the /workbench/telemetry/sessions/:id/timeline route)
//
// Mirrors `SessionTimeline` from `src/execution/session-timeline.ts`. Every counter is a count of
// STRUCTURED journal events: no prompt body, no assistant text, no tool arguments and no tool result
// can reach these fields, because the gateway parser never reads them.
// -------------------------------------------------------------------------------------------------

export type AcpTimelineFailureReason =
    | 'timeout' | 'cancelled' | 'rejected' | 'auth' | 'quota' | 'permission' | 'rate_limit' | 'budget' | 'unknown';

export type AcpTimelineGateKind = 'review' | 'acceptance' | 'approval' | 'workflow';
export type AcpTimelineGateStatus = 'passed' | 'rejected' | 'pending' | 'none';

export interface AcpTimelineGate {
    status: AcpTimelineGateStatus;
    kinds: AcpTimelineGateKind[];
    reviewRounds?: number;
    attempts?: number;
}

/** One A2A job a turn dispatched, as the ledger records it. `title` is caller-supplied text. */
export interface AcpTimelineJob {
    jobId: string;
    traceId: string;
    title?: string;
    executionStatus: string;
    createdAt?: string;
    /** PR-T9: the sub-task session the job ran in (clicking a branch drills down to it). */
    childSessionId?: string;
    /** PR-T9: which branch class this sub-task is, for coloring. */
    branchKind?: 'dispatch' | 'review' | 'rework';
    /** PR-T9: measured sub-task runtime in ms. */
    durationMs?: number;
    /** PR-T9: the trunk turn this sub-task's receipt was anchored to. */
    returnTurn?: number;
    /** PR-T13: bounded failure reason enum for failed/canceled/rejected orphan branches. */
    failureReason?: AcpTimelineFailureReason;
    /** PR-T13: authoritative 1ACP gate summary derived from ledger & telemetry. */
    gate?: AcpTimelineGate;
}

/** One cross-session message anchored to a turn (PR-T9). Never carries message content. */
export interface AcpTimelineMessage {
    messageId: string;
    direction: 'out' | 'in';
    peerSessionId: string;
    peerSessionTitle?: string;
    sentAt?: string;
    latencyMs?: number;
    turn?: number;
}

/** One coordinator turn: counts and the clock, nothing else. */
export interface AcpTimelineTurn {
    turn: number;
    startedAt?: string;
    endedAt?: string;
    durationMs?: number;
    reason?: string;
    steps: number;
    toolCalls: number;
    todoUpdates: number;
    todoCreated?: number;
    todoUpdated?: number;
    todoClosed?: number;
    /** Prompt-side tokens: input + cache reads + cache writes. */
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    dispatchedJobs: AcpTimelineJob[];
    /** PR-T9: sub-tasks whose receipt merged back to this turn. */
    returnedJobs?: AcpTimelineJob[];
    /** PR-T9: cross-session messages this trunk turn anchored. */
    crossSessionMessages?: AcpTimelineMessage[];
}

export interface AcpTimelineSummary {
    totalTurns: number;
    a2aTurns: number;
    localOnlyTurns: number;
    totalSteps: number;
    totalToolCalls: number;
    totalTodoUpdates: number;
    totalTodoCreated?: number;
    totalTodoUpdated?: number;
    totalTodoClosed?: number;
    totalDurationMs?: number;
    totalTokens: number;
}

/** `GET /workbench/telemetry/sessions/:sessionId/timeline`. Fail-open: `available: false` is a normal answer. */
export interface AcpSessionTimeline {
    sessionId: string;
    available: boolean;
    reason?: string;
    turns: AcpTimelineTurn[];
    unmatchedJobs: AcpTimelineJob[];
    summary: AcpTimelineSummary;
    /** PR-T9: a human display title for this session (drill-down breadcrumb). */
    sessionTitle?: string;
    /** PR-T9: the canonical workspace label this session ran in. */
    workspaceLabel?: string;
    /** PR-T10: which host's log served this timeline (`dsh`, `claude`, `codex`, `antigravity`, `grok`). */
    provider?: string;
}

// ---------------------------------------------------------------------------------------------
// PR-D: the read-only Async Todo view (`GET /workbench/todos`, §6.5/§7.5).
//
// The page renders a PLAN plus the native Job/Step facts behind it. Nothing here can carry a prompt,
// a tool argument or a host credential: the gateway already replaced the goal with a redacted preview.
// ---------------------------------------------------------------------------------------------

export type AcpTodoLifecycle = 'active' | 'parked_waiting' | 'blocked_human' | 'terminal';
/**
 * The REST readiness vocabulary. `in_progress` (a bound Job is running) and `waiting_input` (the Job
 * waits on the host's own input/auth) are the two states the compact wake frame collapses; neither is
 * ever rendered as 「可派单」.
 */
export type AcpTodoReadiness = 'waiting_dependency' | 'dispatchable' | 'awaiting_acceptance' | 'human' | 'done'
    | 'in_progress' | 'waiting_input';

export interface AcpTodoStep {
    stepId: string;
    title?: string;
    status: string;
    asyncTodoId?: string;
    gateStage?: string;
    blockedReason?: string;
    humanGate?: boolean;
    passedAt?: string;
    updatedAt?: string;
}

/** One bound Job, as native execution facts — never re-derived from the Todo lifecycle. */
export interface AcpTodoJob {
    jobId: string;
    active: boolean;
    stepId?: string;
    boundAt: string;
    lastAttemptId?: string;
    executionStatus?: string;
    currentStepId?: string;
    currentStepTitle?: string;
    stepIndex?: number;
    stepTotal?: number;
    isQueueJob?: boolean;
    queueId?: string;
    steps: AcpTodoStep[];
    /** The hash that opens this Job on the task tab. */
    taskHref: string;
}

export interface AcpTodoProgressBuckets {
    completed: number;
    in_progress: number;
    attention: number;
    failed: number;
    pending: number;
    superseded: number;
}

export type AcpTodoProgressBucket = keyof AcpTodoProgressBuckets;

export interface AcpTodoWaveSummary {
    key: string;
    kind: 'wave' | 'layer';
    label: string;
    originSessionId?: string;
    order: number;
    total: number;
    buckets: AcpTodoProgressBuckets;
    status: 'completed' | 'active' | 'attention' | 'failed' | 'pending';
}

export interface AcpTodoFocusItem {
    todoId: string;
    originSessionId: string;
    title: string;
    lifecycle: AcpTodoLifecycle;
    readiness: AcpTodoReadiness;
    terminalReason?: string;
    jobId?: string;
    taskHref?: string;
    stepIndex?: number;
    stepTotal?: number;
    currentStepTitle?: string;
    blockedReason?: string;
    updatedAt: string;
}

export type AcpTodoMilestoneKind =
    | 'todo_accepted'
    | 'todo_failed'
    | 'todo_canceled'
    | 'todo_superseded'
    | 'review_accepted'
    | 'review_changes_requested'
    | 'step_passed'
    | 'step_blocked'
    | 'step_awaiting_approval'
    | 'wave_settled';

export type AcpTodoMilestoneWindow = '1h' | '24h' | 'all';

export interface AcpTodoMilestone {
    id: string;
    kind: AcpTodoMilestoneKind;
    at: string;
    originSessionId: string;
    todoId?: string;
    title: string;
    stepTitle?: string;
    blockedReason?: string;
    taskHref?: string;
}

export interface AcpTodoWatchdogSummary {
    nudgedOrigins: number;
    totalNudgesInEpoch: number;
    circuitOpenOrigins: string[];
    lastNudgeAt?: string;
}

/** Deterministic, read-only trace statistics for ONE Todo (GET /workbench/todos → items[].traceStats). */
export interface AcpTodoTraceStats {
    /** Total execution rounds recorded for every bound Job of this Todo. */
    attemptCount: number;
    /** Rounds that failed / were canceled or rejected, plus continued rounds. */
    retryCount: number;
    /** Cumulative measured duration (ms) of the bound Jobs; null when none was measured. */
    durationMs: number | null;
    /** Gate receipts whose outcome is a pass. */
    gatePassed: number;
    /** Every gate receipt recorded on the bound Jobs' steps. */
    gateTotal: number;
    /** The most recently bound Job of this Todo; null when never bound. */
    latestJobId: string | null;
    /** That Job's trace identity (`traceId ?? jobId`); null when there is no readable bound Job. */
    latestTraceId: string | null;
}

/** A deterministic remaining-time band derived only from measured completed-Todo durations. */
export interface AcpTodoTraceEstimate {
    medianMs: number;
    minMs: number;
    maxMs: number;
    sampleCount: number;
}

/** The scoped, read-only trace projection of the Todo summary (GET /workbench/todos → summary.traceProjection). */
export interface AcpTodoTraceProjection {
    /** Distinct active (non-terminal) bound task chains inside the visible scope. */
    activeChains: number;
    gatePassed: number;
    gateTotal: number;
    /** Rework / retry / cancel rounds plus superseded items. */
    reworkCount: number;
    completedMedianDurationMs: number | null;
    remainingCriticalPathSteps: number;
    /** Deterministic estimate; null when no usable completed-duration sample exists. */
    estimatedRemainingMs: AcpTodoTraceEstimate | null;
}

export interface AcpTodoSummary {
    total: number;
    effectiveTotal: number;
    completionPercent: number;
    buckets: AcpTodoProgressBuckets;
    readinessCounts: Record<AcpTodoReadiness, number>;
    waves: AcpTodoWaveSummary[];
    attentionItems: AcpTodoFocusItem[];
    inFlightItems: AcpTodoFocusItem[];
    milestones: AcpTodoMilestone[];
    watchdog: AcpTodoWatchdogSummary;
    visibleOrigins: string[];
    /** Read-only trace projection; optional so a summary from an older gateway still renders. */
    traceProjection?: AcpTodoTraceProjection;
}

export interface AcpTodoRow {
    todoId: string;
    originSessionId: string;
    title: string;
    goalPreview: string;
    caseId?: string;
    lifecycle: AcpTodoLifecycle;
    readiness: AcpTodoReadiness;
    advancePolicy: string;
    submitMode: string;
    dependsOn: string[];
    waveId?: string;
    waveKey?: string;
    replacesTodoId?: string;
    order: number;
    todoRevision: number;
    contractRevision: number;
    createdAt: string;
    updatedAt: string;
    terminalAt?: string;
    terminalReason?: string;
    wake: { scope: string; notifyOnTerminal: boolean; nudgeWhenIdle: boolean };
    latestReviewStatus?: string;
    jobs: AcpTodoJob[];
    /** Read-only trace statistics of this Todo; optional so an older gateway response still renders. */
    traceStats?: AcpTodoTraceStats;
}

export interface AcpOriginMeta {
    sessionTitle?: string;
    workspaceLabel?: string;
}

/** `GET /workbench/todos`. `counts` and `summary` describe the scoped set before lifecycle filter and paging. */
export interface AcpTodoList {
    originSessionId?: string;
    boardRevision: number;
    total: number;
    offset: number;
    limit: number;
    counts: Record<AcpTodoLifecycle, number>;
    items: AcpTodoRow[];
    summary?: AcpTodoSummary;
    originMeta?: Record<string, AcpOriginMeta>;
}

export interface AcpTodoDetail extends AcpTodoRow {
    boardRevision: number;
}

// ---------------------------------------------------------------------------
// PM Issue & PR Workbench types (acp-pm/v1 MVP UI)
// ---------------------------------------------------------------------------

export type AcpPmIssueKind = 'task' | 'requirement' | 'bug' | 'discussion';
export type AcpPmIssueState = 'open' | 'closed';
export type AcpPmPrKind = 'code' | 'artifacts' | 'report';
export type AcpPmPrState = 'draft' | 'open' | 'changes_requested' | 'approved' | 'merged' | 'closed';
export type AcpPmPrVerdict = 'comment' | 'request_changes' | 'approve';
export type AcpPmScopeMode = 'self' | 'children' | 'subtree';

export interface AcpPmScopeCounts {
    issuesOpen: number;
    issuesClosed: number;
    prsOpen: number;
    prsMerged: number;
    prsTotal: number;
}

export interface AcpPmScope {
    scopeRoot: string;
    parentScopeRoot: string | null;
    label: string;
    roleId: string | null;
    status: 'active' | 'archived';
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

export interface AcpPmScopeList {
    scopes: AcpPmScope[];
    countsByScope: Record<string, AcpPmScopeCounts>;
    totals: AcpPmScopeCounts;
}

export interface AcpPmComment {
    commentId: string;
    targetType: 'issue' | 'pr';
    targetId: string;
    scopeRoot: string;
    seq: number;
    authorKind: 'person' | 'agent' | 'system';
    authorId: string;
    verdict: AcpPmPrVerdict | null;
    summary: string;
    refs: string[];
    sourcePrId: string | null;
    createdAt: string;
    body: string;
}

export interface AcpPmIssueSummary {
    issueId: string;
    shortRef?: string;
    scopeRoot: string;
    scopeLabel?: string;
    scopeDepth?: number;
    number: number;
    title: string;
    kind: AcpPmIssueKind;
    state: AcpPmIssueState;
    labels: string[];
    parentIssueId: string | null;
    acceptanceCriteria: string[];
    authorKind: 'person' | 'agent' | 'system';
    authorId: string;
    commentCount: number;
    createdAt: string;
    updatedAt: string;
    closedAt: string | null;
    closedByPrId: string | null;
}

export interface AcpPmIssueList {
    viewerScope: string | null;
    scopeMode: AcpPmScopeMode;
    total: number;
    items: AcpPmIssueSummary[];
}

export interface AcpPmIssueDetail {
    viewerScope: string;
    issue: AcpPmIssueSummary;
    body: string;
    comments: AcpPmComment[];
    linkedPrs: Array<{ prId: string; shortRef: string; title: string; kind: AcpPmPrKind; state: AcpPmPrState; relation: string }>;
    links: Array<{ toId: string; relation: string }>;
}

export interface AcpPmPrSummary {
    prId: string;
    shortRef?: string;
    scopeRoot: string;
    scopeLabel?: string;
    scopeDepth?: number;
    number: number;
    revision: number;
    title: string;
    kind: AcpPmPrKind;
    state: AcpPmPrState;
    labels: string[];
    todoId: string | null;
    originSessionId: string | null;
    jobId: string | null;
    attemptId: string | null;
    deliveryDigest: string | null;
    payload: Record<string, unknown>;
    summary: string;
    latestVerdict: AcpPmPrVerdict | null;
    authorKind: 'person' | 'agent' | 'system';
    authorId: string;
    commentCount: number;
    createdAt: string;
    updatedAt: string;
    mergedAt: string | null;
    mergedBy: string | null;
}

export interface AcpPmPrList {
    viewerScope: string | null;
    scopeMode: AcpPmScopeMode;
    total: number;
    items: AcpPmPrSummary[];
}

export interface AcpPmPrDetail {
    viewerScope: string;
    pr: AcpPmPrSummary;
    body: string;
    comments: AcpPmComment[];
    linkedIssues: Array<{ issueId: string; shortRef: string; title: string; state: AcpPmIssueState; relation: string }>;
}

export type AcpLogicalSessionKind = 'resident' | 'a2a' | 'human' | 'user';
export type AcpLogicalSessionStatus = 'active' | 'retired';

export interface AcpLogicalShell {
    sessionId: string;
    host: string;
    boundAt: string;
    retiredAt?: string;
    archived?: boolean;
    rotatedOutTo?: string;
    reason?: string;
}

export interface AcpLogicalCapabilities {
    pm?: boolean;
    resident?: boolean;
    homeCwd?: string;
    roleKind?: 'alice' | 'bob' | 'pm' | 'specialist';
    roleId?: string;
}

export interface AcpLogicalA2AMeta {
    jobId?: string;
    originSessionId?: string;
    targetId?: string;
    role?: string;
    agentPreset?: string;
}

export interface AcpLogicalSession {
    logicalSessionId: string;
    kind: AcpLogicalSessionKind;
    capabilities?: AcpLogicalCapabilities;
    a2a?: AcpLogicalA2AMeta;
    status: AcpLogicalSessionStatus;
    currentShell: AcpLogicalShell;
    shells: AcpLogicalShell[];
}

export interface AcpLogicalSessionList {
    sessions: AcpLogicalSession[];
    total: number;
}
