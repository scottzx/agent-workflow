import type {
    AcpAgentCatalog,
    AcpAgentDraftInput,
    AcpAgentPathInput,
    AcpCaseDetail,
    AcpCaseGraph,
    AcpCaseList,
    AcpCaseRouteDecisionInput,
    AcpCaseWorkflowExport,
    AcpCaseWorkflowExportInput,
    AcpChatPage,
    AcpConventionInput,
    AcpDecisionInput,
    AcpDshSession,
    AcpHandoffDecisionInput,
    AcpApprovals,
    AcpProcessAnswerInput,
    AcpRoleRsi,
    AcpTaskDetail,
    AcpTaskFilter,
    AcpTaskList,
    AcpWorkflowDetail,
    AcpWorkflowList,
    AcpTraceList,
    AcpTraceTopology,
    AcpSessionSpectrum,
    AcpSessionTimeline,
    AcpLogicalSessionKind,
    AcpLogicalSessionList,
    AcpLogicalSessionStatus,
    AcpTodoDetail,
    AcpTodoList,
    AcpPmIssueDetail,
    AcpPmIssueKind,
    AcpPmIssueList,
    AcpPmPrDetail,
    AcpPmPrKind,
    AcpPmPrList,
    AcpPmPrState,
    AcpPmPrVerdict,
    AcpPmScopeList,
    AcpPmScopeMode,
} from './types.js';

/** The page talks only to its own gateway. The login cookie never leaves this origin. */
const BASE = '/workbench/ui/api';

/**
 * The Synchronizer CSRF token minted by the host workbench. It is captured from the `/session`
 * response and echoed on every write as `X-Workbench-Csrf`, so admission no longer trusts that the
 * Electron `dsh-app://` proxy forwards `Origin` / `Sec-Fetch-Site`.
 */
let csrfToken: string | undefined;
/** Deduplicates concurrent bootstraps so a burst of writes fetches the token at most once. */
let csrfBootstrap: Promise<string | undefined> | undefined;

/** Test-only: clear the in-memory token state so cases do not leak into each other. */
export function resetCsrfToken(): void {
    csrfToken = undefined;
    csrfBootstrap = undefined;
}

/** Read the Synchronizer token from a response; store and return it when non-empty. */
export function captureCsrf(response: Response): string | undefined {
    const token = response.headers.get('x-workbench-csrf')?.trim();
    if (token) {
        csrfToken = token;
        return token;
    }
    return undefined;
}

/**
 * Fetch `/session` to capture a token. A host that does not issue one (e.g. the standalone gateway
 * on :36814) simply returns `undefined` — writes then go out without a header and never throw.
 */
async function refreshCsrfToken(): Promise<string | undefined> {
    try {
        const response = await fetch(`${BASE}/session`, { credentials: 'same-origin' });
        return captureCsrf(response);
    } catch {
        return undefined;
    }
}

/** Single-flight bootstrap used before the first write when no token has been captured yet. */
function ensureCsrfToken(): Promise<string | undefined> {
    if (!csrfBootstrap) {
        csrfBootstrap = refreshCsrfToken().finally(() => { csrfBootstrap = undefined; });
    }
    return csrfBootstrap;
}

export class AcpTaskApiError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly code?: string
    ) {
        super(message);
    }
}

/** Every page fires this on 401 so the shell can return to the login form. */
export const loginRequired = new EventTarget();

async function call<T>(path: string, init: RequestInit = {}, retried = false): Promise<T> {
    const method = (init.method ?? 'GET').toUpperCase();
    const isWrite = method !== 'GET' && method !== 'HEAD';
    // Before a write, make sure a token is available. The bootstrap GET and the login POST cannot
    // carry one yet; a logout DELETE does want one.
    if (isWrite && !csrfToken && !(path === '/session' && method !== 'DELETE')) {
        await ensureCsrfToken();
    }
    const headers = new Headers(init.headers);
    if (init.body) headers.set('Content-Type', 'application/json');
    const sentToken = isWrite ? csrfToken : undefined;
    if (isWrite && csrfToken) headers.set('X-Workbench-Csrf', csrfToken);

    const response = await fetch(`${BASE}${path}`, {
        ...init,
        credentials: 'same-origin',
        headers,
    });
    captureCsrf(response);
    if (response.ok) return (await response.json()) as T;
    let message = response.statusText;
    let code: string | undefined;
    const raw = await response.text();
    try {
        const body = JSON.parse(raw);
        message = body.message || (typeof body.error === 'string' ? body.error : body.error?.message) || message;
        code = typeof body.code === 'string' ? body.code : typeof body.error === 'string' ? body.error : undefined;
    } catch {
        message = raw || message;
    }
    // Host restart self-heal: a 403 `browser_action_required` after the token rotated means the
    // token we sent is stale. Refresh once and retry a single time with the new token, and only
    // when the token actually changed (a rejected request never loops). The 403 was produced before
    // the gateway, so the retry carries no double-write risk.
    if (isWrite && !retried && response.status === 403 && code === 'browser_action_required') {
        const freshToken = await refreshCsrfToken();
        if (freshToken && freshToken !== sentToken) {
            return call<T>(path, init, true);
        }
    }
    if (response.status === 401 && code === 'login_required') loginRequired.dispatchEvent(new Event('required'));
    throw new AcpTaskApiError(message, response.status, code);
}

