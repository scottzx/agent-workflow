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
import {
  GATEWAY_TABLES, SQLITE_SCHEMA_VERSION, applyGatewaySqliteSchema, buildRowValues, gatewayTable, getMeta, insertSql, rowMapKey,
  rowToRecord, setMeta, type SqlValue, type TableSpec,
} from './sqlite-schema.js';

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
  sessionBindingsDigest: string;
  unfinishedDeliveriesDigest: string;
}

export interface MigrationReceipt {
  schemaVersion: number;
  createdAt: string;
  dryRun: boolean;
  sourceFiles: Record<string, FileMeta>;
  tableCounts: Record<string, number>;
  checks: { integrity: 'ok'; foreignKey: 'ok'; invariants: InvariantDigests };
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

function fsyncDirectory(directory: string): void {
  const fd = openSync(directory, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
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
]);

/** Validate a `session-delivery.json` payload against the shape owned by session-delivery.ts. */
function validateSessionDelivery(raw: unknown, filePath: string): Record<string, any> {
  const fail = (message: string): never => { throw new Error(`Invalid session-delivery.json (${filePath}): ${message}`); };
  if (!isObject(raw)) fail('not a JSON object');
  const value = raw as Record<string, any>;
  if (value.version !== 1) fail('version must be 1');
  if (!Array.isArray(value.bindings)) fail('bindings must be an array');
  if (!Array.isArray(value.deliveries)) fail('deliveries must be an array');
  if (value.targetDeliveries !== undefined && !Array.isArray(value.targetDeliveries)) fail('targetDeliveries must be an array');
  const requireText = (entry: Record<string, any>, field: string, label: string): void => {
    if (typeof entry[field] !== 'string' || !entry[field]) fail(`${label}.${field} must be a non-empty string`);
  };
  for (const binding of value.bindings) {
    if (!isObject(binding)) fail('binding must be an object');
    for (const field of ['originSessionId', 'host', 'sessionId', 'createdAt', 'hostFingerprint']) requireText(binding, field, 'binding');
  }
  const statuses = new Set(['pending', 'dispatching', 'retrying', 'accepted', 'unknown', 'rejected']);
  const checkDelivery = (entry: Record<string, any>, label: string): void => {
    if (!isObject(entry)) fail(`${label} must be an object`);
    for (const field of ['originSessionId', 'host', 'sessionId', 'hostFingerprint', 'messageId', 'createdAt', 'updatedAt']) requireText(entry, field, label);
    if (typeof entry.text !== 'string') fail(`${label}.text must be a string`);
    if (entry.textSha256 !== undefined && !/^[a-f0-9]{64}$/.test(String(entry.textSha256))) fail(`${label}.textSha256 must be a 64-hex digest`);
    if (!(entry.text && entry.text.trim()) && !entry.textSha256) fail(`${label} needs its text or a textSha256 digest`);
    if (!statuses.has(String(entry.status))) fail(`${label}.status is not a known status`);
    if (typeof entry.attempts !== 'number') fail(`${label}.attempts must be a number`);
  };
  for (const delivery of value.deliveries) checkDelivery(delivery, 'delivery');
  for (const delivery of value.targetDeliveries ?? []) {
    checkDelivery({ ...delivery, originSessionId: delivery.targetKey ?? delivery.originSessionId ?? 'x', host: delivery.host ?? 'x',
      sessionId: delivery.sessionId ?? 'x', hostFingerprint: delivery.hostFingerprint ?? 'x' }, 'targetDelivery');
    if (typeof delivery.targetKey !== 'string' || !delivery.targetKey) fail('targetDelivery.targetKey must be a non-empty string');
  }
  return value;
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
  if (ledger.handoffs) insertArray(db, 'ledger_handoffs', ledger.handoffs, archivedAt);
  if (ledger.conventions) insertArray(db, 'ledger_conventions', ledger.conventions, archivedAt);
  if (ledger.artifactSpaces) insertArray(db, 'ledger_artifact_spaces', ledger.artifactSpaces, archivedAt);
  if (ledger.cases) insertMap(db, 'ledger_cases', ledger.cases, archivedAt);
  if (ledger.receipts) insertArray(db, 'ledger_receipts', ledger.receipts, archivedAt);
  if (ledger.facts) insertArray(db, 'ledger_facts', ledger.facts, archivedAt);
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
}

function writeSourceMeta(db: GatewaySqliteDatabase, source: SourceData): void {
  const { gateway, archive, archivedRequests, session } = source;
  setMeta(db, 'gateway_version', String(gateway.version));
  setMeta(db, 'gateway_present_keys', JSON.stringify(Object.keys(gateway)));
  const gatewayExtra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(gateway)) if (!GATEWAY_KNOWN_KEYS.has(key)) gatewayExtra[key] = value;
  setMeta(db, 'gateway_extra', JSON.stringify(gatewayExtra));
  if (gateway.pptDeliveries && typeof gateway.pptDeliveries.version === 'number') setMeta(db, 'ppt_deliveries_version', String(gateway.pptDeliveries.version));

