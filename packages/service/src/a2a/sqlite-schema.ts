/**
 * SQLite schema for the A2A gateway foundation layer.
 *
 * This file is the single source of truth for the physical layout: {@link GATEWAY_TABLES} drives
 * both `CREATE TABLE` DDL and the row <-> record mapping used by the migration/export tools, so the
 * two can never drift. Every table is a `STRICT` table (every column has a real affinity). Records
 * that move between the hot `gateway.json` and the cold `gateway-archive.json` live in the same table
 * and are separated by `archived_at` (`NULL` = hot), with partial hot/cold indexes.
 *
 * Losslessness: each table keeps explicit columns for identity + a few query fields, and an
 * `extra_json` column that captures every remaining top-level field verbatim. `ledger_attempts`
 * additionally splits its large sub-objects into dedicated JSON columns (`target_snapshot_json`,
 * `input_json`, ...) instead of one giant blob. Because records are plain JSON objects, dumping the
 * residual fields to `extra_json` and merging them back reproduces every persisted field exactly.
 *
 * These tables are now written by two distinct paths that share this one physical layout:
 *   1. the offline, one-time `a2a storage migrate` import + `verify`/`export-json` tools, and
 *   2. the live gateway at runtime when it is configured with `storageBackend: 'sqlite'`, where
 *      `SqliteGatewayStorage` / `SqliteLedgerBackend` read and write `gateway.sqlite` directly and
 *      `SessionDelivery` shares the same database file.
 *
 * The default storage backend stays `'json'`, so a plain `a2a` command still never loads
 * `node:sqlite`. Only an explicit `storageBackend: 'sqlite'` (or `A2A_GATEWAY_STORAGE=sqlite`) opens
 * these tables at runtime.
 */
import type { GatewaySqliteDatabase } from './sqlite-db.js';
import type { AsyncTodoBoard } from '../execution/async-todo.js';

export const SQLITE_SCHEMA_VERSION = 1;

export type SqlType = 'TEXT' | 'INTEGER' | 'REAL';
export type SqlValue = string | number | bigint | null;
export type Codec = 'raw' | 'json' | 'bool';

export interface ColumnSpec {
  /** Physical column name. */
  name: string;
  type: SqlType;
  /** Top-level record field this column is projected from (omit for external/computed columns). */
  field?: string;
  /** Encoding used between the record value and the column value (default `raw`). */
  codec?: Codec;
  /** Value is supplied from the surrounding map key rather than the record itself. */
  external?: boolean;
  notNull?: boolean;
}

export interface ComputedSpec {
  name: string;
  type: SqlType;
  compute: (record: Record<string, unknown>) => SqlValue;
}

export interface TableSpec {
  name: string;
  /** `map` tables serialize a `Record<string,T>`; `array` tables serialize a `T[]`. */
  kind: 'map' | 'array';
  /** Primary-key column names. For `autoSeq` this is implicitly `['seq']`. */
  pk: string[];
  columns: ColumnSpec[];
  computed?: ComputedSpec[];
  /** Add an `ord INTEGER` column used to preserve insertion/enumeration order (default true when not autoSeq). */
  ordinal?: boolean;
  /** Add `extra_json TEXT` for residual fields (default true). */
  extra?: boolean;
  /** Add `archived_at TEXT` and create hot/cold partial indexes. */
  hotCold?: boolean;
  /** Use `seq INTEGER PRIMARY KEY AUTOINCREMENT` as the ordering key (session delivery FIFO tables). */
  autoSeq?: boolean;
  /** Value shape for `map` tables (default `record`). */
  valueShape?: 'record' | 'array';
  /** Column whose value is the object key when rebuilding a `map` (or the group key for `array` shapes). */
  mapKeyColumn?: string;
}

