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
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { StatementSync } from 'node:sqlite';
import { openGatewaySqlite, GATEWAY_SQLITE_FILENAME, type GatewaySqliteDatabase } from './sqlite-db.js';
import { migrateJsonStateToSqlite } from './sqlite-migration.js';
import {
  SQLITE_SCHEMA_VERSION, applyGatewaySqliteSchema, buildRowValues, canonicalInsertColumns, gatewayTable, getMeta, insertSql,
  rowMapKey, rowToRecord, setMeta, type SqlValue,
} from './sqlite-schema.js';
import type {
  BusinessAcceptance, LedgerAttempt, LedgerEvent, LedgerJob, LedgerState, RequestRecord,
} from '../execution/ledger.js';
import type { Handoff, HandoffConvention } from '../execution/handoff.js';
import type { ArtifactSpace } from '../execution/spaces.js';
import type { CaseRecord } from '../execution/cases.js';
import type { CaseFact, CaseReceipt } from '../execution/externals.js';
import type { Ticket } from '../execution/ticket.js';
import type {
  ColdArchiveBatch, GatewayStorage, GatewayWrapperState, LedgerBackend, LedgerDelta,
} from './gateway-storage.js';

const PILOT_SQLITE_FILENAME = 'session-delivery.sqlite';
const STATE_FILES = ['gateway.json', 'gateway-archive.json', 'gateway-archived-requests.json', 'session-delivery.json'] as const;

/** Hot/cold wrapper tables persisted by {@link SqliteGatewayStorage.persistGatewayState}. */
const WRAPPER_ARRAY_HOTCOLD = ['a2a_jobs', 'a2a_notices', 'execution_notices', 'process_requests'] as const;
const WRAPPER_MAP_HOTCOLD = ['execution_cancellations', 'ppt_delivery_runs', 'report_review_runs'] as const;
const WRAPPER_SINGLE_ARRAY = ['subscriptions'] as const;
const WRAPPER_SINGLE_MAP = ['artifact_space_refusals'] as const;

interface StorageHooks {
  transaction<T>(fn: () => T): T;
  markLiveWrites(): void;
}

