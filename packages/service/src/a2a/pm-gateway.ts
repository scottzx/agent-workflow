/**
 * Gateway adapter mounting the embedded `@1agents/acp-service/pm` pure domain service.
 *
 * Responsibilities:
 * - Lazy lifecycle around `<stateDirectory>/pm-index.sqlite` (closed on `gateway.close()`).
 * - Worktree isolation restoration (`resolveWorktreeOriginalCwd` / `getWorktreeMappings`)
 *   without ever calling `discoverGitRoot()`.
 * - Private `pm_scope_*` RPC wrappers and `pm_issue` / `pm_pr` entrypoints with server-injected
 *   `PmActor` derived from `SessionCapabilities` (never trusting caller-supplied identity fields).
 * - Loose-coupled `AsyncTodo` helpers: local `#N` `issueId` normalization (fail-closed) and
 *   read-only `prs[]` summary projection (up to 3 latest per todo).
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  formatRelativeShortRef,
  isPathWithinOrEqual,
  isPmError,
  normalizeScopePath,
  parseShortRef,
  PM_INDEX_FILENAME,
  PmError,
  PmService,
  resolveSubtreeScopes,
  rowToIssueRecord,
  rowToPrRecord,
  type IssueKind,
  type IssueRecord,
  type PmActor,
  type PmActorRoleKind,
  type PmErrorCode,
  type PrKind,
  type PrRecord,
  type PrState,
  type PrVerdict,
  type ScopeMode,
  type ScopeRecord,
  type WorktreeMapping,
} from '@1agents/acp-service/pm';
import type { TodoPrSummary } from '../execution/async-todo.js';
import type { SessionCapabilities } from './session-delivery.js';

export { isPmError, PmError, PM_INDEX_FILENAME };

/** Private SuperAgent-authenticated scope management RPCs (never in REMOTE_AGENT_METHODS or /manifest). */
export const PM_SCOPE_METHODS = new Set([
  'pm_scope_register',
  'pm_scope_update',
  'pm_scope_archive',
  'pm_scope_list',
]);

/** Private PM tool RPCs (never in REMOTE_AGENT_METHODS or /manifest). */
export const PM_TOOL_METHODS = new Set(['pm_issue', 'pm_pr']);

export interface PmGatewayOptions {
  stateDirectory: string;
  getWorktreeMappings?: () => readonly WorktreeMapping[];
  /** Optional explicit callback translating a managed isolation worktree cwd back to `originalCwd`. */
  resolveWorktreeOriginalCwd?: (cwd: string) => string | undefined;
  now?: () => Date;
}

export interface WorkerPmInfo {
  sandboxMode?: 'read-only';
  jobId?: string;
  attemptId?: string;
  /** Persisted dispatched cwd (restored from managed isolation worktree when applicable). */
  dispatchedCwd?: string;
  /** Upstream dispatching PM session ID (`job.originSessionId`). */
  originSessionId?: string;
  /** Async Todo IDs bound to this worker's job/attempt. */
  boundTodoIds?: string[];
  /** Current or unique Async Todo ID to auto-inject on `pr(open)` when omitted. */
  currentTodoId?: string;
}

export interface PmActorDerivationInput {
  originSessionId: string;
  capabilities?: SessionCapabilities;
  cwd?: string;
  isA2AWorker?: boolean;
  sandboxMode?: 'read-only';
  jobId?: string;
  attemptId?: string;
  /** Server-resolved PM scope root for `capabilities.homeCwd` (or worker `dispatchedCwd`). */
  authorizedScopeRoots?: string[];
  /** Upstream dispatching PM session ID for worker PR `origin_session_id` attribution. */
  todoOwnerSessionId?: string;
  /** Async Todo IDs bound to this worker's job/attempt. */
  boundTodoIds?: string[];
}

const pmRpcEnvelopeSchema = z.object({
  originSessionId: z.string().trim().min(1).max(512),
}).passthrough();

/**
 * Deterministic HTTP 4xx status mapping for `PmError` codes on `/invoke`.
 * All `PmError` failures are non-retryable policy/state/input errors.
 */
export function pmErrorHttpStatus(code: PmErrorCode): number {
  switch (code) {
    case 'PM_ROLE_FORBIDDEN':
    case 'PM_SCOPE_FORBIDDEN':
      return 403;
    case 'PM_NOT_FOUND':
      return 404;
    case 'PM_REVISION_CONFLICT':
    case 'PM_IDEMPOTENCY_CONFLICT':
    case 'PM_INVALID_STATE':
    case 'PM_LINK_CYCLE':
      return 409;
    case 'PM_SUMMARY_TOO_LARGE':
    case 'PM_BODY_TOO_LARGE':
      return 413;
    case 'PM_SCOPE_UNREGISTERED':
      return 400;
    case 'PM_INDEX_UNAVAILABLE':
      return 422;
    default:
      return 400;
  }
}