/** The ledger + gateway + session-delivery tables. Order is irrelevant to correctness. */
export const GATEWAY_TABLES: TableSpec[] = [
  // ----- ledger (hot + cold terminal facts) ------------------------------------------------------
  {
    name: 'ledger_jobs', kind: 'map', pk: ['job_id'], hotCold: true, mapKeyColumn: 'job_id',
    columns: [
      { name: 'job_id', type: 'TEXT', field: 'jobId', notNull: true },
      { name: 'origin_session_id', type: 'TEXT', field: 'originSessionId' },
      { name: 'execution_status', type: 'TEXT', field: 'executionStatus' },
      { name: 'updated_at', type: 'TEXT', field: 'updatedAt' },
    ],
  },
  {
    name: 'ledger_attempts', kind: 'map', pk: ['attempt_id'], hotCold: true, mapKeyColumn: 'attempt_id',
    columns: [
      { name: 'attempt_id', type: 'TEXT', field: 'attemptId', notNull: true },
      { name: 'job_id', type: 'TEXT', field: 'jobId' },
      { name: 'submission_status', type: 'TEXT', field: 'submissionStatus' },
      { name: 'execution_status', type: 'TEXT', field: 'executionStatus' },
      { name: 'target_snapshot_json', type: 'TEXT', field: 'targetSnapshot', codec: 'json' },
      { name: 'input_json', type: 'TEXT', field: 'input', codec: 'json' },
      { name: 'backend_run_ref_json', type: 'TEXT', field: 'backendRunRef', codec: 'json' },
      { name: 'result_json', type: 'TEXT', field: 'result', codec: 'json' },
      { name: 'result_history_json', type: 'TEXT', field: 'resultHistory', codec: 'json' },
      { name: 'routing_json', type: 'TEXT', field: 'routing', codec: 'json' },
      { name: 'error_json', type: 'TEXT', field: 'error', codec: 'json' },
    ],
  },
  {
    // Idempotency keys are decoupled from job hot/cold: every row is kept forever. Export regroups
    // them by whether their job is currently hot or cold.
    name: 'ledger_requests', kind: 'map', pk: ['request_key'], mapKeyColumn: 'request_key',
    columns: [
      { name: 'request_key', type: 'TEXT', external: true, notNull: true },
      { name: 'digest', type: 'TEXT', field: 'digest' },
      { name: 'job_id', type: 'TEXT', field: 'jobId' },
      { name: 'attempt_id', type: 'TEXT', field: 'attemptId' },
    ],
  },
  {
    // P1-6 ticket_submit idempotency (separate from dispatch ledger_requests).
    name: 'ledger_ticket_submit_requests', kind: 'map', pk: ['request_key'], mapKeyColumn: 'request_key',
    columns: [
      { name: 'request_key', type: 'TEXT', external: true, notNull: true },
      { name: 'job_id', type: 'TEXT', field: 'jobId' },
      { name: 'step_key', type: 'TEXT', field: 'stepKey' },
      { name: 'round', type: 'INTEGER', field: 'round' },
      { name: 'submission_id', type: 'TEXT', field: 'submissionId' },
      { name: 'revision', type: 'INTEGER', field: 'revision' },
      { name: 'digest', type: 'TEXT', field: 'digest' },
    ],
  },
  {
    name: 'ledger_events', kind: 'array', pk: ['sequence'], hotCold: true, ordinal: true,
    columns: [
      { name: 'sequence', type: 'INTEGER', field: 'sequence', notNull: true },
      { name: 'source_id', type: 'TEXT', field: 'sourceId' },
      { name: 'job_id', type: 'TEXT', field: 'jobId' },
    ],
  },
  {
    name: 'ledger_acceptances', kind: 'map', pk: ['job_id', 'ord'], valueShape: 'array', mapKeyColumn: 'job_id', ordinal: true,
    columns: [
      { name: 'job_id', type: 'TEXT', external: true, notNull: true },
    ],
  },
  {
    name: 'ledger_tickets', kind: 'map', pk: ['job_id'], mapKeyColumn: 'job_id',
    columns: [{ name: 'job_id', type: 'TEXT', external: true, notNull: true }],
  },
  {
    name: 'ledger_handoffs', kind: 'array', pk: ['handoff_id'], ordinal: true,
    columns: [{ name: 'handoff_id', type: 'TEXT', field: 'handoffId', notNull: true }],
  },
  {
    name: 'ledger_conventions', kind: 'array', pk: ['convention_id'], ordinal: true,
    columns: [{ name: 'convention_id', type: 'TEXT', field: 'conventionId', notNull: true }],
  },
  {
    name: 'ledger_artifact_spaces', kind: 'array', pk: ['origin_session_id', 'case_id'], ordinal: true,
    columns: [
      { name: 'origin_session_id', type: 'TEXT', field: 'originSessionId', notNull: true },
      { name: 'case_id', type: 'TEXT', field: 'caseId', notNull: true },
    ],
  },
  {
    name: 'ledger_cases', kind: 'map', pk: ['case_key'], mapKeyColumn: 'case_key',
    columns: [{ name: 'case_key', type: 'TEXT', external: true, notNull: true }],
  },
  {
    name: 'ledger_receipts', kind: 'array', pk: ['receipt_id'], ordinal: true,
    columns: [{ name: 'receipt_id', type: 'TEXT', field: 'receiptId', notNull: true }],
  },
  {
    name: 'ledger_facts', kind: 'array', pk: ['fact_id'], ordinal: true,
    columns: [{ name: 'fact_id', type: 'TEXT', field: 'factId', notNull: true }],
  },
  {
    // Async Todo boards (PR-A), one row per origin session. `hotCold: false` on purpose: v1 has no
    // cold consumer, so the generated DDL must not grow `partition`/`archived_at`. The row envelope
    // (`boardRevision` / `updatedAt` columns over a `board_json` blob) is described by
    // {@link asyncTodoBoardRow}; a mutation writes only the origins it actually changed.
    name: 'ledger_async_todos', kind: 'map', pk: ['origin_session_id'], mapKeyColumn: 'origin_session_id', hotCold: false,
    columns: [
      { name: 'origin_session_id', type: 'TEXT', external: true, notNull: true },
      { name: 'board_revision', type: 'INTEGER', field: 'boardRevision' },
      { name: 'updated_at', type: 'TEXT', field: 'updatedAt' },
      { name: 'board_json', type: 'TEXT', field: 'board_json', codec: 'json' },
    ],
  },

  // ----- gateway wrapper state -------------------------------------------------------------------
  {
    name: 'a2a_jobs', kind: 'array', pk: ['origin_session_id', 'remote', 'task_id'], hotCold: true, ordinal: true,
    columns: [
      { name: 'origin_session_id', type: 'TEXT', field: 'originSessionId', notNull: true },
      { name: 'remote', type: 'TEXT', field: 'remote', notNull: true },
      { name: 'task_id', type: 'TEXT', field: 'taskId', notNull: true },
    ],
    computed: [{ name: 'task_state', type: 'TEXT', compute: record => taskStateOf(record) }],
  },
  {
    name: 'a2a_notices', kind: 'array', pk: ['notice_id'], hotCold: true, ordinal: true,
    columns: [],
    computed: [{ name: 'notice_id', type: 'TEXT', compute: record => noticeIdOf(record) }],
  },
  {
    name: 'execution_notices', kind: 'array', pk: ['notice_id'], hotCold: true, ordinal: true,
    columns: [{ name: 'notice_id', type: 'TEXT', field: 'noticeId', notNull: true }],
  },
  {
    name: 'process_requests', kind: 'array', pk: ['request_id'], hotCold: true, ordinal: true,
    columns: [{ name: 'request_id', type: 'TEXT', field: 'requestId', notNull: true }],
  },
  {
    name: 'execution_cancellations', kind: 'map', pk: ['cancellation_key'], hotCold: true, mapKeyColumn: 'cancellation_key',
    columns: [{ name: 'cancellation_key', type: 'TEXT', external: true, notNull: true }],
  },
  {
    name: 'ppt_delivery_runs', kind: 'map', pk: ['run_key'], hotCold: true, mapKeyColumn: 'run_key',
    columns: [{ name: 'run_key', type: 'TEXT', external: true, notNull: true }],
  },
  {
    name: 'report_review_runs', kind: 'map', pk: ['run_key'], hotCold: true, mapKeyColumn: 'run_key',
    columns: [{ name: 'run_key', type: 'TEXT', external: true, notNull: true }],
  },
  {
    name: 'subscriptions', kind: 'array', pk: ['subscription_id'], ordinal: true,
    columns: [{ name: 'subscription_id', type: 'TEXT', field: 'subscriptionId', notNull: true }],
  },
  {
    name: 'artifact_space_refusals', kind: 'map', pk: ['refusal_key'], mapKeyColumn: 'refusal_key',
    columns: [{ name: 'refusal_key', type: 'TEXT', external: true, notNull: true }],
  },
  {
    name: 'worktree_isolations', kind: 'map', pk: ['isolation_key'], mapKeyColumn: 'isolation_key',
    columns: [{ name: 'isolation_key', type: 'TEXT', external: true, notNull: true }],
  },
  {
    name: 'workspace_activity', kind: 'map', pk: ['activity_key'], mapKeyColumn: 'activity_key',
    columns: [{ name: 'activity_key', type: 'TEXT', external: true, notNull: true }],
  },
  {
    name: 'task_health', kind: 'map', pk: ['health_key'], mapKeyColumn: 'health_key',
    columns: [{ name: 'health_key', type: 'TEXT', external: true, notNull: true }],
  },
  {
    name: 'session_aliases', kind: 'map', pk: ['alias_id'], mapKeyColumn: 'alias_id',
    columns: [
      { name: 'alias_id', type: 'TEXT', external: true, notNull: true },
      { name: 'origin_session_id', type: 'TEXT', field: 'originSessionId', notNull: true },
    ],
  },
  {
    name: 'session_rotations', kind: 'map', pk: ['from_origin_session_id'], mapKeyColumn: 'from_origin_session_id',
    columns: [
      { name: 'from_origin_session_id', type: 'TEXT', external: true, notNull: true },
      { name: 'to_origin_session_id', type: 'TEXT', field: 'toOriginSessionId', notNull: true },
      { name: 'client_request_id', type: 'TEXT', field: 'clientRequestId', notNull: true },
    ],
  },
  {
    name: 'logical_sessions', kind: 'map', pk: ['logical_session_id'], mapKeyColumn: 'logical_session_id',
    columns: [
      { name: 'logical_session_id', type: 'TEXT', external: true, notNull: true },
      { name: 'kind', type: 'TEXT', field: 'kind', notNull: true },
      { name: 'status', type: 'TEXT', field: 'status', notNull: true },
    ],
  },
  {
    name: 'session_shell_index', kind: 'map', pk: ['shell_id'], mapKeyColumn: 'shell_id',
    columns: [
      { name: 'shell_id', type: 'TEXT', external: true, notNull: true },
      { name: 'logical_session_id', type: 'TEXT', field: 'logicalSessionId', notNull: true },
    ],
  },

  // ----- session delivery (host-owned conversation queues) ---------------------------------------
  {
    name: 'session_bindings', kind: 'array', pk: ['origin_session_id'], ordinal: true,
    columns: [
      { name: 'origin_session_id', type: 'TEXT', field: 'originSessionId', notNull: true },
      { name: 'host', type: 'TEXT', field: 'host' },
      { name: 'session_id', type: 'TEXT', field: 'sessionId' },
    ],
  },
  {
    name: 'session_deliveries', kind: 'array', pk: ['seq'], autoSeq: true,
    columns: [
      { name: 'origin_session_id', type: 'TEXT', field: 'originSessionId' },
      { name: 'message_id', type: 'TEXT', field: 'messageId' },
      { name: 'status', type: 'TEXT', field: 'status' },
    ],
  },
  {
    name: 'session_target_deliveries', kind: 'array', pk: ['seq'], autoSeq: true,
    columns: [
      { name: 'target_key', type: 'TEXT', field: 'targetKey' },
      { name: 'message_id', type: 'TEXT', field: 'messageId' },
      { name: 'status', type: 'TEXT', field: 'status' },
    ],
  },
  {
    // Durable audit trail of controlled host-entry migrations. Additive at SQLITE_SCHEMA_VERSION = 1
    // (CREATE TABLE IF NOT EXISTS), so an existing database opens without a version bump.
    name: 'session_host_migrations', kind: 'array', pk: ['seq'], autoSeq: true,
    columns: [
      { name: 'migration_id', type: 'TEXT', field: 'migrationId', notNull: true },
      { name: 'host', type: 'TEXT', field: 'host' },
      { name: 'migrated_at', type: 'TEXT', field: 'migratedAt' },
    ],
  },
];