const encodeKey = (key: string): string => JSON.stringify(String(key));
const asString = (value: unknown): string | undefined => (value === undefined || value === null ? undefined : String(value));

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

    // 5) Meta: source id, monotonically hot next sequence, and the runtime-write marker export relies on.
    setMeta(db, 'ledger_source_id', delta.sourceId);
    setMeta(db, 'ledger_version', '1');
    setMeta(db, 'ledger_next_sequence', String(delta.nextSequence));
    this.hooks.markLiveWrites();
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
    const spec = gatewayTable('ledger_requests');
    const row = this.db.get('SELECT * FROM ledger_requests WHERE request_key = ?', encodeKey(requestKey));
    if (!row) return undefined;
    const record = rowToRecord(spec, row) as Record<string, unknown>;
    return { digest: String(record.digest ?? ''), jobId: String(record.jobId ?? ''), attemptId: String(record.attemptId ?? '') };
  }

  findJob(jobId: string): LedgerJob | undefined {
    const spec = gatewayTable('ledger_jobs');
    const row = this.db.get("SELECT * FROM ledger_jobs WHERE job_id = ? ORDER BY CASE WHEN partition = 'hot' THEN 0 ELSE 1 END LIMIT 1", jobId);
    return row ? rowToRecord(spec, row) as unknown as LedgerJob : undefined;
  }

  findAttempt(attemptId: string): LedgerAttempt | undefined {
    const spec = gatewayTable('ledger_attempts');
    const row = this.db.get("SELECT * FROM ledger_attempts WHERE attempt_id = ? ORDER BY CASE WHEN partition = 'hot' THEN 0 ELSE 1 END LIMIT 1", attemptId);
    return row ? rowToRecord(spec, row) as unknown as LedgerAttempt : undefined;
  }

  findAttemptsByJob(jobId: string): LedgerAttempt[] {
    const spec = gatewayTable('ledger_attempts');
    return this.db.all('SELECT * FROM ledger_attempts WHERE job_id = ? ORDER BY ord', jobId)
      .map(row => rowToRecord(spec, row) as unknown as LedgerAttempt);
  }

  findEventsByJob(jobId: string): LedgerEvent[] {
    const spec = gatewayTable('ledger_events');
    return this.db.all('SELECT * FROM ledger_events WHERE job_id = ? ORDER BY sequence', jobId)
      .map(row => rowToRecord(spec, row) as unknown as LedgerEvent);
  }

  findAttemptByBackend(originSessionId: string, ref: { remote?: string; taskId?: string; flowRunId?: string }): { job: LedgerJob; attempt: LedgerAttempt } | undefined {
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
  }

  rehydrateJob(jobId: string): { job: LedgerJob; attempts: LedgerAttempt[]; events: LedgerEvent[] } | undefined {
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
    const statement = this.stmt(insertSql(spec));
    let ord = this.maxHotEventOrd() + 1;
    for (const event of events) statement.run(...buildRowValues(spec, event as unknown as Record<string, unknown>, { ord: ord++, archivedAt: null }));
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
  /** Last persisted hot-record fingerprint per wrapper table, so an unchanged table is not DELETE+reinserted. */
  private readonly wrapperFingerprints = new Map<string, string>();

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
      // The unified database always owns the SessionDelivery queues; mark them present so a JSON export
      // round-trip restores session-delivery.json (PR #76's import marker / migration_receipt stays authoritative).
      if (getMeta(this.db, 'session_present') !== '1') setMeta(this.db, 'session_present', '1');
      if (getMeta(this.db, 'session_present_keys') === undefined) setMeta(this.db, 'session_present_keys', JSON.stringify(['version', 'bindings', 'deliveries', 'targetDeliveries']));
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

  private markLiveWrites(): void { if (getMeta(this.db, 'live_sqlite_writes') !== '1') setMeta(this.db, 'live_sqlite_writes', '1'); }

  transaction<T>(fn: () => T): T {
    if (this.closed) throw new Error('Gateway storage is closed');
    const outer = this.txDepth === 0;
    this.txDepth += 1;
    try {
      return this.db.transaction(fn);
    } catch (error) {
      if (outer) this.storageFailed = true;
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
    return this.db.all(`SELECT * FROM ${table} WHERE archived_at IS NULL ORDER BY ord`).map(row => rowToRecord(spec, row));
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
    };
  }

  private loadLedgerState(): LedgerState | undefined {
    const sourceId = getMeta(this.db, 'ledger_source_id');
    const jobs = this.readHotMap('ledger_jobs') as Record<string, LedgerJob>;
    const attempts = this.readHotMap('ledger_attempts') as Record<string, LedgerAttempt>;
    const hotJobIds = new Set(Object.keys(jobs));
    // Only idempotency keys of currently-hot jobs are loaded into memory; cold keys are answered by
    // `findRequest`/the archived-request path, so the cold partition is never materialized.
    const requests = this.readAllMap('ledger_requests') as Record<string, RequestRecord>;
    const hotRequests: Record<string, RequestRecord> = {};
    for (const [key, record] of Object.entries(requests)) if (hotJobIds.has(record.jobId)) hotRequests[key] = record;
    const events = this.readHotArray('ledger_events') as LedgerEvent[];
    const acceptances = this.readMapOfArrays('ledger_acceptances', hotJobIds) as Record<string, BusinessAcceptance[]>;
    const tickets = this.filterByHotJob(this.readAllMap('ledger_tickets'), hotJobIds);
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
      handoffs: this.readAllArray('ledger_handoffs') as Handoff[],
      conventions: this.readAllArray('ledger_conventions') as HandoffConvention[],
      artifactSpaces: this.readAllArray('ledger_artifact_spaces') as ArtifactSpace[],
      cases: this.readAllMap('ledger_cases') as Record<string, CaseRecord>,
      receipts: this.readAllArray('ledger_receipts') as CaseReceipt[],
      facts: this.readAllArray('ledger_facts') as CaseFact[],
    };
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
    // Compute a lightweight per-table fingerprint and only DELETE+reinsert the tables whose hot records
    // actually changed. A flush that only updated `a2a_jobs` (or the ledger, which is persisted separately)
    // no longer wipes and rewrites the other eight unchanged wrapper tables.
    const pending: Array<{ table: string; fingerprint: string; apply: () => void }> = [];
    const consider = (table: string, records: unknown, apply: () => void): void => {
      const fingerprint = JSON.stringify(records);
      if (this.wrapperFingerprints.get(table) === fingerprint) return;
      pending.push({ table, fingerprint, apply });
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
    consider('a2a_jobs', jobs, () => this.replaceHotArray('a2a_jobs', jobs));
    consider('a2a_notices', notices, () => this.replaceHotArray('a2a_notices', notices));
    consider('execution_notices', executionNotices, () => this.replaceHotArray('execution_notices', executionNotices));
    consider('process_requests', processRequests, () => this.replaceHotArray('process_requests', processRequests));
    consider('execution_cancellations', cancellations, () => this.replaceHotMap('execution_cancellations', cancellations));
    consider('ppt_delivery_runs', pptRuns, () => this.replaceHotMap('ppt_delivery_runs', pptRuns));
    consider('report_review_runs', reportRuns, () => this.replaceHotMap('report_review_runs', reportRuns));
    consider('subscriptions', subscriptions, () => this.replaceAllArray('subscriptions', subscriptions));
    consider('artifact_space_refusals', refusals, () => this.replaceAllMap('artifact_space_refusals', refusals));
    this.transaction(() => {
      for (const item of pending) item.apply();
      if (state.pptDeliveries?.version !== undefined) setMeta(this.db, 'ppt_deliveries_version', String(state.pptDeliveries.version));
      setMeta(this.db, 'gateway_version', String(state.version));
      this.markLiveWrites();
    });
    // Remember fingerprints only after the write committed, so a failed transaction leaves them stale and
    // the next flush retries every table instead of skipping a table that was never actually written.
    for (const item of pending) this.wrapperFingerprints.set(item.table, item.fingerprint);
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
    const spec = gatewayTable('a2a_jobs');
    const row = this.db.get(
      "SELECT * FROM a2a_jobs WHERE origin_session_id = ? AND remote = ? AND task_id = ? AND archived_at IS NOT NULL ORDER BY ord DESC LIMIT 1",
      params.originSessionId, params.remote, params.taskId,
    );
    return row ? rowToRecord(spec, row) : undefined;
  }

  /**
   * Move a hot batch into the cold partition in one transaction. `ledger_events`, `a2a_jobs`,
   * `a2a_notices`, `execution_notices` and `process_requests` key on `(partition, ord)`, so each cold
   * insert allocates a fresh `ord` after the current cold max — repeated archives never collide.
   */
  archiveColdBatch(batch: ColdArchiveBatch): void {
    this.transaction(() => {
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
    });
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
    else if (table === 'a2a_notices') keys.push(['notice_id', String((record.notice as { noticeId?: string } | undefined)?.noticeId ?? '')]);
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
