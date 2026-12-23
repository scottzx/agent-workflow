/**
 * SQLite-backed {@link SessionDeliveryStore} for the durable admission queues.
 *
 * This module is the only session-delivery code that reaches `node:sqlite` (through `sqlite-db.ts`),
 * and it is only ever loaded lazily and synchronously by `session-delivery.ts` when the gateway is
 * configured with `storageBackend: 'sqlite'`. The default `'json'` path never imports this file, so a
 * plain `a2a` command never pays the `ExperimentalWarning` on stderr.
 *
 * Physical layout reuses the shared `sqlite-schema.ts` DDL for `session_bindings`,
 * `session_deliveries` and `session_target_deliveries`; the two delivery tables keep a monotonic
 * `seq` so FIFO order survives a restart. The store keeps the full retained history in memory (the
 * JSON backend always did) but answers `/health` from incremental O(1) counters instead of scanning
 * hundreds of accepted rows on every probe.
 *
 * Pilot rollback boundary (PR-C2): for the duration of the pilot the `SessionDelivery` durable queues
 * are written to their own `session-delivery.sqlite` and are NOT mirrored back into
 * `session-delivery.json`. If the gateway is switched back to `storageBackend: 'json'`, it resumes
 * from the last `session-delivery.json` snapshot taken before the pilot — deliveries admitted while
 * SQLite was active live only in the SQLite file. Unifying the whole gateway state into one
 * `gateway.sqlite` and shipping the `export-json` rollback path lands in PR-C3.
 *
 * Correctness of the incremental state: every write path keeps the in-memory arrays, the O(1) counters
 * and SQLite in lockstep. Inside a transaction the counter deltas are *staged* and only applied after
 * the outermost `COMMIT` succeeds, while memory mutations record undo operations that are reversed if
 * the transaction rolls back (BEGIN/statement/COMMIT failure). A single-statement write updates memory
 * only after SQLite accepted it. Any failure flips `healthy` to false so `/health` fails closed, exactly
 * like `JsonSessionDeliveryStore`.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { openGatewaySqlite, type GatewaySqliteDatabase } from './sqlite-db.js';
import {
  SQLITE_SCHEMA_VERSION, buildRowValues, canonicalInsertColumns, createTableSql, gatewayTable, getMeta, insertSql,
  rowToRecord, setMeta, type SqlValue,
} from './sqlite-schema.js';
import {
  normalizeLoadedSessionDeliveryState, parseSessionDeliveryState,
  type Delivery, type SessionDeliveryCounts, type SessionDeliveryState, type SessionDeliveryStatus,
  type SessionHostMigration,
  type SessionDeliveryStore, type SessionDeliverySummary, type StoredBinding, type TargetDelivery,
} from './session-delivery.js';

export interface SqliteSessionDeliveryStoreOptions {
  directory?: string;
  db?: GatewaySqliteDatabase;
  dbPath?: string;
}

const SESSION_TABLES = ['session_bindings', 'session_deliveries', 'session_target_deliveries', 'session_host_migrations'] as const;
const DATABASE_FILENAME = 'session-delivery.sqlite';
/** Meta marker proving `session-delivery.json` was already imported, so it is never re-imported. */
const IMPORT_META_KEY = 'session_delivery_imported_at';
const DELIVERY_STATUSES: readonly SessionDeliveryStatus[] = ['pending', 'dispatching', 'retrying', 'accepted', 'unknown', 'rejected'];
const VALID_STATUSES = new Set<string>(DELIVERY_STATUSES);

const emptyCounts = (): SessionDeliveryCounts => ({ total: 0, pending: 0, dispatching: 0, retrying: 0, accepted: 0, unknown: 0, rejected: 0 });
const deliveryKey = (originSessionId: string, messageId: string): string => JSON.stringify([originSessionId, messageId]);
const targetKey = (targetKeyValue: string, messageId: string): string => JSON.stringify([targetKeyValue, messageId]);

