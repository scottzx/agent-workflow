/**
 * The single place in the service that touches `node:sqlite`.
 *
 * Everything about the built-in SQLite driver is funneled through this file so that future PRs
 * (SessionDelivery, the ledger, the gateway) can evolve the storage engine in one spot instead of
 * sprinkling `DatabaseSync` calls across the code base. This module is deliberately imported lazily
 * (dynamic `import()`) by the `a2a storage` CLI branch only: a plain `a2a invoke`/`a2a gateway`
 * command must never load `node:sqlite`, because Node prints an `ExperimentalWarning` to stderr on
 * first load.
 *
 * Compatibility note: we target `engines.node >= 22.13.0`. Between 22.13 and 22.15 several
 * `DatabaseSyncOptions` fields (`timeout`, `readBigInts`, `returnArrays`, `allowBareNamedParameters`)
 * did not exist yet, so this module never passes those to the driver; the only option we ever pass is
 * `{ readOnly: true }`, which has existed since `node:sqlite` was introduced. Busy handling uses the
 * standard `PRAGMA busy_timeout = 5000`, and every statement binds positional `?` parameters.
 */
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

/** Path of the on-disk SQLite database that the foundation layer builds. */
export const GATEWAY_SQLITE_FILENAME = 'gateway.sqlite';

export interface OpenGatewaySqliteOptions {
  /**
   * When true (default) a freshly created parent directory is set to 0o700 and a freshly created
   * database file is set to 0o600. Tests and read-only tools may opt out when they already control
   * the directory.
   */
  securePermissions?: boolean;
  /**
   * Open the database strictly read-only. Used to verify a just-published artifact without creating a
   * WAL or running the write-oriented base PRAGMAs. Directory creation and permission fixes are
   * skipped in this mode because the file already exists.
   */
  readOnly?: boolean;
}

const isMemory = (dbPath: string): boolean => dbPath === ':memory:' || dbPath.startsWith('file::memory:');

/**
 * Create `directory` (and any missing ancestors) with 0o700, but only chmod the directories that did
 * not exist before this call. Silently re-permissioning an existing shared directory would change
 * settings the process does not own (S4).
 */
function ensureSecureParentDirectory(directory: string): void {
  const created: string[] = [];
  let current = path.resolve(directory);
  while (!existsSync(current)) {
    created.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const dir of created) {
    try { chmodSync(dir, 0o700); } catch { /* best effort: the enclosing directory may not be ours */ }
  }
}

/**
 * Apply the standard PRAGMAs. `journal_mode` is checked fail-closed: WAL requires a local POSIX
 * filesystem and must not be placed on NFS/SMB or WSL1 `/mnt/c` (SQLite silently falls back to a
 * rollback journal there, which would make the durability assumptions of later PRs wrong).
 */
function applyBasePragmas(db: DatabaseSync, dbPath: string): void {
  const journal = db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode?: unknown } | undefined;
  const mode = journal?.journal_mode;
  if (typeof mode !== 'string' || mode.toLowerCase() !== 'wal') {
    throw new Error(
      `SQLite WAL mode is unavailable for ${dbPath} (journal_mode=${JSON.stringify(mode)}). ` +
      'WAL needs a local POSIX filesystem; do not place gateway.sqlite on NFS/SMB or WSL1 /mnt/c. ' +
      'Refusing to open the database with a weaker journal mode.',
    );
  }
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA temp_store = MEMORY');
  db.exec('PRAGMA cache_size = -16000');
  db.exec('PRAGMA wal_autocheckpoint = 1000');
}

/**
 * A thin wrapper around one `DatabaseSync` connection.
 *
 * It owns: the standard PRAGMAs, nested-safe transactions, a per-SQL statement cache, and an
 * idempotent close that checkpoints the WAL. Callers never see `node:sqlite` types.
 */
export class GatewaySqliteDatabase {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private readonly readOnly: boolean;
  private txDepth = 0;
  private closed = false;

  constructor(readonly dbPath: string, options: OpenGatewaySqliteOptions = {}) {
    const secure = options.securePermissions ?? true;
    const readOnly = options.readOnly ?? false;
    this.readOnly = readOnly;
    if (!isMemory(dbPath) && !readOnly) {
      const directory = path.dirname(dbPath);
      if (secure) ensureSecureParentDirectory(directory);
      else mkdirSync(directory, { recursive: true });
    }
    const existed = isMemory(dbPath) || readOnly ? true : existsSync(dbPath);
    this.db = readOnly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
    if (!existed && secure && !isMemory(dbPath)) {
      try { chmodSync(dbPath, 0o600); } catch { /* the WAL/SHM siblings are created by SQLite below */ }
    }
    if (!readOnly) {
      try {
        applyBasePragmas(this.db, dbPath);
      } catch (error) {
        try { this.db.close(); } catch { /* ignore */ }
        throw error;
      }
    }
  }

  /** Cached prepared statement. Safe to call repeatedly; the same SQL returns the same statement. */
  prepare(sql: string): StatementSync {
    if (this.closed) throw new Error('SQLite database is closed');
    const cached = this.statements.get(sql);
    if (cached) return cached;
    const statement = this.db.prepare(sql);
    this.statements.set(sql, statement);
    return statement;
  }