/**
 * Map a managed worktree path back to its `originalCwd` using active gateway worktree records.
 * Never inspects `.git` or calls `discoverGitRoot()`.
 */
export function resolveWorktreeOriginalCwdFromMappings(
  inputCwd: string,
  mappings: readonly WorktreeMapping[],
): string | undefined {
  let normalizedInput: string;
  try {
    normalizedInput = normalizeScopePath(inputCwd);
  } catch {
    return undefined;
  }
  const active = mappings.filter(
    m => !m.status || m.status === 'active' || m.status === 'awaiting_manual_merge',
  );
  let bestLen = -1;
  let bestResolved: string | undefined;

  for (const mapping of active) {
    let normWorktree: string;
    let normOriginal: string;
    try {
      normWorktree = normalizeScopePath(mapping.worktreePath);
      normOriginal = normalizeScopePath(mapping.originalCwd);
    } catch {
      continue;
    }

    if (mapping.executionCwd) {
      let normExec: string | undefined;
      try {
        normExec = normalizeScopePath(mapping.executionCwd);
      } catch {
        normExec = undefined;
      }
      if (normExec && isPathWithinOrEqual(normalizedInput, normExec) && normExec.length > bestLen) {
        const rel = path.relative(normExec, normalizedInput);
        bestLen = normExec.length;
        bestResolved = rel ? path.join(normOriginal, rel) : normOriginal;
      }
    }

    if (isPathWithinOrEqual(normalizedInput, normWorktree) && normWorktree.length > bestLen) {
      const rel = path.relative(normWorktree, normalizedInput);
      bestLen = normWorktree.length;
      bestResolved = rel ? path.join(normOriginal, rel) : normOriginal;
    }
  }

  return bestResolved;
}

/**
 * Build a server-authoritative `PmActor` from registered `SessionCapabilities` (RFC §7.4).
 * Caller-supplied identity fields are never trusted.
 */
export function buildPmActorFromCapabilities(input: PmActorDerivationInput): PmActor {
  const {
    originSessionId,
    capabilities,
    cwd,
    isA2AWorker,
    sandboxMode,
    jobId,
    attemptId,
    authorizedScopeRoots,
    todoOwnerSessionId,
    boundTodoIds,
  } = input;

  if (isA2AWorker) {
    return {
      roleKind: sandboxMode === 'read-only' ? 'cr' : 'worker',
      actorKind: 'agent',
      actorId: originSessionId,
      sessionId: originSessionId,
      ...(cwd ? { cwd } : {}),
      ...(authorizedScopeRoots && authorizedScopeRoots.length > 0 ? { authorizedScopeRoots } : {}),
      ...(jobId ? { jobId } : {}),
      ...(attemptId ? { attemptId } : {}),
      ...(todoOwnerSessionId ? { todoOwnerSessionId } : {}),
      ...(boundTodoIds !== undefined ? { boundTodoIds } : {}),
    };
  }

  if (!capabilities) {
    return {
      roleKind: 'interactive',
      actorKind: 'agent',
      actorId: originSessionId,
      sessionId: originSessionId,
      ...(cwd ? { cwd } : {}),
    };
  }

  let roleKind: PmActorRoleKind;
  if (capabilities.roleKind) {
    roleKind = capabilities.roleKind;
  } else if (capabilities.pm) {
    roleKind = 'pm';
  } else if (capabilities.resident) {
    roleKind = 'specialist';
  } else {
    roleKind = 'interactive';
  }

  return {
    roleKind,
    actorKind: 'agent',
    actorId: capabilities.roleId ?? originSessionId,
    ...(capabilities.roleId ? { roleId: capabilities.roleId } : {}),
    sessionId: originSessionId,
    cwd: cwd ?? capabilities.homeCwd,
    ...(authorizedScopeRoots && authorizedScopeRoots.length > 0 ? { authorizedScopeRoots } : {}),
  };
}

export interface TodoPrProjectionEntry {
  originSessionId: string;
  predecessorOriginSessionIds?: readonly string[];
  todoId: string;
}

export function todoPrProjectionKey(originSessionId: string, todoId: string): string {
  return `${originSessionId}\0${todoId}`;
}

export class PmGateway {
  readonly dbPath: string;
  private readonly getWorktreeMappings?: () => readonly WorktreeMapping[];
  private readonly resolveWorktreeOriginalCwd?: (cwd: string) => string | undefined;
  private readonly now?: () => Date;
  private service?: PmService;
  private opening?: Promise<PmService>;
  private closed = false;

  constructor(options: PmGatewayOptions) {
    this.dbPath = path.join(options.stateDirectory, PM_INDEX_FILENAME);
    this.getWorktreeMappings = options.getWorktreeMappings;
    this.resolveWorktreeOriginalCwd = options.resolveWorktreeOriginalCwd;
    this.now = options.now;
  }