type BlockedCounts = Map<string, { unknown: number; rejected: number }>;
/** Track which scopes (origins/targets) currently have a blocked admission so `blockedOrigins`/`blockedTargets` stay O(1). */
function applyBlocked(blocked: BlockedCounts, set: Set<string>, scope: string, status: SessionDeliveryStatus, delta: 1 | -1): void {
  if (status !== 'unknown' && status !== 'rejected') return;
  const counts = blocked.get(scope) ?? { unknown: 0, rejected: 0 };
  counts[status] += delta;
  if (counts.unknown <= 0 && counts.rejected <= 0) set.delete(scope); else set.add(scope);
  blocked.set(scope, counts);
}

/** Per-store-transaction staging: staged counter deltas and memory undo operations. */
interface TxFrame {
  counterOps: Array<() => void>;
  undoOps: Array<() => void>;
}

export class SqliteSessionDeliveryStore implements SessionDeliveryStore {
  private readonly db: GatewaySqliteDatabase;
  private readonly ownsDb: boolean;
  private readonly directory?: string;
  private state: SessionDeliveryState = { version: 1, bindings: [], deliveries: [], targetDeliveries: [] };
  private storageFailed = false;
  private closed = false;

  private bindingCount = 0;
  private nextBindingOrd = 0;
  private readonly bindingByOrigin = new Map<string, StoredBinding>();
  private readonly deliveryByKey = new Map<string, Delivery>();
  private readonly targetDeliveryByKey = new Map<string, TargetDelivery>();
  private readonly deliveryStatusByKey = new Map<string, SessionDeliveryStatus>();
  private readonly targetStatusByKey = new Map<string, SessionDeliveryStatus>();
  private readonly deliveryCounts = emptyCounts();
  private readonly targetCounts = emptyCounts();
  private readonly deliveryBlocked: BlockedCounts = new Map();
  private readonly targetBlocked: BlockedCounts = new Map();
  private readonly blockedOrigins = new Set<string>();
  private readonly blockedTargets = new Set<string>();

  /** Depth of nested `transaction()` calls; mirrors the nested savepoints in `sqlite-db.ts`. */
  private txDepth = 0;
  private readonly txFrames: TxFrame[] = [];

  constructor(options: SqliteSessionDeliveryStoreOptions) {
    if (!options.db && !options.dbPath && !(typeof options.directory === 'string' && options.directory.trim())) {
      throw new Error('SqliteSessionDeliveryStore requires one of db, dbPath, or directory');
    }
    this.directory = options.directory;
    this.db = options.db ?? openGatewaySqlite(options.dbPath ?? path.join(options.directory!, DATABASE_FILENAME));
    this.ownsDb = !options.db;
    this.createTables();

    let state: SessionDeliveryState;
    const jsonPath = options.directory ? path.join(options.directory, 'session-delivery.json') : undefined;
    const alreadyImported = Boolean(getMeta(this.db, IMPORT_META_KEY) ?? getMeta(this.db, 'migration_receipt'));
    if (jsonPath && existsSync(jsonPath)) {
      if (!alreadyImported && this.tablesEmpty()) {
        // First launch on a state directory written by the JSON backend: import once, in array order so
        // autoincrement `seq` preserves FIFO exactly, and stamp the import marker in the same transaction
        // so a later restart can never resurrect the (possibly stale) source queue. The file is read-only.
        const parsed = parseSessionDeliveryState(JSON.parse(readFileSync(jsonPath, 'utf8')));
        normalizeLoadedSessionDeliveryState(parsed);
        this.db.transaction(() => {
          this.importState(parsed);
          setMeta(this.db, IMPORT_META_KEY, new Date().toISOString());
        });
        state = parsed;
      } else if (!alreadyImported) {
        // SQLite already holds session data but nothing records an import. Silently ignoring the JSON file
        // (or re-importing over existing rows) would lose whichever side the operator meant to keep.
        throw new Error(
          'Refusing to import session-delivery.json: the SQLite session tables already contain data but no ' +
          `import marker (${IMPORT_META_KEY}) is recorded. Resolve the conflicting state explicitly before starting the gateway.`,
        );
      } else {
        state = this.loadState();
        this.persistFixups(normalizeLoadedSessionDeliveryState(state));
      }
    } else {
      state = this.loadState();
      this.persistFixups(normalizeLoadedSessionDeliveryState(state));
    }
    this.state = state;
    this.buildCounters();
  }

  get healthy(): boolean { return !this.storageFailed; }

