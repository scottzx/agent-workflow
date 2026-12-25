/**
 * Incremental whitelist-only index rebuilder (§4.4).
 *
 * - Exclusively scans directories registered in `pm_scopes` (never unregistered dirs).
 * - Uses `mtimeMs` fast path, then `sha256` content comparison before re-parsing Frontmatter.
 * - Prunes missing index entries ONLY when the entity directory itself is readable,
 *   preventing accidental index wipes if a directory is temporarily unmounted.
 */
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseFrontmatter, PM_DIR_RELATIVE } from '../markdown.js';
import {
  commentFrontmatterSchema,
  issueFrontmatterSchema,
  prFrontmatterSchema,
  sha256Hex,
  type PrVerdict,
} from '../schema.js';
import type { PmDatabase } from './db.js';
import { resolveSubtreeScopes } from './queries.js';

export interface ReindexOptions {
  rootScope?: string;
  includeArchived?: boolean;
  force?: boolean;
  now?: () => Date;
}

export interface ReindexSummary {
  scopesScanned: number;
  issuesUpserted: number;
  issuesRemoved: number;
  prsUpserted: number;
  prsRemoved: number;
  commentsUpserted: number;
  commentsRemoved: number;
  unchangedFiles: number;
  errors: Array<{ filePath: string; error: string }>;
}

