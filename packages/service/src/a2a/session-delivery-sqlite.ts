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
  type SessionDeliveryStore, type SessionDeliverySummary, type StoredBinding, type TargetDelivery,
} from './session-delivery.js';

export interface SqliteSessionDeliveryStoreOptions {
  directory?: string;
  db?: GatewaySqliteDatabase;
  dbPath?: string;
}

const SESSION_TABLES = ['session_bindings', 'session_deliveries', 'session_target_deliveries'] as const;
const DATABASE_FILENAME = 'session-delivery.sqlite';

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

export class SqliteSessionDeliveryStore implements SessionDeliveryStore {
  private readonly db: GatewaySqliteDatabase;
  private readonly ownsDb: boolean;
  private readonly directory?: string;
  private state: SessionDeliveryState = { version: 1, bindings: [], deliveries: [], targetDeliveries: [] };
  private storageFailed = false;
  private closed = false;

  private bindingCount = 0;
  private readonly bindingOrigins = new Set<string>();
  private readonly deliveryStatusByKey = new Map<string, SessionDeliveryStatus>();
  private readonly targetStatusByKey = new Map<string, SessionDeliveryStatus>();
  private readonly deliveryCounts = emptyCounts();
  private readonly targetCounts = emptyCounts();
  private readonly deliveryBlocked: BlockedCounts = new Map();
  private readonly targetBlocked: BlockedCounts = new Map();
  private readonly blockedOrigins = new Set<string>();
  private readonly blockedTargets = new Set<string>();