  private assertOpen(): void {
    if (this.closed) throw new Error('Session delivery is closed');
    if (this.storageFailed) throw new Error('Session delivery storage is unavailable; repair storage and restart the gateway');
  }

  private createTables(): void {
    this.db.transaction(() => {
      this.db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT');
      for (const table of SESSION_TABLES) this.db.exec(createTableSql(gatewayTable(table)));
      const current = getMeta(this.db, 'schema_version');
      if (current !== undefined && current !== String(SQLITE_SCHEMA_VERSION)) {
        throw new Error(`Unsupported gateway SQLite schema version: found ${current}, expected ${SQLITE_SCHEMA_VERSION}`);
      }
      setMeta(this.db, 'schema_version', String(SQLITE_SCHEMA_VERSION));
    });
  }

  private tableCount(table: string): number {
    const row = this.db.get(`SELECT COUNT(*) AS c FROM ${table}`);
    return Number((row?.c as number | bigint | undefined) ?? 0);
  }

  private tablesEmpty(): boolean {
    return SESSION_TABLES.every(table => this.tableCount(table) === 0);
  }

  private importState(state: SessionDeliveryState): void {
    const bindingsSpec = gatewayTable('session_bindings');
    const bindingStatement = this.db.prepare(insertSql(bindingsSpec));
    state.bindings.forEach((binding, index) => bindingStatement.run(...buildRowValues(bindingsSpec, binding as unknown as Record<string, unknown>, { ord: index })));
    this.insertAll('session_deliveries', state.deliveries);
    this.insertAll('session_target_deliveries', state.targetDeliveries);
    if (state.hostMigrations?.length) this.insertAll('session_host_migrations', state.hostMigrations);
  }

  private insertAll(table: string, records: readonly object[]): void {
    if (!records.length) return;
    const spec = gatewayTable(table);
    const statement = this.db.prepare(insertSql(spec));
    for (const record of records) statement.run(...buildRowValues(spec, record as Record<string, unknown>));
  }

  private loadState(): SessionDeliveryState {
    const bindings = this.db.all('SELECT * FROM session_bindings ORDER BY ord')
      .map(row => rowToRecord(gatewayTable('session_bindings'), row) as unknown as StoredBinding);
    const deliveries = this.db.all('SELECT * FROM session_deliveries ORDER BY seq')
      .map(row => {
        const record = rowToRecord(gatewayTable('session_deliveries'), row) as unknown as Delivery;
        this.assertValidStatus('session_deliveries', record);
        return record;
      });
    const targetDeliveries = this.db.all('SELECT * FROM session_target_deliveries ORDER BY seq')
      .map(row => {
        const record = rowToRecord(gatewayTable('session_target_deliveries'), row) as unknown as TargetDelivery;
        this.assertValidStatus('session_target_deliveries', record);
        return record;
      });
    const hostMigrations = this.db.all('SELECT * FROM session_host_migrations ORDER BY seq')
      .map(row => rowToRecord(gatewayTable('session_host_migrations'), row) as unknown as SessionHostMigration);
    return { version: 1, bindings, deliveries, targetDeliveries, hostMigrations };
  }

  /** Fail closed on a row whose `status` is outside the legal enum, instead of counting it into `NaN`. */
  private assertValidStatus(table: string, record: { status?: unknown }): void {
    const status = record.status;
    if (typeof status !== 'string' || !VALID_STATUSES.has(status)) {
      throw new Error(`Corrupt ${table} row: invalid delivery status ${JSON.stringify(status)}; refusing to start the gateway with unusable delivery counters`);
    }
  }

  /** Persist the loader-time fixups (crashed `dispatching` -> `unknown`, empty correlations dropped). */
  private persistFixups(changed: { deliveries: Delivery[]; targets: TargetDelivery[] }): void {
    if (!changed.deliveries.length && !changed.targets.length) return;
    this.db.transaction(() => {
      for (const delivery of changed.deliveries) this.updateRow('session_deliveries', delivery, 'origin_session_id', 'message_id', delivery.originSessionId, delivery.messageId);
      for (const delivery of changed.targets) this.updateRow('session_target_deliveries', delivery, 'target_key', 'message_id', delivery.targetKey, delivery.messageId);
    });
  }

