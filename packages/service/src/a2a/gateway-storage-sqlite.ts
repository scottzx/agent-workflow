/**
 * SQLite implementation of {@link GatewayStorage} and {@link LedgerBackend}.
 *
 * This is the only file that opens `gateway.sqlite` for the live gateway. It is loaded lazily and
 * synchronously by {@link createGatewayStorage} only when `storageBackend: 'sqlite'` is selected, so
 * the default `'json'` path never reaches `node:sqlite`.
 *
 * What it does:
 *   - Opens the single `gateway.sqlite` in the state directory and, on first launch against a state
 *     directory written by the JSON backend, performs a one-time lossless import by reusing the
 *     PR #74 {@link migrateJsonStateToSqlite} (which validates, verifies and atomically publishes and
 *     never touches the source JSON). A leftover PR-C2 pilot `session-delivery.sqlite` fails closed.
 *   - Loads only the hot partition at startup (`archived_at IS NULL`), so a cold archive is never
 *     materialized into memory.
 *   - Persists the hot gateway wrapper tables and, through {@link SqliteLedgerBackend}, the exact
 *     ledger delta one mutation touched.
 *   - Moves a hot batch into the cold partition atomically when the gateway archives old state.
 *
 * Fail-closed discipline mirrors PR #76: any outermost transaction failure flips `healthy` to false so
 * `/health` returns 503 `storage-unavailable`.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { StatementSync } from 'node:sqlite';
import { openGatewaySqlite, GATEWAY_SQLITE_FILENAME, type GatewaySqliteDatabase } from './sqlite-db.js';
import { migrateJsonStateToSqlite } from './sqlite-migration.js';
import {
  SQLITE_SCHEMA_VERSION, applyGatewaySqliteSchema, asyncTodoBoardOf, asyncTodoBoardRow, buildRowValues, canonicalInsertColumns,
  createTableSql, gatewayTable, getMeta, insertSql, noticeIdOf, rowMapKey, rowToRecord, setMeta, shellIndexFromRows,
  shellIndexToRows, type SqlValue,
} from './sqlite-schema.js';
import type {
  BusinessAcceptance, LedgerAttempt, LedgerEvent, LedgerJob, LedgerState, RequestRecord,
} from '../execution/ledger.js';
import type { Handoff, HandoffConvention } from '../execution/handoff.js';
import type { ArtifactSpace } from '../execution/spaces.js';
import type { CaseRecord } from '../execution/cases.js';
import type { CaseFact, CaseReceipt } from '../execution/externals.js';
import type { Ticket } from '../execution/ticket.js';
import type { TicketSubmitIdempotencyRecord } from '../execution/ticket-submission.js';
import type { AsyncTodoBoard } from '../execution/async-todo.js';
import { sanitizeTopologyEdge, type TelemetryEdgeFilter, type TopologyEdge } from '../execution/topology-telemetry.js';
import type {
  ColdArchiveBatch, ColdLedgerJobInfo, GatewayStorage, GatewayWrapperState, HideArchivedSessionsResult, LedgerBackend, LedgerDelta,
  RestoredLedgerJob, RestoreColdJobsResult,
} from './gateway-storage.js';

const PILOT_SQLITE_FILENAME = 'session-delivery.sqlite';
const STATE_FILES = ['gateway.json', 'gateway-archive.json', 'gateway-archived-requests.json', 'session-delivery.json'] as const;

/** Hot/cold wrapper tables persisted by {@link SqliteGatewayStorage.persistGatewayState}. */
const WRAPPER_ARRAY_HOTCOLD = ['a2a_jobs', 'a2a_notices', 'execution_notices', 'process_requests'] as const;
const WRAPPER_MAP_HOTCOLD = ['execution_cancellations', 'ppt_delivery_runs', 'report_review_runs'] as const;
const WRAPPER_SINGLE_ARRAY = ['subscriptions'] as const;
const WRAPPER_SINGLE_MAP = ['artifact_space_refusals', 'worktree_isolations', 'workspace_activity', 'task_health', 'session_aliases', 'session_rotations', 'logical_sessions', 'session_shell_index'] as const;

interface StorageHooks {
  transaction<T>(fn: () => T): T;
  markLiveWrites(): void;
}

const encodeKey = (key: string): string => JSON.stringify(String(key));
const asString = (value: unknown): string | undefined => (value === undefined || value === null ? undefined : String(value));
const digestValue = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('base64');
const HOT_ARRAY_TABLE_SET = new Set<string>(WRAPPER_ARRAY_HOTCOLD);

// -------------------------------------------------------------------------------------------------
// Storage-failure classification (M1).
//
// `SqliteGatewayStorage.transaction()` rolls back the whole outermost transaction on ANY throw, but a
// plain business-validation rejection from the ledger callback (e.g. `Job not found in origin scope`,
// `Attempt is not awaiting backend acceptance`, `Continue must preserve the original target`) is NOT a
// storage failure and must never permanently flip the gateway to `/health` 503. To tell the two apart,
// every operation that genuinely touches SQLite is run through {@link runStorage}, which tags the thrown
// error in this WeakSet; the transaction catch then only marks the storage failed for tagged errors, for
// BEGIN/COMMIT failures (the callback never ran), or when ROLLBACK replaced the callback's own error.
// A WeakSet keeps the tag on the exact object identity that `GatewaySqliteDatabase.transaction`
// re-throws, and never leaks memory for errors that outlive the call.
// -------------------------------------------------------------------------------------------------
const storageErrors = new WeakSet<object>();
const isStorageError = (error: unknown): boolean => typeof error === 'object' && error !== null && storageErrors.has(error);
function tagStorageError(error: unknown): void {
  if (typeof error === 'object' && error !== null) storageErrors.add(error);
}

/** Run one SQLite-touching operation, tagging any thrown error as a storage failure before rethrowing. */
function runStorage<T>(operation: () => T): T {
  try { return operation(); } catch (error) { tagStorageError(error); throw error; }
}

export class SqliteLedgerBackend implements LedgerBackend {
  readonly kind = 'sqlite' as const;
  /** Local prepared-statement cache keyed by SQL text, so a hot write path never re-prepares per row. */
  private readonly statements = new Map<string, StatementSync>();
  constructor(private readonly db: GatewaySqliteDatabase, private readonly hooks: StorageHooks) {}

