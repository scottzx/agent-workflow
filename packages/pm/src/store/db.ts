/**
 * Lazily-loaded `node:sqlite` wrapper for `pm-index.sqlite` (§5.1–§5.2).
 *
 * Compatibility constraints (aligned with `packages/service/src/a2a/sqlite-db.ts`):
 * - Targets Node `>=22.13.0`: never passes 22.15+ DatabaseSyncOptions fields.
 * - `node:sqlite` is loaded dynamically only when opening the DB.
 * - WAL mode is enforced fail-closed for file-backed databases.
 * - All statements bind positional `?` parameters.
 */
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync as NodeDatabaseSync, StatementSync as NodeStatementSync } from 'node:sqlite';
import { PmError } from '../schema.js';

export const PM_INDEX_FILENAME = 'pm-index.sqlite';

export type SqlParam = string | number | bigint | null;

export interface OpenPmDatabaseOptions {
  securePermissions?: boolean;
  readOnly?: boolean;
  /** Optional driver injection for testing (e.g. verifying WAL fail-closed). */
  sqliteModule?: { DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => NodeDatabaseSync };
}

export const PM_STRICT_DDL = `
CREATE TABLE IF NOT EXISTS pm_schema_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

INSERT OR IGNORE INTO pm_schema_meta (key, value) VALUES ('schema_version', '1');

CREATE TABLE IF NOT EXISTS pm_scopes (
  scope_root               TEXT PRIMARY KEY,
  parent_scope_root        TEXT REFERENCES pm_scopes(scope_root) ON DELETE SET NULL,
  label                    TEXT NOT NULL,
  role_id                  TEXT,
  status                   TEXT NOT NULL CHECK (status IN ('active', 'archived')),
  linked_child_scopes_json TEXT NOT NULL DEFAULT '[]',
  archive_reason           TEXT,
  next_issue_number        INTEGER NOT NULL DEFAULT 1 CHECK (next_issue_number >= 1),
  next_pr_number           INTEGER NOT NULL DEFAULT 1 CHECK (next_pr_number >= 1),
  last_indexed_at          TEXT,
  created_at               TEXT NOT NULL,
  updated_at               TEXT NOT NULL,
  archived_at              TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_pm_scopes_parent_status
  ON pm_scopes (parent_scope_root, status);

CREATE TABLE IF NOT EXISTS pm_issues (
  issue_id                 TEXT PRIMARY KEY,
  scope_root               TEXT NOT NULL REFERENCES pm_scopes(scope_root),
  number                   INTEGER NOT NULL CHECK (number >= 1),
  title                    TEXT NOT NULL,
  kind                     TEXT NOT NULL CHECK (kind IN ('task', 'requirement', 'bug', 'discussion')),
  state                    TEXT NOT NULL CHECK (state IN ('open', 'closed')),
  labels_json              TEXT NOT NULL DEFAULT '[]',
  parent_issue_id          TEXT,
  acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
  author_kind              TEXT NOT NULL CHECK (author_kind IN ('person', 'agent', 'system')),
  author_id                TEXT NOT NULL,
  external_ref_json        TEXT,
  file_path                TEXT NOT NULL,
  file_mtime_ms            REAL NOT NULL DEFAULT 0,
  content_sha256           TEXT NOT NULL,
  comment_count            INTEGER NOT NULL DEFAULT 0,
  created_at               TEXT NOT NULL,
  updated_at               TEXT NOT NULL,
  closed_at                TEXT,
  closed_by_pr_id          TEXT,
  UNIQUE (scope_root, number)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_pm_issues_scope_state_updated
  ON pm_issues (scope_root, state, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pm_issues_parent
  ON pm_issues (parent_issue_id);
CREATE INDEX IF NOT EXISTS idx_pm_issues_kind_state
  ON pm_issues (kind, state);

CREATE TABLE IF NOT EXISTS pm_prs (
  pr_id              TEXT PRIMARY KEY,
  scope_root         TEXT NOT NULL REFERENCES pm_scopes(scope_root),
  number             INTEGER NOT NULL CHECK (number >= 1),
  revision           INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  title              TEXT NOT NULL,
  kind               TEXT NOT NULL CHECK (kind IN ('code', 'artifacts', 'report')),
  state              TEXT NOT NULL CHECK (state IN ('draft', 'open', 'changes_requested', 'approved', 'merged', 'closed')),
  labels_json        TEXT NOT NULL DEFAULT '[]',
  todo_id            TEXT,
  origin_session_id  TEXT,
  job_id             TEXT,
  attempt_id         TEXT,
  delivery_digest    TEXT,
  payload_json       TEXT NOT NULL DEFAULT '{}',
  summary            TEXT NOT NULL,
  latest_verdict     TEXT CHECK (latest_verdict IS NULL OR latest_verdict IN ('comment', 'request_changes', 'approve')),
  author_kind        TEXT NOT NULL CHECK (author_kind IN ('person', 'agent', 'system')),
  author_id          TEXT NOT NULL,
  external_ref_json  TEXT,
  file_path          TEXT NOT NULL,
  file_mtime_ms      REAL NOT NULL DEFAULT 0,
  content_sha256     TEXT NOT NULL,
  comment_count      INTEGER NOT NULL DEFAULT 0,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  merged_at          TEXT,
  merged_by          TEXT,
  UNIQUE (scope_root, number)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_pm_prs_scope_state_updated
  ON pm_prs (scope_root, state, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_pm_prs_todo_origin
  ON pm_prs (origin_session_id, todo_id);
CREATE INDEX IF NOT EXISTS idx_pm_prs_job
  ON pm_prs (job_id);

CREATE TABLE IF NOT EXISTS pm_links (
  from_type  TEXT NOT NULL CHECK (from_type IN ('issue', 'pr')),
  from_id    TEXT NOT NULL,
  to_type    TEXT NOT NULL CHECK (to_type IN ('issue', 'pr')),
  to_id      TEXT NOT NULL,
  relation   TEXT NOT NULL CHECK (relation IN ('closes', 'relates', 'sub_issue', 'depends_on')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (from_type, from_id, to_type, to_id, relation)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_pm_links_to
  ON pm_links (to_type, to_id, relation);

CREATE TABLE IF NOT EXISTS pm_comments (
  comment_id     TEXT PRIMARY KEY,
  target_type    TEXT NOT NULL CHECK (target_type IN ('issue', 'pr')),
  target_id      TEXT NOT NULL,
  scope_root     TEXT NOT NULL REFERENCES pm_scopes(scope_root),
  seq            INTEGER NOT NULL CHECK (seq >= 1),
  author_kind    TEXT NOT NULL CHECK (author_kind IN ('person', 'agent', 'system')),
  author_id      TEXT NOT NULL,
  verdict        TEXT CHECK (verdict IS NULL OR verdict IN ('comment', 'request_changes', 'approve')),
  summary        TEXT NOT NULL,
  refs_json      TEXT NOT NULL DEFAULT '[]',
  source_pr_id   TEXT,
  file_path      TEXT NOT NULL,
  file_mtime_ms  REAL NOT NULL DEFAULT 0,
  content_sha256 TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  UNIQUE (target_type, target_id, seq)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_pm_comments_target_seq
  ON pm_comments (target_type, target_id, seq);
CREATE INDEX IF NOT EXISTS idx_pm_comments_scope_created
  ON pm_comments (scope_root, created_at DESC);

CREATE TABLE IF NOT EXISTS pm_events (
  event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type   TEXT NOT NULL,
  scope_root   TEXT NOT NULL,
  target_type  TEXT NOT NULL CHECK (target_type IN ('scope', 'issue', 'pr', 'comment')),
  target_id    TEXT NOT NULL,
  actor_kind   TEXT NOT NULL CHECK (actor_kind IN ('person', 'agent', 'system')),
  actor_id     TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at   TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_pm_events_scope_id
  ON pm_events (scope_root, event_id);

CREATE TABLE IF NOT EXISTS pm_idempotency (
  actor_id        TEXT NOT NULL,
  action          TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_digest  TEXT NOT NULL,
  response_json   TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (actor_id, action, idempotency_key)
) STRICT;
`;