  constructor(options: SqliteSessionDeliveryStoreOptions) {
    this.directory = options.directory;
    this.db = options.db ?? openGatewaySqlite(options.dbPath ?? path.join(options.directory!, DATABASE_FILENAME));
    this.ownsDb = !options.db;
    this.createTables();

    let state: SessionDeliveryState;
    const jsonPath = options.directory ? path.join(options.directory, 'session-delivery.json') : undefined;
    if (jsonPath && this.tablesEmpty() && existsSync(jsonPath)) {
      // First launch on a state directory written by the JSON backend: import once, in array order so
      // autoincrement `seq` preserves FIFO exactly. The source file is only ever read, never rewritten.
      const parsed = parseSessionDeliveryState(JSON.parse(readFileSync(jsonPath, 'utf8')));
      normalizeLoadedSessionDeliveryState(parsed);
      this.db.transaction(() => this.importState(parsed));
      state = parsed;
    } else {
      state = this.loadState();
      const changed = normalizeLoadedSessionDeliveryState(state);
      // Persist the loader fixups (crashed `dispatching` rows -> `unknown`, empty correlations dropped).
      if (changed.deliveries.length || changed.targets.length) {
        this.db.transaction(() => {
          for (const delivery of changed.deliveries) this.updateRow('session_deliveries', delivery, 'origin_session_id', 'message_id', delivery.originSessionId, delivery.messageId);
          for (const delivery of changed.targets) this.updateRow('session_target_deliveries', delivery, 'target_key', 'message_id', delivery.targetKey, delivery.messageId);
        });
      }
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
      .map(row => rowToRecord(gatewayTable('session_deliveries'), row) as unknown as Delivery);
    const targetDeliveries = this.db.all('SELECT * FROM session_target_deliveries ORDER BY seq')
      .map(row => rowToRecord(gatewayTable('session_target_deliveries'), row) as unknown as TargetDelivery);
    return { version: 1, bindings, deliveries, targetDeliveries };
  }

  /** Build the O(1) counters and status maps once from the retained state (a single startup scan). */
  private buildCounters(): void {
    this.bindingCount = this.state.bindings.length;
    this.bindingOrigins.clear();
    for (const binding of this.state.bindings) this.bindingOrigins.add(binding.originSessionId);

    Object.assign(this.deliveryCounts, emptyCounts());
    this.deliveryStatusByKey.clear(); this.deliveryBlocked.clear(); this.blockedOrigins.clear();
    for (const delivery of this.state.deliveries) {
      const key = deliveryKey(delivery.originSessionId, delivery.messageId);
      this.deliveryCounts.total += 1; this.deliveryCounts[delivery.status] += 1;
      this.deliveryStatusByKey.set(key, delivery.status);
      applyBlocked(this.deliveryBlocked, this.blockedOrigins, delivery.originSessionId, delivery.status, 1);
    }

    Object.assign(this.targetCounts, emptyCounts());
    this.targetStatusByKey.clear(); this.targetBlocked.clear(); this.blockedTargets.clear();
    for (const delivery of this.state.targetDeliveries) {
      const key = targetKey(delivery.targetKey, delivery.messageId);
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

  loadBindings(): StoredBinding[] { return this.state.bindings; }

  upsertBinding(binding: StoredBinding): void {
    this.assertOpen();
    const spec = gatewayTable('session_bindings');
    const columns = canonicalInsertColumns(spec);
    const values = buildRowValues(spec, binding as unknown as Record<string, unknown>, { ord: this.bindingCount });
    const byColumn = new Map(columns.map((column, index) => [column, values[index]] as const));
    const index = this.state.bindings.findIndex(value => value.originSessionId === binding.originSessionId);
    try {
      if (index >= 0) {
        this.db.run('UPDATE session_bindings SET host = ?, session_id = ?, extra_json = ? WHERE origin_session_id = ?',
          (byColumn.get('host') ?? null) as SqlValue, (byColumn.get('session_id') ?? null) as SqlValue,
          (byColumn.get('extra_json') ?? null) as SqlValue, binding.originSessionId);
        this.state.bindings[index] = binding;
      } else {
        this.db.prepare(insertSql(spec)).run(...values);
        this.state.bindings.push(binding);
        this.bindingOrigins.add(binding.originSessionId);
        this.bindingCount += 1;
      }
    } catch (error) {
      this.storageFailed = true;
      throw error;
    }
  }

  deleteBinding(originSessionId: string): void {
    this.assertOpen();
    const index = this.state.bindings.findIndex(value => value.originSessionId === originSessionId);
    if (index < 0) return;
    try {
      this.db.run('DELETE FROM session_bindings WHERE origin_session_id = ?', originSessionId);
      this.state.bindings.splice(index, 1);
      this.bindingOrigins.delete(originSessionId);
      this.bindingCount -= 1;
    } catch (error) {
      this.storageFailed = true;
      throw error;
    }
  }

  findDelivery(originSessionId: string, messageId: string): Delivery | undefined {
    return this.state.deliveries.find(value => value.originSessionId === originSessionId && value.messageId === messageId);
  }

  insertDelivery(delivery: Delivery): void {
    this.assertOpen();
    try { this.insertRow('session_deliveries', delivery); } catch (error) { this.storageFailed = true; throw error; }
    this.state.deliveries.push(delivery);
    const key = deliveryKey(delivery.originSessionId, delivery.messageId);
    this.deliveryCounts.total += 1; this.deliveryCounts[delivery.status] += 1;
    this.deliveryStatusByKey.set(key, delivery.status);
    applyBlocked(this.deliveryBlocked, this.blockedOrigins, delivery.originSessionId, delivery.status, 1);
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
    return this.state.targetDeliveries.find(value => value.targetKey === key && value.messageId === messageId);
  }

  insertTargetDelivery(delivery: TargetDelivery): void {
    this.assertOpen();
    try { this.insertRow('session_target_deliveries', delivery); } catch (error) { this.storageFailed = true; throw error; }
    this.state.targetDeliveries.push(delivery);
    const key = targetKey(delivery.targetKey, delivery.messageId);
    this.targetCounts.total += 1; this.targetCounts[delivery.status] += 1;
    this.targetStatusByKey.set(key, delivery.status);
    applyBlocked(this.targetBlocked, this.blockedTargets, delivery.targetKey, delivery.status, 1);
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

  private recordStatusChange(counts: SessionDeliveryCounts, statusByKey: Map<string, SessionDeliveryStatus>, blocked: BlockedCounts, blockedSet: Set<string>, key: string, scope: string, status: SessionDeliveryStatus): void {
    const previous = statusByKey.get(key);
    if (previous === undefined) {
      counts.total += 1; counts[status] += 1;
      applyBlocked(blocked, blockedSet, scope, status, 1);
    } else if (previous !== status) {
      counts[previous] -= 1; counts[status] += 1;
      applyBlocked(blocked, blockedSet, scope, previous, -1);
      applyBlocked(blocked, blockedSet, scope, status, 1);
    }
    statusByKey.set(key, status);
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

  transaction<T>(fn: () => T): T { return this.db.transaction(fn); }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsDb) this.db.close();
  }
}