/** Encode `shellId -> logicalSessionId` into row records for the `session_shell_index` table. */
export function shellIndexToRows(index: Record<string, string>): Record<string, { logicalSessionId: string }> {
  const rows: Record<string, { logicalSessionId: string }> = {};
  for (const [shellId, logicalSessionId] of Object.entries(index)) {
    rows[shellId] = { logicalSessionId };
  }
  return rows;
}

/** Decode `session_shell_index` row records back into `shellId -> logicalSessionId`. */
export function shellIndexFromRows(rows: Record<string, unknown>): Record<string, string> {
  const index: Record<string, string> = {};
  for (const [shellId, value] of Object.entries(rows)) {
    if (typeof value === 'string') index[shellId] = value;
    else if (value && typeof value === 'object' && typeof (value as { logicalSessionId?: unknown }).logicalSessionId === 'string') {
      index[shellId] = (value as { logicalSessionId: string }).logicalSessionId;
    }
  }
  return index;
}

/** A redundant column that lets read paths skip `Task.fromJSON` just to learn a job's state. */
function taskStateOf(record: Record<string, unknown>): SqlValue {
  const task = record.task as { status?: { state?: unknown } } | undefined;
  const state = task?.status?.state;
  return typeof state === 'string' ? state : 'TASK_STATE_UNSPECIFIED';
}