const post = <T>(path: string, input: unknown) => call<T>(path, { method: 'POST', body: JSON.stringify(input) });

export const session = {
    status: () => call<{ authenticated: boolean; loginRequired?: boolean }>('/session'),
    login: (token: string) => post<{ authenticated: boolean }>('/session', { token }),
    logout: async () => {
        try {
            return await call<{ authenticated: boolean }>('/session', { method: 'DELETE' });
        } finally {
            csrfToken = undefined;
        }
    },
};

export const acpCaseService = {
    list: (offset = 0, limit = 100): Promise<AcpCaseList> => {
        const params = new URLSearchParams({ offset: String(offset), limit: String(limit) });
        return call(`/cases?${params}`);
    },
    get: (caseId: string): Promise<AcpCaseDetail> => call(`/cases/${encodeURIComponent(caseId)}`),
    /** Complete runtime DAG, including pending route proposals. Read-only. */
    graph: (caseId: string): Promise<AcpCaseGraph> => call(`/cases/${encodeURIComponent(caseId)}/graph`),
    /** Approve or reject a route as the person on this page. */
    decideRoute: (caseId: string, proposalId: string, input: AcpCaseRouteDecisionInput): Promise<unknown> =>
        post(`/cases/${encodeURIComponent(caseId)}/routes/${encodeURIComponent(proposalId)}/decisions`, input),
    /** Read-only trial-workflow preview; this never writes a workflow asset. */
    exportWorkflow: (caseId: string, input: AcpCaseWorkflowExportInput): Promise<AcpCaseWorkflowExport> =>
        post(`/cases/${encodeURIComponent(caseId)}/export-workflow`, input),
    /** Opens a thing. The page's reviewer is its creator. */
    open: (input: { originSessionId: string; goal: string; title?: string; caseId?: string }): Promise<unknown> =>
        post('/cases', input),
    /** Accepts or rejects one handoff proposal. Only the page may do this. */
    decideHandoff: (caseId: string, handoffId: string, input: AcpHandoffDecisionInput): Promise<unknown> =>
        post(`/cases/${encodeURIComponent(caseId)}/handoffs/${encodeURIComponent(handoffId)}/decisions`, input),
    /** Registers what may follow this thing. It dispatches nothing. */
    registerConvention: (caseId: string, input: AcpConventionInput): Promise<unknown> =>
        post(`/cases/${encodeURIComponent(caseId)}/conventions`, input),
    /** Records that these bytes went out through a channel. */
    recordReceipt: (caseId: string, input: { channel: string; remoteId: string; artifactDigest: string; artifactRevision?: string; url?: string }): Promise<unknown> =>
        post(`/cases/${encodeURIComponent(caseId)}/receipts`, input),
    /** Records one measured number. */
    recordFact: (caseId: string, input: { metric: string; value: number; unit?: string; source: string }): Promise<unknown> =>
        post(`/cases/${encodeURIComponent(caseId)}/facts`, input),
};

/** First-class workflows: read-only listing/detail, plus the two person-only version decisions. */
export const acpWorkflowService = {
    list: (): Promise<AcpWorkflowList> => call('/workflows'),
    get: (workflowId: string): Promise<AcpWorkflowDetail> => call(`/workflows/${encodeURIComponent(workflowId)}`),
    /** Publishes the current file bytes as the formal version. The page is the person doing it. */
    promote: (workflowId: string, input: { evidence?: string; reproduceEvidence?: string } = {}): Promise<AcpWorkflowDetail> =>
        post(`/workflows/${encodeURIComponent(workflowId)}/versions/promote`, input),
    /** Moves the formal pointer back to a stored formal snapshot; disk bytes are never rewritten. */
    rollback: (workflowId: string, input: { targetDigest: string; reason: string }): Promise<AcpWorkflowDetail> =>
        post(`/workflows/${encodeURIComponent(workflowId)}/versions/rollback`, input),
};