  private translateCwd(cwd: string): string {
    const mapped = this.resolveWorktreeOriginalCwd?.(cwd);
    if (mapped) return mapped;
    return cwd;
  }

  /** Lazily open `<stateDirectory>/pm-index.sqlite` with single in-flight initialization. */
  async getService(): Promise<PmService> {
    if (this.closed) {
      throw new PmError('PM_INDEX_UNAVAILABLE', 'PM gateway is closed.');
    }
    if (this.service) return this.service;
    if (!this.opening) {
      this.opening = PmService.open({
        dbPath: this.dbPath,
        securePermissions: true,
        getWorktreeMappings: this.getWorktreeMappings,
        now: this.now,
      }).then(svc => {
        if (this.closed) {
          try { svc.close(); } catch { /* ignore */ }
          throw new PmError('PM_INDEX_UNAVAILABLE', 'PM gateway is closed.');
        }
        this.service = svc;
        return svc;
      }).catch(err => {
        this.opening = undefined;
        throw err;
      });
    }
    return this.opening;
  }

  async scopeRegister(params: unknown): Promise<unknown> {
    const service = await this.getService();
    return service.scopeRegister(params);
  }

  async scopeUpdate(params: unknown): Promise<unknown> {
    const service = await this.getService();
    return service.scopeUpdate(params);
  }

  async scopeArchive(params: unknown): Promise<unknown> {
    const service = await this.getService();
    return service.scopeArchive(params);
  }

  async scopeList(params: unknown): Promise<unknown> {
    const service = await this.getService();
    return service.scopeList(params ?? {});
  }

  /**
   * Unwrap the private RPC envelope (`originSessionId`), build a server-authoritative `PmActor`
   * from registered `SessionCapabilities`, and delegate to `PmService.executeIssue` / `executePr`.
   */
  private async prepareToolCall(
    params: unknown,
    toolKind: 'issue' | 'pr',
    context: {
      capabilitiesOf: (originSessionId: string) => SessionCapabilities | undefined;
      workerInfoOf?: (originSessionId: string) => WorkerPmInfo | undefined;
    },
  ): Promise<{ service: PmService; toolInput: Record<string, unknown>; actor: PmActor }> {
    const parsed = pmRpcEnvelopeSchema.parse(params);
    const { originSessionId, ...rest } = parsed as Record<string, unknown> & { originSessionId: string };
    const toolInput: Record<string, unknown> = { ...rest };
    if (typeof toolInput.cwd === 'string' && toolInput.cwd.length > 0) {
      toolInput.cwd = this.translateCwd(toolInput.cwd);
    }

    const service = await this.getService();
    const capabilities = context.capabilitiesOf(originSessionId);
    const workerInfo = context.workerInfoOf?.(originSessionId);
    const isA2AWorker = workerInfo !== undefined;

    let authorizedScopeRoots: string[] | undefined;
    let actorCwd: string | undefined;

    if (isA2AWorker) {
      // M2: Anchor worker/CR strictly to the persisted dispatched directory (never caller toolInput.cwd or homeCwd).
      const rawDispatched = workerInfo.dispatchedCwd?.trim();
      if (!rawDispatched) {
        throw new PmError(
          'PM_SCOPE_UNREGISTERED',
          'A2A worker dispatched directory is missing; refusing PM access (fail-closed).',
          { sessionId: originSessionId, jobId: workerInfo.jobId ?? null },
        );
      }
      const dispatchedCwd = this.translateCwd(rawDispatched);
      const dispatchedScope = service.resolveScope(dispatchedCwd);
      authorizedScopeRoots = [dispatchedScope];
      actorCwd = dispatchedCwd;

      // M4: Auto-inject current/unique bound AsyncTodo on pr(open) when worker omits todoId.
      if (
        toolKind === 'pr'
        && toolInput.action === 'open'
        && toolInput.todoId === undefined
        && workerInfo.currentTodoId
      ) {
        toolInput.todoId = workerInfo.currentTodoId;
      }
    } else {
      const roleKind = capabilities?.roleKind ?? (capabilities?.pm ? 'pm' : capabilities?.resident ? 'specialist' : 'interactive');
      // Anchor own scope for pm/specialist to homeCwd's resolved PM scope when available.
      if (capabilities?.homeCwd && (roleKind === 'pm' || roleKind === 'specialist')) {
        const translatedHome = this.translateCwd(capabilities.homeCwd);
        try {
          authorizedScopeRoots = [service.resolveScope(translatedHome)];
        } catch (err) {
          // Let pm with roleId still fall back to DB role lookup, or fail-closed inside executeIssue/executePr.
          if (roleKind !== 'pm' || !capabilities.roleId) {
            throw err;
          }
        }
      }
      const requestedCwd = typeof toolInput.cwd === 'string' ? toolInput.cwd : undefined;
      actorCwd = requestedCwd ?? (capabilities?.homeCwd ? this.translateCwd(capabilities.homeCwd) : undefined);
    }

    const actor = buildPmActorFromCapabilities({
      originSessionId,
      capabilities,
      cwd: actorCwd,
      isA2AWorker,
      sandboxMode: workerInfo?.sandboxMode,
      jobId: workerInfo?.jobId,
      attemptId: workerInfo?.attemptId,
      authorizedScopeRoots,
      ...(isA2AWorker ? {
        todoOwnerSessionId: workerInfo.originSessionId,
        boundTodoIds: workerInfo.boundTodoIds ?? [],
      } : {}),
    });

    return { service, toolInput, actor };
  }