/** The stable notice id lives inside `record.notice`; keep it as a real column for cheap lookups. */
export function noticeIdOf(record: Record<string, unknown>): SqlValue {
  const notice = record.notice as { noticeId?: unknown; id?: unknown } | undefined;
  const id = notice?.noticeId ?? notice?.id;
  return typeof id === 'string' ? id : null;
}

/**
 * The stored envelope of one `ledger_async_todos` row: the queryable revision/timestamp columns plus
 * the board itself in `board_json`. The origin key comes from the external map key, so it is repeated
 * here only so the residual `extra_json` of a hand-written row stays readable.
 */
export interface AsyncTodoBoardRow {
  originSessionId: string;
  boardRevision: number;
  updatedAt: string;
  board_json: AsyncTodoBoard;
}

/** Wrap one board for row encoding. */
export function asyncTodoBoardRow(originSessionId: string, board: AsyncTodoBoard): AsyncTodoBoardRow {
  return { originSessionId, boardRevision: board.boardRevision, updatedAt: board.updatedAt, board_json: board };
}

/** Unwrap one stored row back to its board; a row without `board_json` is corrupt, not an empty board. */
export function asyncTodoBoardOf(record: Record<string, unknown>): AsyncTodoBoard {
  const board = record.board_json;
  if (!board || typeof board !== 'object') throw new Error('ledger_async_todos row has no board_json');
  const decoded = board as AsyncTodoBoard;
  const key = typeof record.originSessionId === 'string' ? record.originSessionId : undefined;
  if (key !== undefined && decoded.originSessionId !== key) {
    throw new Error(`ledger_async_todos row origin mismatch: key ${key} vs board ${String(decoded.originSessionId)}`);
  }
  return decoded;
}