/**
 * PR-T3 read-only telemetry. Three GETs and nothing else: no write path exists here, so the panel
 * cannot mutate a ledger, append a telemetry edge or change storage health even by accident.
 */
export const acpTelemetryService = {
    traces: (limit?: number): Promise<AcpTraceList> =>
        call(`/telemetry/traces${limit === undefined ? '' : `?${new URLSearchParams({ limit: String(limit) })}`}`),
    trace: (traceId: string): Promise<AcpTraceTopology> => call(`/telemetry/traces/${encodeURIComponent(traceId)}`),
    sessions: (limit?: number): Promise<AcpSessionSpectrum> =>
        call(`/telemetry/sessions${limit === undefined ? '' : `?${new URLSearchParams({ limit: String(limit) })}`}`),
    /**
     * PR-T5: one coordinator session's turn timeline. Fail-open by contract — an unknown or unreadable
     * session answers 200 with `available: false`, so a rejected promise here means the ROUTE failed,
     * not that the journal is missing.
     */
    sessionTimeline: (sessionId: string): Promise<AcpSessionTimeline> =>
        call(`/telemetry/sessions/${encodeURIComponent(sessionId)}/timeline`),
    /** Read-only unified logical-session projection (active + retired shell chains). */
    logicalSessions(query: {
        kind?: AcpLogicalSessionKind;
        resident?: boolean;
        originSessionId?: string;
        status?: AcpLogicalSessionStatus;
        limit?: number;
    } = {}): Promise<AcpLogicalSessionList> {
        const params = new URLSearchParams();
        if (query.kind) params.set('kind', query.kind);
        if (query.resident !== undefined) params.set('resident', query.resident ? 'true' : 'false');
        if (query.originSessionId) params.set('originSessionId', query.originSessionId);
        if (query.status) params.set('status', query.status);
        if (query.limit !== undefined) params.set('limit', String(query.limit));
        const search = params.toString();
        return call(`/logical-sessions${search ? `?${search}` : ''}`);
    },
};

/**
 * PR-D: the read-only Async Todo view. Two GETs and nothing else — there is deliberately no `upsert`,
 * no `dispatch` and no `review` here, because a plan edit belongs to the private Layer B RPC and a
 * person's release belongs to the task step routes. A missing write method is the strongest guarantee
 * that this panel can never mutate a board.
 */
export const acpTodoService = {
    list(query: { originSessionId?: string; lifecycle?: string; caseId?: string; limit?: number; offset?: number } = {}): Promise<AcpTodoList> {
        const params = new URLSearchParams();
        if (query.originSessionId) params.set('originSessionId', query.originSessionId);
        if (query.lifecycle) params.set('lifecycle', query.lifecycle);
        if (query.caseId) params.set('caseId', query.caseId);
        if (query.limit !== undefined) params.set('limit', String(query.limit));
        if (query.offset !== undefined) params.set('offset', String(query.offset));
        const search = params.toString();
        return call(`/todos${search ? `?${search}` : ''}`);
    },
    get: (todoId: string, originSessionId?: string): Promise<AcpTodoDetail> => {
        const params = new URLSearchParams();
        if (originSessionId) params.set('originSessionId', originSessionId);
        const search = params.toString();
        return call(`/todos/${encodeURIComponent(todoId)}${search ? `?${search}` : ''}`);
    },
};