const isMemory = (dbPath: string): boolean => dbPath === ':memory:' || dbPath.startsWith('file::memory:');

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
    try { chmodSync(dir, 0o700); } catch { /* best effort */ }
  }
}

function applyBasePragmas(db: NodeDatabaseSync, dbPath: string): void {
  const journal = db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode?: unknown } | undefined;
  const mode = journal?.journal_mode;
  if (!isMemory(dbPath)) {
    if (typeof mode !== 'string' || mode.toLowerCase() !== 'wal') {
      throw new PmError(
        'PM_INDEX_UNAVAILABLE',
        `SQLite WAL mode is unavailable for ${dbPath} (journal_mode=${JSON.stringify(mode)}). ` +
        'WAL requires a local POSIX filesystem; refusing to open pm-index.sqlite with a weaker journal mode.',
        { dbPath, journalMode: mode ?? null },
      );
    }
  }
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA temp_store = MEMORY');
  db.exec('PRAGMA cache_size = -16000');
}

export class PmDatabase {
  private readonly db: NodeDatabaseSync;
  private readonly statements = new Map<string, NodeStatementSync>();
  private readonly readOnly: boolean;
  private txDepth = 0;
  private closed = false;

  private constructor(
    readonly dbPath: string,
    db: NodeDatabaseSync,
    readOnly: boolean,
  ) {
    this.db = db;
    this.readOnly = readOnly;
  }

