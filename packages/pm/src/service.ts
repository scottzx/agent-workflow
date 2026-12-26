/**
 * PmService: coordinates whitelist PM scopes, atomic Markdown SSOT writes,
 * SQLite index updates, Issue<->PR linkage, action-level role permissions,
 * idempotency keys, and PmEvent hooks (`acp-pm/v1`).
 */
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { PmEventEmitter, type PmEvent, type PmEventListener, type PmEventType } from './events.js';
import {
  atomicWriteFile,
  ensureEntityDir,
  ensureScopeSkeleton,
  parseFrontmatter,
  renderCommentMarkdown,
  renderIssueMarkdown,
  renderPrMarkdown,
} from './markdown.js';
import {
  assertIssuePermission,
  assertPrPermission,
  type ScopeRelation,
} from './permissions.js';
import {
  assertBodyWithinLimit,
  assertCanMergeOrClosePr,
  assertCanTransitionIssue,
  assertNoForbiddenIdentityKeys,
  assertSummaryWithinLimit,
  computeArtifactDeliveryDigest,
  computeRequestDigest,
  issueFrontmatterSchema,
  issueInputSchema,
  newCommentId,
  newIssueId,
  newPrId,
  nextPrStateOnReview,
  nextPrStateOnUpdate,
  PM_SCHEMA_VERSION,
  PmError,
  prFrontmatterSchema,
  prInputSchema,
  scopeArchiveInputSchema,
  scopeListInputSchema,
  scopeRegisterInputSchema,
  scopeUpdateInputSchema,
  sha256Hex,
  validatePrPayload,
  type AuthorKind,
  type CommentFrontmatter,
  type CommentRecord,
  type IssueFrontmatter,
  type IssueInput,
  type IssueListResult,
  type IssueRecord,
  type PmActor,
  type PrFrontmatter,
  type PrInput,
  type PrIssueRelation,
  type PrListResult,
  type PrRecord,
  type PrVerdict,
  type ScopeRecord,
  type TodoPrSummary,
} from './schema.js';
import {
  assertNoIssueCycle,
  assertNoScopeCycle,
  formatAuthorTag,
  formatCommentFilename,
  formatRelativeShortRef,
  isPathWithinOrEqual,
  normalizeScopePath,
  parseShortRef,
  resolvePmScopeRoot,
  type ScopeGraphNode,
  type WorktreeMapping,
} from './scope.js';
import { openPmDatabase, type OpenPmDatabaseOptions, type PmDatabase } from './store/db.js';
import {
  listIssuesFromIndex,
  listPrsFromIndex,
  listPrSummariesForTodos,
  listScopeRecords,
  resolveSubtreeScopes,
  rowToCommentRecord,
  rowToIssueRecord,
  rowToPrRecord,
  rowToScopeRecord,
} from './store/queries.js';
import { reindexScopes, type ReindexOptions, type ReindexSummary } from './store/reindex.js';

export interface PmServiceOptions {
  db: PmDatabase;
  getWorktreeMappings?: () => readonly WorktreeMapping[];
  now?: () => Date;
  events?: PmEventEmitter;
}

export interface OpenPmServiceOptions extends OpenPmDatabaseOptions {
  dbPath: string;
  getWorktreeMappings?: () => readonly WorktreeMapping[];
  now?: () => Date;
  events?: PmEventEmitter;
}

export interface IssueDetailResult {
  viewerScope: string;
  issue: IssueRecord;
  body: string;
  comments: Array<CommentRecord & { body: string }>;
  linkedPrs: Array<{ prId: string; shortRef: string; title: string; kind: string; state: string; relation: string }>;
  links: Array<{ toId: string; relation: string }>;
}

export interface PrDetailResult {
  viewerScope: string;
  pr: PrRecord;
  body: string;
  comments: Array<CommentRecord & { body: string }>;
  linkedIssues: Array<{ issueId: string; shortRef: string; title: string; state: string; relation: string }>;
}

interface PendingEvent {
  eventType: PmEventType;
  scopeRoot: string;
  targetType: 'scope' | 'issue' | 'pr' | 'comment';
  targetId: string;
  actorKind: AuthorKind;
  actorId: string;
  summary: string;
  filePath?: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

const SYSTEM_ACTOR: PmActor = {
  roleKind: 'pm',
  actorKind: 'system',
  actorId: 'system',
};

function readFileBodySafe(filePath: string): string {
  try {
    const raw = readFileSync(filePath, 'utf8');
    return parseFrontmatter(raw).body;
  } catch {
    return '';
  }
}

export class PmService {
  readonly db: PmDatabase;
  readonly events: PmEventEmitter;
  private readonly getWorktreeMappings?: () => readonly WorktreeMapping[];
  private readonly now: () => Date;

  constructor(options: PmServiceOptions) {
    this.db = options.db;
    this.events = options.events ?? new PmEventEmitter();
    this.getWorktreeMappings = options.getWorktreeMappings;
    this.now = options.now ?? (() => new Date());
  }

  static async open(options: OpenPmServiceOptions): Promise<PmService> {
    const db = await openPmDatabase(options.dbPath, {
      securePermissions: options.securePermissions,
      readOnly: options.readOnly,
      sqliteModule: options.sqliteModule,
    });
    return new PmService({
      db,
      getWorktreeMappings: options.getWorktreeMappings,
      now: options.now,
      events: options.events,
    });
  }

  onEvent(listener: PmEventListener): () => void {
    return this.events.on(listener);
  }

  close(): void {
    this.db.close();
  }

  // -------------------------------------------------------------------------
  // Event recording (persist in pm_events, emit after commit)
  // -------------------------------------------------------------------------