export const acpPmService = {
    scopes(options: { includeArchived?: boolean; rootScope?: string } = {}): Promise<AcpPmScopeList> {
        const params = new URLSearchParams();
        if (options.includeArchived) params.set('includeArchived', '1');
        if (options.rootScope) params.set('rootScope', options.rootScope);
        const search = params.toString();
        return call(`/pm/scopes${search ? `?${search}` : ''}`);
    },
    issues(query: {
        scopeRoot?: string;
        scopeMode?: AcpPmScopeMode;
        state?: 'open' | 'closed' | 'all';
        kind?: AcpPmIssueKind;
        includeArchived?: boolean;
        limit?: number;
        offset?: number;
    } = {}): Promise<AcpPmIssueList> {
        const params = new URLSearchParams();
        if (query.scopeRoot) params.set('scopeRoot', query.scopeRoot);
        if (query.scopeMode) params.set('scopeMode', query.scopeMode);
        if (query.state) params.set('state', query.state);
        if (query.kind) params.set('kind', query.kind);
        if (query.includeArchived) params.set('includeArchived', '1');
        if (query.limit !== undefined) params.set('limit', String(query.limit));
        if (query.offset !== undefined) params.set('offset', String(query.offset));
        const search = params.toString();
        return call(`/pm/issues${search ? `?${search}` : ''}`);
    },
    issue(issueId: string, scopeRoot?: string): Promise<AcpPmIssueDetail> {
        const params = new URLSearchParams();
        if (scopeRoot) params.set('scopeRoot', scopeRoot);
        const search = params.toString();
        return call(`/pm/issues/${encodeURIComponent(issueId)}${search ? `?${search}` : ''}`);
    },
    createIssue(input: {
        scopeRoot: string;
        title: string;
        kind?: AcpPmIssueKind;
        body?: string;
        labels?: string[];
        acceptanceCriteria?: string[];
    }): Promise<unknown> {
        return post('/pm/issues', input);
    },
    commentIssue(issueId: string, input: { scopeRoot?: string; summary: string; body?: string }): Promise<unknown> {
        return post(`/pm/issues/${encodeURIComponent(issueId)}/comments`, input);
    },
    setIssueState(issueId: string, action: 'close' | 'reopen', input: { scopeRoot?: string; summary?: string; body?: string } = {}): Promise<unknown> {
        return post(`/pm/issues/${encodeURIComponent(issueId)}/state`, { action, ...input });
    },
    prs(query: {
        scopeRoot?: string;
        scopeMode?: AcpPmScopeMode;
        state?: AcpPmPrState | 'all';
        kind?: AcpPmPrKind;
        includeArchived?: boolean;
        limit?: number;
        offset?: number;
    } = {}): Promise<AcpPmPrList> {
        const params = new URLSearchParams();
        if (query.scopeRoot) params.set('scopeRoot', query.scopeRoot);
        if (query.scopeMode) params.set('scopeMode', query.scopeMode);
        if (query.state) params.set('state', query.state);
        if (query.kind) params.set('kind', query.kind);
        if (query.includeArchived) params.set('includeArchived', '1');
        if (query.limit !== undefined) params.set('limit', String(query.limit));
        if (query.offset !== undefined) params.set('offset', String(query.offset));
        const search = params.toString();
        return call(`/pm/prs${search ? `?${search}` : ''}`);
    },
    pr(prId: string, scopeRoot?: string): Promise<AcpPmPrDetail> {
        const params = new URLSearchParams();
        if (scopeRoot) params.set('scopeRoot', scopeRoot);
        const search = params.toString();
        return call(`/pm/prs/${encodeURIComponent(prId)}${search ? `?${search}` : ''}`);
    },
    commentPr(prId: string, input: { scopeRoot?: string; summary: string; body?: string }): Promise<unknown> {
        return post(`/pm/prs/${encodeURIComponent(prId)}/comments`, input);
    },
    reviewPr(prId: string, input: {
        scopeRoot?: string;
        verdict: AcpPmPrVerdict;
        summary: string;
        body?: string;
        expectedRevision: number;
        expectedDeliveryDigest?: string;
    }): Promise<unknown> {
        return post(`/pm/prs/${encodeURIComponent(prId)}/reviews`, input);
    },
    mergePr(prId: string, input: {
        scopeRoot?: string;
        summary?: string;
        body?: string;
        expectedRevision: number;
        expectedDeliveryDigest?: string;
        autoCloseIssues?: boolean;
    }): Promise<unknown> {
        return post(`/pm/prs/${encodeURIComponent(prId)}/merge`, input);
    },
    closePr(prId: string, input: {
        scopeRoot?: string;
        summary?: string;
        body?: string;
        expectedRevision?: number;
    } = {}): Promise<unknown> {
        return post(`/pm/prs/${encodeURIComponent(prId)}/close`, input);
    },
};