  async executeIssue(
    params: unknown,
    context: {
      capabilitiesOf: (originSessionId: string) => SessionCapabilities | undefined;
      workerInfoOf?: (originSessionId: string) => WorkerPmInfo | undefined;
    },
  ): Promise<unknown> {
    const { service, toolInput, actor } = await this.prepareToolCall(params, 'issue', context);
    return service.executeIssue(toolInput, actor);
  }

  async executePr(
    params: unknown,
    context: {
      capabilitiesOf: (originSessionId: string) => SessionCapabilities | undefined;
      workerInfoOf?: (originSessionId: string) => WorkerPmInfo | undefined;
    },
  ): Promise<unknown> {
    const { service, toolInput, actor } = await this.prepareToolCall(params, 'pr', context);
    return service.executePr(toolInput, actor);
  }

  /**
   * Resolve a local `#N` / `<qualifier>#N` Issue ref to its canonical global `iss_*` id.
   * Already-global `iss_*` refs pass through without opening the PM index DB.
   * Fails closed with `PmError` when the scope is unregistered or the issue cannot be found.
   */
  async normalizeIssueRef(ref: string, cwd: string | undefined): Promise<string> {
    const trimmed = ref.trim();
    if (trimmed.startsWith('iss_')) return trimmed;

    if (!cwd || cwd.trim().length === 0) {
      throw new PmError('PM_SCOPE_UNREGISTERED', `Cannot resolve issueId "${trimmed}" without session homeCwd or cwd.`);
    }
    if (!this.service && !existsSync(this.dbPath)) {
      throw new PmError('PM_SCOPE_UNREGISTERED', `PM index is not initialized; cannot resolve issueId "${trimmed}".`);
    }

    const service = await this.getService();
    const effectiveCwd = this.translateCwd(cwd);
    const viewerScope = service.resolveScope(effectiveCwd);
    const parsed = parseShortRef(trimmed, '#');
    if (!parsed) {
      throw new PmError('PM_NOT_FOUND', `Issue reference "${trimmed}" must be a global iss_* id or local #N short ref.`);
    }

    let targetScope: string | null = viewerScope;
    if (parsed.qualifier) {
      targetScope = this.findScopeByQualifier(service, viewerScope, parsed.qualifier);
    }
    if (!targetScope) {
      throw new PmError('PM_NOT_FOUND', `Scope qualifier "${parsed.qualifier}" in issueId "${trimmed}" was not found under "${viewerScope}".`);
    }

    const row = service.db.get(
      `SELECT issue_id FROM pm_issues WHERE scope_root = ?1 AND number = ?2`,
      targetScope,
      parsed.number,
    );
    if (!row) {
      throw new PmError('PM_NOT_FOUND', `Issue "${trimmed}" was not found in scope "${targetScope}".`);
    }
    return String(row.issue_id);
  }

  private findScopeByQualifier(service: PmService, viewerScope: string, qualifier: string): string | null {
    const normalizedQual = qualifier.replaceAll('\\', '/').replace(/\/+$/, '');
    const nodes = resolveSubtreeScopes(service.db, viewerScope, { includeArchived: true, scopeMode: 'subtree' });
    for (const node of nodes) {
      const rel = path.relative(viewerScope, node.scopeRoot).replaceAll('\\', '/');
      if (rel && !rel.startsWith('..') && rel === normalizedQual) return node.scopeRoot;
    }
    for (const node of nodes) {
      if (node.label === normalizedQual) return node.scopeRoot;
    }
    return null;
  }

  /**
   * Read-only PR summary projection for `async_todo_list` (RFC §6.5, §9 #3).
   * Returns an empty map without touching disk if `pm-index.sqlite` does not exist yet.
   * Each `(originSessionId, todoId)` is capped at `limitPerTodo` (default 3) most recently updated PRs.
   */
  projectTodoPrSummaries(
    entries: readonly TodoPrProjectionEntry[],
    options: { viewerScopeByOrigin?: (originSessionId: string) => string | undefined; limitPerTodo?: number } = {},
  ): Map<string, TodoPrSummary[]> {
    const result = new Map<string, TodoPrSummary[]>();
    if (!this.service || entries.length === 0) return result;
    return this.queryTodoPrSummaries(this.service, entries, options);
  }

