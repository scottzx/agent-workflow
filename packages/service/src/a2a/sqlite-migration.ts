/**
 * One-time import of the existing JSON gateway state into the SQLite foundation, plus verification
 * and a lossless offline rollback export.
 *
 * Three fail-closed operations live here:
 *   - {@link migrateJsonStateToSqlite} imports `gateway.json` (v1/v2), the optional
 *     `gateway-archive.json`, `gateway-archived-requests.json` and `session-delivery.json` into a
 *     brand-new `gateway.sqlite` (built as a temp file, verified, then atomically renamed).
 *   - {@link verifySqliteState} re-checks integrity, schema version, per-table counts and the key
 *     invariants, optionally against the source JSON directory.
 *   - {@link exportSqliteToJson} reconstructs valid JSON files so the gateway can fall back to
 *     `storageBackend: 'json'` without data loss.
 *
 * The origin JSON files are never deleted or modified. If the target database already exists it is
 * left untouched (idempotent refusal).
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { GATEWAY_SQLITE_FILENAME, openGatewaySqlite, type GatewaySqliteDatabase } from './sqlite-db.js';
import { parseSessionDeliveryState } from './session-delivery.js';
import {
  GATEWAY_TABLES, SQLITE_SCHEMA_VERSION, applyGatewaySqliteSchema, asyncTodoBoardOf, asyncTodoBoardRow, buildRowValues,
  gatewayTable, getMeta, insertSql, rowMapKey, rowToRecord, setMeta, shellIndexFromRows, shellIndexToRows,
  type SqlValue, type TableSpec,
} from './sqlite-schema.js';
import type { AsyncTodoBoard } from '../execution/async-todo.js';

// ---------------------------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------------------------

export interface MigrateOptions {
  dbPath?: string;
  dryRun?: boolean;
  /** When true, drop the body of already-`accepted` deliveries and keep only a `text_sha256` digest. */
  stripAcceptedDeliveryText?: boolean;
}

export interface FileMeta { size: number; sha256: string }

export interface InvariantDigests {
  ledgerSourceId: string | null;
  nextSequence: number | null;
  ledgerRequestsDigest: string;
  hotLedgerJobsDigest: string;
  coldLedgerJobsDigest: string;
  hotLedgerAttemptsDigest: string;
  coldLedgerAttemptsDigest: string;
  sessionBindingsDigest: string;
  unfinishedDeliveriesDigest: string;
}

export interface MigrationReceipt {
  schemaVersion: number;
  createdAt: string;
  dryRun: boolean;
  sourceFiles: Record<string, FileMeta>;
  tableCounts: Record<string, number>;
  /**
   * `foreignKey` is `'no-declared-fks'` because the gateway schema declares no FOREIGN KEY
   * constraints — `PRAGMA foreign_key_check` is therefore vacuous and must not be read as a positive
   * "FKs verified" signal. `'ok'` would only be truthful if real FK constraints existed.
   */
  checks: { integrity: 'ok'; foreignKey: 'ok' | 'no-declared-fks'; invariants: InvariantDigests };
}

export interface MigrateReport {
  ok: true;
  skipped: boolean;
  reason?: string;
  message?: string;
  dbPath: string;
  stateDirectory: string;
  dryRun: boolean;
  durationMs: number;
  files: Record<string, FileMeta>;
  tableCounts: Record<string, number>;
  invariants: InvariantDigests;
  receipt: MigrationReceipt;
}

export interface VerifyReport {
  ok: true;
  dbPath: string;
  stateDirectory?: string;
  tableCounts: Record<string, number>;
  invariants: InvariantDigests;
  receipt: MigrationReceipt;
  comparedWithSource: boolean;
}

export interface ExportReport {
  ok: true;
  dbPath: string;
  outDirectory: string;
  files: string[];
  durationMs: number;
  warnings?: string[];
}

export interface ExportOptions {
  /**
   * Allow overwriting existing gateway JSON state files in `outDirectory`. Defaults to false so a
   * mistyped `--out-dir` can never clobber a live gateway state directory or the database's own
   * directory. Even when true, exporting into `dirname(dbPath)` still emits a strong warning.
   */
  allowOverwrite?: boolean;
}

// ---------------------------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------------------------

const sha256 = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');
const digestJson = (value: unknown): string => sha256(JSON.stringify(value));
const nowIso = (): string => new Date().toISOString();

function fileMeta(filePath: string): FileMeta {
  const bytes = readFileSync(filePath);
  return { size: bytes.byteLength, sha256: sha256(bytes) };
}

function readJson(filePath: string): unknown {
  return JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * `true` for the errors a platform raises when it cannot open/fsync a *directory* handle. On Windows
 * `open(dir, 'r')` raises EPERM/EISDIR and directory `fsync` can raise EBADF/EINVAL; skipping is safe
 * because the directory fsync is only a best-effort durability barrier after a `renameSync`, and
 * aborting there would report a failure for a rename that already succeeded.
 */
function isUnsupportedDirectoryFsyncError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPERM' || code === 'EACCES' || code === 'EBADF' || code === 'EISDIR' || code === 'EINVAL' || code === 'ENOSYS';
}

function fsyncDirectory(directory: string): void {
  let fd: number;
  try {
    fd = openSync(directory, 'r');
  } catch (error) {
    if (isUnsupportedDirectoryFsyncError(error)) return;
    throw error;
  }
  try {
    fsyncSync(fd);
  } catch (error) {
    if (!isUnsupportedDirectoryFsyncError(error)) throw error;
  } finally {
    closeSync(fd);
  }
}

function atomicWriteJson(filePath: string, value: unknown): void {
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temporary, filePath);
  fsyncDirectory(path.dirname(filePath));
}

// ---------------------------------------------------------------------------------------------
// Source reading + validation
// ---------------------------------------------------------------------------------------------

interface SourceData {
  stateDirectory: string;
  gateway: Record<string, any>;
  archive?: Record<string, any>;
  archivedRequests?: Record<string, any>;
  session?: Record<string, any>;
  files: Record<'gateway' | 'archive' | 'archivedRequests' | 'session', FileMeta | undefined>;
}

const GATEWAY_KNOWN_KEYS = new Set([
  'version', 'jobs', 'notices', 'ledger', 'executionNotices', 'executionCancellations',
  'pptDeliveries', 'reportReviews', 'processRequests', 'subscriptions', 'artifactSpaceRefusals',
  'sessionAliases', 'sessionRotations', 'logicalSessions', 'sessionShellIndex',
]);

/**
 * Validate a `session-delivery.json` payload against the ONE authoritative contract owned by
 * `session-delivery.ts`. We import {@link parseSessionDeliveryState} directly instead of maintaining
 * a private schema mirror, so the migration can never accept a file the live loader rejects — closing
 * PR #74 CR R2 C4/S-4 (a duplicated `.strict()` contract that had already drifted: the mirror did not
 * enforce the `Session delivery binding mismatch` invariant). The `targetDeliveries` key is preserved
 * in the returned object only when the source file carried it, so a legitimate legacy file still
 * exports without an unexpected empty array.
 */