  static async open(dbPath: string, options: OpenPmDatabaseOptions = {}): Promise<PmDatabase> {
    const secure = options.securePermissions ?? true;
    const readOnly = options.readOnly ?? false;
    const memory = isMemory(dbPath);

    if (!memory && !readOnly) {
      const directory = path.dirname(dbPath);
      try {
        if (secure) ensureSecureParentDirectory(directory);
        else mkdirSync(directory, { recursive: true });
      } catch (error) {
        throw new PmError(
          'PM_INDEX_UNAVAILABLE',
          `Failed to create directory for pm-index.sqlite at ${dbPath}: ${error instanceof Error ? error.message : String(error)}`,
          { dbPath },
        );
      }
    }

    const sqliteMod = options.sqliteModule ?? await import('node:sqlite');
    const existed = memory || readOnly ? true : existsSync(dbPath);

    let db: NodeDatabaseSync;
    try {
      db = readOnly
        ? new sqliteMod.DatabaseSync(dbPath, { readOnly: true })
        : new sqliteMod.DatabaseSync(dbPath);
    } catch (error) {
      throw new PmError(
        'PM_INDEX_UNAVAILABLE',
        `Failed to open pm-index.sqlite at ${dbPath}: ${error instanceof Error ? error.message : String(error)}`,
        { dbPath },
      );
    }

    if (!existed && secure && !memory) {
      try { chmodSync(dbPath, 0o600); } catch { /* ignore */ }
    }

    if (!readOnly) {
      try {
        applyBasePragmas(db, dbPath);
        db.exec(PM_STRICT_DDL);
      } catch (error) {
        try { db.close(); } catch { /* ignore */ }
        if (error instanceof PmError) throw error;
        throw new PmError(
          'PM_INDEX_UNAVAILABLE',
          `Failed to initialize pm-index.sqlite at ${dbPath}: ${error instanceof Error ? error.message : String(error)}`,
          { dbPath },
        );
      }
    }

    return new PmDatabase(dbPath, db, readOnly);
  }

  prepare(sql: string): NodeStatementSync {
    if (this.closed) throw new PmError('PM_INDEX_UNAVAILABLE', 'pm-index.sqlite database is closed.');
    const cached = this.statements.get(sql);
    if (cached) return cached;
    const stmt = this.db.prepare(sql);
    this.statements.set(sql, stmt);
    return stmt;
  }

  exec(sql: string): void {
    if (this.closed) throw new PmError('PM_INDEX_UNAVAILABLE', 'pm-index.sqlite database is closed.');
    this.db.exec(sql);
  }

  all(sql: string, ...params: SqlParam[]): Array<Record<string, unknown>> {
    return this.prepare(sql).all(...params) as Array<Record<string, unknown>>;
  }

  get(sql: string, ...params: SqlParam[]): Record<string, unknown> | undefined {
    return this.prepare(sql).get(...params) as Record<string, unknown> | undefined;
  }

  run(sql: string, ...params: SqlParam[]): { changes: number | bigint; lastInsertRowid: number | bigint } {
    return this.prepare(sql).run(...params) as { changes: number | bigint; lastInsertRowid: number | bigint };
  }

  transaction<T>(fn: () => T): T {
    if (this.closed) throw new PmError('PM_INDEX_UNAVAILABLE', 'pm-index.sqlite database is closed.');
    const depth = this.txDepth;
    const savepoint = `sp_${depth}`;
    if (depth === 0) this.db.exec('BEGIN IMMEDIATE');
    else this.db.exec(`SAVEPOINT ${savepoint}`);
    this.txDepth = depth + 1;
    try {
      const result = fn();
      if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
        throw new Error('PmDatabase.transaction() received a thenable (async) callback; pass a synchronous callback.');
      }
      this.txDepth = depth;
      if (depth === 0) this.db.exec('COMMIT');
      else this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      this.txDepth = depth;
      if (depth === 0) {
        try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      } else {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        } catch { /* ignore */ }
      }
      throw error;
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    if (!this.readOnly && !isMemory(this.dbPath)) {
      try { this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').all(); } catch { /* best effort */ }
    }
    this.closed = true;
    this.statements.clear();
    try { this.db.close(); } catch { /* ignore */ }
  }
}

export function openPmDatabase(dbPath: string, options?: OpenPmDatabaseOptions): Promise<PmDatabase> {
  return PmDatabase.open(dbPath, options);
}