  if (gateway.ledger) {
    const ledger = gateway.ledger as Record<string, any>;
    setMeta(db, 'ledger_source_id', String(ledger.sourceId ?? ''));
    setMeta(db, 'ledger_version', String(ledger.version ?? 1));
    setMeta(db, 'ledger_next_sequence', String(ledger.nextSequence ?? 1));
    setMeta(db, 'ledger_present_keys', JSON.stringify(Object.keys(ledger)));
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
  }

  if (archivedRequests) {
    setMeta(db, 'archived_requests_present', '1');
    if (typeof archivedRequests.archivedAt === 'string') setMeta(db, 'archived_requests_archived_at', archivedRequests.archivedAt);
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
  const sets: Record<string, Set<string>> = {};
  const add = (table: string, key: string): void => { (sets[table] ??= new Set()).add(key); };
  const ledger = source.gateway.ledger as Record<string, any> | undefined;
  if (ledger) {
    for (const key of Object.keys(ledger.jobs ?? {})) add('ledger_jobs', key);
    for (const key of Object.keys(ledger.attempts ?? {})) add('ledger_attempts', key);
    for (const event of ledger.events ?? []) add('ledger_events', String(event.sequence));
    for (const [jobId, list] of Object.entries(ledger.acceptances ?? {})) (list as unknown[]).forEach((_, i) => add('ledger_acceptances', `${jobId}\u0000${i}`));
    for (const key of Object.keys(ledger.tickets ?? {})) add('ledger_tickets', key);
    for (const handoff of ledger.handoffs ?? []) add('ledger_handoffs', handoff.handoffId);
    for (const convention of ledger.conventions ?? []) add('ledger_conventions', convention.conventionId);
    for (const space of ledger.artifactSpaces ?? []) add('ledger_artifact_spaces', `${space.originSessionId}\u0000${space.caseId}`);
    for (const key of Object.keys(ledger.cases ?? {})) add('ledger_cases', key);
    for (const receipt of ledger.receipts ?? []) add('ledger_receipts', receipt.receiptId);
    for (const fact of ledger.facts ?? []) add('ledger_facts', fact.factId);
    for (const key of Object.keys(ledger.requests ?? {})) add('ledger_requests', key);
  }
  const archive = source.archive;
  if (archive) {
    for (const key of Object.keys(archive.ledgerJobs ?? {})) add('ledger_jobs', key);
    for (const key of Object.keys(archive.ledgerAttempts ?? {})) add('ledger_attempts', key);
    for (const event of archive.ledgerEvents ?? []) add('ledger_events', String(event.sequence));
    for (const key of Object.keys(archive.ledgerRequests ?? {})) add('ledger_requests', key);
    for (const job of archive.jobs ?? []) add('a2a_jobs', `${job.originSessionId}\u0000${job.remote}\u0000${job.taskId}`);
    for (const notice of archive.notices ?? []) add('a2a_notices', String(notice.notice?.noticeId ?? notice.notice?.id));
    for (const key of Object.keys(archive.cancellations ?? {})) add('execution_cancellations', key);
    for (const key of Object.keys(archive.pptRuns ?? {})) add('ppt_delivery_runs', key);
    for (const key of Object.keys(archive.reportRuns ?? {})) add('report_review_runs', key);
    for (const request of archive.processRequests ?? []) add('process_requests', request.requestId);
    for (const notice of archive.executionNotices ?? []) add('execution_notices', notice.noticeId);
  }
  for (const key of Object.keys(source.archivedRequests?.requests ?? {})) add('ledger_requests', key);

  for (const job of source.gateway.jobs ?? []) add('a2a_jobs', `${job.originSessionId}\u0000${job.remote}\u0000${job.taskId}`);
  for (const notice of source.gateway.notices ?? []) add('a2a_notices', String(notice.notice?.noticeId ?? notice.notice?.id));
  for (const notice of source.gateway.executionNotices ?? []) add('execution_notices', notice.noticeId);
  for (const request of source.gateway.processRequests ?? []) add('process_requests', request.requestId);
  for (const key of Object.keys(source.gateway.executionCancellations ?? {})) add('execution_cancellations', key);
  for (const key of Object.keys(source.gateway.pptDeliveries?.runs ?? {})) add('ppt_delivery_runs', key);
  for (const key of Object.keys(source.gateway.reportReviews ?? {})) add('report_review_runs', key);
  for (const subscription of source.gateway.subscriptions ?? []) add('subscriptions', subscription.subscriptionId);
  for (const key of Object.keys(source.gateway.artifactSpaceRefusals ?? {})) add('artifact_space_refusals', key);

  if (source.session) {
    for (const binding of source.session.bindings ?? []) add('session_bindings', binding.originSessionId);
    (source.session.deliveries ?? []).forEach((_: unknown, i: number) => add('session_deliveries', String(i)));
    (source.session.targetDeliveries ?? []).forEach((_: unknown, i: number) => add('session_target_deliveries', String(i)));
  }

  // Hot/cold `array` tables keep both partitions as physical rows (their natural PK is intentionally
  // absent so a shared id can exist hot and cold — see sqlite-schema `isArrayHotCold`). Their expected
  // row count is therefore the number of elements in the hot array plus the cold array, not a distinct
  // key set. Every other table stores one row per distinct (map) or natural (array) key.
  const arrayHotColdCounts: Record<string, number> = {
    a2a_jobs: (source.gateway.jobs?.length ?? 0) + (archive?.jobs?.length ?? 0),
    a2a_notices: (source.gateway.notices?.length ?? 0) + (archive?.notices?.length ?? 0),
    execution_notices: (source.gateway.executionNotices?.length ?? 0) + (archive?.executionNotices?.length ?? 0),
    process_requests: (source.gateway.processRequests?.length ?? 0) + (archive?.processRequests?.length ?? 0),
    ledger_events: (ledger?.events?.length ?? 0) + (archive?.ledgerEvents?.length ?? 0),
  };
  const counts: Record<string, number> = {};
  for (const spec of GATEWAY_TABLES) {
    counts[spec.name] = spec.kind === 'array' && spec.hotCold
      ? (arrayHotColdCounts[spec.name] ?? 0)
      : (sets[spec.name]?.size ?? 0);
  }
  return counts;
}

function invariantsFromSource(source: SourceData): InvariantDigests {
  const ledger = source.gateway.ledger as Record<string, any> | undefined;
  const requestKeys = new Set<string>();
  for (const key of Object.keys(ledger?.requests ?? {})) requestKeys.add(key);
  for (const key of Object.keys(source.archive?.ledgerRequests ?? {})) requestKeys.add(key);
  for (const key of Object.keys(source.archivedRequests?.requests ?? {})) requestKeys.add(key);
  const hotJobs = Object.values(ledger?.jobs ?? {}).map((job: any) => [job.jobId, job.executionStatus ?? null])
    .sort((a: any[], b: any[]) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0));
  const bindings = (source.session?.bindings ?? []).map((binding: any) => [binding.originSessionId, binding.host, binding.sessionId])
    .sort((a: any[], b: any[]) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0));
  const unfinished = (source.session?.deliveries ?? []).filter((delivery: any) => delivery.status !== 'accepted')
    .map((delivery: any) => [delivery.originSessionId, delivery.messageId, delivery.status]);
  return {
    ledgerSourceId: ledger?.sourceId ?? null,
    nextSequence: ledger?.nextSequence ?? null,
    ledgerRequestsDigest: digestJson([...requestKeys].sort()),
    hotLedgerJobsDigest: digestJson(hotJobs),
    sessionBindingsDigest: digestJson(bindings),
    unfinishedDeliveriesDigest: digestJson(unfinished),
  };
}