function validateSessionDelivery(raw: unknown, filePath: string): Record<string, any> {
  try {
    const parsed = parseSessionDeliveryState(raw);
    const result: Record<string, any> = { version: 1, bindings: parsed.bindings, deliveries: parsed.deliveries };
    if (isObject(raw) && 'targetDeliveries' in raw) result.targetDeliveries = parsed.targetDeliveries;
    if (isObject(raw) && 'hostMigrations' in raw) result.hostMigrations = parsed.hostMigrations ?? [];
    return result;
  } catch (error) {
    throw new Error(`Invalid session-delivery.json (${filePath}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

function readSource(stateDirectory: string): SourceData {
  const gatewayPath = path.join(stateDirectory, 'gateway.json');
  if (!existsSync(gatewayPath)) throw new Error(`No gateway.json in ${stateDirectory}; nothing to migrate`);
  const gateway = readJson(gatewayPath);
  if (!isObject(gateway)) throw new Error('gateway.json must be a JSON object');
  if (![1, 2].includes(gateway.version as number)) throw new Error('gateway.json has an unsupported version');
  if (!Array.isArray(gateway.jobs) || !Array.isArray(gateway.notices)) throw new Error('gateway.json is missing jobs/notices');
  const files: SourceData['files'] = { gateway: fileMeta(gatewayPath), archive: undefined, archivedRequests: undefined, session: undefined };

  let archive: Record<string, any> | undefined;
  const archivePath = path.join(stateDirectory, 'gateway-archive.json');
  if (existsSync(archivePath)) {
    try {
      const parsed = readJson(archivePath);
      if (!isObject(parsed)) throw new Error('not a JSON object');
      archive = parsed;
    } catch (error) {
      // Fail-closed: a corrupt archive must never be silently ignored or replaced.
      throw new Error(`Cannot read gateway-archive.json: ${error instanceof Error ? error.message : String(error)}`);
    }
    files.archive = fileMeta(archivePath);
  }

  let archivedRequests: Record<string, any> | undefined;
  const archivedRequestsPath = path.join(stateDirectory, 'gateway-archived-requests.json');
  if (existsSync(archivedRequestsPath)) {
    try {
      const parsed = readJson(archivedRequestsPath);
      if (!isObject(parsed) || !isObject(parsed.requests)) throw new Error('missing requests object');
      archivedRequests = parsed;
    } catch (error) {
      throw new Error(`Cannot read gateway-archived-requests.json: ${error instanceof Error ? error.message : String(error)}`);
    }
    files.archivedRequests = fileMeta(archivedRequestsPath);
  }

  let session: Record<string, any> | undefined;
  const sessionPath = path.join(stateDirectory, 'session-delivery.json');
  if (existsSync(sessionPath)) {
    let parsed: unknown;
    try { parsed = readJson(sessionPath); } catch (error) {
      throw new Error(`Cannot read session-delivery.json: ${error instanceof Error ? error.message : String(error)}`);
    }
    session = validateSessionDelivery(parsed, sessionPath);
    files.session = fileMeta(sessionPath);
  }

  return { stateDirectory, gateway, archive, archivedRequests, session, files };
}

// ---------------------------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------------------------

function insertArray(db: GatewaySqliteDatabase, table: string, records: readonly unknown[] | undefined, archivedAt: string | null): void {
  if (!records?.length) return;
  const spec = gatewayTable(table);
  const statement = db.prepare(insertSql(spec));
  records.forEach((record, index) => statement.run(...buildRowValues(spec, record as Record<string, unknown>, { ord: index, archivedAt })));
}

function insertMap(db: GatewaySqliteDatabase, table: string, records: Record<string, unknown> | undefined, archivedAt: string | null): void {
  if (!records) return;
  const spec = gatewayTable(table);
  const statement = db.prepare(insertSql(spec));
  Object.entries(records).forEach(([key, record], index) =>
    statement.run(...buildRowValues(spec, record as Record<string, unknown>, { externalKey: key, ord: index, archivedAt })));
}

function insertAcceptances(db: GatewaySqliteDatabase, acceptances: Record<string, unknown[]> | undefined, archivedAt: string | null): void {
  if (!acceptances) return;
  const spec = gatewayTable('ledger_acceptances');
  const statement = db.prepare(insertSql(spec));
  for (const [jobId, list] of Object.entries(acceptances)) {
    list.forEach((record, index) => statement.run(...buildRowValues(spec, record as Record<string, unknown>, { externalKey: jobId, ord: index, archivedAt })));
  }
}

function importLedger(db: GatewaySqliteDatabase, ledger: Record<string, any>, archivedAt: string | null, collections: boolean): void {
  insertMap(db, 'ledger_jobs', ledger.jobs, archivedAt);
  insertMap(db, 'ledger_attempts', ledger.attempts, archivedAt);
  insertMap(db, 'ledger_requests', ledger.requests, archivedAt);
  insertArray(db, 'ledger_events', ledger.events, archivedAt);
  if (!collections) return;
  insertAcceptances(db, ledger.acceptances, archivedAt);
  if (ledger.tickets) insertMap(db, 'ledger_tickets', ledger.tickets, archivedAt);
  if (ledger.ticketSubmitRequests) insertMap(db, 'ledger_ticket_submit_requests', ledger.ticketSubmitRequests, archivedAt);
  if (ledger.handoffs) insertArray(db, 'ledger_handoffs', ledger.handoffs, archivedAt);
  if (ledger.conventions) insertArray(db, 'ledger_conventions', ledger.conventions, archivedAt);
  if (ledger.artifactSpaces) insertArray(db, 'ledger_artifact_spaces', ledger.artifactSpaces, archivedAt);
  if (ledger.cases) insertMap(db, 'ledger_cases', ledger.cases, archivedAt);
  if (ledger.receipts) insertArray(db, 'ledger_receipts', ledger.receipts, archivedAt);
  if (ledger.facts) insertArray(db, 'ledger_facts', ledger.facts, archivedAt);
  if (ledger.asyncTodos) insertAsyncTodoBoards(db, ledger.asyncTodos as Record<string, AsyncTodoBoard>);
}

/** Async Todo boards travel as one row per origin with the board in `board_json` (PR-A). */
function insertAsyncTodoBoards(db: GatewaySqliteDatabase, boards: Record<string, AsyncTodoBoard>): void {
  const spec = gatewayTable('ledger_async_todos');
  const statement = db.prepare(insertSql(spec));
  Object.entries(boards).forEach(([originSessionId, board], index) => statement.run(
    ...buildRowValues(spec, asyncTodoBoardRow(originSessionId, board) as unknown as Record<string, unknown>, { externalKey: originSessionId, ord: index }),
  ));
}

function importArchive(db: GatewaySqliteDatabase, archive: Record<string, any>): void {
  const archivedAt = typeof archive.archivedAt === 'string' ? archive.archivedAt : nowIso();
  insertArray(db, 'a2a_jobs', archive.jobs, archivedAt);
  insertArray(db, 'a2a_notices', archive.notices, archivedAt);
  insertMap(db, 'execution_cancellations', archive.cancellations, archivedAt);
  insertMap(db, 'ppt_delivery_runs', archive.pptRuns, archivedAt);
  insertMap(db, 'report_review_runs', archive.reportRuns, archivedAt);
  insertArray(db, 'process_requests', archive.processRequests, archivedAt);
  insertArray(db, 'execution_notices', archive.executionNotices, archivedAt);
  insertMap(db, 'ledger_jobs', archive.ledgerJobs, archivedAt);
  insertMap(db, 'ledger_attempts', archive.ledgerAttempts, archivedAt);
  insertArray(db, 'ledger_events', archive.ledgerEvents, archivedAt);
  // Cold idempotency keys: same table, no archived_at — decoupled from job hot/cold.
  insertMap(db, 'ledger_requests', archive.ledgerRequests, archivedAt);
}

function importGateway(db: GatewaySqliteDatabase, gateway: Record<string, any>): void {
  insertArray(db, 'a2a_jobs', gateway.jobs, null);
  insertArray(db, 'a2a_notices', gateway.notices, null);
  if (gateway.executionNotices) insertArray(db, 'execution_notices', gateway.executionNotices, null);
  if (gateway.executionCancellations) insertMap(db, 'execution_cancellations', gateway.executionCancellations, null);
  if (gateway.pptDeliveries?.runs) insertMap(db, 'ppt_delivery_runs', gateway.pptDeliveries.runs, null);
  if (gateway.reportReviews) insertMap(db, 'report_review_runs', gateway.reportReviews, null);
  if (gateway.processRequests) insertArray(db, 'process_requests', gateway.processRequests, null);
  if (gateway.subscriptions) insertArray(db, 'subscriptions', gateway.subscriptions, null);
  if (gateway.artifactSpaceRefusals) insertMap(db, 'artifact_space_refusals', gateway.artifactSpaceRefusals, null);
  if (gateway.worktreeIsolations) insertMap(db, 'worktree_isolations', gateway.worktreeIsolations, null);
  if (gateway.workspaceActivity) insertMap(db, 'workspace_activity', { state: gateway.workspaceActivity }, null);
  if (gateway.taskHealth) insertMap(db, 'task_health', { state: gateway.taskHealth }, null);
  if (gateway.sessionAliases) insertMap(db, 'session_aliases', gateway.sessionAliases, null);
  if (gateway.sessionRotations) insertMap(db, 'session_rotations', gateway.sessionRotations, null);
  if (gateway.logicalSessions) insertMap(db, 'logical_sessions', gateway.logicalSessions, null);
  if (gateway.sessionShellIndex) insertMap(db, 'session_shell_index', shellIndexToRows(gateway.sessionShellIndex), null);
  if (gateway.ledger) importLedger(db, gateway.ledger, null, true);
}

function importSession(db: GatewaySqliteDatabase, session: Record<string, any>, stripAcceptedText: boolean): void {
  insertArray(db, 'session_bindings', session.bindings, null);
  const deliveries = stripAcceptedText
    ? session.deliveries.map((delivery: Record<string, any>) => {
      if (delivery.status === 'accepted' && delivery.text && !delivery.textSha256) {
        return { ...delivery, textSha256: sha256(delivery.text), text: '' };
      }
      return delivery;
    })
    : session.deliveries;
  insertArray(db, 'session_deliveries', deliveries, null);
  if (session.targetDeliveries) insertArray(db, 'session_target_deliveries', session.targetDeliveries, null);
  if (session.hostMigrations) insertArray(db, 'session_host_migrations', session.hostMigrations, null);
}

function writeSourceMeta(db: GatewaySqliteDatabase, source: SourceData): void {
  const { gateway, archive, archivedRequests, session } = source;
  setMeta(db, 'gateway_version', String(gateway.version));
  setMeta(db, 'gateway_present_keys', JSON.stringify(Object.keys(gateway)));
  const gatewayExtra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(gateway)) if (!GATEWAY_KNOWN_KEYS.has(key)) gatewayExtra[key] = value;
  setMeta(db, 'gateway_extra', JSON.stringify(gatewayExtra));
  if (isObject(gateway.pptDeliveries)) {
    if (typeof gateway.pptDeliveries.version === 'number') setMeta(db, 'ppt_deliveries_version', String(gateway.pptDeliveries.version));
    // Preserve unknown keys on the `pptDeliveries` sub-object (everything except `version`/`runs`)
    // so export does not silently drop forward-compatible fields added by later PRs.
    const pptExtra: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(gateway.pptDeliveries)) if (key !== 'version' && key !== 'runs') pptExtra[key] = value;
    setMeta(db, 'ppt_deliveries_extra', JSON.stringify(pptExtra));
  }

  if (gateway.ledger) {
    const ledger = gateway.ledger as Record<string, any>;
    setMeta(db, 'ledger_source_id', String(ledger.sourceId ?? ''));
    setMeta(db, 'ledger_version', String(ledger.version ?? 1));
    setMeta(db, 'ledger_next_sequence', String(ledger.nextSequence ?? 1));
    setMeta(db, 'ledger_present_keys', JSON.stringify(Object.keys(ledger)));
    // Record the exact idempotency-key set of each source bucket so export can restore each JSON
    // file's key set verbatim instead of merging them into one cold bucket (see S8).
    setMeta(db, 'ledger_request_keys_hot', JSON.stringify(Object.keys(ledger.requests ?? {})));
  } else {
    setMeta(db, 'ledger_request_keys_hot', '[]');
  }

  if (archive) {
    setMeta(db, 'archive_present', '1');
    setMeta(db, 'archive_archived_at', typeof archive.archivedAt === 'string' ? archive.archivedAt : nowIso());
    setMeta(db, 'archive_present_keys', JSON.stringify(Object.keys(archive)));
    const archiveExtra: Record<string, unknown> = {};
    const known = new Set(['version', 'jobs', 'notices', 'cancellations', 'pptRuns', 'reportRuns', 'archivedAt',
      'ledgerJobs', 'ledgerAttempts', 'ledgerEvents', 'ledgerRequests', 'processRequests', 'executionNotices']);
    for (const [key, value] of Object.entries(archive)) if (!known.has(key)) archiveExtra[key] = value;
    setMeta(db, 'archive_extra', JSON.stringify(archiveExtra));
    setMeta(db, 'ledger_request_keys_archive', JSON.stringify(Object.keys(archive.ledgerRequests ?? {})));
  } else {
    setMeta(db, 'ledger_request_keys_archive', '[]');
  }

  if (archivedRequests) {
    setMeta(db, 'archived_requests_present', '1');
    if (typeof archivedRequests.archivedAt === 'string') setMeta(db, 'archived_requests_archived_at', archivedRequests.archivedAt);
    setMeta(db, 'ledger_request_keys_archived', JSON.stringify(Object.keys(archivedRequests.requests ?? {})));
  } else {
    setMeta(db, 'ledger_request_keys_archived', '[]');
  }

  if (session) {
    setMeta(db, 'session_present', '1');
    setMeta(db, 'session_present_keys', JSON.stringify(Object.keys(session)));
    if (!('targetDeliveries' in session)) setMeta(db, 'session_has_target_deliveries', '0');
  }
}

// ---------------------------------------------------------------------------------------------
// Expected counts + invariants
// ---------------------------------------------------------------------------------------------

function expectedTableCounts(source: SourceData): Record<string, number> {
  const ledger = source.gateway.ledger as Record<string, any> | undefined;
  const archive = source.archive;
  const keys = (value: unknown): number => (value && typeof value === 'object' ? Object.keys(value as Record<string, unknown>).length : 0);
  const len = (value: unknown): number => (Array.isArray(value) ? value.length : 0);
  const distinctKeys = (...values: unknown[]): number => {
    const set = new Set<string>();
    for (const value of values) for (const key of Object.keys((value as Record<string, unknown>) ?? {})) set.add(key);
    return set.size;
  };
  const acceptanceCount = (acceptances: Record<string, unknown[]> | undefined): number => {
    let total = 0;
    for (const list of Object.values(acceptances ?? {})) total += Array.isArray(list) ? list.length : 0;
    return total;
  };

  /**
   * Hot/cold tables hold one physical row per partition entry: the same natural id can exist in both
   * the hot `gateway.json` and the cold `gateway-archive.json`, and both rows are retained (the primary
   * key includes `partition`). The expected count is therefore hot rows + cold rows — never a deduped
   * key set, which would hide a hot row silently overwriting its cold twin.
   */
  const hotColdCounts: Record<string, number> = {
    // map hot/cold
    ledger_jobs: keys(ledger?.jobs) + keys(archive?.ledgerJobs),
    ledger_attempts: keys(ledger?.attempts) + keys(archive?.ledgerAttempts),
    execution_cancellations: keys(source.gateway.executionCancellations) + keys(archive?.cancellations),
    ppt_delivery_runs: keys(source.gateway.pptDeliveries?.runs) + keys(archive?.pptRuns),
    report_review_runs: keys(source.gateway.reportReviews) + keys(archive?.reportRuns),
    // array hot/cold
    a2a_jobs: len(source.gateway.jobs) + len(archive?.jobs),
    a2a_notices: len(source.gateway.notices) + len(archive?.notices),
    execution_notices: len(source.gateway.executionNotices) + len(archive?.executionNotices),
    process_requests: len(source.gateway.processRequests) + len(archive?.processRequests),
    ledger_events: len(ledger?.events) + len(archive?.ledgerEvents),
  };

  const singleCounts: Record<string, number> = {
    ledger_requests: distinctKeys(ledger?.requests, archive?.ledgerRequests, source.archivedRequests?.requests),
    ledger_acceptances: acceptanceCount(ledger?.acceptances),
    ledger_tickets: keys(ledger?.tickets),
    ledger_ticket_submit_requests: keys(ledger?.ticketSubmitRequests),
    ledger_handoffs: len(ledger?.handoffs),
    ledger_conventions: len(ledger?.conventions),
    ledger_artifact_spaces: len(ledger?.artifactSpaces),
    ledger_cases: keys(ledger?.cases),
    ledger_receipts: len(ledger?.receipts),
    ledger_facts: len(ledger?.facts),
    ledger_async_todos: keys(ledger?.asyncTodos),
    subscriptions: len(source.gateway.subscriptions),
    artifact_space_refusals: keys(source.gateway.artifactSpaceRefusals),
    worktree_isolations: keys(source.gateway.worktreeIsolations),
    workspace_activity: source.gateway.workspaceActivity ? 1 : 0,
    task_health: source.gateway.taskHealth ? 1 : 0,
    session_aliases: keys(source.gateway.sessionAliases),
    session_rotations: keys(source.gateway.sessionRotations),
    logical_sessions: keys(source.gateway.logicalSessions),
    session_shell_index: keys(source.gateway.sessionShellIndex),
    session_bindings: len(source.session?.bindings),
    session_deliveries: len(source.session?.deliveries),
    session_target_deliveries: len(source.session?.targetDeliveries),
    session_host_migrations: len(source.session?.hostMigrations),
  };

  const counts: Record<string, number> = {};
  for (const spec of GATEWAY_TABLES) {
    counts[spec.name] = spec.hotCold ? (hotColdCounts[spec.name] ?? 0) : (singleCounts[spec.name] ?? 0);
  }
  return counts;
}

const sortRowsByFirst = (rows: any[][]): any[][] =>
  rows.sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0));

function invariantsFromSource(source: SourceData): InvariantDigests {
  const ledger = source.gateway.ledger as Record<string, any> | undefined;
  const archive = source.archive;
  const requestKeys = new Set<string>();
  for (const key of Object.keys(ledger?.requests ?? {})) requestKeys.add(key);
  for (const key of Object.keys(archive?.ledgerRequests ?? {})) requestKeys.add(key);
  for (const key of Object.keys(source.archivedRequests?.requests ?? {})) requestKeys.add(key);
  const mapJobs = (jobs: Record<string, any> | undefined) =>
    Object.values(jobs ?? {}).map((job: any) => [job.jobId, job.executionStatus ?? null]);
  const mapAttempts = (attempts: Record<string, any> | undefined) =>
    Object.values(attempts ?? {}).map((a: any) => [a.attemptId, a.jobId ?? null, a.submissionStatus ?? null, a.executionStatus ?? null]);
  const hotJobs = sortRowsByFirst(mapJobs(ledger?.jobs));
  const coldJobs = sortRowsByFirst(mapJobs(archive?.ledgerJobs));
  const hotAttempts = sortRowsByFirst(mapAttempts(ledger?.attempts));
  const coldAttempts = sortRowsByFirst(mapAttempts(archive?.ledgerAttempts));
  const bindings = sortRowsByFirst((source.session?.bindings ?? []).map((binding: any) => [binding.originSessionId, binding.host, binding.sessionId]));
  const unfinished = (source.session?.deliveries ?? []).filter((delivery: any) => delivery.status !== 'accepted')
    .map((delivery: any) => [delivery.originSessionId, delivery.messageId, delivery.status]);
  return {
    ledgerSourceId: ledger?.sourceId ?? null,
    nextSequence: ledger?.nextSequence ?? null,
    ledgerRequestsDigest: digestJson([...requestKeys].sort()),
    hotLedgerJobsDigest: digestJson(hotJobs),
    coldLedgerJobsDigest: digestJson(coldJobs),
    hotLedgerAttemptsDigest: digestJson(hotAttempts),
    coldLedgerAttemptsDigest: digestJson(coldAttempts),
    sessionBindingsDigest: digestJson(bindings),
    unfinishedDeliveriesDigest: digestJson(unfinished),
  };
}

function tableCounts(db: GatewaySqliteDatabase): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const spec of GATEWAY_TABLES) counts[spec.name] = countRows(db, spec.name);
  return counts;
}

const sqlString = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

function invariantsFromDb(db: GatewaySqliteDatabase): InvariantDigests {
  const requestSpec = gatewayTable('ledger_requests');
  const requestKeys = db.all('SELECT * FROM ledger_requests').map(row => rowMapKey(requestSpec, row)).sort();
  const jobs = (where: string): any[][] => sortRowsByFirst(
    db.all(`SELECT job_id, execution_status FROM ledger_jobs WHERE ${where}`)
      .map(row => [String(row.job_id), sqlString(row.execution_status)]),
  );
  const attempts = (where: string): any[][] => sortRowsByFirst(
    db.all(`SELECT attempt_id, job_id, submission_status, execution_status FROM ledger_attempts WHERE ${where}`)
      .map(row => [String(row.attempt_id), sqlString(row.job_id), sqlString(row.submission_status), sqlString(row.execution_status)]),
  );
  const bindings = sortRowsByFirst(db.all('SELECT origin_session_id, host, session_id FROM session_bindings')
    .map(row => [String(row.origin_session_id), String(row.host), String(row.session_id)]));
  const unfinished = db.all("SELECT origin_session_id, message_id, status FROM session_deliveries WHERE status <> 'accepted' ORDER BY seq")
    .map(row => [String(row.origin_session_id), sqlString(row.message_id), String(row.status)]);
  const nextSequence = getMeta(db, 'ledger_next_sequence');
  return {
    ledgerSourceId: getMeta(db, 'ledger_source_id') ?? null,
    nextSequence: nextSequence === undefined ? null : Number(nextSequence),
    ledgerRequestsDigest: digestJson(requestKeys),
    hotLedgerJobsDigest: digestJson(jobs('archived_at IS NULL')),
    coldLedgerJobsDigest: digestJson(jobs('archived_at IS NOT NULL')),
    hotLedgerAttemptsDigest: digestJson(attempts('archived_at IS NULL')),
    coldLedgerAttemptsDigest: digestJson(attempts('archived_at IS NOT NULL')),
    sessionBindingsDigest: digestJson(bindings),
    unfinishedDeliveriesDigest: digestJson(unfinished),
  };
}

function assertEqual(actual: unknown, expected: unknown, label: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Verification failed: ${label} mismatch (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }
}

const SOURCE_FILE_KEYS = ['gateway', 'archive', 'archivedRequests', 'session'] as const;

/**
 * The "SHA-256 check" half of verify: re-read the on-disk source JSON and confirm the size + SHA-256
 * captured at migration time still match. Integrity/count/invariant checks only ever look at the
 * database, so this is what proves the files we imported are byte-identical to what is on disk now
 * (and makes `verify --state-dir` fail closed if anything was edited after the import).
 */
function assertSourceFilesUnchanged(receipt: MigrationReceipt, source: SourceData): void {
  const recorded = receipt.sourceFiles ?? {};
  for (const key of SOURCE_FILE_KEYS) {
    const wasThere = recorded[key];
    const nowThere = source.files[key];
    if (!wasThere && !nowThere) continue;
    if (!wasThere || !nowThere) {
      throw new Error(`Verification failed: source file "${key}" presence changed since migration`);
    }
    if (wasThere.size !== nowThere.size || wasThere.sha256 !== nowThere.sha256) {
      throw new Error(
        `Verification failed: source file "${key}" changed since migration ` +
        `(size ${nowThere.size} vs ${wasThere.size}, sha256 ${nowThere.sha256} vs ${wasThere.sha256})`,
      );
    }
  }
}

function runIntegrityChecks(db: GatewaySqliteDatabase): void {
  const integrity = db.all('PRAGMA integrity_check');
  const verdict = integrity.length === 1 ? Object.values(integrity[0]!)[0] : undefined;
  if (verdict !== 'ok') throw new Error(`SQLite integrity_check failed: ${JSON.stringify(integrity)}`);
  const foreignKeys = db.all('PRAGMA foreign_key_check');
  if (foreignKeys.length) throw new Error(`SQLite foreign_key_check found violations: ${JSON.stringify(foreignKeys)}`);
  if (getMeta(db, 'schema_version') !== String(SQLITE_SCHEMA_VERSION)) {
    throw new Error(`SQLite schema_version mismatch: expected ${SQLITE_SCHEMA_VERSION}, got ${getMeta(db, 'schema_version')}`);
  }
}

function compareCounts(actual: Record<string, number>, expected: Record<string, number>): void {
  for (const spec of GATEWAY_TABLES) {
    const want = expected[spec.name] ?? 0;
    const got = actual[spec.name] ?? 0;
    if (want !== got) throw new Error(`Verification failed: table ${spec.name} expected ${want} rows, found ${got}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Stale temp-file cleanup
// ---------------------------------------------------------------------------------------------

function cleanupStaleMigrationFiles(dbPath: string, activeTempPath: string, maxAgeMs = 10 * 60_000): string[] {
  const directory = path.dirname(dbPath);
  const prefix = `${path.basename(dbPath)}.migrating-`;
  const removed: string[] = [];
  let names: string[];
  try { names = readdirSync(directory); } catch { return removed; }
  const now = Date.now();
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const candidate = path.join(directory, name);
    if (candidate === activeTempPath) continue;
    try {
      const stat = lstatSync(candidate);
      if (!stat.isFile()) continue;
      if (now - stat.mtimeMs < maxAgeMs) continue; // could be another live migration; leave it
      unlinkSync(candidate);
      for (const suffix of ['-wal', '-shm']) { try { unlinkSync(candidate + suffix); } catch { /* none */ } }
      removed.push(candidate);
    } catch { /* raced with another cleanup */ }
  }
  return removed;
}

function removeTempDatabase(tempPath: string): void {
  for (const target of [tempPath, `${tempPath}-wal`, `${tempPath}-shm`]) {
    try { unlinkSync(target); } catch { /* already gone */ }
  }
}

/**
 * Clean up a failed publish *without* ever deleting a non-empty WAL (M2). A non-empty `-wal` after
 * close means committed pages were never truncated into the main file; unlinking it would silently
 * throw away data. We therefore drop only the temp main file, `-shm`, and an absent/empty `-wal`,
 * and deliberately leave a non-empty `-wal` on disk for inspection.
 */
function cleanupTempPreservingNonEmptyWal(tempPath: string): void {
  const walPath = `${tempPath}-wal`;
  let walNonEmpty = false;
  try { walNonEmpty = existsSync(walPath) && statSync(walPath).size > 0; } catch { walNonEmpty = false; }
  try { unlinkSync(tempPath); } catch { /* gone */ }
  try { unlinkSync(`${tempPath}-shm`); } catch { /* gone */ }
  if (!walNonEmpty) { try { unlinkSync(walPath); } catch { /* absent or empty */ } }
}

/**
 * Exported for tests: whether a temp database still has a non-empty WAL. A non-empty WAL after
 * `close()` is exactly the fail-closed condition that must prevent publishing.
 */
export function hasNonEmptyWal(tempPath: string): boolean {
  const walPath = `${tempPath}-wal`;
  try { return existsSync(walPath) && statSync(walPath).size > 0; } catch { return false; }
}

/**
 * Refuse to publish a temp database whose WAL still holds bytes after close. Exported for tests. The
 * caller is responsible for not unlinking that non-empty WAL (the message makes the intent explicit).
 */
export function assertTempWalTruncated(tempPath: string): void {
  if (!hasNonEmptyWal(tempPath)) return;
  const size = statSync(`${tempPath}-wal`).size;
  throw new Error(
    `Refusing to publish: the temporary WAL still holds ${size} bytes after close. ` +
    `Refusing to unlink a non-empty WAL; checkpoint did not truncate committed data into the main file.`,
  );
}

/**
 * Re-open the freshly published database read-only and prove the on-disk artifact is complete:
 * `integrity_check`, the schema version, and every table's row count must match what the import
 * counted (M2.3). A read-only connection never creates a WAL, so this checks exactly the file that
 * will be served.
 */
function verifyPublishedDatabase(dbPath: string, expectedCounts: Record<string, number>): void {
  const db = openGatewaySqlite(dbPath, { securePermissions: false, readOnly: true });
  try {
    runIntegrityChecks(db);
    compareCounts(tableCounts(db), expectedCounts);
  } finally {
    db.close();
    // Opening a WAL database read-only materialises empty `-wal`/`-shm` sidecars. This artifact was
    // just published as a clean single file, so drop the sidecars our own verification created.
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${dbPath}${suffix}`;
      try {
        if (!existsSync(sidecar)) continue;
        if (suffix === '-shm' || statSync(sidecar).size === 0) unlinkSync(sidecar);
      } catch { /* best effort */ }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Migrate
// ---------------------------------------------------------------------------------------------

export function migrateJsonStateToSqlite(stateDirectory: string, options: MigrateOptions = {}): MigrateReport {
  const startedAt = Date.now();
  const dbPath = path.resolve(options.dbPath ?? path.join(stateDirectory, GATEWAY_SQLITE_FILENAME));
  const dryRun = options.dryRun ?? false;
  const stripAcceptedDeliveryText = options.stripAcceptedDeliveryText ?? false;

  if (existsSync(dbPath)) {
    return {
      ok: true, skipped: true, reason: 'target-exists',
      message: `Refusing to overwrite the existing SQLite database at ${dbPath}. Move it aside first to re-import.`,
      dbPath, stateDirectory, dryRun, durationMs: Date.now() - startedAt,
      files: {}, tableCounts: {}, invariants: {} as InvariantDigests, receipt: {} as MigrationReceipt,
    };
  }

  const tempPath = `${dbPath}.migrating-${randomUUID()}`;
  cleanupStaleMigrationFiles(dbPath, tempPath);

  const source = readSource(stateDirectory);
  const db = openGatewaySqlite(tempPath);
  let actualCounts: Record<string, number> = {};
  let dbInvariants: InvariantDigests = {} as InvariantDigests;
  let receipt: MigrationReceipt;
  try {
    const expectedCounts = expectedTableCounts(source);
    const sourceInvariants = invariantsFromSource(source);
    receipt = {
      schemaVersion: SQLITE_SCHEMA_VERSION, createdAt: nowIso(), dryRun,
      sourceFiles: source.files as Record<string, FileMeta>, tableCounts: {},
      // This schema declares no FOREIGN KEY constraints, so foreign_key_check is vacuous; label it
      // truthfully rather than pretending FKs were verified (S2).
      checks: { integrity: 'ok', foreignKey: 'no-declared-fks', invariants: sourceInvariants },
    };
    db.transaction(() => {
      applyGatewaySqliteSchema(db);
      // Cold first, then hot: hot/cold `map` tables now key on `(natural, partition)` so a hot row can
      // never overwrite its cold twin; hot/cold `array` tables key on `(partition, ord)`.
      if (source.archive) importArchive(db, source.archive);
      if (source.archivedRequests) insertMap(db, 'ledger_requests', source.archivedRequests.requests, null);
      importGateway(db, source.gateway);
      if (source.session) importSession(db, source.session, stripAcceptedDeliveryText);
      writeSourceMeta(db, source);

      runIntegrityChecks(db);
      actualCounts = tableCounts(db);
      compareCounts(actualCounts, expectedCounts);
      dbInvariants = invariantsFromDb(db);
      assertEqual(dbInvariants, sourceInvariants, 'invariants');

      receipt.tableCounts = actualCounts;
      receipt.checks.invariants = dbInvariants;
      setMeta(db, 'migration_receipt', JSON.stringify(receipt));
    });
  } catch (error) {
    try { db.close(); } catch { /* ignore */ }
    removeTempDatabase(tempPath);
    throw error;
  }

  // Import succeeded. Explicitly checkpoint and confirm `busy === 0 && log === checkpointed` before
  // publishing; a failed checkpoint must fail closed, never be swallowed (M2).
  try {
    db.checkpointTruncate();
  } catch (error) {
    try { db.close(); } catch { /* ignore */ }
    cleanupTempPreservingNonEmptyWal(tempPath);
    throw new Error(
      `WAL checkpoint(TRUNCATE) failed before publishing ${dbPath}; refusing to publish a possibly ` +
      `incomplete database: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  db.close();

  if (dryRun) {
    removeTempDatabase(tempPath);
    return {
      ok: true, skipped: false, dbPath, stateDirectory, dryRun: true, durationMs: Date.now() - startedAt,
      files: source.files as Record<string, FileMeta>, tableCounts: actualCounts, invariants: dbInvariants, receipt,
    };
  }

  // Post-close safety net: if the WAL is still non-empty, the checkpoint did not fully land. Fail
  // closed WITHOUT ever unlinking that non-empty WAL (M2).
  try {
    assertTempWalTruncated(tempPath);
  } catch (error) {
    cleanupTempPreservingNonEmptyWal(tempPath);
    throw error;
  }
  // Only an absent or empty `-wal` reaches here: drop the empty WAL/SHM siblings, then atomically publish.
  for (const suffix of ['-wal', '-shm']) {
    const sibling = `${tempPath}${suffix}`;
    try {
      if (existsSync(sibling) && (suffix === '-shm' || statSync(sibling).size === 0)) unlinkSync(sibling);
    } catch { /* absent */ }
  }
  renameSync(tempPath, dbPath);
  fsyncDirectory(path.dirname(dbPath));
  // Prove the published artifact is complete before reporting success.
  verifyPublishedDatabase(dbPath, actualCounts);
  return {
    ok: true, skipped: false, dbPath, stateDirectory, dryRun: false, durationMs: Date.now() - startedAt,
    files: source.files as Record<string, FileMeta>, tableCounts: actualCounts, invariants: dbInvariants, receipt,
  };
}

// ---------------------------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------------------------

export function verifySqliteState(dbPath: string, jsonStateDirectory?: string): VerifyReport {
  const resolved = path.resolve(dbPath);
  if (!existsSync(resolved)) throw new Error(`No SQLite database at ${resolved}`);
  const db = openGatewaySqlite(resolved, { securePermissions: false, readOnly: true });
  try {
    runIntegrityChecks(db);
    const counts = tableCounts(db);
    const receiptRaw = getMeta(db, 'migration_receipt');
    if (!receiptRaw) throw new Error('Verification failed: no migration_receipt in meta');
    const receipt = JSON.parse(receiptRaw) as MigrationReceipt;
    if (!receipt.tableCounts) throw new Error('Verification failed: migration_receipt has no table counts');
    compareCounts(counts, receipt.tableCounts);
    const invariants = invariantsFromDb(db);
    assertEqual(invariants, receipt.checks.invariants, 'invariants vs receipt');

    let comparedWithSource = false;
    if (jsonStateDirectory) {
      const source = readSource(jsonStateDirectory);
      assertSourceFilesUnchanged(receipt, source);
      compareCounts(counts, expectedTableCounts(source));
      assertEqual(invariants, invariantsFromSource(source), 'invariants vs source JSON');
      comparedWithSource = true;
    }
    return { ok: true, dbPath: resolved, stateDirectory: jsonStateDirectory, tableCounts: counts, invariants, receipt, comparedWithSource };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------------------------
// Export (lossless rollback)
// ---------------------------------------------------------------------------------------------

function readRawRows(db: GatewaySqliteDatabase, spec: TableSpec, archived?: 'hot' | 'cold'): Array<Record<string, unknown>> {
  let where = '';
  if (spec.hotCold && archived === 'hot') where = ' WHERE archived_at IS NULL';
  else if (spec.hotCold && archived === 'cold') where = ' WHERE archived_at IS NOT NULL';
  const orderColumn = spec.autoSeq ? 'seq' : (spec.ordinal !== false ? 'ord' : spec.pk[0]!);
  return db.all(`SELECT * FROM ${spec.name}${where} ORDER BY ${orderColumn}`);
}

function readArrayRecords(db: GatewaySqliteDatabase, table: string, archived?: 'hot' | 'cold'): Array<Record<string, unknown>> {
  const spec = gatewayTable(table);
  return readRawRows(db, spec, archived).map(row => rowToRecord(spec, row));
}

function readMapRecords(db: GatewaySqliteDatabase, table: string, archived?: 'hot' | 'cold'): Record<string, Record<string, unknown>> {
  const spec = gatewayTable(table);
  const output: Record<string, Record<string, unknown>> = {};
  for (const row of readRawRows(db, spec, archived)) output[rowMapKey(spec, row)] = rowToRecord(spec, row);
  return output;
}

function readMapOfArrays(db: GatewaySqliteDatabase, table: string): Record<string, Array<Record<string, unknown>>> {
  const spec = gatewayTable(table);
  const output: Record<string, Array<Record<string, unknown>>> = {};
  for (const row of readRawRows(db, spec)) {
    const key = rowMapKey(spec, row);
    (output[key] ??= []).push(rowToRecord(spec, row));
  }
  return output;
}

interface RequestBuckets {
  hot: Record<string, unknown>;
  archive: Record<string, unknown>;
  archived: Record<string, unknown>;
}

/**
 * Split `ledger_requests` into the exact key set of each source: hot `gateway.json` requests, cold
 * `archive.ledgerRequests`, and `gateway-archived-requests.json` requests. The three key sets are
 * captured in meta at migration time, so export restores each file's membership verbatim instead of
 * classifying by hot-job membership and merging both cold sources into one bucket (S8).
 */
function requestBuckets(db: GatewaySqliteDatabase): RequestBuckets {
  const spec = gatewayTable('ledger_requests');
  const all = new Map<string, Record<string, unknown>>();
  for (const row of db.all('SELECT * FROM ledger_requests ORDER BY rowid')) all.set(rowMapKey(spec, row), rowToRecord(spec, row));
  // Runtime-written database: idempotency keys created after migration are not in the frozen
  // `ledger_request_keys_*` sets, so split by the job's *current* hot/cold state instead. A cold key is
  // restored to both the archive and the archived-requests file so JSON replay still works from either.
  if (getMeta(db, 'live_sqlite_writes') === '1') {
    const hotJobIds = new Set(db.all('SELECT job_id FROM ledger_jobs WHERE archived_at IS NULL').map(row => String(row.job_id)));
    const hot: Record<string, unknown> = {};
    const cold: Record<string, unknown> = {};
    for (const [key, record] of all) (hotJobIds.has(typeof record.jobId === 'string' ? record.jobId : '') ? hot : cold)[key] = record;
    return { hot, archive: cold, archived: cold };
  }
  const hotRaw = getMeta(db, 'ledger_request_keys_hot');
  const archiveRaw = getMeta(db, 'ledger_request_keys_archive');
  const archivedRaw = getMeta(db, 'ledger_request_keys_archived');
  if (hotRaw === undefined && archiveRaw === undefined && archivedRaw === undefined) {
    // Legacy database that predates the recorded key sets: fall back to hot-job classification.
    const hotJobIds = new Set(db.all('SELECT job_id FROM ledger_jobs WHERE archived_at IS NULL').map(row => String(row.job_id)));
    const hot: Record<string, unknown> = {};
    const cold: Record<string, unknown> = {};
    for (const [key, record] of all) {
      const jobId = typeof record.jobId === 'string' ? record.jobId : '';
      (hotJobIds.has(jobId) ? hot : cold)[key] = record;
    }
    return { hot, archive: cold, archived: cold };
  }
  const pick = (raw: string | undefined): Record<string, unknown> => {
    const output: Record<string, unknown> = {};
    let keys: string[] = [];
    if (raw !== undefined) {
      try { const parsed = JSON.parse(raw); if (Array.isArray(parsed)) keys = parsed.map(String); } catch { keys = []; }
    }
    for (const key of keys) { const record = all.get(key); if (record) output[key] = record; }
    return output;
  };
  return { hot: pick(hotRaw), archive: pick(archiveRaw), archived: pick(archivedRaw) };
}

function parseMetaJson<T>(db: GatewaySqliteDatabase, key: string, fallback: T): T {
  const raw = getMeta(db, key);
  if (raw === undefined) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

/**
 * Rows in a table, optionally limited to the hot or cold partition. A table added by a later PR is
 * simply absent from an older database and counts as zero rows (its JSON source had none either),
 * so `verify`/`export` stay readable against pre-existing databases instead of failing closed on a
 * missing table that was never part of them.
 */
function countRows(db: GatewaySqliteDatabase, table: string, partition?: 'hot' | 'cold'): number {
  if (!tableExists(db, table)) return 0;
  const where = partition === 'hot' ? ' WHERE archived_at IS NULL' : partition === 'cold' ? ' WHERE archived_at IS NOT NULL' : '';
  return Number((db.get(`SELECT COUNT(*) AS c FROM ${table}${where}`)?.c as number | bigint | undefined) ?? 0);
}

function tableExists(db: GatewaySqliteDatabase, table: string): boolean {
  return Boolean(db.get("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?", table));
}

/** Async Todo boards, unwrapped from their `board_json` row envelope. */
function readAsyncTodoBoards(db: GatewaySqliteDatabase): Record<string, AsyncTodoBoard> {
  const spec = gatewayTable('ledger_async_todos');
  const output: Record<string, AsyncTodoBoard> = {};
  if (!tableExists(db, spec.name)) return output;
  for (const row of db.all(`SELECT * FROM ${spec.name} ORDER BY ord`)) output[rowMapKey(spec, row)] = asyncTodoBoardOf(rowToRecord(spec, row));
  return output;
}

/** Optional ledger collections, restored only when non-empty so a live export does not add phantom keys. */
const LEDGER_OPTIONAL_TABLES: Array<[string, string]> = [
  ['tickets', 'ledger_tickets'], ['handoffs', 'ledger_handoffs'], ['conventions', 'ledger_conventions'],
  ['artifactSpaces', 'ledger_artifact_spaces'], ['cases', 'ledger_cases'], ['receipts', 'ledger_receipts'], ['facts', 'ledger_facts'],
  ['asyncTodos', 'ledger_async_todos'],
  ['ticketSubmitRequests', 'ledger_ticket_submit_requests'],
];

function buildLedgerHot(db: GatewaySqliteDatabase, requests: RequestBuckets, live: boolean): Record<string, unknown> {
  const presentKeys = live
    ? ['version', 'sourceId', 'jobs', 'attempts', 'requests', 'events', 'nextSequence', 'acceptances',
      ...LEDGER_OPTIONAL_TABLES.filter(([, table]) => countRows(db, table) > 0).map(([key]) => key)]
    : parseMetaJson<string[]>(db, 'ledger_present_keys', ['version', 'sourceId', 'jobs', 'attempts', 'requests', 'events', 'nextSequence', 'acceptances']);
  const builders: Record<string, () => unknown> = {
    version: () => Number(getMeta(db, 'ledger_version') ?? 1),
    sourceId: () => getMeta(db, 'ledger_source_id') ?? '',
    jobs: () => readMapRecords(db, 'ledger_jobs', 'hot'),
    attempts: () => readMapRecords(db, 'ledger_attempts', 'hot'),
    requests: () => requests.hot,
    events: () => readArrayRecords(db, 'ledger_events', 'hot'),
    nextSequence: () => Number(getMeta(db, 'ledger_next_sequence') ?? 1),
    acceptances: () => readMapOfArrays(db, 'ledger_acceptances'),
    tickets: () => readMapRecords(db, 'ledger_tickets'),
    ticketSubmitRequests: () => readMapRecords(db, 'ledger_ticket_submit_requests'),
    handoffs: () => readArrayRecords(db, 'ledger_handoffs'),
    conventions: () => readArrayRecords(db, 'ledger_conventions'),
    artifactSpaces: () => readArrayRecords(db, 'ledger_artifact_spaces'),
    cases: () => readMapRecords(db, 'ledger_cases'),
    receipts: () => readArrayRecords(db, 'ledger_receipts'),
    facts: () => readArrayRecords(db, 'ledger_facts'),
    asyncTodos: () => readAsyncTodoBoards(db),
  };
  const ledger: Record<string, unknown> = {};
  for (const key of presentKeys) {
    if (!builders[key]) continue;
    ledger[key] = builders[key]!();
  }
  return ledger;
}

function buildArchive(db: GatewaySqliteDatabase, requests: RequestBuckets, live: boolean): Record<string, unknown> {
  const presentKeys = live
    ? ['version', 'jobs', 'notices', 'cancellations', 'pptRuns', 'reportRuns', 'archivedAt',
      ...([
        ['ledgerJobs', 'ledger_jobs'], ['ledgerAttempts', 'ledger_attempts'], ['ledgerEvents', 'ledger_events'],
        ['processRequests', 'process_requests'], ['executionNotices', 'execution_notices'],
      ] as Array<[string, string]>).filter(([, table]) => countRows(db, table, 'cold') > 0).map(([key]) => key),
      ...(Object.keys(requests.archive).length ? ['ledgerRequests'] : [])]
    : parseMetaJson<string[]>(db, 'archive_present_keys', []);
  const builders: Record<string, () => unknown> = {
    version: () => 1,
    jobs: () => readArrayRecords(db, 'a2a_jobs', 'cold'),
    notices: () => readArrayRecords(db, 'a2a_notices', 'cold'),
    cancellations: () => readMapRecords(db, 'execution_cancellations', 'cold'),
    pptRuns: () => readMapRecords(db, 'ppt_delivery_runs', 'cold'),
    reportRuns: () => readMapRecords(db, 'report_review_runs', 'cold'),
    ledgerJobs: () => readMapRecords(db, 'ledger_jobs', 'cold'),
    ledgerAttempts: () => readMapRecords(db, 'ledger_attempts', 'cold'),
    ledgerEvents: () => readArrayRecords(db, 'ledger_events', 'cold'),
    ledgerRequests: () => requests.archive,
    processRequests: () => readArrayRecords(db, 'process_requests', 'cold'),
    executionNotices: () => readArrayRecords(db, 'execution_notices', 'cold'),
    archivedAt: () => getMeta(db, 'archive_archived_at') ?? nowIso(),
  };
  const archive: Record<string, unknown> = {};
  for (const key of presentKeys) {
    if (builders[key]) archive[key] = builders[key]!();
  }
  const extra = parseMetaJson<Record<string, unknown>>(db, 'archive_extra', {});
  for (const [key, value] of Object.entries(extra)) archive[key] = value;
  return archive;
}

function buildGatewayJson(db: GatewaySqliteDatabase, requests: RequestBuckets, live: boolean): Record<string, unknown> {
  const presentKeys = live
    ? ['version', 'jobs', 'notices', 'ledger',
      ...([
        ['executionNotices', 'execution_notices'], ['executionCancellations', 'execution_cancellations'],
        ['pptDeliveries', 'ppt_delivery_runs'], ['reportReviews', 'report_review_runs'],
        ['processRequests', 'process_requests'],
      ] as Array<[string, string]>).filter(([, table]) => countRows(db, table, 'hot') > 0).map(([key]) => key),
      ...(countRows(db, 'subscriptions') > 0 ? ['subscriptions'] : []),
      ...(countRows(db, 'artifact_space_refusals') > 0 ? ['artifactSpaceRefusals'] : []),
      ...(countRows(db, 'worktree_isolations') > 0 ? ['worktreeIsolations'] : []),
      ...(countRows(db, 'workspace_activity') > 0 ? ['workspaceActivity'] : []),
      ...(countRows(db, 'task_health') > 0 ? ['taskHealth'] : []),
      ...(countRows(db, 'session_aliases') > 0 ? ['sessionAliases'] : []),
      ...(countRows(db, 'session_rotations') > 0 ? ['sessionRotations'] : []),
      ...(countRows(db, 'logical_sessions') > 0 ? ['logicalSessions'] : []),
      ...(countRows(db, 'session_shell_index') > 0 ? ['sessionShellIndex'] : [])]
    : parseMetaJson<string[]>(db, 'gateway_present_keys', ['version', 'jobs', 'notices']);
  const builders: Record<string, () => unknown> = {
    version: () => Number(getMeta(db, 'gateway_version') ?? 2),
    jobs: () => readArrayRecords(db, 'a2a_jobs', 'hot'),
    notices: () => readArrayRecords(db, 'a2a_notices', 'hot'),
    ledger: () => buildLedgerHot(db, requests, live),
    executionNotices: () => readArrayRecords(db, 'execution_notices', 'hot'),
    executionCancellations: () => readMapRecords(db, 'execution_cancellations', 'hot'),
    pptDeliveries: () => ({
      version: Number(getMeta(db, 'ppt_deliveries_version') ?? 1),
      runs: readMapRecords(db, 'ppt_delivery_runs', 'hot'),
      // Restore forward-compatible keys that lived on the `pptDeliveries` sub-object (S9).
      ...parseMetaJson<Record<string, unknown>>(db, 'ppt_deliveries_extra', {}),
    }),
    reportReviews: () => readMapRecords(db, 'report_review_runs', 'hot'),
    processRequests: () => readArrayRecords(db, 'process_requests', 'hot'),
    subscriptions: () => readArrayRecords(db, 'subscriptions'),
    artifactSpaceRefusals: () => readMapRecords(db, 'artifact_space_refusals'),
    worktreeIsolations: () => readMapRecords(db, 'worktree_isolations'),
    workspaceActivity: () => readMapRecords(db, 'workspace_activity').state,
    taskHealth: () => readMapRecords(db, 'task_health').state,
    sessionAliases: () => readMapRecords(db, 'session_aliases'),
    sessionRotations: () => readMapRecords(db, 'session_rotations'),
    logicalSessions: () => readMapRecords(db, 'logical_sessions'),
    sessionShellIndex: () => shellIndexFromRows(readMapRecords(db, 'session_shell_index')),
  };
  const gateway: Record<string, unknown> = {};
  for (const key of presentKeys) {
    if (builders[key]) gateway[key] = builders[key]!();
  }
  const extra = parseMetaJson<Record<string, unknown>>(db, 'gateway_extra', {});
  for (const [key, value] of Object.entries(extra)) gateway[key] = value;
  return gateway;
}

function buildSessionDelivery(db: GatewaySqliteDatabase, live: boolean): Record<string, unknown> | undefined {
  if (getMeta(db, 'session_present') !== '1') return undefined;
  const presentKeys = live
    ? ['version', 'bindings', 'deliveries', ...(countRows(db, 'session_target_deliveries') > 0 ? ['targetDeliveries'] : []),
      ...(countRows(db, 'session_host_migrations') > 0 ? ['hostMigrations'] : [])]
    : parseMetaJson<string[]>(db, 'session_present_keys', ['version', 'bindings', 'deliveries']);
  const builders: Record<string, () => unknown> = {
    version: () => 1,
    bindings: () => readArrayRecords(db, 'session_bindings'),
    deliveries: () => readArrayRecords(db, 'session_deliveries'),
    targetDeliveries: () => readArrayRecords(db, 'session_target_deliveries'),
    hostMigrations: () => readArrayRecords(db, 'session_host_migrations'),
  };
  const session: Record<string, unknown> = {};
  for (const key of presentKeys) {
    if (builders[key]) session[key] = builders[key]!();
  }
  return session;
}

const PROTECTED_STATE_FILES = ['gateway.json', 'gateway-archive.json', 'gateway-archived-requests.json', 'session-delivery.json'] as const;

export function exportSqliteToJson(dbPath: string, outDirectory: string, options: ExportOptions = {}): ExportReport {
  const startedAt = Date.now();
  const resolved = path.resolve(dbPath);
  if (!existsSync(resolved)) throw new Error(`No SQLite database at ${resolved}`);
  const out = path.resolve(outDirectory);
  const dbDir = path.dirname(resolved);

  // Fail-closed overwrite guard (M3): never clobber a live gateway state directory or the database's
  // own directory unless the caller explicitly opted in with `allowOverwrite: true`.
  const sameAsDbDir = out === dbDir;
  const existingProtected = PROTECTED_STATE_FILES.filter(name => existsSync(path.join(out, name)));
  if (options.allowOverwrite !== true && (sameAsDbDir || existingProtected.length > 0)) {
    const reasons: string[] = [];
    if (sameAsDbDir) reasons.push(`the output directory is the database's own directory (${dbDir})`);
    if (existingProtected.length) reasons.push(`it already contains existing gateway state file(s): ${existingProtected.join(', ')}`);
    throw new Error(
      `Refusing to export into ${out}: ${reasons.join('; ')}. Specify a clean, empty --out-dir, or pass ` +
      `--overwrite (allowOverwrite: true) if you really intend to overwrite live gateway state.`,
    );
  }
  const warnings: string[] = [];
  if (sameAsDbDir) {
    const message =
      `Exporting into the database's own directory ${dbDir} overwrites the live gateway.json / ` +
      `gateway-archive.json / session-delivery.json that a running gateway may be reading. This is ` +
      `strongly discouraged; only do it for an explicit in-place regeneration.`;
    warnings.push(message);
    console.warn(`[a2a storage export-json] WARNING: ${message}`);
  }

  mkdirSync(out, { recursive: true, mode: 0o700 });
  const db = openGatewaySqlite(resolved, { securePermissions: false, readOnly: true });
  try {
    runIntegrityChecks(db);
    const live = getMeta(db, 'live_sqlite_writes') === '1';
    const requests = requestBuckets(db);
    const written: string[] = [];

    const gatewayPath = path.join(out, 'gateway.json');
    atomicWriteJson(gatewayPath, buildGatewayJson(db, requests, live));
    written.push(gatewayPath);

    if (getMeta(db, 'archive_present') === '1') {
      const archivePath = path.join(out, 'gateway-archive.json');
      atomicWriteJson(archivePath, buildArchive(db, requests, live));
      written.push(archivePath);
    }

    const archivedKeys = Object.keys(requests.archived);
    if (getMeta(db, 'archived_requests_present') === '1' || archivedKeys.length) {
      const archivedRequestsPath = path.join(out, 'gateway-archived-requests.json');
      atomicWriteJson(archivedRequestsPath, {
        version: 1,
        requests: requests.archived,
        archivedAt: getMeta(db, 'archived_requests_archived_at') ?? getMeta(db, 'archive_archived_at') ?? nowIso(),
      });
      written.push(archivedRequestsPath);
    }

    const session = buildSessionDelivery(db, live);
    if (session) {
      const sessionPath = path.join(out, 'session-delivery.json');
      atomicWriteJson(sessionPath, session);
      written.push(sessionPath);
    }

    return { ok: true, dbPath: resolved, outDirectory: out, files: written, durationMs: Date.now() - startedAt, ...(warnings.length ? { warnings } : {}) };
  } finally {
    db.close();
  }
}