export const acpTaskService = {
    list(filter: AcpTaskFilter, offset = 0, limit = 100): Promise<AcpTaskList> {
        const params = new URLSearchParams({ filter, offset: String(offset), limit: String(limit) });
        return call(`/tasks?${params}`);
    },
    get: (jobId: string): Promise<AcpTaskDetail> => call(`/tasks/${encodeURIComponent(jobId)}`),
    /** Only DSH serves this route: the session on this host that ran an A2A task, and whether its turn is still running. */
    dshSession: (taskId: string): Promise<AcpDshSession> => call(`/dsh/tasks/${encodeURIComponent(taskId)}`),
    chat: (jobId: string, before: number | undefined, limit: number): Promise<AcpChatPage> => {
        const params = new URLSearchParams({ limit: String(limit) });
        if (before !== undefined) params.set('before', String(before));
        return call(`/tasks/${encodeURIComponent(jobId)}/chat?${params}`);
    },
    decide: (jobId: string, reviewId: string, input: AcpDecisionInput): Promise<unknown> =>
        post(`/tasks/${encodeURIComponent(jobId)}/reviews/${encodeURIComponent(reviewId)}/decisions`, input),
    /** Asks the execution host for the task's latest state now, e.g. after its caller stopped waiting on it. */
    refresh: (jobId: string): Promise<AcpTaskDetail> => post(`/tasks/${encodeURIComponent(jobId)}/refresh`, {}),
    /** Sends a failed task another round in its own session. */
    continueTask: (jobId: string, prompt: string): Promise<AcpTaskDetail> =>
        post(`/tasks/${encodeURIComponent(jobId)}/continue`, { prompt }),
    /** Marks the task's current result as read (已阅). */
    accept: (jobId: string): Promise<AcpTaskDetail> => post(`/tasks/${encodeURIComponent(jobId)}/acceptance`, {}),
    /** Step gate: approve / request changes / cancel one `awaiting_approval` step as a person. */
    decideWorkbenchStep: (jobId: string, stepId: string, input: { decision: 'approve' | 'request_changes' | 'cancel'; resultRevision?: string; resultDigest?: string; note?: string }): Promise<AcpTaskDetail> =>
        post(`/tasks/${encodeURIComponent(jobId)}/steps/${encodeURIComponent(stepId)}/decide`, input),
    /** Step gate: retry / reset a lost companion session / take over a blocked step. */
    recoverWorkbenchStep: (jobId: string, stepId: string, input: { action: 'retry' | 'reset_session' | 'takeover_pass'; role?: 'executor' | 'checker' | 'evaluator'; resultRevision?: string; resultDigest?: string; frozenArtifacts?: { path: string; digest: string; size?: number; mediaType?: string; url?: string }[]; note?: string }): Promise<AcpTaskDetail> =>
        post(`/tasks/${encodeURIComponent(jobId)}/steps/${encodeURIComponent(stepId)}/recover`, input),
    /** Step gate: roll back to a passed/blocked step, unfreeze it and re-lock the later steps. */
    rollbackWorkbenchStep: (jobId: string, stepId: string, input: { note?: string } = {}): Promise<AcpTaskDetail> =>
        post(`/tasks/${encodeURIComponent(jobId)}/steps/${encodeURIComponent(stepId)}/rollback`, input),
    answerProcessRequest: (jobId: string, requestId: string, input: AcpProcessAnswerInput): Promise<AcpTaskDetail> =>
        post(`/tasks/${encodeURIComponent(jobId)}/process-requests/${encodeURIComponent(requestId)}/answers`, input),
    listAgents: (): Promise<AcpAgentCatalog> => call('/agents'),
    createAgent: (input: AcpAgentDraftInput): Promise<AcpAgentCatalog & { draft: { agentId: string } }> => post('/agents', input),
    updateAgent: (agentId: string, input: AcpAgentDraftInput): Promise<AcpAgentCatalog> =>
        post(`/agents/${encodeURIComponent(agentId)}/settings`, input),
    publishAgent: (agentId: string, input: { releaseName: string; replace?: boolean }): Promise<AcpAgentCatalog> =>
        post(`/agents/${encodeURIComponent(agentId)}/publish`, input),
    /** Registers each agents/*.md under the path as a developing draft with its own path-agent target. */
    registerAgentPath: (input: AcpAgentPathInput): Promise<AcpAgentCatalog & { registered: { agentId: string; name: string; targetId: string; file: string }[] }> =>
        post('/agents/register-path', input),
    approvals: (summary = false): Promise<AcpApprovals> => call(summary ? '/approvals?summary=1' : '/approvals'),
    roleRsi: (roleId: string): Promise<AcpRoleRsi> => call(`/roles/${encodeURIComponent(roleId)}/rsi`),
    decideProposal: (jobId: string, proposalId: string, input: { state: 'accepted' | 'rejected' | 'done'; note?: string; expectedAttemptId?: string; expectedRound?: number }): Promise<unknown> =>
        post(`/tasks/${encodeURIComponent(jobId)}/ticket/proposals/${encodeURIComponent(proposalId)}`, input),
};