  /** Build the O(1) counters, lookup maps, and monotonic binding ord cursor once from the retained state. */
  private buildCounters(): void {
    this.bindingCount = this.state.bindings.length;
    this.bindingByOrigin.clear();
    for (const binding of this.state.bindings) this.bindingByOrigin.set(binding.originSessionId, binding);
    const maxOrdRow = this.db.get('SELECT COALESCE(MAX(ord), -1) AS m FROM session_bindings');
    this.nextBindingOrd = Math.max(this.state.bindings.length, Number((maxOrdRow?.m as number | bigint | undefined) ?? -1) + 1);

    Object.assign(this.deliveryCounts, emptyCounts());
    this.deliveryByKey.clear();
    this.deliveryStatusByKey.clear(); this.deliveryBlocked.clear(); this.blockedOrigins.clear();
    for (const delivery of this.state.deliveries) {
      const key = deliveryKey(delivery.originSessionId, delivery.messageId);
      this.deliveryByKey.set(key, delivery);
      this.deliveryCounts.total += 1; this.deliveryCounts[delivery.status] += 1;
      this.deliveryStatusByKey.set(key, delivery.status);
      applyBlocked(this.deliveryBlocked, this.blockedOrigins, delivery.originSessionId, delivery.status, 1);
    }

    Object.assign(this.targetCounts, emptyCounts());
    this.targetDeliveryByKey.clear();
    this.targetStatusByKey.clear(); this.targetBlocked.clear(); this.blockedTargets.clear();
    for (const delivery of this.state.targetDeliveries) {
      const key = targetKey(delivery.targetKey, delivery.messageId);
      this.targetDeliveryByKey.set(key, delivery);
      this.targetCounts.total += 1; this.targetCounts[delivery.status] += 1;
      this.targetStatusByKey.set(key, delivery.status);
      applyBlocked(this.targetBlocked, this.blockedTargets, delivery.targetKey, delivery.status, 1);
    }
  }

  private insertRow(table: string, record: object, ord?: number): void {
    const spec = gatewayTable(table);
    const statement = this.db.prepare(insertSql(spec));
    statement.run(...buildRowValues(spec, record as Record<string, unknown>, ord === undefined ? {} : { ord }));
  }

  private updateRow(table: string, record: object, whereColumn: string, whereIdColumn: string, whereValue: string, whereId: string): void {
    const spec = gatewayTable(table);
    const columns = canonicalInsertColumns(spec);
    const values = buildRowValues(spec, record as Record<string, unknown>);
    const byColumn = new Map(columns.map((column, index) => [column, values[index]] as const));
    this.db.run(
      `UPDATE ${table} SET status = ?, extra_json = ? WHERE ${whereColumn} = ? AND ${whereIdColumn} = ?`,
      (byColumn.get('status') ?? null) as SqlValue,
      (byColumn.get('extra_json') ?? null) as SqlValue,
      whereValue,
      whereId,
    );
  }

  /** Record an in-memory rollback step; only meaningful inside a store transaction. */
  private recordUndo(fn: () => void): void {
    if (this.txFrames.length) this.txFrames[this.txFrames.length - 1]!.undoOps.push(fn);
  }

  /** Stage a counter/blocked-set delta; apply it immediately when running outside a transaction. */
  private stageCounter(fn: () => void): void {
    if (this.txFrames.length) this.txFrames[this.txFrames.length - 1]!.counterOps.push(fn);
    else fn();
  }

  /** Update a status map now (so later deltas in the same transaction read the right previous value), undoing it on rollback. */
  private noteStatus(statusByKey: Map<string, SessionDeliveryStatus>, key: string, status: SessionDeliveryStatus): void {
    if (this.txFrames.length) {
      const had = statusByKey.has(key);
      const previous = statusByKey.get(key);
      this.txFrames[this.txFrames.length - 1]!.undoOps.push(() => {
        if (had) statusByKey.set(key, previous!); else statusByKey.delete(key);
      });
    }
    statusByKey.set(key, status);
  }

  /** Update an in-memory lookup map now (visible to later reads in the same tx), undoing it on rollback. */
  private noteMapSet<V>(map: Map<string, V>, key: string, value: V): void {
    if (this.txFrames.length) {
      const had = map.has(key);
      const previous = map.get(key);
      this.recordUndo(() => { if (had) map.set(key, previous!); else map.delete(key); });
    }
    map.set(key, value);
  }