const TABLE_BY_NAME = new Map(GATEWAY_TABLES.map(spec => [spec.name, spec]));
export const gatewayTable = (name: string): TableSpec => {
  const spec = TABLE_BY_NAME.get(name);
  if (!spec) throw new Error(`Unknown gateway SQLite table: ${name}`);
  return spec;
};

/**
 * An `array` table whose rows are split into hot (`archived_at IS NULL`) and cold (`archived_at IS
 * NOT NULL`) partitions. These two partitions are *independent* snapshots: the same logical id can
 * legitimately appear in both (e.g. a gateway execution notice that was copied into the archive but
 * kept hot). A natural-key PRIMARY KEY + `INSERT OR REPLACE` would silently collapse those two rows,
 * so for these tables we key rows by `(partition, ord)` (see {@link effectivePrimaryKey}) instead of
 * the natural id, letting both partitions — and duplicate natural ids within one partition — coexist
 * while still giving every row a clear, stable index position.
 */
const isArrayHotCold = (spec: TableSpec): boolean => spec.kind === 'array' && spec.hotCold === true;

/**
 * The effective physical PRIMARY KEY for a table.
 *
 * Every hot/cold table (`map` or `array`) additionally keys on the explicit `partition` column
 * (`'hot' | 'cold'`, derived from `archived_at`). Without it, `map` tables like `ledger_jobs`/
 * `ledger_attempts` would use a single natural-key PRIMARY KEY and `INSERT OR REPLACE`, so a hot row
 * would silently overwrite the cold row with the same id and the archive export would lose records.
 * `map` hot/cold tables therefore use `(naturalKey..., partition)`; hot/cold `array` tables use
 * `(partition, ord)` so the natural id is never a uniqueness constraint and nothing is dropped.
 */