  /** Ensure `pm-index.sqlite` is opened if it already exists on disk before projecting PR summaries. */
  async loadTodoPrSummaries(
    entries: readonly TodoPrProjectionEntry[],
    options: { viewerScopeByOrigin?: (originSessionId: string) => string | undefined; limitPerTodo?: number } = {},
  ): Promise<Map<string, TodoPrSummary[]>> {
    const result = new Map<string, TodoPrSummary[]>();
    if (entries.length === 0) return result;
    if (!this.service && !existsSync(this.dbPath)) return result;
    const service = await this.getService();
    return this.queryTodoPrSummaries(service, entries, options);
  }

  private queryTodoPrSummaries(
    service: PmService,
    entries: readonly TodoPrProjectionEntry[],
    options: { viewerScopeByOrigin?: (originSessionId: string) => string | undefined; limitPerTodo?: number },
  ): Map<string, TodoPrSummary[]> {
    const result = new Map<string, TodoPrSummary[]>();
    const limitPerTodo = Math.max(1, Math.min(3, options.limitPerTodo ?? 3));
    const seen = new Set<string>();

    for (const entry of entries) {
      const key = todoPrProjectionKey(entry.originSessionId, entry.todoId);
      if (seen.has(key)) continue;
      seen.add(key);

      const origins = [...new Set([
        entry.originSessionId,
        ...(entry.predecessorOriginSessionIds ?? []),
      ].filter(id => id.length > 0))];
      if (origins.length === 0) continue;

      const rows = origins.length === 1
        ? service.db.all(
          `SELECT pr.pr_id, pr.scope_root, pr.number, pr.revision, pr.kind, pr.state,
                  pr.latest_verdict, pr.summary, pr.file_path, pr.updated_at,
                  s.label AS scope_label
           FROM pm_prs pr
           JOIN pm_scopes s ON s.scope_root = pr.scope_root
           WHERE pr.origin_session_id = ?1 AND pr.todo_id = ?2
           ORDER BY pr.updated_at DESC, pr.pr_id DESC
           LIMIT ?3`,
          origins[0]!,
          entry.todoId,
          limitPerTodo,
        )
        : service.db.all(
          `SELECT pr.pr_id, pr.scope_root, pr.number, pr.revision, pr.kind, pr.state,
                  pr.latest_verdict, pr.summary, pr.file_path, pr.updated_at,
                  s.label AS scope_label
           FROM pm_prs pr
           JOIN pm_scopes s ON s.scope_root = pr.scope_root
           WHERE pr.origin_session_id IN (${origins.map((_, i) => `?${i + 1}`).join(', ')}) AND pr.todo_id = ?${origins.length + 1}
           ORDER BY pr.updated_at DESC, pr.pr_id DESC
           LIMIT ?${origins.length + 2}`,
          ...origins,
          entry.todoId,
          limitPerTodo,
        );
      if (rows.length === 0) continue;

      let requestedViewer = options.viewerScopeByOrigin?.(entry.originSessionId);
      if (!requestedViewer) {
        for (const pred of origins.slice(1)) {
          requestedViewer = options.viewerScopeByOrigin?.(pred);
          if (requestedViewer) break;
        }
      }
      let resolvedViewer: string | undefined;
      if (requestedViewer) {
        try {
          resolvedViewer = service.resolveScope(this.translateCwd(requestedViewer));
        } catch {
          resolvedViewer = undefined;
        }
      }

      result.set(key, rows.map(row => {
        const scopeRoot = String(row.scope_root);
        const scopeLabel = String(row.scope_label);
        const number = Number(row.number);
        const latestVerdict = row.latest_verdict === null || row.latest_verdict === undefined
          ? undefined
          : String(row.latest_verdict) as 'comment' | 'request_changes' | 'approve';
        return {
          prId: String(row.pr_id),
          shortRef: formatRelativeShortRef({
            viewerScope: resolvedViewer ?? scopeRoot,
            targetScope: scopeRoot,
            targetLabel: scopeLabel,
            number,
            symbol: '!',
          }),
          scopeRoot,
          revision: Number(row.revision),
          kind: String(row.kind) as 'code' | 'artifacts' | 'report',
          state: String(row.state) as 'draft' | 'open' | 'changes_requested' | 'approved' | 'merged' | 'closed',
          ...(latestVerdict ? { latestVerdict } : {}),
          summary: String(row.summary),
          filePath: String(row.file_path),
          updatedAt: String(row.updated_at),
        };
      }));
    }

    return result;
  }

  private workbenchPersonActor(scopeRoot: string): PmActor {
    return {
      roleKind: 'interactive',
      actorKind: 'person',
      actorId: 'workbench-user',
      cwd: scopeRoot,
    };
  }

