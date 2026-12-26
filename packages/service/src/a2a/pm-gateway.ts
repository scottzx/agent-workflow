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
  type PmActor,
  type PmActorRoleKind,
  type PmErrorCode,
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