  /** Delete from an in-memory lookup map now (visible to later reads in the same tx), undoing it on rollback. */
  private noteMapDelete<V>(map: Map<string, V>, key: string): void {
    if (this.txFrames.length) {
      const had = map.has(key);
      const previous = map.get(key);
      this.recordUndo(() => { if (had) map.set(key, previous!); else map.delete(key); });
    }
    map.delete(key);
  }

  loadBindings(): StoredBinding[] { return this.state.bindings; }

  findBinding(originSessionId: string): StoredBinding | undefined { return this.bindingByOrigin.get(originSessionId); }

  upsertBinding(binding: StoredBinding): void {
    this.assertOpen();
    const spec = gatewayTable('session_bindings');
    const columns = canonicalInsertColumns(spec);
    const previous = this.bindingByOrigin.get(binding.originSessionId);
    if (previous) {
      const values = buildRowValues(spec, binding as unknown as Record<string, unknown>, { ord: 0 });
      const byColumn = new Map(columns.map((column, index) => [column, values[index]] as const));
      try {
        this.db.run('UPDATE session_bindings SET host = ?, session_id = ?, extra_json = ? WHERE origin_session_id = ?',
          (byColumn.get('host') ?? null) as SqlValue, (byColumn.get('session_id') ?? null) as SqlValue,
          (byColumn.get('extra_json') ?? null) as SqlValue, binding.originSessionId);
      } catch (error) {
        this.storageFailed = true;
        throw error;
      }
      const index = this.state.bindings.indexOf(previous);
      if (index >= 0) {
        this.state.bindings[index] = binding;
        this.recordUndo(() => { const at = this.state.bindings.indexOf(binding); if (at >= 0) this.state.bindings[at] = previous; });
      }
      this.noteMapSet(this.bindingByOrigin, binding.originSessionId, binding);
    } else {
      const ord = this.nextBindingOrd;
      const values = buildRowValues(spec, binding as unknown as Record<string, unknown>, { ord });
      try {
        this.db.prepare(insertSql(spec)).run(...values);
      } catch (error) {
        this.storageFailed = true;
        throw error;
      }
      this.nextBindingOrd = ord + 1;
      this.recordUndo(() => { this.nextBindingOrd = ord; });
      this.state.bindings.push(binding);
      this.recordUndo(() => { const at = this.state.bindings.lastIndexOf(binding); if (at >= 0) this.state.bindings.splice(at, 1); });
      this.noteMapSet(this.bindingByOrigin, binding.originSessionId, binding);
      this.stageCounter(() => { this.bindingCount += 1; });
    }
  }

  findDelivery(originSessionId: string, messageId: string): Delivery | undefined {
    return this.deliveryByKey.get(deliveryKey(originSessionId, messageId));
  }

  insertDelivery(delivery: Delivery): void {
    this.assertOpen();
    try { this.insertRow('session_deliveries', delivery); } catch (error) { this.storageFailed = true; throw error; }
    this.state.deliveries.push(delivery);
    this.recordUndo(() => { const at = this.state.deliveries.lastIndexOf(delivery); if (at >= 0) this.state.deliveries.splice(at, 1); });
    const key = deliveryKey(delivery.originSessionId, delivery.messageId);
    const status = delivery.status;
    this.noteMapSet(this.deliveryByKey, key, delivery);
    this.noteStatus(this.deliveryStatusByKey, key, status);
    this.stageCounter(() => {
      this.deliveryCounts.total += 1; this.deliveryCounts[status] += 1;
      applyBlocked(this.deliveryBlocked, this.blockedOrigins, delivery.originSessionId, status, 1);
    });
  }

  updateDeliveries(deliveries: readonly Delivery[]): void {
    this.assertOpen();
    for (const delivery of deliveries) {
      try {
        this.updateRow('session_deliveries', delivery, 'origin_session_id', 'message_id', delivery.originSessionId, delivery.messageId);
      } catch (error) { this.storageFailed = true; throw error; }
      this.recordStatusChange(this.deliveryCounts, this.deliveryStatusByKey, this.deliveryBlocked, this.blockedOrigins,
        deliveryKey(delivery.originSessionId, delivery.messageId), delivery.originSessionId, delivery.status);
    }
  }