  private resolveIssueScopeRoot(service: PmService, issueId: string, scopeRoot?: string): string {
    if (scopeRoot && scopeRoot.trim().length > 0) return this.translateCwd(scopeRoot.trim());
    const row = service.db.get(`SELECT scope_root FROM pm_issues WHERE issue_id = ?1`, issueId);
    if (!row) {
      throw new PmError('PM_NOT_FOUND', `Issue "${issueId}" was not found.`, { issueId });
    }
    return String(row.scope_root);
  }

  private resolvePrScopeRoot(service: PmService, prId: string, scopeRoot?: string): string {
    if (scopeRoot && scopeRoot.trim().length > 0) return this.translateCwd(scopeRoot.trim());
    const row = service.db.get(`SELECT scope_root FROM pm_prs WHERE pr_id = ?1`, prId);
    if (!row) {
      throw new PmError('PM_NOT_FOUND', `PR "${prId}" was not found.`, { prId });
    }
    return String(row.scope_root);
  }

  /** Workbench: list registered PM scopes with per-scope Issue/PR counts (fail-open if DB not initialized). */
  async workbenchScopes(options: { includeArchived?: boolean; rootScope?: string } = {}): Promise<{
    scopes: ScopeRecord[];
    countsByScope: Record<string, { issuesOpen: number; issuesClosed: number; prsOpen: number; prsMerged: number; prsTotal: number }>;
    totals: { issuesOpen: number; issuesClosed: number; prsOpen: number; prsMerged: number; prsTotal: number };
  }> {
    const emptyTotals = { issuesOpen: 0, issuesClosed: 0, prsOpen: 0, prsMerged: 0, prsTotal: 0 };
    if (!this.service && !existsSync(this.dbPath)) {
      return { scopes: [], countsByScope: {}, totals: emptyTotals };
    }
    const service = await this.getService();
    const scopes = service.scopeList({
      includeArchived: Boolean(options.includeArchived),
      ...(options.rootScope ? { rootScope: this.translateCwd(options.rootScope) } : {}),
    });
    const countsByScope: Record<string, { issuesOpen: number; issuesClosed: number; prsOpen: number; prsMerged: number; prsTotal: number }> = {};
    const ensure = (root: string) => {
      let entry = countsByScope[root];
      if (!entry) {
        entry = { issuesOpen: 0, issuesClosed: 0, prsOpen: 0, prsMerged: 0, prsTotal: 0 };
        countsByScope[root] = entry;
      }
      return entry;
    };
    const scopeSet = new Set(scopes.map(s => s.scopeRoot));
    for (const s of scopes) ensure(s.scopeRoot);

    for (const row of service.db.all(`SELECT scope_root, state, COUNT(*) AS cnt FROM pm_issues GROUP BY scope_root, state`)) {
      const root = String(row.scope_root);
      if (!scopeSet.has(root)) continue;
      const cnt = Number(row.cnt);
      const entry = ensure(root);
      if (row.state === 'open') entry.issuesOpen += cnt;
      else entry.issuesClosed += cnt;
    }
    for (const row of service.db.all(`SELECT scope_root, state, COUNT(*) AS cnt FROM pm_prs GROUP BY scope_root, state`)) {
      const root = String(row.scope_root);
      if (!scopeSet.has(root)) continue;
      const cnt = Number(row.cnt);
      const entry = ensure(root);
      entry.prsTotal += cnt;
      if (row.state === 'merged') entry.prsMerged += cnt;
      else if (row.state !== 'closed') entry.prsOpen += cnt;
    }

    const totals = { ...emptyTotals };
    for (const entry of Object.values(countsByScope)) {
      totals.issuesOpen += entry.issuesOpen;
      totals.issuesClosed += entry.issuesClosed;
      totals.prsOpen += entry.prsOpen;
      totals.prsMerged += entry.prsMerged;
      totals.prsTotal += entry.prsTotal;
    }
    return { scopes, countsByScope, totals };
  }