  private stmt(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) { statement = this.db.prepare(sql); this.statements.set(sql, statement); }
    return statement;
  }

  transaction<T>(fn: () => T): T { return this.hooks.transaction(fn); }

  persistDelta(delta: LedgerDelta): void {
    return runStorage(() => {
    const db = this.db;
    // 1) Jobs / attempts: INSERT OR REPLACE into the hot partition (map hot/cold tables key on
    //    `(naturalKey, partition)`, so a hot upsert can never overwrite the cold twin).
    if (delta.upsertJobs.length) {
      const spec = gatewayTable('ledger_jobs');
      const statement = this.stmt(insertSql(spec));
      for (const job of delta.upsertJobs) statement.run(...buildRowValues(spec, job as unknown as Record<string, unknown>, { ord: 0, archivedAt: null }));
    }
    for (const jobId of delta.deleteJobIds) db.run("DELETE FROM ledger_jobs WHERE job_id = ? AND partition = 'hot'", jobId);
    if (delta.upsertAttempts.length) {
      const spec = gatewayTable('ledger_attempts');
      const statement = this.stmt(insertSql(spec));
      for (const attempt of delta.upsertAttempts) statement.run(...buildRowValues(spec, attempt as unknown as Record<string, unknown>, { ord: 0, archivedAt: null }));
    }
    for (const attemptId of delta.deleteAttemptIds) db.run("DELETE FROM ledger_attempts WHERE attempt_id = ? AND partition = 'hot'", attemptId);

    // 2) Requests are decoupled from hot/cold; upsert into the single table, keyed by the JSON-encoded
    //    request_key the schema uses for external map keys.
    if (Object.keys(delta.upsertRequests).length) {
      const spec = gatewayTable('ledger_requests');
      const statement = this.stmt(insertSql(spec));
      for (const [key, record] of Object.entries(delta.upsertRequests)) statement.run(...buildRowValues(spec, record as unknown as Record<string, unknown>, { externalKey: key, ord: 0 }));
    }
    for (const key of delta.deleteRequestKeys) db.run('DELETE FROM ledger_requests WHERE request_key = ?', encodeKey(key));

    const upsertTicketSubmit = delta.upsertTicketSubmitRequests ?? {};
    const deleteTicketSubmitKeys = delta.deleteTicketSubmitRequestKeys ?? [];
    if (Object.keys(upsertTicketSubmit).length) {
      const spec = gatewayTable('ledger_ticket_submit_requests');
      const statement = this.stmt(insertSql(spec));
      for (const [key, record] of Object.entries(upsertTicketSubmit)) {
        statement.run(...buildRowValues(spec, record as unknown as Record<string, unknown>, { externalKey: key, ord: 0 }));
      }
    }
    for (const key of deleteTicketSubmitKeys) {
      db.run('DELETE FROM ledger_ticket_submit_requests WHERE request_key = ?', encodeKey(key));
    }

    // 3) Events: append-only in the common case (assigning fresh hot `ord`s after the current max),
    //    or a full hot-partition replace when the operation removed events.
    if (delta.replaceEvents) {
      db.run("DELETE FROM ledger_events WHERE partition = 'hot'");
      const spec = gatewayTable('ledger_events');
      const statement = this.stmt(insertSql(spec));
      delta.replaceEvents.forEach((event, index) => statement.run(...buildRowValues(spec, event as unknown as Record<string, unknown>, { ord: index, archivedAt: null })));
    } else if (delta.appendEvents.length) {
      const spec = gatewayTable('ledger_events');
      const statement = this.stmt(insertSql(spec));
      let ord = this.maxHotEventOrd() + 1;
      for (const event of delta.appendEvents) statement.run(...buildRowValues(spec, event as unknown as Record<string, unknown>, { ord: ord++, archivedAt: null }));
    }

    // 4) Whole-collection tables (small). Acceptances / tickets / cases are keyed by job (or case) and are
    //    NOT hot/cold-partitioned; the overlay reports only the keys it actually changed, so a mutation that
    //    touches one ticket writes one ticket instead of wiping and re-inserting every hot ticket.
    if (delta.acceptancesChanged) this.upsertAcceptances(delta.acceptances);
    if (delta.ticketsChanged) {
      const spec = gatewayTable('ledger_tickets');
      const statement = this.stmt(insertSql(spec));
      for (const [jobId, ticket] of Object.entries(delta.tickets)) statement.run(...buildRowValues(spec, ticket as unknown as Record<string, unknown>, { externalKey: jobId, ord: 0, archivedAt: null }));
    }
    if (delta.handoffsChanged) this.replaceArray('ledger_handoffs', delta.handoffs as unknown as Array<Record<string, unknown>>);
    if (delta.conventionsChanged) this.replaceArray('ledger_conventions', delta.conventions as unknown as Array<Record<string, unknown>>);
    if (delta.artifactSpacesChanged) this.replaceArray('ledger_artifact_spaces', delta.artifactSpaces as unknown as Array<Record<string, unknown>>);
    if (delta.casesChanged) {
      // Only the changed case keys are replaced; unrelated (incl. cold) cases keep their rows.
      const spec = gatewayTable('ledger_cases');
      const statement = this.stmt(insertSql(spec));
      for (const [caseKey, record] of Object.entries(delta.cases)) {
        db.run('DELETE FROM ledger_cases WHERE case_key = ?', encodeKey(caseKey));
        statement.run(...buildRowValues(spec, record as unknown as Record<string, unknown>, { externalKey: caseKey, ord: 0, archivedAt: null }));
      }
    }
    if (delta.receiptsChanged) this.replaceArray('ledger_receipts', delta.receipts as unknown as Array<Record<string, unknown>>);
    if (delta.factsChanged) this.replaceArray('ledger_facts', delta.facts as unknown as Array<Record<string, unknown>>);
    // Async Todo boards: only the origins this mutation touched are upserted (one row each), never the
    // whole board map. The board itself travels in `board_json`; the key is the external map key.
    if (delta.asyncTodosChanged) {
      const spec = gatewayTable('ledger_async_todos');
      const statement = this.stmt(insertSql(spec));
      Object.entries(delta.asyncTodos).forEach(([originSessionId, board], index) => statement.run(
        ...buildRowValues(spec, asyncTodoBoardRow(originSessionId, board) as unknown as Record<string, unknown>, { externalKey: originSessionId, ord: index }),
      ));
    }

    // 5) Meta: source id, monotonically hot next sequence, and the runtime-write marker export relies on.
    setMeta(db, 'ledger_source_id', delta.sourceId);
    setMeta(db, 'ledger_version', '1');
    setMeta(db, 'ledger_next_sequence', String(delta.nextSequence));
    this.hooks.markLiveWrites();
    });
  }

  private upsertAcceptances(acceptances: Record<string, BusinessAcceptance[]>): void {
    const spec = gatewayTable('ledger_acceptances');
    const statement = this.stmt(insertSql(spec));
    for (const [jobId, list] of Object.entries(acceptances)) {
      // Replace only this job's rows; other (incl. cold) jobs' acceptance history is left untouched.
      this.db.run('DELETE FROM ledger_acceptances WHERE job_id = ?', encodeKey(jobId));
      list.forEach((record, index) => statement.run(...buildRowValues(spec, record as unknown as Record<string, unknown>, { externalKey: jobId, ord: index, archivedAt: null })));
    }
  }

  private replaceArray(table: string, records: Array<Record<string, unknown>>): void {
    this.db.run(`DELETE FROM ${table}`);
    const spec = gatewayTable(table);
    const statement = this.stmt(insertSql(spec));
    records.forEach((record, index) => statement.run(...buildRowValues(spec, record, { ord: index, archivedAt: null })));
  }

  private maxHotEventOrd(): number {
    const row = this.db.get("SELECT COALESCE(MAX(ord), -1) AS m FROM ledger_events WHERE partition = 'hot'");
    return Number(row?.m ?? -1);
  }

  findRequest(requestKey: string): RequestRecord | undefined {
    return runStorage(() => {
    const spec = gatewayTable('ledger_requests');
    const row = this.db.get('SELECT * FROM ledger_requests WHERE request_key = ?', encodeKey(requestKey));
    if (!row) return undefined;
    const record = rowToRecord(spec, row) as Record<string, unknown>;
    return { digest: String(record.digest ?? ''), jobId: String(record.jobId ?? ''), attemptId: String(record.attemptId ?? '') };
    });
  }

  findTicketSubmitRequest(requestKey: string): TicketSubmitIdempotencyRecord | undefined {
    return runStorage(() => {
      if (!this.tableExists('ledger_ticket_submit_requests')) return undefined;
      const spec = gatewayTable('ledger_ticket_submit_requests');
      const row = this.db.get('SELECT * FROM ledger_ticket_submit_requests WHERE request_key = ?', encodeKey(requestKey));
      if (!row) return undefined;
      const record = rowToRecord(spec, row) as Record<string, unknown>;
      return {
        jobId: String(record.jobId ?? ''),
        stepKey: String(record.stepKey ?? ''),
        round: Number(record.round ?? 0),
        submissionId: String(record.submissionId ?? ''),
        revision: Number(record.revision ?? 0),
        digest: String(record.digest ?? ''),
      };
    });
  }

  private tableExists(name: string): boolean {
    return Boolean(this.db.get("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?", name));
  }

  findJob(jobId: string): LedgerJob | undefined {
    return runStorage(() => {
    const spec = gatewayTable('ledger_jobs');
    const row = this.db.get("SELECT * FROM ledger_jobs WHERE job_id = ? ORDER BY CASE WHEN partition = 'hot' THEN 0 ELSE 1 END LIMIT 1", jobId);
    return row ? rowToRecord(spec, row) as unknown as LedgerJob : undefined;
    });
  }

  findAttempt(attemptId: string): LedgerAttempt | undefined {
    return runStorage(() => {
    const spec = gatewayTable('ledger_attempts');
    const row = this.db.get("SELECT * FROM ledger_attempts WHERE attempt_id = ? ORDER BY CASE WHEN partition = 'hot' THEN 0 ELSE 1 END LIMIT 1", attemptId);
    return row ? rowToRecord(spec, row) as unknown as LedgerAttempt : undefined;
    });
  }

  findAttemptsByJob(jobId: string): LedgerAttempt[] {
    return runStorage(() => {
    const spec = gatewayTable('ledger_attempts');
    return this.db.all('SELECT * FROM ledger_attempts WHERE job_id = ? ORDER BY ord', jobId)
      .map(row => rowToRecord(spec, row) as unknown as LedgerAttempt);
    });
  }

  /**
   * Cold-aware identity lookup: scan every `ledger_jobs` row of this origin, hot or cold, for a
   * reference to `todoId`. `asyncTodoId` lives inside the job's residual JSON (there is no dedicated
   * column and no schema change), so the row is decoded with the same codec used everywhere else.
   */
  hasJobReferencingAsyncTodo(originSessionId: string, todoId: string): boolean {
    return runStorage(() => {
      const spec = gatewayTable('ledger_jobs');
      for (const row of this.db.all('SELECT * FROM ledger_jobs WHERE origin_session_id = ?', originSessionId)) {
        const job = rowToRecord(spec, row) as unknown as LedgerJob;
        if (job.asyncTodoId === todoId || job.asyncTodoQueueId === todoId) return true;
        if (Array.isArray(job.steps) && job.steps.some(step => step?.asyncTodoId === todoId)) return true;
      }
      return false;
    });
  }

  findEventsByJob(jobId: string): LedgerEvent[] {
    return runStorage(() => {
    const spec = gatewayTable('ledger_events');
    return this.db.all('SELECT * FROM ledger_events WHERE job_id = ? ORDER BY sequence', jobId)
      .map(row => rowToRecord(spec, row) as unknown as LedgerEvent);
    });
  }

  findAttemptByBackend(originSessionId: string, ref: { remote?: string; taskId?: string; flowRunId?: string }): { job: LedgerJob; attempt: LedgerAttempt } | undefined {
    return runStorage(() => {
    const spec = gatewayTable('ledger_attempts');
    const needle = ref.taskId !== undefined ? ref.taskId : ref.flowRunId;
    if (needle === undefined) return undefined;
    const field = ref.taskId !== undefined ? 'taskId' : 'flowRunId';
    const rows = this.db.all("SELECT * FROM ledger_attempts WHERE backend_run_ref_json LIKE ?", `%"${field}":"${needle}"%`);
    for (const row of rows) {
      const attempt = rowToRecord(spec, row) as unknown as LedgerAttempt;
      if (!Object.entries(ref).every(([key, value]) => value === undefined || attempt.backendRunRef?.[key] === value)) continue;
      const job = this.findJob(attempt.jobId);
      if (!job || job.originSessionId !== originSessionId) continue;
      return { job, attempt };
    }
    return undefined;
    });
  }

  findAttemptsByBackendSession(sessionIds: readonly string[]): Array<{ job: LedgerJob; attempt: LedgerAttempt }> {
    return runStorage(() => {
      const wanted = new Set(sessionIds.map(s => s.trim()).filter(Boolean));
      if (wanted.size === 0) return [];
      const escapeLike = (value: string): string => value.replace(/[\\%_]/g, '\\$&');
      const attemptSpec = gatewayTable('ledger_attempts');
      const jobSpec = gatewayTable('ledger_jobs');
      const seenAttemptIds = new Set<string>();
      const jobCache = new Map<string, LedgerJob | undefined>();
      const getJob = (jobId: string): LedgerJob | undefined => {
        if (!jobCache.has(jobId)) jobCache.set(jobId, this.findJob(jobId));
        return jobCache.get(jobId);
      };
      const out: Array<{ job: LedgerJob; attempt: LedgerAttempt }> = [];

      // 1) Direct matches on `attempt.backendRunRef.sessionId` across hot and cold partitions.
      for (const sid of wanted) {
        const needle = `%"sessionId":${escapeLike(JSON.stringify(sid))}%`;
        const rows = this.db.all(
          "SELECT * FROM ledger_attempts WHERE backend_run_ref_json LIKE ? ESCAPE '\\' ORDER BY CASE WHEN partition = 'hot' THEN 0 ELSE 1 END, ord",
          needle,
        );
        for (const row of rows) {
          const attempt = rowToRecord(attemptSpec, row) as unknown as LedgerAttempt;
          if (!attempt.backendRunRef?.sessionId || !wanted.has(attempt.backendRunRef.sessionId)) continue;
          if (seenAttemptIds.has(attempt.attemptId)) continue;
          const job = getJob(attempt.jobId);
          if (!job) continue;
          seenAttemptIds.add(attempt.attemptId);
          out.push({ job, attempt });
        }
      }

      // 2) Fallback matches on `job.sessions[role].sessionId` across hot and cold partitions.
      for (const sid of wanted) {
        const needle = `%${escapeLike(JSON.stringify(sid))}%`;
        const jobRows = this.db.all(
          "SELECT * FROM ledger_jobs WHERE extra_json LIKE ? ESCAPE '\\' ORDER BY CASE WHEN partition = 'hot' THEN 0 ELSE 1 END, ord",
          needle,
        );
        for (const jobRow of jobRows) {
          const job = rowToRecord(jobSpec, jobRow) as unknown as LedgerJob;
          if (!job.sessions) continue;
          const matchesAnyRole = Object.values(job.sessions).some(
            session => session?.sessionId !== undefined && wanted.has(session.sessionId),
          );
          if (!matchesAnyRole) continue;
          jobCache.set(job.jobId, job);
          for (const attempt of this.findAttemptsByJob(job.jobId)) {
            if (seenAttemptIds.has(attempt.attemptId)) continue;
            const roleSession = job.sessions[attempt.sessionRole ?? 'executor']?.sessionId
              ?? job.sessions.executor?.sessionId;
            if (attempt.backendRunRef?.sessionId !== undefined) {
              if (!wanted.has(attempt.backendRunRef.sessionId)) continue;
            } else if (!roleSession || !wanted.has(roleSession)) {
              continue;
            }
            seenAttemptIds.add(attempt.attemptId);
            out.push({ job, attempt });
          }
        }
      }

      return out;
    });
  }

  rehydrateJob(jobId: string): { job: LedgerJob; attempts: LedgerAttempt[]; events: LedgerEvent[] } | undefined {
    return runStorage(() => {
    const db = this.db;
    // Guard against a stale double-partition row (an abnormal migration or interrupted archive could leave
    // both a hot and a cold row for the same job id). A hot copy is already authoritative, so drop the cold
    // twin instead of re-homing it and colliding on the `(job_id, partition)` PRIMARY KEY.
    const hotExists = db.get("SELECT 1 AS hit FROM ledger_jobs WHERE job_id = ? AND partition = 'hot' LIMIT 1", jobId);
    if (hotExists) {
      db.run("DELETE FROM ledger_jobs WHERE job_id = ? AND partition = 'cold'", jobId);
      db.run("DELETE FROM ledger_attempts WHERE job_id = ? AND partition = 'cold'", jobId);
      db.run("DELETE FROM ledger_events WHERE job_id = ? AND partition = 'cold'", jobId);
      const hotJob = this.findJob(jobId);
      return hotJob ? { job: hotJob, attempts: this.findAttemptsByJob(jobId), events: this.findEventsByJob(jobId) } : undefined;
    }
    // Move the job + its attempts from the cold partition back to hot. Map hot/cold tables key on
    // `(naturalKey, partition)`, so the UPDATE of `partition` simply re-homes the row.
    const jobUpdate = db.run("UPDATE ledger_jobs SET partition = 'hot', archived_at = NULL WHERE job_id = ? AND partition = 'cold'", jobId);
    if (Number(jobUpdate.changes) === 0) return undefined;
    db.run("UPDATE ledger_attempts SET partition = 'hot', archived_at = NULL WHERE job_id = ? AND partition = 'cold'", jobId);
    const attempts = this.findAttemptsByJob(jobId);
    const events = this.rehomeEventsToHot(jobId);
    const job = this.findJob(jobId);
    return job ? { job, attempts, events } : undefined;
    });
  }

  /**
   * Move one job's cold events to the hot partition. `ledger_events` keys on `(partition, ord)`, so the
   * cold rows are removed and reinserted under fresh, non-conflicting hot `ord`s (ordered by the
   * logical `sequence`) instead of trying to rewrite the compound primary key in place.
   */
  private rehomeEventsToHot(jobId: string): LedgerEvent[] {
    const spec = gatewayTable('ledger_events');
    const coldRows = this.db.all("SELECT * FROM ledger_events WHERE job_id = ? AND partition = 'cold' ORDER BY sequence", jobId);
    if (!coldRows.length) return [];
    const events = coldRows.map(row => rowToRecord(spec, row) as unknown as LedgerEvent);
    this.db.run("DELETE FROM ledger_events WHERE job_id = ? AND partition = 'cold'", jobId);
    // Dedupe by `eventId` against any hot twin that already exists for this job (an abnormal migration or
    // an interrupted archive can leave the same logical event in both partitions). Re-inserting it would
    // create a duplicate event row in the hot partition, so skip any event whose id is already hot.
    const existingHotEventIds = new Set(
      this.db.all("SELECT * FROM ledger_events WHERE job_id = ? AND partition = 'hot'", jobId)
        .map(row => (rowToRecord(spec, row) as unknown as LedgerEvent).eventId),
    );
    const statement = this.stmt(insertSql(spec));
    let ord = this.maxHotEventOrd() + 1;
    for (const event of events) {
      if (existingHotEventIds.has(event.eventId)) continue;
      statement.run(...buildRowValues(spec, event as unknown as Record<string, unknown>, { ord: ord++, archivedAt: null }));
      existingHotEventIds.add(event.eventId);
    }
    return events;
  }
}