  listActiveDeliveries(): Delivery[] { return this.state.deliveries; }
  listDeliveriesByOrigin(originSessionId: string): Delivery[] { return this.state.deliveries.filter(value => value.originSessionId === originSessionId); }

  findTargetDelivery(key: string, messageId: string): TargetDelivery | undefined {
    return this.targetDeliveryByKey.get(targetKey(key, messageId));
  }

  insertTargetDelivery(delivery: TargetDelivery): void {
    this.assertOpen();
    try { this.insertRow('session_target_deliveries', delivery); } catch (error) { this.storageFailed = true; throw error; }
    this.state.targetDeliveries.push(delivery);
    this.recordUndo(() => { const at = this.state.targetDeliveries.lastIndexOf(delivery); if (at >= 0) this.state.targetDeliveries.splice(at, 1); });
    const key = targetKey(delivery.targetKey, delivery.messageId);
    const status = delivery.status;
    this.noteMapSet(this.targetDeliveryByKey, key, delivery);
    this.noteStatus(this.targetStatusByKey, key, status);
    this.stageCounter(() => {
      this.targetCounts.total += 1; this.targetCounts[status] += 1;
      applyBlocked(this.targetBlocked, this.blockedTargets, delivery.targetKey, status, 1);
    });
  }

  updateTargetDeliveries(deliveries: readonly TargetDelivery[]): void {
    this.assertOpen();
    for (const delivery of deliveries) {
      try {
        this.updateRow('session_target_deliveries', delivery, 'target_key', 'message_id', delivery.targetKey, delivery.messageId);
      } catch (error) { this.storageFailed = true; throw error; }
      this.recordStatusChange(this.targetCounts, this.targetStatusByKey, this.targetBlocked, this.blockedTargets,
        targetKey(delivery.targetKey, delivery.messageId), delivery.targetKey, delivery.status);
    }
  }

  listActiveTargetDeliveries(): TargetDelivery[] { return this.state.targetDeliveries; }
  listTargetDeliveriesByTarget(key: string): TargetDelivery[] { return this.state.targetDeliveries.filter(value => value.targetKey === key); }

  insertHostMigration(migration: SessionHostMigration): void {
    this.assertOpen();
    try { this.insertRow('session_host_migrations', migration); } catch (error) { this.storageFailed = true; throw error; }
    (this.state.hostMigrations ??= []).push(migration);
    this.recordUndo(() => { const at = this.state.hostMigrations!.lastIndexOf(migration); if (at >= 0) this.state.hostMigrations!.splice(at, 1); });
  }

  listHostMigrations(): SessionHostMigration[] { return this.state.hostMigrations ?? []; }

  /** Delete one owner delivery row inside a transaction, keeping the O(1) counters and blocked set exact. */
  deleteDelivery(originSessionId: string, messageId: string): boolean {
    this.assertOpen();
    const key = deliveryKey(originSessionId, messageId);
    const delivery = this.deliveryByKey.get(key);
    if (!delivery) return false;
    const status = delivery.status;
    this.transaction(() => {
      this.db.run('DELETE FROM session_deliveries WHERE origin_session_id = ? AND message_id = ?', originSessionId, messageId);
      const index = this.state.deliveries.indexOf(delivery);
      if (index >= 0) {
        this.state.deliveries.splice(index, 1);
        this.recordUndo(() => { this.state.deliveries.splice(index, 0, delivery); });
      }
      this.noteMapDelete(this.deliveryByKey, key);
      this.recordDeleteStatus(this.deliveryCounts, this.deliveryStatusByKey, this.deliveryBlocked, this.blockedOrigins, key, originSessionId, status);
    });
    return true;
  }