  private recordEvent(pending: PendingEvent): PmEvent {
    const res = this.db.run(
      `INSERT INTO pm_events (event_type, scope_root, target_type, target_id, actor_kind, actor_id, payload_json, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      pending.eventType,
      pending.scopeRoot,
      pending.targetType,
      pending.targetId,
      pending.actorKind,
      pending.actorId,
      JSON.stringify(pending.payload),
      pending.createdAt,
    );
    const event: PmEvent = {
      eventId: Number(res.lastInsertRowid),
      eventType: pending.eventType,
      scopeRoot: pending.scopeRoot,
      targetType: pending.targetType,
      targetId: pending.targetId,
      actorKind: pending.actorKind,
      actorId: pending.actorId,
      summary: pending.summary,
      ...(pending.filePath !== undefined ? { filePath: pending.filePath } : {}),
      createdAt: pending.createdAt,
    };
    return event;
  }

  private emitEvents(events: readonly PmEvent[]): void {
    for (const ev of events) {
      this.events.emit(ev);
    }
  }

  // -------------------------------------------------------------------------
  // Scope helpers & management (§3.3–§3.4)
  // -------------------------------------------------------------------------

  private getAllScopeGraphNodes(): ScopeGraphNode[] {
    const rows = this.db.all(`SELECT scope_root, parent_scope_root, linked_child_scopes_json FROM pm_scopes`);
    return rows.map(row => {
      let linked: string[] = [];
      try {
        const parsed = JSON.parse(String(row.linked_child_scopes_json));
        if (Array.isArray(parsed)) linked = parsed.map(String);
      } catch { /* ignore */ }
      return {
        scopeRoot: String(row.scope_root),
        parentScopeRoot: row.parent_scope_root === null ? null : String(row.parent_scope_root),
        linkedChildScopes: linked,
      };
    });
  }

  private getScopeRow(scopeRoot: string): ScopeRecord | null {
    const row = this.db.get(`SELECT * FROM pm_scopes WHERE scope_root = ?1`, scopeRoot);
    return row ? rowToScopeRecord(row) : null;
  }

  private requireScope(scopeRoot: string): ScopeRecord {
    const scope = this.getScopeRow(scopeRoot);
    if (!scope) {
      throw new PmError('PM_SCOPE_UNREGISTERED', `PM scope "${scopeRoot}" is not registered.`, { scopeRoot });
    }
    return scope;
  }

  resolveScope(cwd: string): string {
    const rows = this.db.all(`SELECT scope_root, status FROM pm_scopes`);
    const scopes = rows.map(r => ({
      scopeRoot: String(r.scope_root),
      status: String(r.status) as 'active' | 'archived',
    }));
    const mappings = this.getWorktreeMappings?.();
    return resolvePmScopeRoot(cwd, scopes, mappings ? { worktreeMappings: mappings } : undefined);
  }

  scopeRegister(rawInput: unknown): ScopeRecord {
    const input = scopeRegisterInputSchema.parse(rawInput);
    const normalized = normalizeScopePath(input.scopeRoot);
    const nowIso = this.now().toISOString();

    const existing = this.getScopeRow(normalized);
    const wasArchived = existing?.status === 'archived';

    let parentScopeRoot: string | null;
    if (input.parentScopeRoot !== undefined) {
      const normParent = normalizeScopePath(input.parentScopeRoot);
      this.requireScope(normParent);
      parentScopeRoot = normParent;
    } else if (existing && !wasArchived) {
      parentScopeRoot = existing.parentScopeRoot;
    } else {
      const parentDir = path.dirname(normalized);
      if (parentDir === normalized) {
        parentScopeRoot = null;
      } else {
        try {
          const inferred = this.resolveScope(parentDir);
          parentScopeRoot = inferred === normalized ? null : inferred;
        } catch (error) {
          if (error instanceof PmError && error.code === 'PM_SCOPE_UNREGISTERED') {
            parentScopeRoot = null;
          } else {
            throw error;
          }
        }
      }
    }

    const linkedChildScopes = input.linkedChildScopes !== undefined
      ? [...new Set(input.linkedChildScopes.map(p => normalizeScopePath(p)))]
      : (existing?.linkedChildScopes ?? []);
    for (const child of linkedChildScopes) {
      this.requireScope(child);
    }

    assertNoScopeCycle(this.getAllScopeGraphNodes(), normalized, parentScopeRoot, linkedChildScopes);

    const label = input.label ?? existing?.label ?? (path.basename(normalized) || normalized);
    const roleId = input.roleId !== undefined ? input.roleId : (existing?.roleId ?? null);

    // Ensure `<scopeRoot>/.1agents/pm/{issues,prs}` skeleton exists (never overwrites files).
    ensureScopeSkeleton(normalized);

    let event!: PmEvent;
    this.db.transaction(() => {
      if (existing) {
        this.db.run(
          `UPDATE pm_scopes SET
            parent_scope_root = ?1,
            label = ?2,
            role_id = ?3,
            status = 'active',
            linked_child_scopes_json = ?4,
            archive_reason = NULL,
            archived_at = NULL,
            updated_at = ?5
           WHERE scope_root = ?6`,
          parentScopeRoot,
          label,
          roleId,
          JSON.stringify(linkedChildScopes),
          nowIso,
          normalized,
        );
      } else {
        this.db.run(
          `INSERT INTO pm_scopes (
            scope_root, parent_scope_root, label, role_id, status,
            linked_child_scopes_json, archive_reason, next_issue_number, next_pr_number,
            last_indexed_at, created_at, updated_at, archived_at
          ) VALUES (?1, ?2, ?3, ?4, 'active', ?5, NULL, 1, 1, NULL, ?6, ?6, NULL)`,
          normalized,
          parentScopeRoot,
          label,
          roleId,
          JSON.stringify(linkedChildScopes),
          nowIso,
        );
      }

      event = this.recordEvent({
        eventType: 'pm.scope.registered',
        scopeRoot: normalized,
        targetType: 'scope',
        targetId: normalized,
        actorKind: input.originSessionId ? 'agent' : 'person',
        actorId: input.originSessionId ?? 'scope-register',
        summary: wasArchived
          ? `Scope ${label} reactivated (${normalized}).`
          : `Scope ${label} registered (${normalized}).`,
        payload: { label, parentScopeRoot, roleId, linkedChildScopes, reactivated: wasArchived },
        createdAt: nowIso,
      });
    });

    if (wasArchived) {
      reindexScopes(this.db, { rootScope: normalized, includeArchived: false, now: this.now });
    }

    this.emitEvents([event]);
    return this.requireScope(normalized);
  }

  scopeUpdate(rawInput: unknown): ScopeRecord {
    const input = scopeUpdateInputSchema.parse(rawInput);
    const normalized = normalizeScopePath(input.scopeRoot);
    const existing = this.requireScope(normalized);
    const nowIso = this.now().toISOString();

    let nextParent = existing.parentScopeRoot;
    if (input.parentScopeRoot !== undefined) {
      if (input.parentScopeRoot === null) {
        nextParent = null;
      } else {
        const normParent = normalizeScopePath(input.parentScopeRoot);
        this.requireScope(normParent);
        nextParent = normParent;
      }
    }

    let nextLinked = existing.linkedChildScopes;
    if (input.linkedChildScopes !== undefined) {
      nextLinked = [...new Set(input.linkedChildScopes.map(p => normalizeScopePath(p)))];
      for (const child of nextLinked) {
        this.requireScope(child);
      }
    }

    assertNoScopeCycle(this.getAllScopeGraphNodes(), normalized, nextParent, nextLinked);

    const nextLabel = input.label ?? existing.label;
    const nextRoleId = input.roleId !== undefined ? input.roleId : existing.roleId;

    let event!: PmEvent;
    this.db.transaction(() => {
      this.db.run(
        `UPDATE pm_scopes SET
          parent_scope_root = ?1,
          label = ?2,
          role_id = ?3,
          linked_child_scopes_json = ?4,
          updated_at = ?5
         WHERE scope_root = ?6`,
        nextParent,
        nextLabel,
        nextRoleId,
        JSON.stringify(nextLinked),
        nowIso,
        normalized,
      );

      event = this.recordEvent({
        eventType: 'pm.scope.updated',
        scopeRoot: normalized,
        targetType: 'scope',
        targetId: normalized,
        actorKind: input.originSessionId ? 'agent' : 'person',
        actorId: input.originSessionId ?? 'scope-update',
        summary: `Scope ${nextLabel} updated.`,
        payload: { label: nextLabel, parentScopeRoot: nextParent, roleId: nextRoleId, linkedChildScopes: nextLinked },
        createdAt: nowIso,
      });
    });

    this.emitEvents([event]);
    return this.requireScope(normalized);
  }

  scopeArchive(rawInput: unknown): ScopeRecord {
    const input = scopeArchiveInputSchema.parse(rawInput);
    const normalized = normalizeScopePath(input.scopeRoot);
    const existing = this.requireScope(normalized);
    const nowIso = this.now().toISOString();

    let event!: PmEvent;
    this.db.transaction(() => {
      this.db.run(
        `UPDATE pm_scopes SET
          status = 'archived',
          archive_reason = ?1,
          archived_at = ?2,
          updated_at = ?2
         WHERE scope_root = ?3`,
        input.reason ?? null,
        nowIso,
        normalized,
      );

      event = this.recordEvent({
        eventType: 'pm.scope.archived',
        scopeRoot: normalized,
        targetType: 'scope',
        targetId: normalized,
        actorKind: input.originSessionId ? 'agent' : 'person',
        actorId: input.originSessionId ?? 'scope-archive',
        summary: `Scope ${existing.label} archived.${input.reason ? ` Reason: ${input.reason}` : ''}`,
        payload: { reason: input.reason ?? null },
        createdAt: nowIso,
      });
    });

    this.emitEvents([event]);
    return this.requireScope(normalized);
  }

  scopeList(rawInput: unknown = {}): ScopeRecord[] {
    const input = scopeListInputSchema.parse(rawInput);
    const rootScope = input.rootScope !== undefined ? normalizeScopePath(input.rootScope) : undefined;
    return listScopeRecords(this.db, { rootScope, includeArchived: input.includeArchived });
  }

  reindex(options: ReindexOptions = {}): ReindexSummary {
    const rootScope = options.rootScope !== undefined ? normalizeScopePath(options.rootScope) : undefined;
    return reindexScopes(this.db, {
      ...options,
      rootScope,
      now: options.now ?? this.now,
    });
  }

  // -------------------------------------------------------------------------
  // Actor scope relationship & authorization
  // -------------------------------------------------------------------------

  private resolveActorOwnScopes(actor: PmActor, fallbackCwd?: string): string[] {
    if (actor.authorizedScopeRoots && actor.authorizedScopeRoots.length > 0) {
      return [...new Set(actor.authorizedScopeRoots.map(p => normalizeScopePath(p)))];
    }
    const cwdToUse = actor.cwd ?? fallbackCwd;
    if (cwdToUse) {
      try {
        return [this.resolveScope(cwdToUse)];
      } catch (error) {
        if (actor.roleKind === 'pm' && actor.roleId) {
          const rows = this.db.all(`SELECT scope_root FROM pm_scopes WHERE role_id = ?1 AND status = 'active'`, actor.roleId);
          if (rows.length > 0) return rows.map(r => String(r.scope_root));
        }
        throw error;
      }
    }
    if (actor.roleKind === 'pm' && actor.roleId) {
      const rows = this.db.all(`SELECT scope_root FROM pm_scopes WHERE role_id = ?1 AND status = 'active'`, actor.roleId);
      return rows.map(r => String(r.scope_root));
    }
    return [];
  }

  private computeScopeRelation(actor: PmActor, targetScopeRoot: string, fallbackCwd?: string): ScopeRelation {
    if (actor.roleKind === 'alice' || actor.roleKind === 'bob') {
      return 'descendant';
    }
    const ownScopes = this.resolveActorOwnScopes(actor, fallbackCwd);
    if (ownScopes.includes(targetScopeRoot)) return 'self';

    if (actor.roleKind === 'worker' || actor.roleKind === 'cr' || actor.roleKind === 'specialist') {
      return 'outside';
    }

    // pm / interactive: check whether targetScopeRoot lies inside any ownScope subtree.
    for (const own of ownScopes) {
      const subtree = resolveSubtreeScopes(this.db, own, { includeArchived: true, scopeMode: 'subtree' });
      if (subtree.some(s => s.scopeRoot === targetScopeRoot)) {
        return 'descendant';
      }
    }
    return 'outside';
  }

  private assertCanIssue(action: IssueInput['action'], actor: PmActor, targetScopeRoot: string, fallbackCwd?: string): void {
    const scope = this.requireScope(targetScopeRoot);
    const relation = this.computeScopeRelation(actor, targetScopeRoot, fallbackCwd);
    assertIssuePermission(action, {
      actor,
      targetScopeRoot,
      targetScopeRoleId: scope.roleId,
      relation,
    });
  }

  private assertCanPr(
    action: PrInput['action'],
    actor: PmActor,
    targetScopeRoot: string,
    fallbackCwd?: string,
    verdict?: PrVerdict,
  ): void {
    const scope = this.requireScope(targetScopeRoot);
    const relation = this.computeScopeRelation(actor, targetScopeRoot, fallbackCwd);
    assertPrPermission(
      action,
      {
        actor,
        targetScopeRoot,
        targetScopeRoleId: scope.roleId,
        relation,
      },
      { verdict },
    );
  }

  // -------------------------------------------------------------------------
  // Idempotency helper
  // -------------------------------------------------------------------------

  private checkIdempotency<T>(actorId: string, actionKey: string, idempotencyKey: string | undefined, requestDigest: string): T | null {
    if (!idempotencyKey) return null;
    const row = this.db.get(
      `SELECT request_digest, response_json FROM pm_idempotency WHERE actor_id = ?1 AND action = ?2 AND idempotency_key = ?3`,
      actorId,
      actionKey,
      idempotencyKey,
    );
    if (!row) return null;
    if (String(row.request_digest) !== requestDigest) {
      throw new PmError(
        'PM_IDEMPOTENCY_CONFLICT',
        `Idempotency key "${idempotencyKey}" for action "${actionKey}" was already used with a different request payload.`,
        { actorId, action: actionKey, idempotencyKey },
      );
    }
    return JSON.parse(String(row.response_json)) as T;
  }

  private saveIdempotency(actorId: string, actionKey: string, idempotencyKey: string | undefined, requestDigest: string, response: unknown, createdAt: string): void {
    if (!idempotencyKey) return;
    try {
      this.db.run(
        `INSERT INTO pm_idempotency (actor_id, action, idempotency_key, request_digest, response_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
        actorId,
        actionKey,
        idempotencyKey,
        requestDigest,
        JSON.stringify(response),
        createdAt,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const errcode = (error as { errcode?: unknown } | null)?.errcode;
      if (
        errcode === 1555
        || errcode === 2067
        || /UNIQUE constraint failed|PRIMARY KEY constraint failed/i.test(msg)
      ) {
        throw new PmError(
          'PM_IDEMPOTENCY_CONFLICT',
          `Idempotency key "${idempotencyKey}" for action "${actionKey}" conflicted on concurrent insert.`,
          { actorId, action: actionKey, idempotencyKey },
        );
      }
      throw error;
    }
  }

  private resolvePrTodoAttribution(
    actor: PmActor,
    mode: 'open' | 'update',
    requestedTodoId: string | undefined,
    existingTodoId: string | null = null,
    existingOriginSessionId: string | null = null,
  ): { todoId: string | null; originSessionId: string | null } {
    const isWorkerLike = actor.roleKind === 'worker' || actor.roleKind === 'cr';
    if (isWorkerLike) {
      const allowed = actor.boundTodoIds ?? [];
      if (requestedTodoId !== undefined) {
        if (!allowed.includes(requestedTodoId)) {
          throw new PmError(
            'PM_SCOPE_FORBIDDEN',
            `Worker cannot bind PR to todoId "${requestedTodoId}"; allowed todoIds: [${allowed.join(', ')}].`,
            { todoId: requestedTodoId, boundTodoIds: allowed },
          );
        }
        return {
          todoId: requestedTodoId,
          originSessionId: actor.todoOwnerSessionId ?? actor.sessionId ?? existingOriginSessionId,
        };
      }
      if (mode === 'update' && existingTodoId !== null) {
        return {
          todoId: existingTodoId,
          originSessionId: existingOriginSessionId ?? actor.todoOwnerSessionId ?? actor.sessionId ?? null,
        };
      }
      if (allowed.length === 1) {
        return {
          todoId: allowed[0]!,
          originSessionId: actor.todoOwnerSessionId ?? actor.sessionId ?? existingOriginSessionId,
        };
      }
      return {
        todoId: null,
        originSessionId: mode === 'update' ? existingOriginSessionId : null,
      };
    }

    if (mode === 'open') {
      const todoId = requestedTodoId ?? null;
      return {
        todoId,
        originSessionId: todoId ? (actor.todoOwnerSessionId ?? actor.sessionId ?? null) : null,
      };
    }

    if (requestedTodoId !== undefined) {
      return {
        todoId: requestedTodoId,
        originSessionId: actor.todoOwnerSessionId ?? actor.sessionId ?? existingOriginSessionId,
      };
    }
    return { todoId: existingTodoId, originSessionId: existingOriginSessionId };
  }

  // -------------------------------------------------------------------------
  // Reference resolution helpers
  // -------------------------------------------------------------------------

  private findScopeByQualifier(viewerScope: string, qualifier: string): string | null {
    const subtree = resolveSubtreeScopes(this.db, viewerScope, { includeArchived: true, scopeMode: 'subtree' });
    for (const row of subtree) {
      if (isPathWithinOrEqual(row.scopeRoot, viewerScope)) {
        const rel = path.relative(viewerScope, row.scopeRoot).split(path.sep).join('/');
        if (rel === qualifier) return row.scopeRoot;
      }
      if (row.label === qualifier) return row.scopeRoot;
    }
    // Check `<label>@<shortScopeId>` across all scopes
    if (qualifier.includes('@')) {
      const all = this.db.all(`SELECT scope_root, label FROM pm_scopes`);
      for (const row of all) {
        const root = String(row.scope_root);
        const label = String(row.label);
        const shortId = sha256Hex(root).slice(0, 6);
        if (`${label}@${shortId}` === qualifier) return root;
      }
    }
    return null;
  }

  private resolveIssueRecord(ref: string, viewerScope: string): IssueRecord {
    const byId = this.db.get(`SELECT * FROM pm_issues WHERE issue_id = ?1`, ref);
    if (byId) return rowToIssueRecord(byId);

    const parsed = parseShortRef(ref, '#');
    if (parsed) {
      const targetScope = parsed.qualifier ? this.findScopeByQualifier(viewerScope, parsed.qualifier) : viewerScope;
      if (targetScope) {
        const byNum = this.db.get(`SELECT * FROM pm_issues WHERE scope_root = ?1 AND number = ?2`, targetScope, parsed.number);
        if (byNum) return rowToIssueRecord(byNum);
      }
    }
    throw new PmError('PM_NOT_FOUND', `Issue "${ref}" was not found.`, { ref, viewerScope });
  }

  private resolvePrRecord(ref: string, viewerScope: string): PrRecord {
    const byId = this.db.get(`SELECT * FROM pm_prs WHERE pr_id = ?1`, ref);
    if (byId) return rowToPrRecord(byId);

    const parsed = parseShortRef(ref, '!');
    if (parsed) {
      const targetScope = parsed.qualifier ? this.findScopeByQualifier(viewerScope, parsed.qualifier) : viewerScope;
      if (targetScope) {
        const byNum = this.db.get(`SELECT * FROM pm_prs WHERE scope_root = ?1 AND number = ?2`, targetScope, parsed.number);
        if (byNum) return rowToPrRecord(byNum);
      }
    }
    throw new PmError('PM_NOT_FOUND', `PR "${ref}" was not found.`, { ref, viewerScope });
  }

  private nextCommentSeq(targetType: 'issue' | 'pr', targetId: string): number {
    const row = this.db.get(
      `SELECT MAX(seq) AS max_seq FROM pm_comments WHERE target_type = ?1 AND target_id = ?2`,
      targetType,
      targetId,
    );
    return Number(row?.max_seq ?? 0) + 1;
  }

  private allocateIssueNumber(scopeRoot: string): number {
    const scope = this.requireScope(scopeRoot);
    const maxRow = this.db.get(`SELECT MAX(number) AS m FROM pm_issues WHERE scope_root = ?1`, scopeRoot);
    const num = Math.max(scope.nextIssueNumber, Number(maxRow?.m ?? 0) + 1);
    this.db.run(`UPDATE pm_scopes SET next_issue_number = ?1 WHERE scope_root = ?2`, num + 1, scopeRoot);
    return num;
  }

  private allocatePrNumber(scopeRoot: string): number {
    const scope = this.requireScope(scopeRoot);
    const maxRow = this.db.get(`SELECT MAX(number) AS m FROM pm_prs WHERE scope_root = ?1`, scopeRoot);
    const num = Math.max(scope.nextPrNumber, Number(maxRow?.m ?? 0) + 1);
    this.db.run(`UPDATE pm_scopes SET next_pr_number = ?1 WHERE scope_root = ?2`, num + 1, scopeRoot);
    return num;
  }

  private appendCommentFile(params: {
    targetType: 'issue' | 'pr';
    targetId: string;
    targetFilePath: string;
    scopeRoot: string;
    authorKind: AuthorKind;
    authorId: string;
    verdict: PrVerdict | null;
    summary: string;
    body: string;
    refs?: string[];
    sourcePrId?: string | null;
    createdAt: string;
  }): { record: CommentRecord; filePath: string } {
    assertSummaryWithinLimit(params.summary);
    assertBodyWithinLimit(params.body);

    const seq = this.nextCommentSeq(params.targetType, params.targetId);
    const commentId = newCommentId();
    const authorTag = formatAuthorTag(params.authorKind, params.authorId);
    const commentsDir = path.join(path.dirname(params.targetFilePath), 'comments');
    const filePath = path.join(commentsDir, formatCommentFilename(seq, params.createdAt, authorTag));

    const fm: CommentFrontmatter = {
      schemaVersion: PM_SCHEMA_VERSION,
      type: 'comment',
      id: commentId,
      targetType: params.targetType,
      targetId: params.targetId,
      scopeRoot: params.scopeRoot,
      seq,
      authorKind: params.authorKind,
      authorId: params.authorId,
      verdict: params.verdict,
      summary: params.summary,
      refs: params.refs ?? [],
      sourcePrId: params.sourcePrId ?? null,
      createdAt: params.createdAt,
    };

    const content = renderCommentMarkdown(fm, params.body);
    atomicWriteFile(filePath, content);
    const st = statSync(filePath);
    const sha = sha256Hex(content);

    this.db.run(
      `INSERT INTO pm_comments (
        comment_id, target_type, target_id, scope_root, seq, author_kind, author_id,
        verdict, summary, refs_json, source_pr_id, file_path, file_mtime_ms,
        content_sha256, created_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)`,
      commentId,
      params.targetType,
      params.targetId,
      params.scopeRoot,
      seq,
      params.authorKind,
      params.authorId,
      params.verdict,
      params.summary,
      JSON.stringify(fm.refs),
      fm.sourcePrId,
      filePath,
      st.mtimeMs,
      sha,
      params.createdAt,
    );

    if (params.targetType === 'issue') {
      this.db.run(
        `UPDATE pm_issues SET comment_count = comment_count + 1, updated_at = ?1 WHERE issue_id = ?2`,
        params.createdAt,
        params.targetId,
      );
    } else {
      this.db.run(
        `UPDATE pm_prs SET
          comment_count = comment_count + 1,
          latest_verdict = CASE WHEN ?1 IS NOT NULL THEN ?1 ELSE latest_verdict END,
          updated_at = ?2
         WHERE pr_id = ?3`,
        params.verdict,
        params.createdAt,
        params.targetId,
      );
    }

    const record: CommentRecord = {
      commentId,
      targetType: params.targetType,
      targetId: params.targetId,
      scopeRoot: params.scopeRoot,
      seq,
      authorKind: params.authorKind,
      authorId: params.authorId,
      verdict: params.verdict,
      summary: params.summary,
      refs: fm.refs,
      sourcePrId: fm.sourcePrId,
      filePath,
      fileMtimeMs: st.mtimeMs,
      contentSha256: sha,
      createdAt: params.createdAt,
    };
    return { record, filePath };
  }

  private linkIssuesFromPr(params: {
    pr: PrRecord;
    linkedIssues: ReadonlyArray<{ issueId: string; relation: PrIssueRelation }>;
    messageBuilder: (prShortRef: string, relation: PrIssueRelation) => string;
    createdAt: string;
    pendingEvents: PmEvent[];
  }): void {
    const prScope = this.requireScope(params.pr.scopeRoot);
    for (const linked of params.linkedIssues) {
      const issueRow = this.db.get(`SELECT * FROM pm_issues WHERE issue_id = ?1`, linked.issueId);
      if (!issueRow) continue;
      const issue = rowToIssueRecord(issueRow);
      const prShortRef = formatRelativeShortRef({
        viewerScope: issue.scopeRoot,
        targetScope: params.pr.scopeRoot,
        targetLabel: prScope.label,
        number: params.pr.number,
        symbol: '!',
      });
      const rawMsg = params.messageBuilder(prShortRef, linked.relation);
      // Guarantee concise summary stays within 400 code points if caller summary was near 400.
      const msg = [...rawMsg].length > 400 ? `${[...rawMsg].slice(0, 397).join('')}...` : rawMsg;
      const { record } = this.appendCommentFile({
        targetType: 'issue',
        targetId: issue.issueId,
        targetFilePath: issue.filePath,
        scopeRoot: issue.scopeRoot,
        authorKind: 'system',
        authorId: SYSTEM_ACTOR.actorId,
        verdict: null,
        summary: msg,
        body: msg,
        refs: [prShortRef, params.pr.prId],
        sourcePrId: params.pr.prId,
        createdAt: params.createdAt,
      });
      params.pendingEvents.push(this.recordEvent({
        eventType: 'pm.issue.commented',
        scopeRoot: issue.scopeRoot,
        targetType: 'comment',
        targetId: record.commentId,
        actorKind: 'system',
        actorId: SYSTEM_ACTOR.actorId,
        summary: msg,
        filePath: record.filePath,
        payload: { issueId: issue.issueId, sourcePrId: params.pr.prId, relation: linked.relation },
        createdAt: params.createdAt,
      }));
    }
  }

  private getLinkedIssuesForPr(prId: string): Array<{ issueId: string; relation: PrIssueRelation }> {
    const rows = this.db.all(
      `SELECT to_id, relation FROM pm_links WHERE from_type = 'pr' AND from_id = ?1 AND to_type = 'issue' ORDER BY relation ASC, to_id ASC`,
      prId,
    );
    return rows.map(r => ({
      issueId: String(r.to_id),
      relation: String(r.relation) as PrIssueRelation,
    }));
  }

  private getIssueLinks(issueId: string): Array<{ toId: string; relation: string }> {
    const rows = this.db.all(
      `SELECT to_id, relation FROM pm_links WHERE from_type = 'issue' AND from_id = ?1 AND to_type = 'issue'`,
      issueId,
    );
    return rows.map(r => ({ toId: String(r.to_id), relation: String(r.relation) }));
  }

  private getAllIssueHierarchyEdges(): Array<{ fromId: string; toId: string }> {
    const edges: Array<{ fromId: string; toId: string }> = [];
    for (const row of this.db.all(`SELECT issue_id, parent_issue_id FROM pm_issues WHERE parent_issue_id IS NOT NULL`)) {
      edges.push({ fromId: String(row.parent_issue_id), toId: String(row.issue_id) });
    }
    for (const row of this.db.all(`SELECT from_id, to_id FROM pm_links WHERE from_type = 'issue' AND to_type = 'issue' AND relation = 'sub_issue'`)) {
      edges.push({ fromId: String(row.from_id), toId: String(row.to_id) });
    }
    return edges;
  }

  private writeIssueFile(fm: IssueFrontmatter, body: string, existingFilePath?: string): { filePath: string; mtimeMs: number; sha: string } {
    const { issuesDir } = ensureScopeSkeleton(fm.scopeRoot);
    const dir = ensureEntityDir(issuesDir, fm.number, fm.title, existingFilePath);
    const filePath = existingFilePath ?? path.join(dir, 'ISSUE.md');
    const content = renderIssueMarkdown(fm, body);
    atomicWriteFile(filePath, content);
    const st = statSync(filePath);
    return { filePath, mtimeMs: st.mtimeMs, sha: sha256Hex(content) };
  }

  private writePrFile(fm: PrFrontmatter, extraBody?: string, existingFilePath?: string): { filePath: string; mtimeMs: number; sha: string } {
    const { prsDir } = ensureScopeSkeleton(fm.scopeRoot);
    const dir = ensureEntityDir(prsDir, fm.number, fm.title, existingFilePath);
    const filePath = existingFilePath ?? path.join(dir, 'PR.md');
    const content = renderPrMarkdown(fm, extraBody);
    atomicWriteFile(filePath, content);
    const st = statSync(filePath);
    return { filePath, mtimeMs: st.mtimeMs, sha: sha256Hex(content) };
  }

  private readIssueFrontmatter(filePath: string): { fm: IssueFrontmatter; body: string } {
    const raw = readFileSync(filePath, 'utf8');
    const { frontmatter, body } = parseFrontmatter(raw);
    return { fm: issueFrontmatterSchema.parse(frontmatter), body };
  }

  private readPrFrontmatter(filePath: string): { fm: PrFrontmatter; body: string } {
    const raw = readFileSync(filePath, 'utf8');
    const { frontmatter, body } = parseFrontmatter(raw);
    return { fm: prFrontmatterSchema.parse(frontmatter), body };
  }

  // -------------------------------------------------------------------------
  // Issue operations (7 actions)
  // -------------------------------------------------------------------------

  executeIssue(rawInput: unknown, actor: PmActor): IssueListResult | IssueDetailResult | IssueRecord | CommentRecord {
    assertNoForbiddenIdentityKeys(rawInput);

    // Check conciseness limits before Zod validation so callers always get exact error codes.
    if (rawInput !== null && typeof rawInput === 'object') {
      const rec = rawInput as Record<string, unknown>;
      if (typeof rec.summary === 'string') assertSummaryWithinLimit(rec.summary);
      if (typeof rec.body === 'string') assertBodyWithinLimit(rec.body);
    }

    const input: IssueInput = issueInputSchema.parse(rawInput);
    const requestCwd = input.cwd ?? actor.cwd;
    if (!requestCwd && !input.issueId) {
      throw new PmError('PM_SCOPE_UNREGISTERED', 'An absolute cwd is required to resolve PM scope.');
    }

    const viewerScope = requestCwd ? this.resolveScope(requestCwd) : undefined;
    const nowIso = this.now().toISOString();

    if (input.action === 'list') {
      if (!viewerScope) throw new PmError('PM_SCOPE_UNREGISTERED', 'cwd is required for issue(list).');
      this.assertCanIssue('list', actor, viewerScope, requestCwd);
      return listIssuesFromIndex(this.db, {
        viewerScope,
        scopeMode: input.scopeMode,
        maxDepth: input.maxDepth,
        includeArchived: input.includeArchived,
        groupBy: input.groupBy,
        state: input.state,
        kind: input.kind,
        limit: input.limit,
        offset: input.offset,
      });
    }

    if (input.action === 'get') {
      if (!input.issueId) throw new PmError('PM_NOT_FOUND', 'issueId is required for issue(get).');
      const issue = this.resolveIssueRecord(input.issueId, viewerScope ?? this.resolveActorOwnScopes(actor)[0] ?? '');
      const effectiveViewer = viewerScope ?? issue.scopeRoot;
      this.assertCanIssue('get', actor, issue.scopeRoot, requestCwd);
      const scope = this.requireScope(issue.scopeRoot);
      const detailIssue: IssueRecord = {
        ...issue,
        scopeLabel: scope.label,
        shortRef: formatRelativeShortRef({
          viewerScope: effectiveViewer,
          targetScope: issue.scopeRoot,
          targetLabel: scope.label,
          number: issue.number,
          symbol: '#',
        }),
      };
      const commentRows = this.db.all(
        `SELECT * FROM pm_comments WHERE target_type = 'issue' AND target_id = ?1 ORDER BY seq ASC`,
        issue.issueId,
      );
      const comments = commentRows.map(r => {
        const c = rowToCommentRecord(r);
        return { ...c, body: readFileBodySafe(c.filePath) };
      });
      const prRows = this.db.all(
        `SELECT pr.*, l.relation, s.label AS scope_label
         FROM pm_links l
         JOIN pm_prs pr ON pr.pr_id = l.from_id
         JOIN pm_scopes s ON s.scope_root = pr.scope_root
         WHERE l.from_type = 'pr' AND l.to_type = 'issue' AND l.to_id = ?1
         ORDER BY pr.updated_at DESC`,
        issue.issueId,
      );
      const linkedPrs = prRows.map(r => ({
        prId: String(r.pr_id),
        shortRef: formatRelativeShortRef({
          viewerScope: effectiveViewer,
          targetScope: String(r.scope_root),
          targetLabel: String(r.scope_label),
          number: Number(r.number),
          symbol: '!',
        }),
        title: String(r.title),
        kind: String(r.kind),
        state: String(r.state),
        relation: String(r.relation),
      }));
      return {
        viewerScope: effectiveViewer,
        issue: detailIssue,
        body: readFileBodySafe(issue.filePath),
        comments,
        linkedPrs,
        links: this.getIssueLinks(issue.issueId),
      };
    }

    const actionKey = `issue:${input.action}`;
    const requestDigest = computeRequestDigest(input);
    const emitted: PmEvent[] = [];

    const result = this.db.transaction<IssueRecord | CommentRecord>(() => {
      const cached = this.checkIdempotency<IssueRecord | CommentRecord>(actor.actorId, actionKey, input.idempotencyKey, requestDigest);
      if (cached) return cached;

      if (input.action === 'create') {
        if (!viewerScope) throw new PmError('PM_SCOPE_UNREGISTERED', 'cwd is required for issue(create).');
        this.assertCanIssue('create', actor, viewerScope, requestCwd);
        if (!input.title) {
          throw new PmError('PM_INVALID_STATE', 'title is required for issue(create).');
        }
        const body = input.body ?? '';
        assertBodyWithinLimit(body);

        let resolvedParent: string | null = null;
        if (input.parentIssueId) {
          const parentRec = this.resolveIssueRecord(input.parentIssueId, viewerScope);
          this.assertCanIssue('get', actor, parentRec.scopeRoot, requestCwd);
          resolvedParent = parentRec.issueId;
        }
        const resolvedLinks = (input.links ?? []).map(l => {
          const target = this.resolveIssueRecord(l.toId, viewerScope);
          this.assertCanIssue('get', actor, target.scopeRoot, requestCwd);
          return {
            toId: target.issueId,
            relation: l.relation,
          };
        });

        const number = this.allocateIssueNumber(viewerScope);
        const issueId = newIssueId();
        const fm: IssueFrontmatter = {
          schemaVersion: PM_SCHEMA_VERSION,
          type: 'issue',
          id: issueId,
          scopeRoot: viewerScope,
          number,
          title: input.title!,
          kind: input.kind ?? 'task',
          state: 'open',
          labels: input.labels ?? [],
          parentIssueId: resolvedParent,
          links: resolvedLinks,
          acceptanceCriteria: input.acceptanceCriteria ?? [],
          authorKind: actor.actorKind,
          authorId: actor.actorId,
          externalRef: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          closedAt: null,
          closedByPrId: null,
        };

        const written = this.writeIssueFile(fm, body);
        this.db.run(
          `INSERT INTO pm_issues (
            issue_id, scope_root, number, title, kind, state, labels_json,
            parent_issue_id, acceptance_criteria_json, author_kind, author_id,
            external_ref_json, file_path, file_mtime_ms, content_sha256,
            comment_count, created_at, updated_at, closed_at, closed_by_pr_id
          ) VALUES (?1, ?2, ?3, ?4, ?5, 'open', ?6, ?7, ?8, ?9, ?10, NULL, ?11, ?12, ?13, 0, ?14, ?14, NULL, NULL)`,
          issueId,
          viewerScope,
          number,
          fm.title,
          fm.kind,
          JSON.stringify(fm.labels),
          fm.parentIssueId,
          JSON.stringify(fm.acceptanceCriteria),
          fm.authorKind,
          fm.authorId,
          written.filePath,
          written.mtimeMs,
          written.sha,
          nowIso,
        );

        for (const link of resolvedLinks) {
          this.db.run(
            `INSERT OR IGNORE INTO pm_links (from_type, from_id, to_type, to_id, relation, created_at)
             VALUES ('issue', ?1, 'issue', ?2, ?3, ?4)`,
            issueId,
            link.toId,
            link.relation,
            nowIso,
          );
        }

        const scope = this.requireScope(viewerScope);
        const created: IssueRecord = {
          issueId,
          scopeRoot: viewerScope,
          number,
          shortRef: `#${number}`,
          scopeLabel: scope.label,
          title: fm.title,
          kind: fm.kind,
          state: 'open',
          labels: fm.labels,
          parentIssueId: fm.parentIssueId,
          acceptanceCriteria: fm.acceptanceCriteria,
          authorKind: fm.authorKind,
          authorId: fm.authorId,
          externalRef: null,
          filePath: written.filePath,
          fileMtimeMs: written.mtimeMs,
          contentSha256: written.sha,
          commentCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
          closedAt: null,
          closedByPrId: null,
        };

        this.saveIdempotency(actor.actorId, actionKey, input.idempotencyKey, requestDigest, created, nowIso);
        emitted.push(this.recordEvent({
          eventType: 'pm.issue.created',
          scopeRoot: viewerScope,
          targetType: 'issue',
          targetId: issueId,
          actorKind: actor.actorKind,
          actorId: actor.actorId,
          summary: `Created issue #${number}: ${fm.title}`,
          filePath: written.filePath,
          payload: { number, kind: fm.kind, title: fm.title, originSessionId: actor.sessionId ?? null },
          createdAt: nowIso,
        }));
        return created;
      }

      // Remaining actions require issueId
      if (!input.issueId) throw new PmError('PM_NOT_FOUND', `issueId is required for issue(${input.action}).`);
      const existing = this.resolveIssueRecord(input.issueId, viewerScope ?? this.resolveActorOwnScopes(actor)[0] ?? '');
      this.assertCanIssue(input.action, actor, existing.scopeRoot, requestCwd);
      const effectiveViewer = viewerScope ?? existing.scopeRoot;
      const scope = this.requireScope(existing.scopeRoot);

      if (input.action === 'comment') {
        if (!input.summary) throw new PmError('PM_INVALID_STATE', 'summary is required for issue(comment).');
        const body = input.body ?? input.summary;
        assertSummaryWithinLimit(input.summary);
        assertBodyWithinLimit(body);

        const res = this.appendCommentFile({
          targetType: 'issue',
          targetId: existing.issueId,
          targetFilePath: existing.filePath,
          scopeRoot: existing.scopeRoot,
          authorKind: actor.actorKind,
          authorId: actor.actorId,
          verdict: null,
          summary: input.summary!,
          body,
          refs: input.refs ?? [],
          sourcePrId: null,
          createdAt: nowIso,
        });
        const comment = res.record;
        this.saveIdempotency(actor.actorId, actionKey, input.idempotencyKey, requestDigest, comment, nowIso);
        emitted.push(this.recordEvent({
          eventType: 'pm.issue.commented',
          scopeRoot: existing.scopeRoot,
          targetType: 'comment',
          targetId: comment.commentId,
          actorKind: actor.actorKind,
          actorId: actor.actorId,
          summary: input.summary!,
          filePath: comment.filePath,
          payload: { issueId: existing.issueId, seq: comment.seq, originSessionId: actor.sessionId ?? null },
          createdAt: nowIso,
        }));
        return comment;
      }

      if (input.action === 'update') {
        const { fm, body: oldBody } = this.readIssueFrontmatter(existing.filePath);
        const nextBody = input.body !== undefined ? input.body : oldBody;
        assertBodyWithinLimit(nextBody);

        const edges = this.getAllIssueHierarchyEdges();
        let nextParent = fm.parentIssueId;
        if (input.parentIssueId !== undefined) {
          if (input.parentIssueId === null) {
            nextParent = null;
          } else {
            const parentRec = this.resolveIssueRecord(input.parentIssueId, existing.scopeRoot);
            this.assertCanIssue('get', actor, parentRec.scopeRoot, requestCwd);
            assertNoIssueCycle(edges, parentRec.issueId, existing.issueId);
            nextParent = parentRec.issueId;
          }
        }

        const nextLinks = input.links !== undefined
          ? input.links.map(l => {
            const target = this.resolveIssueRecord(l.toId, existing.scopeRoot);
            this.assertCanIssue('get', actor, target.scopeRoot, requestCwd);
            return {
              toId: target.issueId,
              relation: l.relation,
            };
          })
          : fm.links;

        // Check sub_issue cycle guards incrementally
        const combinedEdges = edges.filter(e => e.fromId !== existing.issueId);
        for (const link of nextLinks) {
          if (link.relation === 'sub_issue') {
            assertNoIssueCycle(combinedEdges, existing.issueId, link.toId);
            combinedEdges.push({ fromId: existing.issueId, toId: link.toId });
          }
        }

        const nextFm: IssueFrontmatter = {
          ...fm,
          title: input.title ?? fm.title,
          kind: input.kind ?? fm.kind,
          labels: input.labels ?? fm.labels,
          acceptanceCriteria: input.acceptanceCriteria ?? fm.acceptanceCriteria,
          parentIssueId: nextParent,
          links: nextLinks,
          updatedAt: nowIso,
        };

        const written = this.writeIssueFile(nextFm, nextBody, existing.filePath);
        this.db.run(
          `UPDATE pm_issues SET
            title = ?1, kind = ?2, labels_json = ?3, parent_issue_id = ?4,
            acceptance_criteria_json = ?5, file_mtime_ms = ?6, content_sha256 = ?7, updated_at = ?8
           WHERE issue_id = ?9`,
          nextFm.title,
          nextFm.kind,
          JSON.stringify(nextFm.labels),
          nextFm.parentIssueId,
          JSON.stringify(nextFm.acceptanceCriteria),
          written.mtimeMs,
          written.sha,
          nowIso,
          existing.issueId,
        );
        if (input.links !== undefined) {
          this.db.run(`DELETE FROM pm_links WHERE from_type = 'issue' AND from_id = ?1`, existing.issueId);
          for (const link of nextLinks) {
            this.db.run(
              `INSERT OR IGNORE INTO pm_links (from_type, from_id, to_type, to_id, relation, created_at)
               VALUES ('issue', ?1, 'issue', ?2, ?3, ?4)`,
              existing.issueId,
              link.toId,
              link.relation,
              nowIso,
            );
          }
        }
        const updated: IssueRecord = {
          ...existing,
          title: nextFm.title,
          kind: nextFm.kind,
          labels: nextFm.labels,
          parentIssueId: nextFm.parentIssueId,
          acceptanceCriteria: nextFm.acceptanceCriteria,
          fileMtimeMs: written.mtimeMs,
          contentSha256: written.sha,
          updatedAt: nowIso,
          scopeLabel: scope.label,
          shortRef: formatRelativeShortRef({
            viewerScope: effectiveViewer,
            targetScope: existing.scopeRoot,
            targetLabel: scope.label,
            number: existing.number,
            symbol: '#',
          }),
        };
        this.saveIdempotency(actor.actorId, actionKey, input.idempotencyKey, requestDigest, updated, nowIso);
        emitted.push(this.recordEvent({
          eventType: 'pm.issue.updated',
          scopeRoot: existing.scopeRoot,
          targetType: 'issue',
          targetId: existing.issueId,
          actorKind: actor.actorKind,
          actorId: actor.actorId,
          summary: `Updated issue #${existing.number}: ${nextFm.title}`,
          filePath: written.filePath,
          payload: { number: existing.number, originSessionId: actor.sessionId ?? null },
          createdAt: nowIso,
        }));
        return updated;
      }

      // close / reopen
      const issueTransition = input.action as 'close' | 'reopen';
      const targetState = assertCanTransitionIssue(existing.state, issueTransition);
      const { fm, body } = this.readIssueFrontmatter(existing.filePath);
      const nextFm: IssueFrontmatter = {
        ...fm,
        state: targetState,
        updatedAt: nowIso,
        closedAt: targetState === 'closed' ? nowIso : null,
        closedByPrId: targetState === 'closed' ? fm.closedByPrId : null,
      };

      const written = this.writeIssueFile(nextFm, body, existing.filePath);
      this.db.run(
        `UPDATE pm_issues SET state = ?1, closed_at = ?2, closed_by_pr_id = ?3, file_mtime_ms = ?4, content_sha256 = ?5, updated_at = ?6 WHERE issue_id = ?7`,
        targetState,
        nextFm.closedAt,
        nextFm.closedByPrId,
        written.mtimeMs,
        written.sha,
        nowIso,
        existing.issueId,
      );
      const transitioned: IssueRecord = {
        ...existing,
        state: targetState,
        closedAt: nextFm.closedAt,
        closedByPrId: nextFm.closedByPrId,
        fileMtimeMs: written.mtimeMs,
        contentSha256: written.sha,
        updatedAt: nowIso,
        scopeLabel: scope.label,
        shortRef: formatRelativeShortRef({
          viewerScope: effectiveViewer,
          targetScope: existing.scopeRoot,
          targetLabel: scope.label,
          number: existing.number,
          symbol: '#',
        }),
      };
      this.saveIdempotency(actor.actorId, actionKey, input.idempotencyKey, requestDigest, transitioned, nowIso);
      emitted.push(this.recordEvent({
        eventType: targetState === 'closed' ? 'pm.issue.closed' : 'pm.issue.reopened',
        scopeRoot: existing.scopeRoot,
        targetType: 'issue',
        targetId: existing.issueId,
        actorKind: actor.actorKind,
        actorId: actor.actorId,
        summary: input.summary ?? `Issue #${existing.number} ${targetState}.`,
        filePath: written.filePath,
        payload: { state: targetState, originSessionId: actor.sessionId ?? null },
        createdAt: nowIso,
      }));
      return transitioned;
    });

    this.emitEvents(emitted);
    return result;
  }

  // -------------------------------------------------------------------------
  // PR operations (8 actions)
  // -------------------------------------------------------------------------

  executePr(rawInput: unknown, actor: PmActor): PrListResult | PrDetailResult | PrRecord | CommentRecord {
    assertNoForbiddenIdentityKeys(rawInput);

    if (rawInput !== null && typeof rawInput === 'object') {
      const rec = rawInput as Record<string, unknown>;
      if (typeof rec.summary === 'string') assertSummaryWithinLimit(rec.summary);
      if (typeof rec.body === 'string') assertBodyWithinLimit(rec.body);
    }

    const input: PrInput = prInputSchema.parse(rawInput);
    const requestCwd = input.cwd ?? actor.cwd;
    if (!requestCwd && !input.prId) {
      throw new PmError('PM_SCOPE_UNREGISTERED', 'An absolute cwd is required to resolve PM scope.');
    }

    const viewerScope = requestCwd ? this.resolveScope(requestCwd) : undefined;
    const nowIso = this.now().toISOString();

    if (input.action === 'list') {
      if (!viewerScope) throw new PmError('PM_SCOPE_UNREGISTERED', 'cwd is required for pr(list).');
      this.assertCanPr('list', actor, viewerScope, requestCwd);
      return listPrsFromIndex(this.db, {
        viewerScope,
        scopeMode: input.scopeMode,
        maxDepth: input.maxDepth,
        includeArchived: input.includeArchived,
        state: input.state,
        kind: input.kind,
        todoId: input.todoId,
        limit: input.limit,
        offset: input.offset,
      });
    }

    if (input.action === 'get') {
      if (!input.prId) throw new PmError('PM_NOT_FOUND', 'prId is required for pr(get).');
      const pr = this.resolvePrRecord(input.prId, viewerScope ?? this.resolveActorOwnScopes(actor)[0] ?? '');
      const effectiveViewer = viewerScope ?? pr.scopeRoot;
      this.assertCanPr('get', actor, pr.scopeRoot, requestCwd);
      const scope = this.requireScope(pr.scopeRoot);
      const detailPr: PrRecord = {
        ...pr,
        scopeLabel: scope.label,
        shortRef: formatRelativeShortRef({
          viewerScope: effectiveViewer,
          targetScope: pr.scopeRoot,
          targetLabel: scope.label,
          number: pr.number,
          symbol: '!',
        }),
      };
      const commentRows = this.db.all(
        `SELECT * FROM pm_comments WHERE target_type = 'pr' AND target_id = ?1 ORDER BY seq ASC`,
        pr.prId,
      );
      const comments = commentRows.map(r => {
        const c = rowToCommentRecord(r);
        return { ...c, body: readFileBodySafe(c.filePath) };
      });
      const issueRows = this.db.all(
        `SELECT i.*, l.relation, s.label AS scope_label
         FROM pm_links l
         JOIN pm_issues i ON i.issue_id = l.to_id
         JOIN pm_scopes s ON s.scope_root = i.scope_root
         WHERE l.from_type = 'pr' AND l.from_id = ?1 AND l.to_type = 'issue'
         ORDER BY l.relation ASC, i.issue_id ASC`,
        pr.prId,
      );
      const linkedIssues = issueRows.map(r => ({
        issueId: String(r.issue_id),
        shortRef: formatRelativeShortRef({
          viewerScope: effectiveViewer,
          targetScope: String(r.scope_root),
          targetLabel: String(r.scope_label),
          number: Number(r.number),
          symbol: '#',
        }),
        title: String(r.title),
        state: String(r.state),
        relation: String(r.relation),
      }));
      return {
        viewerScope: effectiveViewer,
        pr: detailPr,
        body: readFileBodySafe(pr.filePath),
        comments,
        linkedIssues,
      };
    }

    const actionKey = `pr:${input.action}`;
    const requestDigest = computeRequestDigest(input);
    const emitted: PmEvent[] = [];

    const result = this.db.transaction<PrRecord | CommentRecord>(() => {
      const cached = this.checkIdempotency<PrRecord | CommentRecord>(actor.actorId, actionKey, input.idempotencyKey, requestDigest);
      if (cached) return cached;

      if (input.action === 'open') {
        if (!viewerScope) throw new PmError('PM_SCOPE_UNREGISTERED', 'cwd is required for pr(open).');
        this.assertCanPr('open', actor, viewerScope, requestCwd);
        if (!input.title || !input.kind || !input.summary) {
          throw new PmError('PM_INVALID_STATE', 'title, kind, and summary are required for pr(open).');
        }
        assertSummaryWithinLimit(input.summary);
        if (input.body) assertBodyWithinLimit(input.body);

        const todoAttribution = this.resolvePrTodoAttribution(actor, 'open', input.todoId);
        const validatedPayload = validatePrPayload(input.kind, input.payload);
        const revision = 1;
        const deliveryDigest = 'artifacts' in validatedPayload
          ? computeArtifactDeliveryDigest(revision, validatedPayload.artifacts.files)
          : null;

        const linkedMap = new Map<string, PrIssueRelation>();
        for (const ref of input.relatesIssues ?? []) {
          const iss = this.resolveIssueRecord(ref, viewerScope);
          this.assertCanIssue('comment', actor, iss.scopeRoot, requestCwd);
          linkedMap.set(iss.issueId, 'relates');
        }
        for (const ref of input.closesIssues ?? []) {
          const iss = this.resolveIssueRecord(ref, viewerScope);
          if (iss.scopeRoot !== viewerScope) {
            throw new PmError(
              'PM_SCOPE_FORBIDDEN',
              `PR closesIssues must belong to the same scope "${viewerScope}" (issue "${iss.issueId}" is in "${iss.scopeRoot}").`,
              { prScopeRoot: viewerScope, issueId: iss.issueId, issueScopeRoot: iss.scopeRoot },
            );
          }
          linkedMap.set(iss.issueId, 'closes');
        }
        const linkedIssues = [...linkedMap.entries()].map(([issueId, relation]) => ({ issueId, relation }));

        const number = this.allocatePrNumber(viewerScope);
        const prId = newPrId();
        const state = input.draft ? 'draft' : 'open';
        const fm: PrFrontmatter = {
          schemaVersion: PM_SCHEMA_VERSION,
          type: 'pr',
          id: prId,
          scopeRoot: viewerScope,
          number,
          revision,
          title: input.title!,
          kind: input.kind!,
          state,
          labels: input.labels ?? [],
          todoId: todoAttribution.todoId,
          originSessionId: todoAttribution.originSessionId,
          jobId: actor.jobId ?? null,
          attemptId: actor.attemptId ?? null,
          linkedIssues,
          payload: validatedPayload as Record<string, unknown>,
          deliveryDigest,
          summary: input.summary!,
          keyChanges: input.keyChanges ?? [],
          verification: input.verification ?? [],
          openQuestions: input.openQuestions ?? [],
          authorKind: actor.actorKind,
          authorId: actor.actorId,
          externalRef: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          mergedAt: null,
          mergedBy: null,
        };

        const written = this.writePrFile(fm, input.body);
        this.db.run(
          `INSERT INTO pm_prs (
            pr_id, scope_root, number, revision, title, kind, state, labels_json,
            todo_id, origin_session_id, job_id, attempt_id, delivery_digest,
            payload_json, summary, latest_verdict, author_kind, author_id,
            external_ref_json, file_path, file_mtime_ms, content_sha256,
            comment_count, created_at, updated_at, merged_at, merged_by
          ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
            ?9, ?10, ?11, ?12, ?13,
            ?14, ?15, NULL, ?16, ?17,
            NULL, ?18, ?19, ?20,
            0, ?21, ?21, NULL, NULL
          )`,
          prId,
          viewerScope,
          number,
          revision,
          fm.title,
          fm.kind,
          state,
          JSON.stringify(fm.labels),
          fm.todoId,
          fm.originSessionId,
          fm.jobId,
          fm.attemptId,
          fm.deliveryDigest,
          JSON.stringify(fm.payload),
          fm.summary,
          fm.authorKind,
          fm.authorId,
          written.filePath,
          written.mtimeMs,
          written.sha,
          nowIso,
        );

        for (const li of linkedIssues) {
          this.db.run(
            `INSERT OR IGNORE INTO pm_links (from_type, from_id, to_type, to_id, relation, created_at)
             VALUES ('pr', ?1, 'issue', ?2, ?3, ?4)`,
            prId,
            li.issueId,
            li.relation,
            nowIso,
          );
        }

        const scope = this.requireScope(viewerScope);
        const opened: PrRecord = {
          prId,
          scopeRoot: viewerScope,
          number,
          revision,
          shortRef: `!${number}`,
          scopeLabel: scope.label,
          title: fm.title,
          kind: fm.kind,
          state,
          labels: fm.labels,
          todoId: fm.todoId,
          originSessionId: fm.originSessionId,
          jobId: fm.jobId,
          attemptId: fm.attemptId,
          deliveryDigest: fm.deliveryDigest,
          payload: fm.payload,
          summary: fm.summary,
          latestVerdict: null,
          authorKind: fm.authorKind,
          authorId: fm.authorId,
          externalRef: null,
          filePath: written.filePath,
          fileMtimeMs: written.mtimeMs,
          contentSha256: written.sha,
          commentCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
          mergedAt: null,
          mergedBy: null,
        };

        this.linkIssuesFromPr({
          pr: opened,
          linkedIssues,
          messageBuilder: prShortRef => `关联 PR ${prShortRef} 已提交（${fm.kind} r${revision}）：${fm.summary}`,
          createdAt: nowIso,
          pendingEvents: emitted,
        });

        this.saveIdempotency(actor.actorId, actionKey, input.idempotencyKey, requestDigest, opened, nowIso);
        emitted.push(this.recordEvent({
          eventType: 'pm.pr.opened',
          scopeRoot: viewerScope,
          targetType: 'pr',
          targetId: prId,
          actorKind: actor.actorKind,
          actorId: actor.actorId,
          summary: fm.summary,
          filePath: written.filePath,
          payload: { number, kind: fm.kind, revision, deliveryDigest, todoId: fm.todoId, originSessionId: fm.originSessionId },
          createdAt: nowIso,
        }));
        return opened;
      }

      // Remaining actions require prId
      if (!input.prId) throw new PmError('PM_NOT_FOUND', `prId is required for pr(${input.action}).`);
      const existing = this.resolvePrRecord(input.prId, viewerScope ?? this.resolveActorOwnScopes(actor)[0] ?? '');
      this.assertCanPr(input.action, actor, existing.scopeRoot, requestCwd, input.verdict);
      const effectiveViewer = viewerScope ?? existing.scopeRoot;
      const scope = this.requireScope(existing.scopeRoot);
      const prShortForViewer = formatRelativeShortRef({
        viewerScope: effectiveViewer,
        targetScope: existing.scopeRoot,
        targetLabel: scope.label,
        number: existing.number,
        symbol: '!',
      });

      if (input.action === 'update') {
        const nextState = nextPrStateOnUpdate(existing.state, input.draft);
        const { fm } = this.readPrFrontmatter(existing.filePath);
        const nextKind = input.kind ?? fm.kind;
        const nextPayload = input.payload !== undefined ? validatePrPayload(nextKind, input.payload) : validatePrPayload(nextKind, fm.payload);
        const nextRevision = fm.revision + 1;
        const nextDeliveryDigest = 'artifacts' in nextPayload
          ? computeArtifactDeliveryDigest(nextRevision, nextPayload.artifacts.files)
          : null;
        const nextSummary = input.summary ?? fm.summary;
        assertSummaryWithinLimit(nextSummary);

        const todoAttribution = this.resolvePrTodoAttribution(
          actor,
          'update',
          input.todoId,
          fm.todoId,
          fm.originSessionId,
        );

        let nextLinkedIssues = fm.linkedIssues;
        if (input.closesIssues !== undefined || input.relatesIssues !== undefined) {
          const linkedMap = new Map<string, PrIssueRelation>();
          for (const old of fm.linkedIssues) linkedMap.set(old.issueId, old.relation);
          for (const ref of input.relatesIssues ?? []) {
            const iss = this.resolveIssueRecord(ref, existing.scopeRoot);
            this.assertCanIssue('comment', actor, iss.scopeRoot, requestCwd);
            linkedMap.set(iss.issueId, 'relates');
          }
          for (const ref of input.closesIssues ?? []) {
            const iss = this.resolveIssueRecord(ref, existing.scopeRoot);
            if (iss.scopeRoot !== existing.scopeRoot) {
              throw new PmError(
                'PM_SCOPE_FORBIDDEN',
                `PR closesIssues must belong to the same scope "${existing.scopeRoot}" (issue "${iss.issueId}" is in "${iss.scopeRoot}").`,
                { prScopeRoot: existing.scopeRoot, issueId: iss.issueId, issueScopeRoot: iss.scopeRoot },
              );
            }
            linkedMap.set(iss.issueId, 'closes');
          }
          nextLinkedIssues = [...linkedMap.entries()].map(([issueId, relation]) => ({ issueId, relation }));
        }

        const nextFm: PrFrontmatter = {
          ...fm,
          revision: nextRevision,
          title: input.title ?? fm.title,
          kind: nextKind,
          state: nextState,
          labels: input.labels ?? fm.labels,
          todoId: todoAttribution.todoId,
          originSessionId: todoAttribution.originSessionId,
          linkedIssues: nextLinkedIssues,
          payload: nextPayload as Record<string, unknown>,
          deliveryDigest: nextDeliveryDigest,
          summary: nextSummary,
          keyChanges: input.keyChanges ?? fm.keyChanges,
          verification: input.verification ?? fm.verification,
          openQuestions: input.openQuestions ?? fm.openQuestions,
          updatedAt: nowIso,
        };

        const written = this.writePrFile(nextFm, input.body, existing.filePath);
        this.db.run(
          `UPDATE pm_prs SET
            revision = ?1, title = ?2, kind = ?3, state = ?4, labels_json = ?5,
            todo_id = ?6, origin_session_id = ?7, delivery_digest = ?8,
            payload_json = ?9, summary = ?10, file_mtime_ms = ?11, content_sha256 = ?12, updated_at = ?13
           WHERE pr_id = ?14`,
          nextRevision,
          nextFm.title,
          nextKind,
          nextState,
          JSON.stringify(nextFm.labels),
          nextFm.todoId,
          nextFm.originSessionId,
          nextDeliveryDigest,
          JSON.stringify(nextFm.payload),
          nextSummary,
          written.mtimeMs,
          written.sha,
          nowIso,
          existing.prId,
        );
        if (input.closesIssues !== undefined || input.relatesIssues !== undefined) {
          this.db.run(`DELETE FROM pm_links WHERE from_type = 'pr' AND from_id = ?1`, existing.prId);
          for (const li of nextLinkedIssues) {
            this.db.run(
              `INSERT OR IGNORE INTO pm_links (from_type, from_id, to_type, to_id, relation, created_at)
               VALUES ('pr', ?1, 'issue', ?2, ?3, ?4)`,
              existing.prId,
              li.issueId,
              li.relation,
              nowIso,
            );
          }
        }

        // Auto-append revision note comment on the PR (§6.2).
        const revNote = `Updated to r${nextRevision}: ${nextSummary}`;
        const truncatedRevNote = [...revNote].length > 400 ? `${[...revNote].slice(0, 397).join('')}...` : revNote;
        this.appendCommentFile({
          targetType: 'pr',
          targetId: existing.prId,
          targetFilePath: existing.filePath,
          scopeRoot: existing.scopeRoot,
          authorKind: actor.actorKind,
          authorId: actor.actorId,
          verdict: null,
          summary: truncatedRevNote,
          body: input.body ?? truncatedRevNote,
          refs: input.refs ?? [],
          sourcePrId: existing.prId,
          createdAt: nowIso,
        });

        const updated: PrRecord = {
          ...existing,
          revision: nextRevision,
          title: nextFm.title,
          kind: nextKind,
          state: nextState,
          labels: nextFm.labels,
          todoId: nextFm.todoId,
          originSessionId: nextFm.originSessionId,
          deliveryDigest: nextDeliveryDigest,
          payload: nextFm.payload,
          summary: nextSummary,
          fileMtimeMs: written.mtimeMs,
          contentSha256: written.sha,
          commentCount: existing.commentCount + 1,
          updatedAt: nowIso,
          scopeLabel: scope.label,
          shortRef: prShortForViewer,
        };

        this.linkIssuesFromPr({
          pr: updated,
          linkedIssues: nextLinkedIssues,
          messageBuilder: prShortRef => `关联 PR ${prShortRef} 已更新至 r${nextRevision}：${nextSummary}`,
          createdAt: nowIso,
          pendingEvents: emitted,
        });

        this.saveIdempotency(actor.actorId, actionKey, input.idempotencyKey, requestDigest, updated, nowIso);
        emitted.push(this.recordEvent({
          eventType: 'pm.pr.updated',
          scopeRoot: existing.scopeRoot,
          targetType: 'pr',
          targetId: existing.prId,
          actorKind: actor.actorKind,
          actorId: actor.actorId,
          summary: nextSummary,
          filePath: written.filePath,
          payload: { revision: nextRevision, state: nextState, deliveryDigest: nextDeliveryDigest, todoId: nextFm.todoId, originSessionId: nextFm.originSessionId },
          createdAt: nowIso,
        }));
        return updated;
      }

      if (input.action === 'comment') {
        if (!input.summary) throw new PmError('PM_INVALID_STATE', 'summary is required for pr(comment).');
        const body = input.body ?? input.summary;
        assertSummaryWithinLimit(input.summary);
        assertBodyWithinLimit(body);

        const res = this.appendCommentFile({
          targetType: 'pr',
          targetId: existing.prId,
          targetFilePath: existing.filePath,
          scopeRoot: existing.scopeRoot,
          authorKind: actor.actorKind,
          authorId: actor.actorId,
          verdict: 'comment',
          summary: input.summary!,
          body,
          refs: input.refs ?? [],
          sourcePrId: null,
          createdAt: nowIso,
        });
        const comment = res.record;

        if (input.linkIssue !== false) {
          this.linkIssuesFromPr({
            pr: existing,
            linkedIssues: this.getLinkedIssuesForPr(existing.prId),
            messageBuilder: prShortRef => `PR ${prShortRef} 新增评价（by ${actor.actorId}）：${input.summary!}`,
            createdAt: nowIso,
            pendingEvents: emitted,
          });
        }

        this.saveIdempotency(actor.actorId, actionKey, input.idempotencyKey, requestDigest, comment, nowIso);
        emitted.push(this.recordEvent({
          eventType: 'pm.pr.commented',
          scopeRoot: existing.scopeRoot,
          targetType: 'comment',
          targetId: comment.commentId,
          actorKind: actor.actorKind,
          actorId: actor.actorId,
          summary: input.summary!,
          filePath: comment.filePath,
          payload: { prId: existing.prId, seq: comment.seq, originSessionId: actor.sessionId ?? null },
          createdAt: nowIso,
        }));
        return comment;
      }

      if (input.action === 'review') {
        if (!input.verdict || !input.summary) {
          throw new PmError('PM_INVALID_STATE', 'verdict and summary are required for pr(review).');
        }
        assertSummaryWithinLimit(input.summary);
        const body = input.body ?? input.summary;
        assertBodyWithinLimit(body);

        if (input.verdict === 'approve') {
          if (input.expectedRevision === undefined || input.expectedRevision !== existing.revision) {
            throw new PmError(
              'PM_REVISION_CONFLICT',
              `Expected revision ${String(input.expectedRevision)} does not match current PR revision ${existing.revision}.`,
              { prId: existing.prId, expectedRevision: input.expectedRevision ?? null, actualRevision: existing.revision },
            );
          }
          if (existing.kind === 'artifacts') {
            if (!input.expectedDeliveryDigest || input.expectedDeliveryDigest !== existing.deliveryDigest) {
              throw new PmError(
                'PM_REVISION_CONFLICT',
                `Expected deliveryDigest ${String(input.expectedDeliveryDigest)} does not match current artifact PR digest ${String(existing.deliveryDigest)}.`,
                { prId: existing.prId, expectedDeliveryDigest: input.expectedDeliveryDigest ?? null, actualDeliveryDigest: existing.deliveryDigest },
              );
            }
          }
        } else if (input.expectedRevision !== undefined && input.expectedRevision !== existing.revision) {
          throw new PmError(
            'PM_REVISION_CONFLICT',
            `Expected revision ${input.expectedRevision} does not match current PR revision ${existing.revision}.`,
            { prId: existing.prId, expectedRevision: input.expectedRevision, actualRevision: existing.revision },
          );
        }

        const nextState = nextPrStateOnReview(existing.state, input.verdict);
        let fileMtimeMs = existing.fileMtimeMs;
        let contentSha256 = existing.contentSha256;
        if (nextState !== existing.state) {
          const { fm } = this.readPrFrontmatter(existing.filePath);
          const nextFm: PrFrontmatter = { ...fm, state: nextState, updatedAt: nowIso };
          const written = this.writePrFile(nextFm, undefined, existing.filePath);
          this.db.run(
            `UPDATE pm_prs SET state = ?1, file_mtime_ms = ?2, content_sha256 = ?3, updated_at = ?4 WHERE pr_id = ?5`,
            nextState,
            written.mtimeMs,
            written.sha,
            nowIso,
            existing.prId,
          );
          fileMtimeMs = written.mtimeMs;
          contentSha256 = written.sha;
        }

        const cRes = this.appendCommentFile({
          targetType: 'pr',
          targetId: existing.prId,
          targetFilePath: existing.filePath,
          scopeRoot: existing.scopeRoot,
          authorKind: actor.actorKind,
          authorId: actor.actorId,
          verdict: input.verdict!,
          summary: input.summary!,
          body,
          refs: input.refs ?? [],
          sourcePrId: null,
          createdAt: nowIso,
        });

        const updated: PrRecord = {
          ...existing,
          state: nextState,
          latestVerdict: input.verdict!,
          fileMtimeMs,
          contentSha256,
          commentCount: existing.commentCount + 1,
          updatedAt: nowIso,
          scopeLabel: scope.label,
          shortRef: prShortForViewer,
        };

        this.linkIssuesFromPr({
          pr: updated,
          linkedIssues: this.getLinkedIssuesForPr(existing.prId),
          messageBuilder: prShortRef => `PR ${prShortRef} 评审结论 [${input.verdict!}]（by ${actor.actorId}）：${input.summary!}`,
          createdAt: nowIso,
          pendingEvents: emitted,
        });

        this.saveIdempotency(actor.actorId, actionKey, input.idempotencyKey, requestDigest, updated, nowIso);
        emitted.push(this.recordEvent({
          eventType: 'pm.pr.reviewed',
          scopeRoot: existing.scopeRoot,
          targetType: 'pr',
          targetId: existing.prId,
          actorKind: actor.actorKind,
          actorId: actor.actorId,
          summary: input.summary!,
          filePath: cRes.filePath,
          payload: { verdict: input.verdict, state: nextState, revision: existing.revision, originSessionId: actor.sessionId ?? null },
          createdAt: nowIso,
        }));
        return updated;
      }

      // merge / close
      const prTransition = input.action as 'merge' | 'close';
      const targetState = assertCanMergeOrClosePr(existing.state, prTransition);
      if (input.action === 'merge') {
        if (input.expectedRevision === undefined || input.expectedRevision !== existing.revision) {
          throw new PmError(
            'PM_REVISION_CONFLICT',
            `Expected revision ${String(input.expectedRevision)} does not match current PR revision ${existing.revision}.`,
            { prId: existing.prId, expectedRevision: input.expectedRevision ?? null, actualRevision: existing.revision },
          );
        }
        if (input.expectedDeliveryDigest !== undefined && input.expectedDeliveryDigest !== existing.deliveryDigest) {
          throw new PmError(
            'PM_REVISION_CONFLICT',
            `Expected deliveryDigest ${input.expectedDeliveryDigest} does not match current PR digest ${String(existing.deliveryDigest)}.`,
            { prId: existing.prId, expectedDeliveryDigest: input.expectedDeliveryDigest, actualDeliveryDigest: existing.deliveryDigest },
          );
        }
      }

      const linkedIssues = this.getLinkedIssuesForPr(existing.prId);
      const autoClose = targetState === 'merged' && input.autoCloseIssues === true;
      const issuesToClose: IssueRecord[] = [];
      if (autoClose) {
        // M1: Authorize every target issue BEFORE mutating the PR or any issue state.
        for (const li of linkedIssues) {
          if (li.relation !== 'closes') continue;
          const issRow = this.db.get(`SELECT * FROM pm_issues WHERE issue_id = ?1`, li.issueId);
          if (!issRow) continue;
          const iss = rowToIssueRecord(issRow);
          if (iss.state !== 'open') continue;
          this.assertCanIssue('close', actor, iss.scopeRoot, requestCwd);
          issuesToClose.push(iss);
        }
      }

      const summary = input.summary ?? existing.summary;
      assertSummaryWithinLimit(summary);
      const { fm } = this.readPrFrontmatter(existing.filePath);
      const nextFm: PrFrontmatter = {
        ...fm,
        state: targetState,
        updatedAt: nowIso,
        mergedAt: targetState === 'merged' ? nowIso : fm.mergedAt,
        mergedBy: targetState === 'merged' ? actor.actorId : fm.mergedBy,
      };

      const written = this.writePrFile(nextFm, undefined, existing.filePath);
      this.db.run(
        `UPDATE pm_prs SET
          state = ?1, merged_at = ?2, merged_by = ?3, file_mtime_ms = ?4, content_sha256 = ?5, updated_at = ?6
         WHERE pr_id = ?7`,
        targetState,
        nextFm.mergedAt,
        nextFm.mergedBy,
        written.mtimeMs,
        written.sha,
        nowIso,
        existing.prId,
      );

      const transitioned: PrRecord = {
        ...existing,
        state: targetState,
        mergedAt: nextFm.mergedAt,
        mergedBy: nextFm.mergedBy,
        fileMtimeMs: written.mtimeMs,
        contentSha256: written.sha,
        updatedAt: nowIso,
        scopeLabel: scope.label,
        shortRef: prShortForViewer,
      };

      for (const iss of issuesToClose) {
        const { fm: issFm, body: issBody } = this.readIssueFrontmatter(iss.filePath);
        const closedFm: IssueFrontmatter = {
          ...issFm,
          state: 'closed',
          closedAt: nowIso,
          closedByPrId: existing.prId,
          updatedAt: nowIso,
        };
        const issWritten = this.writeIssueFile(closedFm, issBody, iss.filePath);
        this.db.run(
          `UPDATE pm_issues SET state = 'closed', closed_at = ?1, closed_by_pr_id = ?2, file_mtime_ms = ?3, content_sha256 = ?4, updated_at = ?5 WHERE issue_id = ?6`,
          nowIso,
          existing.prId,
          issWritten.mtimeMs,
          issWritten.sha,
          nowIso,
          iss.issueId,
        );
        emitted.push(this.recordEvent({
          eventType: 'pm.issue.closed',
          scopeRoot: iss.scopeRoot,
          targetType: 'issue',
          targetId: iss.issueId,
          actorKind: 'system',
          actorId: SYSTEM_ACTOR.actorId,
          summary: `Closed by merged PR ${existing.prId}`,
          filePath: issWritten.filePath,
          payload: { closedByPrId: existing.prId },
          createdAt: nowIso,
        }));
      }

      this.linkIssuesFromPr({
        pr: transitioned,
        linkedIssues,
        messageBuilder: (prShortRef, relation) =>
          targetState === 'merged'
            ? `PR ${prShortRef} 已合并（r${existing.revision}）${autoClose && relation === 'closes' ? '并关闭本 Issue' : ''}：${summary}`
            : `PR ${prShortRef} 已关闭（未合并）：${summary}`,
        createdAt: nowIso,
        pendingEvents: emitted,
      });

      this.saveIdempotency(actor.actorId, actionKey, input.idempotencyKey, requestDigest, transitioned, nowIso);
      emitted.push(this.recordEvent({
        eventType: targetState === 'merged' ? 'pm.pr.merged' : 'pm.pr.closed',
        scopeRoot: existing.scopeRoot,
        targetType: 'pr',
        targetId: existing.prId,
        actorKind: actor.actorKind,
        actorId: actor.actorId,
        summary,
        filePath: written.filePath,
        payload: { state: targetState, revision: existing.revision, autoCloseIssues: autoClose, originSessionId: actor.sessionId ?? null },
        createdAt: nowIso,
      }));
      return transitioned;
    });

    this.emitEvents(emitted);
    return result;
  }

  // -------------------------------------------------------------------------
  // Read-only AsyncTodo projection (§6.5)
  // -------------------------------------------------------------------------

  getTodoPrSummaries(
    todoIds: readonly string[],
    options: { originSessionId?: string; originSessionIds?: readonly string[]; viewerScope?: string; limitPerTodo?: number } = {},
  ): Record<string, TodoPrSummary[]> {
    return listPrSummariesForTodos(this.db, {
      todoIds,
      originSessionId: options.originSessionId,
      originSessionIds: options.originSessionIds,
      viewerScope: options.viewerScope,
      limitPerTodo: options.limitPerTodo ?? 3,
    });
  }
}