export class SqliteGatewayStorage implements GatewayStorage {
  readonly kind = 'sqlite' as const;
  readonly db: GatewaySqliteDatabase;
  readonly ledgerBackend: SqliteLedgerBackend;
  private storageFailed = false;
  private closed = false;
  private txDepth = 0;
  /** Local prepared-statement cache keyed by SQL text (the db layer caches too; this avoids the lookup). */
  private readonly statements = new Map<string, StatementSync>();
  /** Last persisted SHA-256 digest per small wrapper table, so an unchanged table is not rewritten. */
  private readonly wrapperFingerprints = new Map<string, string>();
  /**
   * Last persisted per-row SHA-256 digests for contiguous (`ord = 0..n-1`) hot/cold array tables.
   * Avoids serializing the entire `a2a_jobs` array into one multi-MB string and turns a 1-row update
   * into a 1-row `INSERT OR REPLACE` on `(partition = 'hot', ord)` instead of wiping and reinserting
   * every hot row.
   */
  private readonly hotArrayRowDigests = new Map<string, string[]>();

  private stmt(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) { statement = this.db.prepare(sql); this.statements.set(sql, statement); }
    return statement;
  }

  constructor(readonly stateDirectory: string) {
    const dbPath = path.join(stateDirectory, GATEWAY_SQLITE_FILENAME);
    if (!existsSync(dbPath)) {
      const pilot = path.join(stateDirectory, PILOT_SQLITE_FILENAME);
      if (existsSync(pilot)) {
        throw new Error(
          `Found a PR-C2 pilot database ${pilot} but no ${dbPath}. The unified gateway.sqlite is the single source ` +
          'of truth; migrate the pilot session deliveries into gateway.sqlite (or move the pilot file aside) before ' +
          'starting with storageBackend "sqlite". Refusing to start to avoid silently losing queued deliveries.',
        );
      }
      this.preserveLegacyInputsOrFail(stateDirectory, dbPath);
    }
    this.db = openGatewaySqlite(dbPath);
    try {
      applyGatewaySqliteSchema(this.db);
      // S1: do NOT eagerly mark the SessionDelivery queues present here; the marker is written by
      // `markSessionUnified()` only after `gateway.ts` has successfully constructed `SessionDelivery` on
      // this database. Writing it before that could leave a failed start with a bogus session-present
      // marker (a later JSON export would then invent an empty session-delivery.json).
    } catch (error) {
      try { this.db.close(); } catch { /* ignore */ }
      throw error;
    }
    this.ledgerBackend = new SqliteLedgerBackend(this.db, {
      transaction: <T>(fn: () => T): T => this.transaction(fn),
      markLiveWrites: () => this.markLiveWrites(),
    });
  }

  /**
   * One-time lossless import. `migrateJsonStateToSqlite` requires a `gateway.json`; if only a
   * `session-delivery.json` is present it is imported by `SqliteSessionDeliveryStore` itself (it shares
   * this database). An archive without a gateway.json is ambiguous, so it fails closed rather than
   * dropping archived facts.
   */
  private preserveLegacyInputsOrFail(stateDirectory: string, dbPath: string): void {
    const gatewayJson = path.join(stateDirectory, 'gateway.json');
    const present = STATE_FILES.filter(name => existsSync(path.join(stateDirectory, name)));
    if (!present.length) return;
    if (existsSync(gatewayJson)) {
      migrateJsonStateToSqlite(stateDirectory, { dbPath });
      return;
    }
    const archiveLike = ['gateway-archive.json', 'gateway-archived-requests.json'].filter(name => present.includes(name as (typeof STATE_FILES)[number]));
    if (archiveLike.length) {
      throw new Error(
        `Cannot start storageBackend "sqlite": found ${archiveLike.join(', ')} without a gateway.json in ${stateDirectory}. ` +
        'Refusing to import a partial state and risk dropping archived facts; provide the full JSON state or move these files aside.',
      );
    }
    // Only session-delivery.json is present: SqliteSessionDeliveryStore imports it once.
  }

  get healthy(): boolean { return !this.storageFailed; }

  /**
   * S1: record that the unified database now owns the SessionDelivery queues. `gateway.ts` calls this
   * only AFTER `new SessionDelivery(..., { storageBackend: 'sqlite', db })` has succeeded, so a failed
   * session-store startup never leaves a `session_present='1'` marker behind. Idempotent, and preserves
   * any `session_present_keys` already written by a one-time JSON import.
   */
  markSessionUnified(): void {
    runStorage(() => {
      if (getMeta(this.db, 'session_present') !== '1') setMeta(this.db, 'session_present', '1');
      if (getMeta(this.db, 'session_present_keys') === undefined) setMeta(this.db, 'session_present_keys', JSON.stringify(['version', 'bindings', 'deliveries', 'targetDeliveries']));
    });
  }

  private markLiveWrites(): void { runStorage(() => { if (getMeta(this.db, 'live_sqlite_writes') !== '1') setMeta(this.db, 'live_sqlite_writes', '1'); }); }

  transaction<T>(fn: () => T): T {
    if (this.closed) throw new Error('Gateway storage is closed');
    const outer = this.txDepth === 0;
    this.txDepth += 1;
    // M1: distinguish a business-validation rejection thrown by the callback (which must NOT flip the
    // gateway unhealthy) from a genuine SQLite failure (BEGIN/statement/COMMIT/ROLLBACK, which must
    // fail-closed). The callback's own error object is captured by identity; `GatewaySqliteDatabase`
    // re-throws that exact object, so `error === callbackError` when only the callback threw. A SQL
    // failure inside the callback is tagged by `runStorage`, so `isStorageError(error)` catches it.
    let callbackThrew = false;
    let callbackError: unknown;
    try {
      return this.db.transaction(() => {
        try {
          return fn();
        } catch (error) {
          callbackThrew = true;
          callbackError = error;
          throw error;
        }
      });
    } catch (error) {
      const isTrueStorageFailure = !callbackThrew || error !== callbackError || isStorageError(error);
      if (outer && isTrueStorageFailure) this.storageFailed = true;
      throw error;
    } finally {
      this.txDepth -= 1;
    }
  }

  loadHotState(): { state: GatewayWrapperState; ledger: LedgerState | undefined } {
    return { state: this.loadGatewayState(), ledger: this.loadLedgerState() };
  }

  private readHotArray(table: string): unknown[] {
    const spec = gatewayTable(table);
    const rows = this.db.all(`SELECT * FROM ${table} WHERE archived_at IS NULL ORDER BY ord`);
    const trackRows = HOT_ARRAY_TABLE_SET.has(table);
    let contiguous = trackRows;
    const digests: string[] = [];
    const records = rows.map((row, index) => {
      const record = rowToRecord(spec, row);
      if (contiguous) {
        if (Number(row.ord) !== index) contiguous = false;
        else digests.push(digestValue(record));
      }
      return record;
    });
    if (trackRows) {
      if (contiguous) this.hotArrayRowDigests.set(table, digests);
      else this.hotArrayRowDigests.delete(table);
    }
    return records;
  }

  private readHotMap(table: string): Record<string, unknown> {
    const spec = gatewayTable(table);
    const output: Record<string, unknown> = {};
    for (const row of this.db.all(`SELECT * FROM ${table} WHERE archived_at IS NULL ORDER BY ord`)) output[rowMapKey(spec, row)] = rowToRecord(spec, row);
    return output;
  }

  private readAllArray(table: string): unknown[] {
    const spec = gatewayTable(table);
    return this.db.all(`SELECT * FROM ${table} ORDER BY ord`).map(row => rowToRecord(spec, row));
  }

  private readAllMap(table: string): Record<string, unknown> {
    const spec = gatewayTable(table);
    const output: Record<string, unknown> = {};
    for (const row of this.db.all(`SELECT * FROM ${table} ORDER BY ord`)) output[rowMapKey(spec, row)] = rowToRecord(spec, row);
    return output;
  }

  private loadGatewayState(): GatewayWrapperState {
    const version = Number(getMeta(this.db, 'gateway_version') ?? 2);
    const sessionOptionPreferencesRaw = getMeta(this.db, 'session_option_preferences');
    let sessionOptionPreferences: Record<string, unknown> | undefined;
    if (sessionOptionPreferencesRaw) {
      try {
        const parsed = JSON.parse(sessionOptionPreferencesRaw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) sessionOptionPreferences = parsed as Record<string, unknown>;
      } catch { /* ignore malformed metadata */ }
    }
    const gatewayExtraRaw = getMeta(this.db, 'gateway_extra');
    let gatewayExtra: Record<string, unknown> | undefined;
    if (gatewayExtraRaw) {
      try {
        const parsed = JSON.parse(gatewayExtraRaw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) gatewayExtra = parsed as Record<string, unknown>;
      } catch { /* ignore malformed metadata */ }
    }
    const parseRecordMeta = (key: string): Record<string, unknown> | undefined => {
      const raw = getMeta(this.db, key) ?? (gatewayExtra && typeof gatewayExtra[key] === 'string'
        ? gatewayExtra[key] as string : undefined);
      if (!raw) return undefined;
      if (typeof raw === 'object') return raw as Record<string, unknown>;
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
      } catch { /* ignore malformed metadata */ }
      return undefined;
    };
    const reviewerSessionBindings = parseRecordMeta('reviewer_session_bindings');
    return {
      version: version === 1 ? 1 : 2,
      jobs: this.readHotArray('a2a_jobs'),
      notices: this.readHotArray('a2a_notices'),
      executionNotices: this.readHotArray('execution_notices'),
      executionCancellations: this.readHotMap('execution_cancellations'),
      pptDeliveries: { version: Number(getMeta(this.db, 'ppt_deliveries_version') ?? 1), runs: this.readHotMap('ppt_delivery_runs') },
      reportReviews: this.readHotMap('report_review_runs'),
      processRequests: this.readHotArray('process_requests'),
      subscriptions: this.readAllArray('subscriptions'),
      artifactSpaceRefusals: this.readAllMap('artifact_space_refusals'),
      worktreeIsolations: this.readAllMap('worktree_isolations'),
      workspaceActivity: this.readAllMap('workspace_activity').state,
      taskHealth: this.readAllMap('task_health').state,
      sessionAliases: this.readAllMap('session_aliases'),
      sessionRotations: this.readAllMap('session_rotations'),
      logicalSessions: this.readAllMap('logical_sessions'),
      sessionShellIndex: shellIndexFromRows(this.readAllMap('session_shell_index')),
      ...(sessionOptionPreferences ? { sessionOptionPreferences } : {}),
      ...(reviewerSessionBindings ? { reviewerSessionBindings } : {}),
    };
  }

  private loadLedgerState(): LedgerState | undefined {
    const sourceId = getMeta(this.db, 'ledger_source_id');
    const jobs = this.readHotMap('ledger_jobs') as Record<string, LedgerJob>;
    const attempts = this.readHotMap('ledger_attempts') as Record<string, LedgerAttempt>;
    const hotJobIds = new Set(Object.keys(jobs));
    // S3: only idempotency keys of currently-hot jobs are loaded into memory. Filter on the SQL side by
    // joining the hot `ledger_jobs` partition, so the cold partition's keys are never read into memory
    // only to be discarded — a cold job's keys are answered by `findRequest`/the archived-request path.
    const requestsSpec = gatewayTable('ledger_requests');
    const hotRequests: Record<string, RequestRecord> = {};
    for (const row of this.db.all("SELECT r.* FROM ledger_requests r INNER JOIN ledger_jobs j ON r.job_id = j.job_id WHERE j.partition = 'hot' ORDER BY r.rowid")) {
      hotRequests[rowMapKey(requestsSpec, row)] = rowToRecord(requestsSpec, row) as unknown as RequestRecord;
    }
    const events = this.readHotArray('ledger_events') as LedgerEvent[];
    const acceptances = this.readMapOfArrays('ledger_acceptances', hotJobIds) as Record<string, BusinessAcceptance[]>;
    const tickets = this.filterByHotJob(this.readAllMap('ledger_tickets'), hotJobIds);
    const ticketSubmitRequests = this.readTicketSubmitRequestsForHotJobs();
    if (!sourceId) {
      // Fresh database with no ledger yet: let `JobLedger` mint a fresh sourceId and persist on first write.
      if (!Object.keys(jobs).length && !Object.keys(attempts).length && !events.length) return undefined;
    }
    return {
      version: 1,
      sourceId: sourceId ?? '',
      jobs, attempts, requests: hotRequests, events,
      nextSequence: Number(getMeta(this.db, 'ledger_next_sequence') ?? 1),
      acceptances,
      tickets: tickets as Record<string, Ticket>,
      ticketSubmitRequests,
      handoffs: this.readAllArray('ledger_handoffs') as Handoff[],
      conventions: this.readAllArray('ledger_conventions') as HandoffConvention[],
      artifactSpaces: this.readAllArray('ledger_artifact_spaces') as ArtifactSpace[],
      cases: this.readAllMap('ledger_cases') as Record<string, CaseRecord>,
      receipts: this.readAllArray('ledger_receipts') as CaseReceipt[],
      facts: this.readAllArray('ledger_facts') as CaseFact[],
      asyncTodos: this.readAsyncTodoBoards(),
    };
  }

  /**
   * Read every Async Todo board. A database written before PR-A has no `ledger_async_todos` table at
   * all: create it in place (same schema, `IF NOT EXISTS`, no version bump) and read it as empty so an
   * old `gateway.sqlite` upgrades without a migration step and without losing anything.
   */
  private readAsyncTodoBoards(): Record<string, AsyncTodoBoard> {
    const spec = gatewayTable('ledger_async_todos');
    if (!this.tableExists('ledger_async_todos')) {
      this.db.exec(createTableSql(spec));
      return {};
    }
    const output: Record<string, AsyncTodoBoard> = {};
    for (const row of this.db.all('SELECT * FROM ledger_async_todos ORDER BY ord')) {
      output[rowMapKey(spec, row)] = asyncTodoBoardOf(rowToRecord(spec, row));
    }
    return output;
  }

  private tableExists(name: string): boolean {
    return Boolean(this.db.get("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?", name));
  }

  /** P1-6 ticket_submit idempotency rows for hot jobs only (cold replay uses `findTicketSubmitRequest`). */
  private readTicketSubmitRequestsForHotJobs(): Record<string, TicketSubmitIdempotencyRecord> {
    if (!this.tableExists('ledger_ticket_submit_requests')) return {};
    const spec = gatewayTable('ledger_ticket_submit_requests');
    const output: Record<string, TicketSubmitIdempotencyRecord> = {};
    for (const row of this.db.all(
      "SELECT r.* FROM ledger_ticket_submit_requests r INNER JOIN ledger_jobs j ON r.job_id = j.job_id WHERE j.partition = 'hot' ORDER BY r.rowid",
    )) {
      const record = rowToRecord(spec, row) as Record<string, unknown>;
      output[rowMapKey(spec, row)] = {
        jobId: String(record.jobId ?? ''),
        stepKey: String(record.stepKey ?? ''),
        round: Number(record.round ?? 0),
        submissionId: String(record.submissionId ?? ''),
        revision: Number(record.revision ?? 0),
        digest: String(record.digest ?? ''),
      };
    }
    return output;
  }

  private readMapOfArrays(table: string, hotJobIds: Set<string>): Record<string, unknown[]> {
    const spec = gatewayTable(table);
    const output: Record<string, unknown[]> = {};
    for (const row of this.db.all(`SELECT * FROM ${table} ORDER BY ord`)) {
      const key = rowMapKey(spec, row);
      if (!hotJobIds.has(key)) continue;
      (output[key] ??= []).push(rowToRecord(spec, row));
    }
    return output;
  }

  private filterByHotJob(records: Record<string, unknown>, hotJobIds: Set<string>): Record<string, unknown> {
    const output: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(records)) if (hotJobIds.has(key)) output[key] = value;
    return output;
  }

  persistGatewayState(state: GatewayWrapperState): void {
    // Hot/cold array tables (especially `a2a_jobs`) are diffed per row so a 1-row mutation only runs
    // 1 `INSERT OR REPLACE` on `(partition = 'hot', ord)` instead of wiping and reinserting every hot
    // row or retaining a multi-MB full-table JSON fingerprint in memory. Smaller tables still compare
    // a 44-byte SHA-256 digest and skip unchanged tables completely.
    const pendingFingerprints: Array<{ table: string; fingerprint: string; apply: () => void }> = [];
    const pendingHotArrays: Array<{ table: string; digests: string[]; apply: () => void }> = [];
    const consider = (table: string, records: unknown, apply: () => void): void => {
      const fingerprint = digestValue(records);
      if (this.wrapperFingerprints.get(table) === fingerprint) return;
      pendingFingerprints.push({ table, fingerprint, apply });
    };
    const considerHotArray = (table: string, records: Array<Record<string, unknown>>): void => {
      const nextDigests = records.map(record => digestValue(record));
      const previous = this.hotArrayRowDigests.get(table);
      if (!previous) {
        pendingHotArrays.push({ table, digests: nextDigests, apply: () => this.replaceHotArray(table, records) });
        return;
      }
      const changedIndices: number[] = [];
      for (let index = 0; index < records.length; index++) {
        if (index >= previous.length || previous[index] !== nextDigests[index]) changedIndices.push(index);
      }
      const truncated = records.length < previous.length;
      if (!changedIndices.length && !truncated) return;
      pendingHotArrays.push({
        table,
        digests: nextDigests,
        apply: () => this.applyHotArrayDelta(table, records, changedIndices, truncated),
      });
    };
    const jobs = state.jobs as Array<Record<string, unknown>>;
    const notices = state.notices as Array<Record<string, unknown>>;
    const executionNotices = (state.executionNotices ?? []) as Array<Record<string, unknown>>;
    const processRequests = (state.processRequests ?? []) as Array<Record<string, unknown>>;
    const cancellations = state.executionCancellations ?? {};
    const pptRuns = state.pptDeliveries?.runs ?? {};
    const reportRuns = state.reportReviews ?? {};
    const subscriptions = (state.subscriptions ?? []) as Array<Record<string, unknown>>;
    const refusals = state.artifactSpaceRefusals ?? {};
    const isolations = state.worktreeIsolations ?? {};
    const activity = state.workspaceActivity ? { state: state.workspaceActivity as Record<string, unknown> } : {};
    const taskHealth = state.taskHealth ? { state: state.taskHealth as Record<string, unknown> } : {};
    const sessionAliases = state.sessionAliases ?? {};
    const sessionRotations = state.sessionRotations ?? {};
    const logicalSessions = state.logicalSessions ?? {};
    const sessionShellIndex = shellIndexToRows(state.sessionShellIndex ?? {});
    considerHotArray('a2a_jobs', jobs);
    considerHotArray('a2a_notices', notices);
    considerHotArray('execution_notices', executionNotices);
    considerHotArray('process_requests', processRequests);
    consider('execution_cancellations', cancellations, () => this.replaceHotMap('execution_cancellations', cancellations));
    consider('ppt_delivery_runs', pptRuns, () => this.replaceHotMap('ppt_delivery_runs', pptRuns));
    consider('report_review_runs', reportRuns, () => this.replaceHotMap('report_review_runs', reportRuns));
    consider('subscriptions', subscriptions, () => this.replaceAllArray('subscriptions', subscriptions));
    consider('artifact_space_refusals', refusals, () => this.replaceAllMap('artifact_space_refusals', refusals));
    consider('worktree_isolations', isolations, () => this.replaceAllMap('worktree_isolations', isolations));
    consider('workspace_activity', activity, () => this.replaceAllMap('workspace_activity', activity));
    consider('task_health', taskHealth, () => this.replaceAllMap('task_health', taskHealth));
    consider('session_aliases', sessionAliases, () => this.replaceAllMap('session_aliases', sessionAliases));
    consider('session_rotations', sessionRotations, () => this.replaceAllMap('session_rotations', sessionRotations));
    consider('logical_sessions', logicalSessions, () => this.replaceAllMap('logical_sessions', logicalSessions));
    consider('session_shell_index', sessionShellIndex, () => this.replaceAllMap('session_shell_index', sessionShellIndex));
    this.transaction(() => runStorage(() => {
      for (const item of pendingHotArrays) item.apply();
      for (const item of pendingFingerprints) item.apply();
      if (state.pptDeliveries?.version !== undefined) setMeta(this.db, 'ppt_deliveries_version', String(state.pptDeliveries.version));
      if (state.sessionOptionPreferences !== undefined) setMeta(this.db, 'session_option_preferences', JSON.stringify(state.sessionOptionPreferences));
      if (state.reviewerSessionBindings !== undefined) setMeta(this.db, 'reviewer_session_bindings', JSON.stringify(state.reviewerSessionBindings));
      setMeta(this.db, 'gateway_version', String(state.version));
      this.markLiveWrites();
    }));
    // Remember digests only after the write committed, so a failed transaction leaves them stale and
    // the next flush retries every table instead of skipping a table that was never actually written.
    for (const item of pendingHotArrays) this.hotArrayRowDigests.set(item.table, item.digests);
    for (const item of pendingFingerprints) this.wrapperFingerprints.set(item.table, item.fingerprint);
  }

  private applyHotArrayDelta(table: string, records: Array<Record<string, unknown>>, changedIndices: readonly number[], truncated: boolean): void {
    const spec = gatewayTable(table);
    if (changedIndices.length) {
      const columns = canonicalInsertColumns(spec);
      const statement = this.stmt(`INSERT OR REPLACE INTO ${spec.name} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
      for (const index of changedIndices) {
        statement.run(...buildRowValues(spec, records[index]!, { ord: index, archivedAt: null }));
      }
    }
    if (truncated) {
      this.db.run(`DELETE FROM ${table} WHERE partition = 'hot' AND ord >= ?`, records.length);
    }
  }

  private replaceHotArray(table: string, records: Array<Record<string, unknown>>): void {
    this.db.run(`DELETE FROM ${table} WHERE archived_at IS NULL`);
    this.insertArrayRows(table, records);
  }

  private replaceHotMap(table: string, records: Record<string, unknown>): void {
    this.db.run(`DELETE FROM ${table} WHERE archived_at IS NULL`);
    this.insertMapRows(table, records);
  }

  private replaceAllArray(table: string, records: Array<Record<string, unknown>>): void {
    this.db.run(`DELETE FROM ${table}`);
    this.insertArrayRows(table, records);
  }

  private replaceAllMap(table: string, records: Record<string, unknown>): void {
    this.db.run(`DELETE FROM ${table}`);
    this.insertMapRows(table, records);
  }

  private insertArrayRows(table: string, records: Array<Record<string, unknown>>): void {
    if (!records.length) return;
    const spec = gatewayTable(table);
    const statement = this.stmt(insertSql(spec));
    records.forEach((record, index) => statement.run(...buildRowValues(spec, record, { ord: index, archivedAt: null })));
  }

  private insertMapRows(table: string, records: Record<string, unknown>): void {
    const entries = Object.entries(records);
    if (!entries.length) return;
    const spec = gatewayTable(table);
    const statement = this.stmt(insertSql(spec));
    entries.forEach(([key, record], index) => statement.run(...buildRowValues(spec, record as Record<string, unknown>, { externalKey: key, ord: index, archivedAt: null })));
  }

  findColdJob(params: { originSessionId: string; remote: string; taskId: string }): unknown | undefined {
    return runStorage(() => {
    const spec = gatewayTable('a2a_jobs');
    const row = this.db.get(
      "SELECT * FROM a2a_jobs WHERE origin_session_id = ? AND remote = ? AND task_id = ? AND archived_at IS NOT NULL ORDER BY ord DESC LIMIT 1",
      params.originSessionId, params.remote, params.taskId,
    );
    return row ? rowToRecord(spec, row) : undefined;
    });
  }

  /**
   * Move a hot batch into the cold partition in one transaction. `ledger_events`, `a2a_jobs`,
   * `a2a_notices`, `execution_notices` and `process_requests` key on `(partition, ord)`, so each cold
   * insert allocates a fresh `ord` after the current cold max — repeated archives never collide.
   */
  archiveColdBatch(batch: ColdArchiveBatch): void {
    this.transaction(() => runStorage(() => {
      this.moveArrayHotToCold('a2a_jobs', batch.jobs as Array<Record<string, unknown>>, batch.nowIso);
      this.moveArrayHotToCold('a2a_notices', batch.notices as Array<Record<string, unknown>>, batch.nowIso);
      this.moveArrayHotToCold('execution_notices', batch.executionNotices as Array<Record<string, unknown>>, batch.nowIso);
      this.moveArrayHotToCold('process_requests', batch.processRequests as Array<Record<string, unknown>>, batch.nowIso);
      this.moveMapHotToCold('execution_cancellations', batch.cancellations, batch.nowIso);
      this.moveMapHotToCold('ppt_delivery_runs', batch.pptRuns, batch.nowIso);
      this.moveMapHotToCold('report_review_runs', batch.reportRuns, batch.nowIso);
      this.moveLedgerHotToCold(batch.ledgerJobIds, batch.nowIso);
      setMeta(this.db, 'archive_present', '1');
      setMeta(this.db, 'archive_archived_at', batch.nowIso);
      this.markLiveWrites();
    }));
    for (const table of WRAPPER_ARRAY_HOTCOLD) this.hotArrayRowDigests.delete(table);
    for (const table of WRAPPER_MAP_HOTCOLD) this.wrapperFingerprints.delete(table);
  }

  // -----------------------------------------------------------------------------------------------
  // Physical DSH session-archive scanning: cold-job listing, atomic hide, atomic restore.
  // These reuse the existing `partition = 'cold'` + `archived_at` layout (no schema change) and keep the
  // `a2a_jobs` wrapper rows in lock-step so the workbench/inbox never show a physically archived task.
  // -----------------------------------------------------------------------------------------------

  listColdLedgerJobs(): ColdLedgerJobInfo[] {
    return runStorage(() => {
      const jobSpec = gatewayTable('ledger_jobs');
      const attemptSpec = gatewayTable('ledger_attempts');
      const out: ColdLedgerJobInfo[] = [];
      for (const row of this.db.all("SELECT * FROM ledger_jobs WHERE partition = 'cold'")) {
        const record = rowToRecord(jobSpec, row) as Record<string, unknown>;
        const currentAttemptId = typeof record.currentAttemptId === 'string' ? record.currentAttemptId : undefined;
        let backendSessionId: string | undefined;
        let remote: string | undefined;
        if (currentAttemptId) {
          const attemptRow = this.db.get("SELECT * FROM ledger_attempts WHERE attempt_id = ? AND partition = 'cold'", currentAttemptId)
            ?? this.db.get("SELECT * FROM ledger_attempts WHERE attempt_id = ? ORDER BY CASE WHEN partition = 'hot' THEN 0 ELSE 1 END LIMIT 1", currentAttemptId);
          if (attemptRow) {
            const attempt = rowToRecord(attemptSpec, attemptRow) as unknown as LedgerAttempt;
            backendSessionId = attempt.backendRunRef?.sessionId;
            remote = attempt.backendRunRef?.remote;
          }
        }
        const parentJobRef = record.parentJobRef as { jobId?: unknown } | undefined;
        const parentJobId = parentJobRef && typeof parentJobRef === 'object' && typeof parentJobRef.jobId === 'string'
          ? parentJobRef.jobId : undefined;
        out.push({
          jobId: String(record.jobId ?? ''), originSessionId: String(record.originSessionId ?? ''),
          executionStatus: String(record.executionStatus ?? 'unknown'),
          ...(currentAttemptId ? { currentAttemptId } : {}),
          ...(backendSessionId !== undefined ? { backendSessionId } : {}),
          ...(remote !== undefined ? { remote } : {}),
          ...(parentJobId !== undefined ? { parentJobId } : {}),
        });
      }
      return out;
    });
  }

  hideJobsForArchivedSessions(input: { ledgerJobIds: string[]; nowIso?: string }): HideArchivedSessionsResult {
    const jobIds = [...new Set(input.ledgerJobIds.filter(id => typeof id === 'string' && id.length > 0))];
    if (!jobIds.length) return { hiddenLedgerJobs: 0, hiddenWrapperJobs: 0 };
    const nowIso = input.nowIso ?? new Date().toISOString();
    return this.transaction(() => runStorage(() => {
      const hiddenLedger = this.hideLedgerJobRecords(jobIds, nowIso);
      const hiddenWrapper = this.hideWrapperJobRows(new Set(jobIds), nowIso);
      // The wrapper table was mutated behind `persistGatewayState`'s back, so force the next flush to
      // rewrite its hot rows instead of trusting a now-stale fingerprint.
      this.wrapperFingerprints.delete('a2a_jobs');
      this.hotArrayRowDigests.delete('a2a_jobs');
      if (hiddenLedger || hiddenWrapper) this.markLiveWrites();
      return { hiddenLedgerJobs: hiddenLedger, hiddenWrapperJobs: hiddenWrapper };
    }));
  }

  restoreColdJobs(jobIds: string[]): RestoreColdJobsResult {
    const ids = [...new Set(jobIds.filter(id => typeof id === 'string' && id.length > 0))];
    if (!ids.length) return { ledger: [], wrapperJobs: [] };
    return this.transaction(() => runStorage(() => {
      const ledger: RestoredLedgerJob[] = [];
      const restoredIds = new Set<string>();
      for (const jobId of ids) {
        const rehydrated = this.ledgerBackend.rehydrateJob(jobId);
        if (!rehydrated) continue;
        const job = this.clearArchiveMarkers(rehydrated.job);
        ledger.push({ job, attempts: rehydrated.attempts, events: rehydrated.events });
        restoredIds.add(jobId);
      }
      const wrapperJobs = this.restoreWrapperJobRows(restoredIds);
      this.wrapperFingerprints.delete('a2a_jobs');
      this.hotArrayRowDigests.delete('a2a_jobs');
      if (ledger.length || wrapperJobs.length) this.markLiveWrites();
      return { ledger, wrapperJobs };
    }));
  }

  /** Move each still-hot job's row + attempts/events to cold and stamp the session-archive marker. */
  private hideLedgerJobRecords(jobIds: string[], nowIso: string): number {
    const jobSpec = gatewayTable('ledger_jobs');
    let hidden = 0;
    for (const jobId of jobIds) {
      const hot = this.db.get("SELECT 1 AS hit FROM ledger_jobs WHERE job_id = ? AND partition = 'hot' LIMIT 1", jobId);
      if (!hot) continue;
      const job = this.ledgerBackend.findJob(jobId);
      if (!job) continue;
      this.moveLedgerHotToCold([jobId], nowIso);
      const marked = { ...job, sessionArchivedAt: nowIso, archiveReason: 'session_physically_archived' } as unknown as Record<string, unknown>;
      const ordRow = this.db.get("SELECT ord FROM ledger_jobs WHERE job_id = ? AND partition = 'cold'", jobId);
      this.stmt(insertSql(jobSpec)).run(...buildRowValues(jobSpec, marked, { ord: Number(ordRow?.ord ?? 0), archivedAt: nowIso }));
      hidden += 1;
    }
    return hidden;
  }

  /** Move `a2a_jobs` wrapper rows whose `ledgerJobId` is hidden into the cold partition. */
  private hideWrapperJobRows(ledgerJobIds: Set<string>, nowIso: string): number {
    const spec = gatewayTable('a2a_jobs');
    const wrappers = this.db.all("SELECT * FROM a2a_jobs WHERE archived_at IS NULL")
      .map(row => rowToRecord(spec, row))
      .filter(record => record.ledgerJobId !== undefined && ledgerJobIds.has(String(record.ledgerJobId)));
    if (!wrappers.length) return 0;
    this.moveArrayHotToCold('a2a_jobs', wrappers, nowIso);
    return wrappers.length;
  }

  /** Remove the session-archive marker from a just-rehydrated hot job row (kept in `extra_json`). */
  private clearArchiveMarkers(job: LedgerJob): LedgerJob {
    if (job.sessionArchivedAt === undefined && job.archiveReason === undefined) return job;
    const jobSpec = gatewayTable('ledger_jobs');
    const cleaned = { ...job } as Record<string, unknown>;
    delete cleaned.sessionArchivedAt;
    delete cleaned.archiveReason;
    const ordRow = this.db.get("SELECT ord FROM ledger_jobs WHERE job_id = ? AND partition = 'hot'", job.jobId);
    this.stmt(insertSql(jobSpec)).run(...buildRowValues(jobSpec, cleaned, { ord: Number(ordRow?.ord ?? 0), archivedAt: null }));
    return cleaned as unknown as LedgerJob;
  }

  /** Move matching cold `a2a_jobs` wrapper rows back to hot, de-duplicated by natural key. */
  private restoreWrapperJobRows(ledgerJobIds: Set<string>): unknown[] {
    if (!ledgerJobIds.size) return [];
    const spec = gatewayTable('a2a_jobs');
    const restored: unknown[] = [];
    let hotOrd = this.maxOrd('a2a_jobs', 'hot') + 1;
    const cold = this.db.all("SELECT * FROM a2a_jobs WHERE archived_at IS NOT NULL")
      .map(row => rowToRecord(spec, row))
      .filter(record => record.ledgerJobId !== undefined && ledgerJobIds.has(String(record.ledgerJobId)));
    for (const record of cold) {
      const originSessionId = String(record.originSessionId), remote = String(record.remote), taskId = String(record.taskId);
      const hotExists = this.db.get(
        "SELECT 1 AS hit FROM a2a_jobs WHERE origin_session_id = ? AND remote = ? AND task_id = ? AND archived_at IS NULL LIMIT 1",
        originSessionId, remote, taskId,
      );
      this.db.run("DELETE FROM a2a_jobs WHERE origin_session_id = ? AND remote = ? AND task_id = ? AND archived_at IS NOT NULL", originSessionId, remote, taskId);
      if (hotExists) continue;
      this.stmt(insertSql(spec)).run(...buildRowValues(spec, record, { ord: hotOrd++, archivedAt: null }));
      restored.push(record);
    }
    return restored;
  }

  private maxOrd(table: string, partition: 'hot' | 'cold'): number {
    const clause = partition === 'hot' ? 'archived_at IS NULL' : 'archived_at IS NOT NULL';
    const row = this.db.get(`SELECT COALESCE(MAX(ord), -1) AS m FROM ${table} WHERE ${clause}`);
    return Number(row?.m ?? -1);
  }

  private moveArrayHotToCold(table: string, records: Array<Record<string, unknown>>, nowIso: string): void {
    if (!records.length) return;
    const spec = gatewayTable(table);
    // Delete the hot copies by natural identity, then insert fresh cold copies with new `ord`s.
    for (const record of records) this.deleteHotArrayRecord(table, spec, record);
    let ord = this.maxColdOrd(table) + 1;
    const statement = this.stmt(insertSql(spec));
    for (const record of records) statement.run(...buildRowValues(spec, record, { ord: ord++, archivedAt: nowIso }));
  }

  private deleteHotArrayRecord(table: string, spec: ReturnType<typeof gatewayTable>, record: Record<string, unknown>): void {
    // Natural identity columns available for a hot/cold array table, all present as real columns.
    const keys: Array<[string, string]> = [];
    if (table === 'a2a_jobs') keys.push(['origin_session_id', String(record.originSessionId)], ['remote', String(record.remote)], ['task_id', String(record.taskId)]);
    else if (table === 'a2a_notices') keys.push(['notice_id', String(noticeIdOf(record) ?? '')]);
    else if (table === 'execution_notices') keys.push(['notice_id', String(record.noticeId)]);
    else if (table === 'process_requests') keys.push(['request_id', String(record.requestId)]);
    if (!keys.length) return;
    const where = keys.map(([column]) => `${column} = ?`).join(' AND ');
    this.db.run(`DELETE FROM ${table} WHERE ${where} AND archived_at IS NULL`, ...keys.map(([, value]) => value));
  }

  private moveMapHotToCold(table: string, records: Record<string, unknown>, nowIso: string): void {
    const keys = Object.keys(records);
    if (!keys.length) return;
    const spec = gatewayTable(table);
    const statement = this.stmt(insertSql(spec));
    for (const key of keys) {
      this.db.run(`DELETE FROM ${table} WHERE ${this.mapKeyColumn(spec)} = ? AND archived_at IS NULL`, this.mapKeyValue(spec, key));
      statement.run(...buildRowValues(spec, records[key] as Record<string, unknown>, { externalKey: key, ord: 0, archivedAt: nowIso }));
    }
  }

  private moveLedgerHotToCold(jobIds: string[], nowIso: string): void {
    if (!jobIds.length) return;
    const jobSpec = gatewayTable('ledger_jobs');
    const eventSpec = gatewayTable('ledger_events');
    let eventOrd = this.maxColdOrd('ledger_events') + 1;
    const eventStatement = this.stmt(insertSql(eventSpec));
    for (const jobId of jobIds) {
      this.db.run("UPDATE ledger_jobs SET partition = 'cold', archived_at = ? WHERE job_id = ? AND partition = 'hot'", nowIso, jobId);
      this.db.run("UPDATE ledger_attempts SET partition = 'cold', archived_at = ? WHERE job_id = ? AND partition = 'hot'", nowIso, jobId);
      const events = this.db.all("SELECT * FROM ledger_events WHERE job_id = ? AND partition = 'hot' ORDER BY sequence", jobId);
      this.db.run("DELETE FROM ledger_events WHERE job_id = ? AND partition = 'hot'", jobId);
      for (const row of events) {
        const record = rowToRecord(eventSpec, row);
        eventStatement.run(...buildRowValues(eventSpec, record, { ord: eventOrd++, archivedAt: nowIso }));
      }
    }
    void jobSpec;
  }

  private maxColdOrd(table: string): number {
    const row = this.db.get(`SELECT COALESCE(MAX(ord), -1) AS m FROM ${table} WHERE archived_at IS NOT NULL`);
    return Number(row?.m ?? -1);
  }

  private mapKeyColumn(spec: ReturnType<typeof gatewayTable>): string {
    return spec.mapKeyColumn ?? spec.pk[0]!;
  }

  private mapKeyValue(spec: ReturnType<typeof gatewayTable>, key: string): SqlValue {
    const column = spec.columns.find(candidate => candidate.name === spec.mapKeyColumn);
    // External map-key columns are stored JSON-encoded; field-backed ones are stored raw.
    return column?.external ? encodeKey(key) : key;
  }

  /**
   * PR-T1: persist one topology edge. Deliberately NOT wrapped in `runStorage()`: telemetry is a
   * best-effort side sink, so a failure here must neither tag a storage error nor set `storageFailed`
   * (that would flip the whole gateway to `/health` 503 over a lost diagnostic edge). Every failure is
   * logged once, sanitized, and swallowed.
   */
  appendTelemetryEdge(edge: TopologyEdge): void {
    if (this.closed) return;
    try {
      const clean = sanitizeTopologyEdge(edge as unknown as Record<string, unknown>);
      this.db.run(`INSERT OR IGNORE INTO telemetry_edges (edge_id, trace_id, kind, confidence, from_session_id,
        from_job_id, from_attempt_id, to_session_id, to_job_id, to_attempt_id, notice_id, message_id, handoff_id,
        latency_ms, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      clean.edgeId, clean.traceId, clean.kind, clean.confidence, clean.fromSessionId ?? null,
      clean.fromJobId ?? null, clean.fromAttemptId ?? null, clean.toSessionId ?? null, clean.toJobId ?? null,
      clean.toAttemptId ?? null, clean.noticeId ?? null, clean.messageId ?? null, clean.handoffId ?? null,
      clean.latencyMs ?? null, clean.recordedAt);
    } catch (error) {
      console.warn(`[a2a-gateway] telemetry edge not persisted: ${(error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, ' ').slice(0, 200)}`);
    }
  }

  /** PR-T1: read topology edges, oldest first. A read failure yields `[]` rather than throwing. */
  queryTelemetryEdges(filter: TelemetryEdgeFilter = {}): TopologyEdge[] {
    if (this.closed) return [];
    try {
      const where: string[] = [];
      const values: SqlValue[] = [];
      if (filter.traceId !== undefined) { where.push('trace_id = ?'); values.push(filter.traceId); }
      if (filter.jobId !== undefined) { where.push('(from_job_id = ? OR to_job_id = ?)'); values.push(filter.jobId, filter.jobId); }
      const limit = filter.limit !== undefined && Number.isFinite(filter.limit) ? Math.max(0, Math.floor(filter.limit)) : undefined;
      const rows = this.db.all(`SELECT * FROM telemetry_edges${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY recorded_at ASC, rowid ASC${limit === undefined ? '' : ' LIMIT ?'}`,
        ...values, ...(limit === undefined ? [] : [limit]));
      return rows.map(row => sanitizeTopologyEdge({
        edgeId: String(row.edge_id), traceId: String(row.trace_id), kind: row.kind as TopologyEdge['kind'],
        confidence: row.confidence as TopologyEdge['confidence'],
        ...(asString(row.from_session_id) ? { fromSessionId: asString(row.from_session_id) } : {}),
        ...(asString(row.from_job_id) ? { fromJobId: asString(row.from_job_id) } : {}),
        ...(asString(row.from_attempt_id) ? { fromAttemptId: asString(row.from_attempt_id) } : {}),
        ...(asString(row.to_session_id) ? { toSessionId: asString(row.to_session_id) } : {}),
        ...(asString(row.to_job_id) ? { toJobId: asString(row.to_job_id) } : {}),
        ...(asString(row.to_attempt_id) ? { toAttemptId: asString(row.to_attempt_id) } : {}),
        ...(asString(row.notice_id) ? { noticeId: asString(row.notice_id) } : {}),
        ...(asString(row.message_id) ? { messageId: asString(row.message_id) } : {}),
        ...(asString(row.handoff_id) ? { handoffId: asString(row.handoff_id) } : {}),
        ...(row.latency_ms === null || row.latency_ms === undefined ? {} : { latencyMs: Number(row.latency_ms) }),
        recordedAt: String(row.recorded_at),
      } as unknown as Record<string, unknown>));
    } catch (error) {
      console.warn(`[a2a-gateway] telemetry edges not readable: ${(error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, ' ').slice(0, 200)}`);
      return [];
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close({ throwOnCheckpointFailure: true }); } catch (error) { this.storageFailed = true; throw error; }
  }

  /** The raw idempotency-key encodings, used by tests to assert the stored key set. */
  static schemaVersion(): number { return SQLITE_SCHEMA_VERSION; }
}

// Silence an unused import warning while keeping `canonicalInsertColumns` available for future deltas.
void canonicalInsertColumns;