  /** Delete one subscriber/direct-target row inside a transaction, keeping counters and blocked set exact. */
  deleteTargetDelivery(key: string, messageId: string): boolean {
    this.assertOpen();
    const mapKey = targetKey(key, messageId);
    const delivery = this.targetDeliveryByKey.get(mapKey);
    if (!delivery) return false;
    const status = delivery.status;
    this.transaction(() => {
      this.db.run('DELETE FROM session_target_deliveries WHERE target_key = ? AND message_id = ?', key, messageId);
      const index = this.state.targetDeliveries.indexOf(delivery);
      if (index >= 0) {
        this.state.targetDeliveries.splice(index, 1);
        this.recordUndo(() => { this.state.targetDeliveries.splice(index, 0, delivery); });
      }
      this.noteMapDelete(this.targetDeliveryByKey, mapKey);
      this.recordDeleteStatus(this.targetCounts, this.targetStatusByKey, this.targetBlocked, this.blockedTargets, mapKey, key, status);
    });
    return true;
  }

  /** Reverse a status transition into the O(1) counters for a deleted row (undoable inside a transaction). */
  private recordDeleteStatus(counts: SessionDeliveryCounts, statusByKey: Map<string, SessionDeliveryStatus>, blocked: BlockedCounts, blockedSet: Set<string>, key: string, scope: string, status: SessionDeliveryStatus): void {
    if (this.txFrames.length) {
      const had = statusByKey.has(key);
      const previous = statusByKey.get(key);
      this.txFrames[this.txFrames.length - 1]!.undoOps.push(() => { if (had) statusByKey.set(key, previous!); else statusByKey.delete(key); });
    }
    statusByKey.delete(key);
    this.stageCounter(() => {
      counts.total -= 1; counts[status] -= 1;
      applyBlocked(blocked, blockedSet, scope, status, -1);
    });
  }

  /** Apply a status transition to the O(1) counters (and blocked sets), staging the delta inside a transaction. */
  private recordStatusChange(counts: SessionDeliveryCounts, statusByKey: Map<string, SessionDeliveryStatus>, blocked: BlockedCounts, blockedSet: Set<string>, key: string, scope: string, status: SessionDeliveryStatus): void {
    const previous = statusByKey.get(key);
    this.noteStatus(statusByKey, key, status);
    if (previous === undefined) {
      this.stageCounter(() => {
        counts.total += 1; counts[status] += 1;
        applyBlocked(blocked, blockedSet, scope, status, 1);
      });
    } else if (previous !== status) {
      this.stageCounter(() => {
        counts[previous] -= 1; counts[status] += 1;
        applyBlocked(blocked, blockedSet, scope, previous, -1);
        applyBlocked(blocked, blockedSet, scope, status, 1);
      });
    }
  }

  summaryCounts(): SessionDeliverySummary {
    return {
      bindings: this.bindingCount,
      deliveries: { ...this.deliveryCounts },
      blockedOrigins: this.blockedOrigins.size,
      subscriberDeliveries: { ...this.targetCounts },
      blockedTargets: this.blockedTargets.size,
    };
  }

  /**
   * Run `fn` atomically. O(1) counter deltas are staged and applied only after the outermost commit,
   * in-memory array/status-map changes are recorded as undo operations, and any outermost failure
   * (BEGIN, a statement inside the body, COMMIT or ROLLBACK) clears the staged deltas, reverses the
   * memory changes and flips `healthy` to false so `/health` fails closed like the JSON backend.
   * Nested calls map to SAVEPOINTs: a nested success folds into its parent, a nested failure only
   * unwinds its own frame.
   */
  transaction<T>(fn: () => T): T {
    this.assertOpen();
    const frame: TxFrame = { counterOps: [], undoOps: [] };
    this.txFrames.push(frame);
    this.txDepth += 1;
    try {
      const result = this.db.transaction(fn);
      this.txFrames.pop();
      this.txDepth -= 1;
      if (this.txFrames.length === 0) {
        // Outermost COMMIT succeeded: publish the staged counter deltas in order.
        for (const op of frame.counterOps) op();
      } else {
        const parent = this.txFrames[this.txFrames.length - 1]!;
        parent.counterOps.push(...frame.counterOps);
        parent.undoOps.push(...frame.undoOps);
      }
      return result;
    } catch (error) {
      this.txFrames.pop();
      this.txDepth -= 1;
      // SQLite already rolled back (or never started). Reverse this frame's memory changes.
      for (let index = frame.undoOps.length - 1; index >= 0; index -= 1) {
        try { frame.undoOps[index]!(); } catch { /* best effort: keep unwinding */ }
      }
      if (this.txFrames.length === 0) this.storageFailed = true;
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsDb) this.db.close();
  }
}