function effectivePrimaryKey(spec: TableSpec): string[] {
  if (spec.autoSeq) return [];
  if (spec.hotCold) return spec.kind === 'map' ? [...spec.pk, 'partition'] : ['partition', 'ord'];
  return spec.pk;
}

/** The ordered list of columns an insert writes (excludes the auto-increment `seq`). */
export function canonicalInsertColumns(spec: TableSpec): string[] {
  const columns: string[] = spec.columns.map(column => column.name);
  for (const computed of spec.computed ?? []) columns.push(computed.name);
  if (!spec.autoSeq && spec.ordinal !== false) columns.push('ord');
  if (spec.extra !== false) columns.push('extra_json');
  // `partition` must be listed before `archived_at`; {@link buildRowValues} fills both from the same
  // `archivedAt` option so the physical partition always agrees with the archive timestamp.
  if (spec.hotCold) { columns.push('partition'); columns.push('archived_at'); }
  return columns;
}

/**
 * `INSERT` statement for one table. `OR REPLACE` keeps map inserts idempotent; for hot/cold `map`
 * tables the primary key now includes `partition`, so a hot row only replaces a row in the *same*
 * partition and can never overwrite its cold twin. Hot/cold `array` partitions use a plain `INSERT`
 * (their key is `(partition, ord)`, already unique per insert), so nothing is silently collapsed.
 */
export function insertSql(spec: TableSpec): string {
  const columns = canonicalInsertColumns(spec);
  const verb = isArrayHotCold(spec) ? 'INSERT' : 'INSERT OR REPLACE';
  return `${verb} INTO ${spec.name} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`;
}

const encodeValue = (value: unknown, codec: Codec = 'raw'): SqlValue => {
  if (value === undefined) return null;
  if (codec === 'json') return JSON.stringify(value);
  if (codec === 'bool') return value ? 1 : 0;
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'bigint') return value;
  return JSON.stringify(value);
};

const decodeValue = (value: unknown, codec: Codec = 'raw'): unknown => {
  if (value === null || value === undefined) return undefined;
  if (codec === 'json') return JSON.parse(String(value));
  if (codec === 'bool') return Boolean(value);
  return value;
};

export interface RowBuildOptions {
  /** Value of the map key, for external-key columns. */
  externalKey?: string | null;
  /** Position used by the `ord` column. */
  ord?: number;
  /** `archived_at` value for hot/cold tables (`null` for hot rows). */
  archivedAt?: string | null;
}