function isReadableDirectory(dir: string): boolean {
  try {
    if (!existsSync(dir)) return false;
    const st = statSync(dir);
    if (!st.isDirectory()) return false;
    accessSync(dir, constants.R_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function listSubdirsSafe(dir: string): string[] | null {
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    return entries.filter(e => e.isDirectory()).map(e => path.join(dir, e.name));
  } catch {
    return null;
  }
}

function listMarkdownFilesSafe(dir: string): string[] | null {
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    return entries
      .filter(e => e.isFile() && e.name.endsWith('.md'))
      .map(e => path.join(dir, e.name));
  } catch {
    return null;
  }
}

export function reindexScopes(db: PmDatabase, options: ReindexOptions = {}): ReindexSummary {
  const nowIso = (options.now ?? (() => new Date()))().toISOString();
  const force = options.force ?? false;

  const summary: ReindexSummary = {
    scopesScanned: 0,
    issuesUpserted: 0,
    issuesRemoved: 0,
    prsUpserted: 0,
    prsRemoved: 0,
    commentsUpserted: 0,
    commentsRemoved: 0,
    unchangedFiles: 0,
    errors: [],
  };

  let targetRoots: string[];
  if (options.rootScope) {
    targetRoots = resolveSubtreeScopes(db, options.rootScope, {
      includeArchived: options.includeArchived ?? false,
      scopeMode: 'subtree',
    }).map(s => s.scopeRoot);
  } else {
    const rows = db.all(
      `SELECT scope_root FROM pm_scopes WHERE (?1 = 1 OR status = 'active') ORDER BY scope_root ASC`,
      options.includeArchived ? 1 : 0,
    );
    targetRoots = rows.map(r => String(r.scope_root));
  }

  for (const scopeRoot of targetRoots) {
    const pmDir = path.join(scopeRoot, PM_DIR_RELATIVE);
    if (!isReadableDirectory(pmDir)) {
      // Directory missing or temporarily unmounted: skip without pruning existing rows.
      continue;
    }

    summary.scopesScanned += 1;

    const existingIssuesByPath = new Map<string, { id: string; mtimeMs: number; sha: string }>();
    for (const row of db.all(`SELECT issue_id, file_path, file_mtime_ms, content_sha256 FROM pm_issues WHERE scope_root = ?1`, scopeRoot)) {
      existingIssuesByPath.set(String(row.file_path), {
        id: String(row.issue_id),
        mtimeMs: Number(row.file_mtime_ms),
        sha: String(row.content_sha256),
      });
    }

    const existingPrsByPath = new Map<string, { id: string; mtimeMs: number; sha: string }>();
    for (const row of db.all(`SELECT pr_id, file_path, file_mtime_ms, content_sha256 FROM pm_prs WHERE scope_root = ?1`, scopeRoot)) {
      existingPrsByPath.set(String(row.file_path), {
        id: String(row.pr_id),
        mtimeMs: Number(row.file_mtime_ms),
        sha: String(row.content_sha256),
      });
    }

    const existingCommentsByPath = new Map<string, { id: string; mtimeMs: number; sha: string }>();
    for (const row of db.all(`SELECT comment_id, file_path, file_mtime_ms, content_sha256 FROM pm_comments WHERE scope_root = ?1`, scopeRoot)) {
      existingCommentsByPath.set(String(row.file_path), {
        id: String(row.comment_id),
        mtimeMs: Number(row.file_mtime_ms),
        sha: String(row.content_sha256),
      });
    }

    const seenIssuePaths = new Set<string>();
    const seenPrPaths = new Set<string>();
    const seenCommentPaths = new Set<string>();
    let maxIssueNumber = 0;
    let maxPrNumber = 0;

    // 1. Scan issues/
    const issuesDir = path.join(pmDir, 'issues');
    const issuesDirReadable = isReadableDirectory(issuesDir);
    const issueSubdirs = issuesDirReadable ? listSubdirsSafe(issuesDir) : null;
    if (issueSubdirs) {
      for (const subdir of issueSubdirs) {
        const issueFile = path.join(subdir, 'ISSUE.md');
        if (existsSync(issueFile)) {
          seenIssuePaths.add(issueFile);
          try {
            const st = statSync(issueFile);
            const prev = existingIssuesByPath.get(issueFile);
            if (!force && prev && prev.mtimeMs === st.mtimeMs) {
              summary.unchangedFiles += 1;
            } else {
              const raw = readFileSync(issueFile, 'utf8');
              const sha = sha256Hex(raw);
              if (!force && prev && prev.sha === sha) {
                db.run(`UPDATE pm_issues SET file_mtime_ms = ?1 WHERE issue_id = ?2`, st.mtimeMs, prev.id);
                summary.unchangedFiles += 1;
              } else {
                const { frontmatter } = parseFrontmatter(raw);
                const fm = issueFrontmatterSchema.parse(frontmatter);
                if (fm.number > maxIssueNumber) maxIssueNumber = fm.number;
                db.transaction(() => {
                  db.run(
                    `INSERT INTO pm_issues (
                      issue_id, scope_root, number, title, kind, state, labels_json,
                      parent_issue_id, acceptance_criteria_json, author_kind, author_id,
                      external_ref_json, file_path, file_mtime_ms, content_sha256,
                      comment_count, created_at, updated_at, closed_at, closed_by_pr_id
                    ) VALUES (
                      ?1, ?2, ?3, ?4, ?5, ?6, ?7,
                      ?8, ?9, ?10, ?11,
                      ?12, ?13, ?14, ?15,
                      COALESCE((SELECT COUNT(*) FROM pm_comments WHERE target_type = 'issue' AND target_id = ?1), 0),
                      ?16, ?17, ?18, ?19
                    )
                    ON CONFLICT(issue_id) DO UPDATE SET
                      scope_root = excluded.scope_root,
                      number = excluded.number,
                      title = excluded.title,
                      kind = excluded.kind,
                      state = excluded.state,
                      labels_json = excluded.labels_json,
                      parent_issue_id = excluded.parent_issue_id,
                      acceptance_criteria_json = excluded.acceptance_criteria_json,
                      author_kind = excluded.author_kind,
                      author_id = excluded.author_id,
                      external_ref_json = excluded.external_ref_json,
                      file_path = excluded.file_path,
                      file_mtime_ms = excluded.file_mtime_ms,
                      content_sha256 = excluded.content_sha256,
                      updated_at = excluded.updated_at,
                      closed_at = excluded.closed_at,
                      closed_by_pr_id = excluded.closed_by_pr_id`,
                    fm.id,
                    scopeRoot,
                    fm.number,
                    fm.title,
                    fm.kind,
                    fm.state,
                    JSON.stringify(fm.labels),
                    fm.parentIssueId,
                    JSON.stringify(fm.acceptanceCriteria),
                    fm.authorKind,
                    fm.authorId,
                    fm.externalRef ? JSON.stringify(fm.externalRef) : null,
                    issueFile,
                    st.mtimeMs,
                    sha,
                    fm.createdAt,
                    fm.updatedAt,
                    fm.closedAt,
                    fm.closedByPrId,
                  );
                  db.run(`DELETE FROM pm_links WHERE from_type = 'issue' AND from_id = ?1`, fm.id);
                  for (const link of fm.links) {
                    db.run(
                      `INSERT OR IGNORE INTO pm_links (from_type, from_id, to_type, to_id, relation, created_at)
                       VALUES ('issue', ?1, 'issue', ?2, ?3, ?4)`,
                      fm.id,
                      link.toId,
                      link.relation,
                      fm.updatedAt,
                    );
                  }
                });
                summary.issuesUpserted += 1;
              }
            }
          } catch (error) {
            summary.errors.push({ filePath: issueFile, error: error instanceof Error ? error.message : String(error) });
          }
        }

        const commentsDir = path.join(subdir, 'comments');
        const commentFiles = isReadableDirectory(commentsDir) ? listMarkdownFilesSafe(commentsDir) : null;
        if (commentFiles) {
          for (const commentFile of commentFiles) {
            seenCommentPaths.add(commentFile);
            upsertCommentFile(db, scopeRoot, commentFile, existingCommentsByPath, force, summary);
          }
        }
      }
    }

    // 2. Scan prs/
    const prsDir = path.join(pmDir, 'prs');
    const prsDirReadable = isReadableDirectory(prsDir);
    const prSubdirs = prsDirReadable ? listSubdirsSafe(prsDir) : null;
    if (prSubdirs) {
      for (const subdir of prSubdirs) {
        const prFile = path.join(subdir, 'PR.md');
        if (existsSync(prFile)) {
          seenPrPaths.add(prFile);
          try {
            const st = statSync(prFile);
            const prev = existingPrsByPath.get(prFile);
            if (!force && prev && prev.mtimeMs === st.mtimeMs) {
              summary.unchangedFiles += 1;
            } else {
              const raw = readFileSync(prFile, 'utf8');
              const sha = sha256Hex(raw);
              if (!force && prev && prev.sha === sha) {
                db.run(`UPDATE pm_prs SET file_mtime_ms = ?1 WHERE pr_id = ?2`, st.mtimeMs, prev.id);
                summary.unchangedFiles += 1;
              } else {
                const { frontmatter } = parseFrontmatter(raw);
                const fm = prFrontmatterSchema.parse(frontmatter);
                if (fm.number > maxPrNumber) maxPrNumber = fm.number;
                db.transaction(() => {
                  db.run(
                    `INSERT INTO pm_prs (
                      pr_id, scope_root, number, revision, title, kind, state, labels_json,
                      todo_id, origin_session_id, job_id, attempt_id, delivery_digest,
                      payload_json, summary, latest_verdict, author_kind, author_id,
                      external_ref_json, file_path, file_mtime_ms, content_sha256,
                      comment_count, created_at, updated_at, merged_at, merged_by
                    ) VALUES (
                      ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
                      ?9, ?10, ?11, ?12, ?13,
                      ?14, ?15,
                      (SELECT verdict FROM pm_comments WHERE target_type = 'pr' AND target_id = ?1 AND verdict IN ('request_changes', 'approve', 'comment') ORDER BY seq DESC LIMIT 1),
                      ?16, ?17,
                      ?18, ?19, ?20, ?21,
                      COALESCE((SELECT COUNT(*) FROM pm_comments WHERE target_type = 'pr' AND target_id = ?1), 0),
                      ?22, ?23, ?24, ?25
                    )
                    ON CONFLICT(pr_id) DO UPDATE SET
                      scope_root = excluded.scope_root,
                      number = excluded.number,
                      revision = excluded.revision,
                      title = excluded.title,
                      kind = excluded.kind,
                      state = excluded.state,
                      labels_json = excluded.labels_json,
                      todo_id = excluded.todo_id,
                      origin_session_id = excluded.origin_session_id,
                      job_id = excluded.job_id,
                      attempt_id = excluded.attempt_id,
                      delivery_digest = excluded.delivery_digest,
                      payload_json = excluded.payload_json,
                      summary = excluded.summary,
                      author_kind = excluded.author_kind,
                      author_id = excluded.author_id,
                      external_ref_json = excluded.external_ref_json,
                      file_path = excluded.file_path,
                      file_mtime_ms = excluded.file_mtime_ms,
                      content_sha256 = excluded.content_sha256,
                      updated_at = excluded.updated_at,
                      merged_at = excluded.merged_at,
                      merged_by = excluded.merged_by`,
                    fm.id,
                    scopeRoot,
                    fm.number,
                    fm.revision,
                    fm.title,
                    fm.kind,
                    fm.state,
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
                    fm.externalRef ? JSON.stringify(fm.externalRef) : null,
                    prFile,
                    st.mtimeMs,
                    sha,
                    fm.createdAt,
                    fm.updatedAt,
                    fm.mergedAt,
                    fm.mergedBy,
                  );
                  db.run(`DELETE FROM pm_links WHERE from_type = 'pr' AND from_id = ?1`, fm.id);
                  for (const linked of fm.linkedIssues) {
                    db.run(
                      `INSERT OR IGNORE INTO pm_links (from_type, from_id, to_type, to_id, relation, created_at)
                       VALUES ('pr', ?1, 'issue', ?2, ?3, ?4)`,
                      fm.id,
                      linked.issueId,
                      linked.relation,
                      fm.updatedAt,
                    );
                  }
                });
                summary.prsUpserted += 1;
              }
            }
          } catch (error) {
            summary.errors.push({ filePath: prFile, error: error instanceof Error ? error.message : String(error) });
          }
        }

        const commentsDir = path.join(subdir, 'comments');
        const commentFiles = isReadableDirectory(commentsDir) ? listMarkdownFilesSafe(commentsDir) : null;
        if (commentFiles) {
          for (const commentFile of commentFiles) {
            seenCommentPaths.add(commentFile);
            upsertCommentFile(db, scopeRoot, commentFile, existingCommentsByPath, force, summary);
          }
        }
      }
    }

    // 3. Prune deleted files (ONLY when parent directory was readable).
    db.transaction(() => {
      if (issuesDirReadable && issueSubdirs !== null) {
        for (const [filePath, prev] of existingIssuesByPath) {
          if (!seenIssuePaths.has(filePath)) {
            db.run(`DELETE FROM pm_links WHERE from_type = 'issue' AND from_id = ?1`, prev.id);
            db.run(`DELETE FROM pm_issues WHERE issue_id = ?1`, prev.id);
            summary.issuesRemoved += 1;
          }
        }
      }
      if (prsDirReadable && prSubdirs !== null) {
        for (const [filePath, prev] of existingPrsByPath) {
          if (!seenPrPaths.has(filePath)) {
            db.run(`DELETE FROM pm_links WHERE from_type = 'pr' AND from_id = ?1`, prev.id);
            db.run(`DELETE FROM pm_prs WHERE pr_id = ?1`, prev.id);
            summary.prsRemoved += 1;
          }
        }
      }
      if (issuesDirReadable && issueSubdirs !== null && prsDirReadable && prSubdirs !== null) {
        for (const [filePath, prev] of existingCommentsByPath) {
          if (!seenCommentPaths.has(filePath)) {
            db.run(`DELETE FROM pm_comments WHERE comment_id = ?1`, prev.id);
            summary.commentsRemoved += 1;
          }
        }
      }

      // Refresh comment_count and latest_verdict
      db.run(
        `UPDATE pm_issues SET comment_count = (
          SELECT COUNT(*) FROM pm_comments c WHERE c.target_type = 'issue' AND c.target_id = pm_issues.issue_id
        ) WHERE scope_root = ?1`,
        scopeRoot,
      );
      db.run(
        `UPDATE pm_prs SET
          comment_count = (
            SELECT COUNT(*) FROM pm_comments c WHERE c.target_type = 'pr' AND c.target_id = pm_prs.pr_id
          ),
          latest_verdict = (
            SELECT c.verdict FROM pm_comments c
            WHERE c.target_type = 'pr' AND c.target_id = pm_prs.pr_id AND c.verdict IS NOT NULL
            ORDER BY c.seq DESC LIMIT 1
          )
         WHERE scope_root = ?1`,
        scopeRoot,
      );

      // Advance counters if disk files contain higher numbers than the counter.
      const issueMaxRow = db.get(`SELECT MAX(number) AS m FROM pm_issues WHERE scope_root = ?1`, scopeRoot);
      const prMaxRow = db.get(`SELECT MAX(number) AS m FROM pm_prs WHERE scope_root = ?1`, scopeRoot);
      const nextIssue = Math.max(maxIssueNumber, Number(issueMaxRow?.m ?? 0)) + 1;
      const nextPr = Math.max(maxPrNumber, Number(prMaxRow?.m ?? 0)) + 1;

      db.run(
        `UPDATE pm_scopes SET
          next_issue_number = MAX(next_issue_number, ?1),
          next_pr_number = MAX(next_pr_number, ?2),
          last_indexed_at = ?3,
          updated_at = ?3
         WHERE scope_root = ?4`,
        nextIssue,
        nextPr,
        nowIso,
        scopeRoot,
      );
    });
  }

  return summary;
}

function upsertCommentFile(
  db: PmDatabase,
  scopeRoot: string,
  commentFile: string,
  existingByPath: Map<string, { id: string; mtimeMs: number; sha: string }>,
  force: boolean,
  summary: ReindexSummary,
): void {
  try {
    const st = statSync(commentFile);
    const prev = existingByPath.get(commentFile);
    if (!force && prev && prev.mtimeMs === st.mtimeMs) {
      summary.unchangedFiles += 1;
      return;
    }
    const raw = readFileSync(commentFile, 'utf8');
    const sha = sha256Hex(raw);
    if (!force && prev && prev.sha === sha) {
      db.run(`UPDATE pm_comments SET file_mtime_ms = ?1 WHERE comment_id = ?2`, st.mtimeMs, prev.id);
      summary.unchangedFiles += 1;
      return;
    }
    const { frontmatter } = parseFrontmatter(raw);
    const fm = commentFrontmatterSchema.parse(frontmatter);
    db.run(
      `INSERT INTO pm_comments (
        comment_id, target_type, target_id, scope_root, seq, author_kind, author_id,
        verdict, summary, refs_json, source_pr_id, file_path, file_mtime_ms,
        content_sha256, created_at
      ) VALUES (
        ?1, ?2, ?3, ?4, ?5, ?6, ?7,
        ?8, ?9, ?10, ?11, ?12, ?13,
        ?14, ?15
      )
      ON CONFLICT(comment_id) DO UPDATE SET
        target_type = excluded.target_type,
        target_id = excluded.target_id,
        scope_root = excluded.scope_root,
        seq = excluded.seq,
        author_kind = excluded.author_kind,
        author_id = excluded.author_id,
        verdict = excluded.verdict,
        summary = excluded.summary,
        refs_json = excluded.refs_json,
        source_pr_id = excluded.source_pr_id,
        file_path = excluded.file_path,
        file_mtime_ms = excluded.file_mtime_ms,
        content_sha256 = excluded.content_sha256`,
      fm.id,
      fm.targetType,
      fm.targetId,
      scopeRoot,
      fm.seq,
      fm.authorKind,
      fm.authorId,
      (fm.verdict ?? null) as PrVerdict | null,
      fm.summary,
      JSON.stringify(fm.refs),
      fm.sourcePrId,
      commentFile,
      st.mtimeMs,
      sha,
      fm.createdAt,
    );
    summary.commentsUpserted += 1;
  } catch (error) {
    summary.errors.push({ filePath: commentFile, error: error instanceof Error ? error.message : String(error) });
  }
}