  /** Workbench: list PM issues for a specific scope (or all scopes when `scopeRoot` is omitted). */
  async workbenchIssues(options: {
    scopeRoot?: string;
    scopeMode?: ScopeMode;
    state?: 'open' | 'closed' | 'all';
    kind?: IssueKind;
    includeArchived?: boolean;
    limit?: number;
    offset?: number;
  } = {}): Promise<unknown> {
    const scopeMode = options.scopeMode ?? 'subtree';
    const state = options.state ?? 'open';
    const limit = Math.max(1, Math.min(100, options.limit ?? 50));
    const offset = Math.max(0, options.offset ?? 0);
    if (!this.service && !existsSync(this.dbPath)) {
      return { viewerScope: options.scopeRoot ?? null, scopeMode, total: 0, items: [] };
    }
    const service = await this.getService();
    if (options.scopeRoot) {
      const targetScope = this.translateCwd(options.scopeRoot);
      return service.executeIssue({
        action: 'list',
        cwd: targetScope,
        scopeMode,
        state,
        ...(options.kind ? { kind: options.kind } : {}),
        includeArchived: Boolean(options.includeArchived),
        limit,
        offset,
      }, this.workbenchPersonActor(targetScope));
    }
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (!options.includeArchived) {
      conditions.push(`s.status = 'active'`);
    }
    if (state !== 'all') {
      params.push(state);
      conditions.push(`i.state = ?${params.length}`);
    }
    if (options.kind) {
      params.push(options.kind);
      conditions.push(`i.kind = ?${params.length}`);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const countRow = service.db.get(
      `SELECT COUNT(*) AS cnt FROM pm_issues i JOIN pm_scopes s ON s.scope_root = i.scope_root ${whereClause}`,
      ...params,
    );
    const total = Number(countRow?.cnt ?? 0);
    const rows = service.db.all(
      `SELECT i.*, s.label AS scope_label
       FROM pm_issues i
       JOIN pm_scopes s ON s.scope_root = i.scope_root
       ${whereClause}
       ORDER BY i.updated_at DESC, i.issue_id DESC
       LIMIT ?${params.length + 1} OFFSET ?${params.length + 2}`,
      ...params,
      limit,
      offset,
    );
    const items: Array<IssueRecord & { shortRef: string }> = rows.map(row => {
      const rec = rowToIssueRecord(row);
      return { ...rec, shortRef: `#${rec.number}` };
    });
    return { viewerScope: null, scopeMode: 'subtree', total, items };
  }

  async workbenchIssueGet(issueId: string, scopeRoot?: string): Promise<unknown> {
    const service = await this.getService();
    const targetScope = this.resolveIssueScopeRoot(service, issueId, scopeRoot);
    return service.executeIssue({ action: 'get', issueId, cwd: targetScope }, this.workbenchPersonActor(targetScope));
  }

  async workbenchIssueCreate(input: {
    scopeRoot: string;
    title: string;
    kind?: IssueKind;
    body?: string;
    labels?: string[];
    acceptanceCriteria?: string[];
    parentIssueId?: string | null;
    idempotencyKey?: string;
  }): Promise<unknown> {
    const service = await this.getService();
    const targetScope = this.translateCwd(input.scopeRoot);
    return service.executeIssue({
      action: 'create',
      cwd: targetScope,
      title: input.title,
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.labels ? { labels: input.labels } : {}),
      ...(input.acceptanceCriteria ? { acceptanceCriteria: input.acceptanceCriteria } : {}),
      ...(input.parentIssueId !== undefined ? { parentIssueId: input.parentIssueId } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    }, this.workbenchPersonActor(targetScope));
  }

  async workbenchIssueComment(issueId: string, input: {
    scopeRoot?: string;
    summary: string;
    body?: string;
    refs?: string[];
    idempotencyKey?: string;
  }): Promise<unknown> {
    const service = await this.getService();
    const targetScope = this.resolveIssueScopeRoot(service, issueId, input.scopeRoot);
    return service.executeIssue({
      action: 'comment',
      issueId,
      cwd: targetScope,
      summary: input.summary,
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.refs ? { refs: input.refs } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    }, this.workbenchPersonActor(targetScope));
  }

  async workbenchIssueState(issueId: string, action: 'close' | 'reopen', input: {
    scopeRoot?: string;
    summary?: string;
    body?: string;
  } = {}): Promise<unknown> {
    const service = await this.getService();
    const targetScope = this.resolveIssueScopeRoot(service, issueId, input.scopeRoot);
    return service.executeIssue({
      action,
      issueId,
      cwd: targetScope,
      ...(input.summary ? { summary: input.summary } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
    }, this.workbenchPersonActor(targetScope));
  }

  /** Workbench: list PM PRs for a specific scope (or all scopes when `scopeRoot` is omitted). */
  async workbenchPrs(options: {
    scopeRoot?: string;
    scopeMode?: ScopeMode;
    state?: PrState | 'all';
    kind?: PrKind;
    includeArchived?: boolean;
    limit?: number;
    offset?: number;
  } = {}): Promise<unknown> {
    const scopeMode = options.scopeMode ?? 'subtree';
    const state = options.state ?? 'all';
    const limit = Math.max(1, Math.min(100, options.limit ?? 50));
    const offset = Math.max(0, options.offset ?? 0);
    if (!this.service && !existsSync(this.dbPath)) {
      return { viewerScope: options.scopeRoot ?? null, scopeMode, total: 0, items: [] };
    }
    const service = await this.getService();
    if (options.scopeRoot) {
      const targetScope = this.translateCwd(options.scopeRoot);
      return service.executePr({
        action: 'list',
        cwd: targetScope,
        scopeMode,
        state,
        ...(options.kind ? { kind: options.kind } : {}),
        includeArchived: Boolean(options.includeArchived),
        limit,
        offset,
      }, this.workbenchPersonActor(targetScope));
    }
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (!options.includeArchived) {
      conditions.push(`s.status = 'active'`);
    }
    if (state !== 'all') {
      params.push(state);
      conditions.push(`p.state = ?${params.length}`);
    }
    if (options.kind) {
      params.push(options.kind);
      conditions.push(`p.kind = ?${params.length}`);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const countRow = service.db.get(
      `SELECT COUNT(*) AS cnt FROM pm_prs p JOIN pm_scopes s ON s.scope_root = p.scope_root ${whereClause}`,
      ...params,
    );
    const total = Number(countRow?.cnt ?? 0);
    const rows = service.db.all(
      `SELECT p.*, s.label AS scope_label
       FROM pm_prs p
       JOIN pm_scopes s ON s.scope_root = p.scope_root
       ${whereClause}
       ORDER BY p.updated_at DESC, p.pr_id DESC
       LIMIT ?${params.length + 1} OFFSET ?${params.length + 2}`,
      ...params,
      limit,
      offset,
    );
    const items: Array<PrRecord & { shortRef: string }> = rows.map(row => {
      const rec = rowToPrRecord(row);
      return { ...rec, shortRef: `!${rec.number}` };
    });
    return { viewerScope: null, scopeMode: 'subtree', total, items };
  }

  async workbenchPrGet(prId: string, scopeRoot?: string): Promise<unknown> {
    const service = await this.getService();
    const targetScope = this.resolvePrScopeRoot(service, prId, scopeRoot);
    return service.executePr({ action: 'get', prId, cwd: targetScope }, this.workbenchPersonActor(targetScope));
  }

  async workbenchPrComment(prId: string, input: {
    scopeRoot?: string;
    summary: string;
    body?: string;
    refs?: string[];
    idempotencyKey?: string;
  }): Promise<unknown> {
    const service = await this.getService();
    const targetScope = this.resolvePrScopeRoot(service, prId, input.scopeRoot);
    return service.executePr({
      action: 'comment',
      prId,
      cwd: targetScope,
      summary: input.summary,
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.refs ? { refs: input.refs } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    }, this.workbenchPersonActor(targetScope));
  }

  async workbenchPrReview(prId: string, input: {
    scopeRoot?: string;
    verdict: PrVerdict;
    summary: string;
    body?: string;
    expectedRevision: number;
    expectedDeliveryDigest?: string;
    idempotencyKey?: string;
  }): Promise<unknown> {
    const service = await this.getService();
    const targetScope = this.resolvePrScopeRoot(service, prId, input.scopeRoot);
    return service.executePr({
      action: 'review',
      prId,
      cwd: targetScope,
      verdict: input.verdict,
      summary: input.summary,
      ...(input.body !== undefined ? { body: input.body } : {}),
      expectedRevision: input.expectedRevision,
      ...(input.expectedDeliveryDigest ? { expectedDeliveryDigest: input.expectedDeliveryDigest } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    }, this.workbenchPersonActor(targetScope));
  }

  async workbenchPrMerge(prId: string, input: {
    scopeRoot?: string;
    summary?: string;
    body?: string;
    expectedRevision: number;
    expectedDeliveryDigest?: string;
    autoCloseIssues?: boolean;
    idempotencyKey?: string;
  }): Promise<unknown> {
    const service = await this.getService();
    const targetScope = this.resolvePrScopeRoot(service, prId, input.scopeRoot);
    return service.executePr({
      action: 'merge',
      prId,
      cwd: targetScope,
      ...(input.summary ? { summary: input.summary } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
      expectedRevision: input.expectedRevision,
      ...(input.expectedDeliveryDigest ? { expectedDeliveryDigest: input.expectedDeliveryDigest } : {}),
      autoCloseIssues: Boolean(input.autoCloseIssues),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    }, this.workbenchPersonActor(targetScope));
  }

  async workbenchPrClose(prId: string, input: {
    scopeRoot?: string;
    summary?: string;
    body?: string;
    expectedRevision?: number;
    idempotencyKey?: string;
  } = {}): Promise<unknown> {
    const service = await this.getService();
    const targetScope = this.resolvePrScopeRoot(service, prId, input.scopeRoot);
    return service.executePr({
      action: 'close',
      prId,
      cwd: targetScope,
      ...(input.summary ? { summary: input.summary } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    }, this.workbenchPersonActor(targetScope));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const pending = this.opening;
    const existing = this.service;
    this.service = undefined;
    this.opening = undefined;
    if (existing) {
      try { existing.close(); } catch { /* best effort on teardown */ }
      return;
    }
    if (pending) {
      try {
        const opened = await pending;
        opened.close();
      } catch {
        /* ignore failed or already-closed open */
      }
    }
  }
}