/** Build the ordered values for {@link insertSql} from one record. */
export function buildRowValues(spec: TableSpec, record: Record<string, unknown>, options: RowBuildOptions = {}): SqlValue[] {
  const consumed = new Set<string>();
  const explicit = new Map<string, SqlValue>();
  for (const column of spec.columns) {
    // External (map-key) columns are JSON-encoded so a key containing a NUL byte (the ledger's
    // `origin\u0000caseId` case key) is not truncated by SQLite's TEXT handling.
    if (column.external) { explicit.set(column.name, JSON.stringify(String(options.externalKey ?? ''))); continue; }
    if (column.field === undefined) continue;
    explicit.set(column.name, encodeValue(record[column.field], column.codec));
    consumed.add(column.field);
  }
  const computed = new Map<string, SqlValue>();
  for (const spec2 of spec.computed ?? []) computed.set(spec2.name, spec2.compute(record));

  let extraJson: SqlValue = null;
  if (spec.extra !== false) {
    const residual: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) if (!consumed.has(key)) residual[key] = value;
    extraJson = JSON.stringify(residual);
  }

  const values: SqlValue[] = [];
  const partition = (options.archivedAt ?? null) === null ? 'hot' : 'cold';
  for (const column of canonicalInsertColumns(spec)) {
    if (column === 'ord') values.push(options.ord ?? 0);
    else if (column === 'extra_json') values.push(extraJson);
    else if (column === 'archived_at') values.push(options.archivedAt ?? null);
    else if (column === 'partition') values.push(partition);
    else if (computed.has(column)) values.push(computed.get(column)!);
    else values.push(explicit.get(column) ?? null);
  }
  return values;
}

/** Reconstruct a record from one stored row. */
export function rowToRecord(spec: TableSpec, row: Record<string, unknown>): Record<string, unknown> {
  const record: Record<string, unknown> = row.extra_json
    ? JSON.parse(String(row.extra_json)) as Record<string, unknown>
    : {};
  for (const column of spec.columns) {
    if (column.external || column.field === undefined) continue;
    const decoded = decodeValue(row[column.name], column.codec);
    if (decoded !== undefined) record[column.field] = decoded;
  }
  return record;
}

/** The key used to rebuild a `map` table's object, or the group key of an `array`-valued map. */
export function rowMapKey(spec: TableSpec, row: Record<string, unknown>): string {
  if (!spec.mapKeyColumn) throw new Error(`Table ${spec.name} has no map key column`);
  const raw = row[spec.mapKeyColumn];
  const column = spec.columns.find(candidate => candidate.name === spec.mapKeyColumn);
  // External keys are stored JSON-encoded (see buildRowValues); field-backed keys are stored raw.
  if (column?.external) return JSON.parse(String(raw)) as string;
  return String(raw);
}

function columnDefinition(spec: TableSpec, column: ColumnSpec): string {
  let definition = `${column.name} ${column.type}`;
  // Only a single-column primary key is declared inline; composite keys are added as a table
  // constraint in {@link createTableSql}. Hot/cold tables always have a composite key.
  const pk = effectivePrimaryKey(spec);
  if (pk.length === 1 && pk[0] === column.name) definition += ' PRIMARY KEY';
  if (column.notNull) definition += ' NOT NULL';
  return definition;
}

/** Compose the `CREATE TABLE` DDL for one table. */
export function createTableSql(spec: TableSpec): string {
  const lines: string[] = [];
  if (spec.autoSeq) lines.push('seq INTEGER PRIMARY KEY AUTOINCREMENT');
  for (const column of spec.columns) lines.push(columnDefinition(spec, column));
  const pk = effectivePrimaryKey(spec);
  for (const computed of spec.computed ?? []) {
    let definition = `${computed.name} ${computed.type}`;
    if (pk.length === 1 && pk[0] === computed.name) definition += ' PRIMARY KEY';
    lines.push(definition);
  }
  if (!spec.autoSeq && spec.ordinal !== false) lines.push('ord INTEGER NOT NULL');
  if (spec.extra !== false) lines.push('extra_json TEXT');
  if (spec.hotCold) lines.push('partition TEXT NOT NULL', 'archived_at TEXT');
  if (pk.length > 1) lines.push(`PRIMARY KEY (${pk.join(', ')})`);
  return `CREATE TABLE IF NOT EXISTS ${spec.name} (\n  ${lines.join(',\n  ')}\n) STRICT`;
}