  /** Execute one or more SQL statements that return no rows. */
  exec(sql: string): void {
    if (this.closed) throw new Error('SQLite database is closed');
    this.db.exec(sql);
  }

  /** Convenience: run a statement and return every row. */
  all(sql: string, ...params: Array<string | number | bigint | null>): Array<Record<string, unknown>> {
    return this.prepare(sql).all(...params) as Array<Record<string, unknown>>;
  }

  /** Convenience: run a statement and return the first row (or undefined). */
  get(sql: string, ...params: Array<string | number | bigint | null>): Record<string, unknown> | undefined {
    return this.prepare(sql).get(...params) as Record<string, unknown> | undefined;
  }

  /** Convenience: run a mutating statement and return its `{changes,lastInsertRowid}`. */
  run(sql: string, ...params: Array<string | number | bigint | null>): { changes: number | bigint; lastInsertRowid: number | bigint } {
    return this.prepare(sql).run(...params) as { changes: number | bigint; lastInsertRowid: number | bigint };
  }

  /**
   * Run `fn` inside a transaction. The outermost call uses `BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK`;
   * a nested call degrades to `SAVEPOINT sp_<depth>`/`RELEASE`/`ROLLBACK TO`. A throw inside a
   * nested call only rewinds that savepoint; a throw inside the outer call rolls the whole thing
   * back. The nesting counter is kept correct even when a nested savepoint cannot be created.
   */
  transaction<T>(fn: () => T): T {
    if (this.closed) throw new Error('SQLite database is closed');
    const depth = this.txDepth;
    const savepoint = `sp_${depth}`;
    if (depth === 0) this.db.exec('BEGIN IMMEDIATE');
    else this.db.exec(`SAVEPOINT ${savepoint}`);
    this.txDepth = depth + 1;
    try {
      const result = fn();
      // A thenable return value means an `async` function was passed by mistake. A synchronous
      // transaction cannot await it, so the transaction would commit before the async body ran. Roll
      // back and refuse rather than silently committing an empty transaction (S7).
      if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
        throw new Error(
          'GatewaySqliteDatabase.transaction() received a thenable (async) callback; ' +
          'pass a synchronous callback — an async transaction would commit before its work ran.',
        );
      }
      this.txDepth = depth;
      if (depth === 0) this.db.exec('COMMIT');
      else this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      this.txDepth = depth;
      if (depth === 0) {
        try { this.db.exec('ROLLBACK'); } catch { /* the transaction may already be gone */ }
      } else {
        try { this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`); this.db.exec(`RELEASE SAVEPOINT ${savepoint}`); } catch { /* ignore */ }
      }
      throw error;
    }
  }

  /** True once `close()` has run. */
  get isClosed(): boolean { return this.closed; }

  /**
   * Run `PRAGMA wal_checkpoint(TRUNCATE)` and assert it fully succeeded: the returned row must have
   * `busy === 0` and `log === checkpointed`. A repeated call that returns `busy === 1` means another
   * connection is still reading, so committed pages may not be truncated yet; a mismatch means the
   * checkpoint did not complete. Either way we throw a concrete error instead of swallowing it (M2).
   */
  checkpointTruncate(): void {
    if (this.closed) throw new Error('SQLite database is closed');
    if (this.readOnly) throw new Error('SQLite database is read-only; cannot checkpoint the WAL');
    const rows = this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').all() as Array<{ busy?: unknown; log?: unknown; checkpointed?: unknown }>;
    const row = rows[0];
    const busy = Number(row?.busy);
    const log = Number(row?.log);
    const checkpointed = Number(row?.checkpointed);
    if (row === undefined || busy !== 0 || log !== checkpointed) {
      throw new Error(
        `WAL checkpoint(TRUNCATE) did not complete cleanly: busy=${String(row?.busy)}, ` +
        `log=${String(row?.log)}, checkpointed=${String(row?.checkpointed)}`,
      );
    }
  }

  /**
   * Checkpoint the WAL into the main file, drop the statement cache and close the connection.
   * Idempotent: a second close is a no-op.
   *
   * By default the checkpoint is validated (via {@link checkpointTruncate}) but a failure is not
   * thrown, so close still releases the handle; pass `{ throwOnCheckpointFailure: true }` when the
   * caller must not proceed on a failed checkpoint (surfacing the concrete error). Read-only handles
   * skip the checkpoint entirely.
   */
  close(options: { throwOnCheckpointFailure?: boolean } = {}): void {
    if (this.closed) return;
    let checkpointError: unknown;
    if (!this.readOnly) {
      try { this.checkpointTruncate(); } catch (error) { checkpointError = error; }
    }
    this.closed = true;
    this.statements.clear();
    try { this.db.close(); } catch (error) { if (checkpointError === undefined) checkpointError = error; }
    if (checkpointError !== undefined && options.throwOnCheckpointFailure) throw checkpointError;
  }
}

/**
 * Open (and, when missing, create) the gateway SQLite database with the standard PRAGMAs applied.
 * A freshly created file is set to 0o600 inside a 0o700 parent directory.
 */
export function openGatewaySqlite(dbPath: string, options?: OpenGatewaySqliteOptions): GatewaySqliteDatabase {
  return new GatewaySqliteDatabase(dbPath, options);
}