function tableCounts(db: GatewaySqliteDatabase): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const spec of GATEWAY_TABLES) {
    const row = db.get(`SELECT COUNT(*) AS c FROM ${spec.name}`);
    counts[spec.name] = Number(row?.c ?? 0);
  }
  return counts;
}

function invariantsFromDb(db: GatewaySqliteDatabase): InvariantDigests {
  const requestSpec = gatewayTable('ledger_requests');
  const requestKeys = db.all('SELECT * FROM ledger_requests').map(row => rowMapKey(requestSpec, row)).sort();
  const hotJobs = db.all('SELECT job_id, execution_status FROM ledger_jobs WHERE archived_at IS NULL')
    .map(row => [String(row.job_id), row.execution_status === null || row.execution_status === undefined ? null : String(row.execution_status)])
    .sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0));
  const bindings = db.all('SELECT origin_session_id, host, session_id FROM session_bindings')
    .map(row => [String(row.origin_session_id), String(row.host), String(row.session_id)])
    .sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0));
  const unfinished = db.all("SELECT origin_session_id, message_id, status FROM session_deliveries WHERE status <> 'accepted' ORDER BY seq")
    .map(row => [String(row.origin_session_id), row.message_id === null ? null : String(row.message_id), String(row.status)]);
  const nextSequence = getMeta(db, 'ledger_next_sequence');
  return {
    ledgerSourceId: getMeta(db, 'ledger_source_id') ?? null,
    nextSequence: nextSequence === undefined ? null : Number(nextSequence),
    ledgerRequestsDigest: digestJson(requestKeys),
    hotLedgerJobsDigest: digestJson(hotJobs),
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
  try {
    const expectedCounts = expectedTableCounts(source);
    const sourceInvariants = invariantsFromSource(source);
    let actualCounts: Record<string, number> = {};
    let dbInvariants: InvariantDigests = {} as InvariantDigests;
    const receipt: MigrationReceipt = {
      schemaVersion: SQLITE_SCHEMA_VERSION, createdAt: nowIso(), dryRun,
      sourceFiles: source.files as Record<string, FileMeta>, tableCounts: {}, checks: { integrity: 'ok', foreignKey: 'ok', invariants: sourceInvariants },
    };
    db.transaction(() => {
      applyGatewaySqliteSchema(db);
      // Cold first so hot rows overwrite any overlapping primary key, then hot, then the session queue.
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

    // Close (checkpoints the WAL) and, unless this is a dry run, atomically publish the finished file.
    db.close();
    if (dryRun) {
      removeTempDatabase(tempPath);
      return {
        ok: true, skipped: false, dbPath, stateDirectory, dryRun: true, durationMs: Date.now() - startedAt,
        files: source.files as Record<string, FileMeta>, tableCounts: actualCounts, invariants: dbInvariants, receipt,
      };
    }
    // The temporary main file is the finished database; clean stray WAL/SHM siblings then rename.
    for (const suffix of ['-wal', '-shm']) { try { unlinkSync(tempPath + suffix); } catch { /* absent */ } }
    renameSync(tempPath, dbPath);
    fsyncDirectory(path.dirname(dbPath));
    return {
      ok: true, skipped: false, dbPath, stateDirectory, dryRun: false, durationMs: Date.now() - startedAt,
      files: source.files as Record<string, FileMeta>, tableCounts: actualCounts, invariants: dbInvariants, receipt,
    };
  } catch (error) {
    try { db.close(); } catch { /* ignore */ }
    removeTempDatabase(tempPath);
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------------------------

export function verifySqliteState(dbPath: string, jsonStateDirectory?: string): VerifyReport {
  const resolved = path.resolve(dbPath);
  if (!existsSync(resolved)) throw new Error(`No SQLite database at ${resolved}`);
  const db = openGatewaySqlite(resolved, { securePermissions: false });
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

function splitRequests(db: GatewaySqliteDatabase): { hot: Record<string, unknown>; cold: Record<string, unknown> } {
  const spec = gatewayTable('ledger_requests');
  const hotJobIds = new Set(db.all('SELECT job_id FROM ledger_jobs WHERE archived_at IS NULL').map(row => String(row.job_id)));
  const hot: Record<string, unknown> = {};
  const cold: Record<string, unknown> = {};
  for (const row of db.all('SELECT * FROM ledger_requests ORDER BY rowid')) {
    const key = rowMapKey(spec, row);
    const record = rowToRecord(spec, row) as Record<string, unknown>;
    const jobId = typeof record.jobId === 'string' ? record.jobId : '';
    const target = hotJobIds.has(jobId) ? hot : cold;
    target[key] = record;
  }
  return { hot, cold };
}

function parseMetaJson<T>(db: GatewaySqliteDatabase, key: string, fallback: T): T {
  const raw = getMeta(db, key);
  if (raw === undefined) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

function buildLedgerHot(db: GatewaySqliteDatabase, requests: { hot: Record<string, unknown> }): Record<string, unknown> {
  const presentKeys = parseMetaJson<string[]>(db, 'ledger_present_keys', ['version', 'sourceId', 'jobs', 'attempts', 'requests', 'events', 'nextSequence', 'acceptances']);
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
    handoffs: () => readArrayRecords(db, 'ledger_handoffs'),
    conventions: () => readArrayRecords(db, 'ledger_conventions'),
    artifactSpaces: () => readArrayRecords(db, 'ledger_artifact_spaces'),
    cases: () => readMapRecords(db, 'ledger_cases'),
    receipts: () => readArrayRecords(db, 'ledger_receipts'),
    facts: () => readArrayRecords(db, 'ledger_facts'),
  };
  const ledger: Record<string, unknown> = {};
  for (const key of presentKeys) {
    if (!builders[key]) continue;
    ledger[key] = builders[key]!();
  }
  return ledger;
}

function buildArchive(db: GatewaySqliteDatabase, requests: { cold: Record<string, unknown> }): Record<string, unknown> {
  const presentKeys = parseMetaJson<string[]>(db, 'archive_present_keys', []);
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
    ledgerRequests: () => requests.cold,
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

function buildGatewayJson(db: GatewaySqliteDatabase, requests: { hot: Record<string, unknown> }): Record<string, unknown> {
  const presentKeys = parseMetaJson<string[]>(db, 'gateway_present_keys', ['version', 'jobs', 'notices']);
  const builders: Record<string, () => unknown> = {
    version: () => Number(getMeta(db, 'gateway_version') ?? 2),
    jobs: () => readArrayRecords(db, 'a2a_jobs', 'hot'),
    notices: () => readArrayRecords(db, 'a2a_notices', 'hot'),
    ledger: () => buildLedgerHot(db, requests),
    executionNotices: () => readArrayRecords(db, 'execution_notices', 'hot'),
    executionCancellations: () => readMapRecords(db, 'execution_cancellations', 'hot'),
    pptDeliveries: () => ({ version: Number(getMeta(db, 'ppt_deliveries_version') ?? 1), runs: readMapRecords(db, 'ppt_delivery_runs', 'hot') }),
    reportReviews: () => readMapRecords(db, 'report_review_runs', 'hot'),
    processRequests: () => readArrayRecords(db, 'process_requests', 'hot'),
    subscriptions: () => readArrayRecords(db, 'subscriptions'),
    artifactSpaceRefusals: () => readMapRecords(db, 'artifact_space_refusals'),
  };
  const gateway: Record<string, unknown> = {};
  for (const key of presentKeys) {
    if (builders[key]) gateway[key] = builders[key]!();
  }
  const extra = parseMetaJson<Record<string, unknown>>(db, 'gateway_extra', {});
  for (const [key, value] of Object.entries(extra)) gateway[key] = value;
  return gateway;
}

function buildSessionDelivery(db: GatewaySqliteDatabase): Record<string, unknown> | undefined {
  if (getMeta(db, 'session_present') !== '1') return undefined;
  const presentKeys = parseMetaJson<string[]>(db, 'session_present_keys', ['version', 'bindings', 'deliveries']);
  const builders: Record<string, () => unknown> = {
    version: () => 1,
    bindings: () => readArrayRecords(db, 'session_bindings'),
    deliveries: () => readArrayRecords(db, 'session_deliveries'),
    targetDeliveries: () => readArrayRecords(db, 'session_target_deliveries'),
  };
  const session: Record<string, unknown> = {};
  for (const key of presentKeys) {
    if (builders[key]) session[key] = builders[key]!();
  }
  return session;
}

export function exportSqliteToJson(dbPath: string, outDirectory: string): ExportReport {
  const startedAt = Date.now();
  const resolved = path.resolve(dbPath);
  if (!existsSync(resolved)) throw new Error(`No SQLite database at ${resolved}`);
  const out = path.resolve(outDirectory);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const db = openGatewaySqlite(resolved, { securePermissions: false });
  try {
    runIntegrityChecks(db);
    const requests = splitRequests(db);
    const written: string[] = [];

    const gatewayPath = path.join(out, 'gateway.json');
    atomicWriteJson(gatewayPath, buildGatewayJson(db, requests));
    written.push(gatewayPath);

    if (getMeta(db, 'archive_present') === '1') {
      const archivePath = path.join(out, 'gateway-archive.json');
      atomicWriteJson(archivePath, buildArchive(db, requests));
      written.push(archivePath);
    }

    const coldRequestKeys = Object.keys(requests.cold);
    if (getMeta(db, 'archived_requests_present') === '1' || coldRequestKeys.length) {
      const archivedRequestsPath = path.join(out, 'gateway-archived-requests.json');
      atomicWriteJson(archivedRequestsPath, {
        version: 1,
        requests: requests.cold,
        archivedAt: getMeta(db, 'archived_requests_archived_at') ?? getMeta(db, 'archive_archived_at') ?? nowIso(),
      });
      written.push(archivedRequestsPath);
    }

    const session = buildSessionDelivery(db);
    if (session) {
      const sessionPath = path.join(out, 'session-delivery.json');
      atomicWriteJson(sessionPath, session);
      written.push(sessionPath);
    }

    return { ok: true, dbPath: resolved, outDirectory: out, files: written, durationMs: Date.now() - startedAt };
  } finally {
    db.close();
  }
}