const META_TABLE_SQL = 'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT';

export function getMeta(db: GatewaySqliteDatabase, key: string): string | undefined {
  const row = db.get('SELECT value FROM meta WHERE key = ?', key);
  return row ? String(row.value) : undefined;
}

export function setMeta(db: GatewaySqliteDatabase, key: string, value: string): void {
  db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
}

/**
 * Create every table and partial index (idempotent) and record the schema version. Refuses to run
 * against a database written by a different schema version rather than silently migrating.
 */
export function applyGatewaySqliteSchema(db: GatewaySqliteDatabase): void {
  db.transaction(() => {
    db.exec(META_TABLE_SQL);
    for (const spec of GATEWAY_TABLES) {
      db.exec(createTableSql(spec));
      if (spec.hotCold) {
        const keyColumn = spec.autoSeq ? 'seq' : spec.pk[0]!;
        db.exec(`CREATE INDEX IF NOT EXISTS idx_${spec.name}_hot ON ${spec.name} (${keyColumn}) WHERE archived_at IS NULL`);
        db.exec(`CREATE INDEX IF NOT EXISTS idx_${spec.name}_cold ON ${spec.name} (${keyColumn}) WHERE archived_at IS NOT NULL`);
      }
    }
    // Secondary indexes for the runtime read paths (cold point lookups by job, replay by request
    // key, origin-scoped listings). Idempotent and purely additive: no table shape or schema version
    // change, so the offline migrate/verify/export tools and the live `storageBackend: 'sqlite'`
    // writer agree on one physical layout.
    db.exec('CREATE INDEX IF NOT EXISTS idx_ledger_attempts_job ON ledger_attempts (job_id, partition)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_ledger_events_job ON ledger_events (job_id, partition, ord)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_ledger_jobs_origin ON ledger_jobs (origin_session_id, partition)');
    // PR-T1: the task-topology telemetry edges. Purely additive and deliberately NOT part of
    // `GATEWAY_TABLES`: that array drives the offline migrate/verify/export row mapping and its row
    // counts, and the telemetry table is an independent append-only sink with no JSON counterpart to
    // import or export. Keeping it out preserves `SQLITE_SCHEMA_VERSION = 1` and every existing
    // migration/verification assertion, while still letting the live writer persist edges in the
    // same database file.
    db.exec(`CREATE TABLE IF NOT EXISTS telemetry_edges (
  edge_id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  confidence TEXT NOT NULL,
  from_session_id TEXT,
  from_job_id TEXT,
  from_attempt_id TEXT,
  to_session_id TEXT,
  to_job_id TEXT,
  to_attempt_id TEXT,
  notice_id TEXT,
  message_id TEXT,
  handoff_id TEXT,
  latency_ms INTEGER,
  recorded_at TEXT NOT NULL
) STRICT`);
    db.exec('CREATE INDEX IF NOT EXISTS idx_telemetry_edges_trace ON telemetry_edges (trace_id, recorded_at)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_telemetry_edges_recorded ON telemetry_edges (recorded_at)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_telemetry_edges_from_job ON telemetry_edges (from_job_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_telemetry_edges_to_job ON telemetry_edges (to_job_id)');
    const current = getMeta(db, 'schema_version');
    if (current !== undefined && current !== String(SQLITE_SCHEMA_VERSION)) {
      throw new Error(`Unsupported gateway SQLite schema version: found ${current}, expected ${SQLITE_SCHEMA_VERSION}`);
    }
    setMeta(db, 'schema_version', String(SQLITE_SCHEMA_VERSION));
  });
}
