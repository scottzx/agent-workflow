/**
 * Whitelist PM Scope resolution, cycle guards, relative short references,
 * and deterministic directory/comment naming.
 *
 * CRITICAL INVARIANT: Never call discoverGitRoot() or inspect `.git`.
 * A PM scope root is exclusively a whitelisted directory registered in `pm_scopes`.
 */
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { PmError, sha256Hex, type ScopeStatus } from './schema.js';

export interface ScopeEntry {
  scopeRoot: string;
  status: ScopeStatus;
}

export interface ScopeGraphNode {
  scopeRoot: string;
  parentScopeRoot: string | null;
  linkedChildScopes: readonly string[];
}

export interface WorktreeMapping {
  worktreePath: string;
  originalCwd: string;
  executionCwd?: string;
  status?: string;
}

function stripTrailingSeparators(resolved: string): string {
  const root = path.parse(resolved).root;
  let out = resolved;
  while (out.length > root.length && (out.endsWith('/') || out.endsWith(path.sep))) {
    out = out.slice(0, -1);
  }
  return out;
}

/**
 * Normalize a path via `realpathSync` (resolving symlinks and `..`) and strip
 * trailing separators (except filesystem root). Rejects relative paths with
 * `PM_SCOPE_UNREGISTERED`.
 *
 * For paths that do not yet exist, walks up to the deepest existing ancestor so
 * symlinked system prefixes (e.g. macOS `/var` -> `/private/var`) match cleanly.
 */
export function normalizeScopePath(inputPath: string): string {
  if (typeof inputPath !== 'string' || inputPath.length === 0 || !path.isAbsolute(inputPath)) {
    throw new PmError(
      'PM_SCOPE_UNREGISTERED',
      `PM scope path must be an absolute path (got ${JSON.stringify(inputPath)}).`,
      { inputPath },
    );
  }

  const resolved = path.resolve(inputPath);
  if (existsSync(resolved)) {
    try {
      return stripTrailingSeparators(realpathSync(resolved));
    } catch {
      return stripTrailingSeparators(resolved);
    }
  }

  // Walk up to the deepest existing ancestor and resolve symlinks on it.
  const missingSegments: string[] = [];
  let cursor = resolved;
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }

  let base = cursor;
  if (existsSync(cursor)) {
    try {
      base = realpathSync(cursor);
    } catch {
      base = cursor;
    }
  }
  const combined = missingSegments.length > 0 ? path.join(base, ...missingSegments) : base;
  return stripTrailingSeparators(combined);
}

/**
 * Strict path-boundary prefix check. Prevents `/proj-v2` from matching `/proj`.
 */
export function isPathWithinOrEqual(candidatePath: string, rootPath: string): boolean {
  const normalizedRoot = stripTrailingSeparators(rootPath);
  const normalizedCandidate = stripTrailingSeparators(candidatePath);
  if (normalizedCandidate === normalizedRoot) return true;
  const prefix = normalizedRoot === '/' ? '/' : normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`;
  return normalizedCandidate.startsWith(prefix);
}

/**
 * Map a managed 1ACP isolation worktree path back to its `originalCwd`.
 * Only active worktree mappings are consulted; `.git` is never inspected.
 */
export function restoreWorktreePath(
  normalizedPath: string,
  mappings: readonly WorktreeMapping[],
): string {
  const activeMappings = mappings.filter(
    m => !m.status || m.status === 'active' || m.status === 'awaiting_manual_merge',
  );
  if (activeMappings.length === 0) return normalizedPath;

  let bestMatchLen = -1;
  let bestTarget: string | null = null;

  for (const mapping of activeMappings) {
    let normOriginal: string;
    let normWorktree: string;
    try {
      normOriginal = normalizeScopePath(mapping.originalCwd);
      normWorktree = normalizeScopePath(mapping.worktreePath);
    } catch {
      continue;
    }

    if (mapping.executionCwd) {
      try {
        const normExec = normalizeScopePath(mapping.executionCwd);
        if (isPathWithinOrEqual(normalizedPath, normExec) && normExec.length > bestMatchLen) {
          const rel = path.relative(normExec, normalizedPath);
          bestMatchLen = normExec.length;
          bestTarget = rel ? stripTrailingSeparators(path.join(normOriginal, rel)) : normOriginal;
        }
      } catch {
        // Ignore malformed executionCwd entry.
      }
    }

    if (isPathWithinOrEqual(normalizedPath, normWorktree) && normWorktree.length > bestMatchLen) {
      const rel = path.relative(normWorktree, normalizedPath);
      bestMatchLen = normWorktree.length;
      bestTarget = rel ? stripTrailingSeparators(path.join(normOriginal, rel)) : normOriginal;
    }
  }

  return bestTarget ?? normalizedPath;
}

/**
 * Deterministic PM scope root resolver (§3.3):
 * 1. Absolute path + realpath normalization (no trailing slash).
 * 2. Restore managed 1ACP isolation worktree -> originalCwd (never discoverGitRoot).
 * 3. Longest path-boundary prefix match among `status === 'active'` scopes.
 * 4. Fail-closed with `PM_SCOPE_UNREGISTERED` if no active ancestor matches.
 */
export function resolvePmScopeRoot(
  cwd: string,
  scopes: readonly ScopeEntry[],
  options: { worktreeMappings?: readonly WorktreeMapping[] } = {},
): string {
  const normalized = normalizeScopePath(cwd);
  const effectivePath = options.worktreeMappings && options.worktreeMappings.length > 0
    ? restoreWorktreePath(normalized, options.worktreeMappings)
    : normalized;

  let bestRoot: string | null = null;
  for (const scope of scopes) {
    if (scope.status !== 'active') continue;
    const candidate = stripTrailingSeparators(scope.scopeRoot);
    if (!isPathWithinOrEqual(effectivePath, candidate)) continue;
    if (bestRoot === null || candidate.length > bestRoot.length) {
      bestRoot = candidate;
    }
  }

  if (bestRoot === null) {
    throw new PmError(
      'PM_SCOPE_UNREGISTERED',
      `Directory "${effectivePath}" is not inside any active registered PM scope. Register it with pm_scope_register or \`acp-service pm scope register <dir>\`.`,
      { cwd, effectivePath },
    );
  }
  return bestRoot;
}

/**
 * Validate that the merged directed graph (`parentScopeRoot` + `linkedChildScopes`)
 * contains no cycles after applying the candidate update to `candidateRoot`.
 */
export function assertNoScopeCycle(
  existingNodes: readonly ScopeGraphNode[],
  candidateRoot: string,
  nextParent: string | null,
  nextLinkedChildren: readonly string[],
): void {
  if (nextParent === candidateRoot) {
    throw new PmError('PM_LINK_CYCLE', `Scope "${candidateRoot}" cannot be its own parent.`, {
      scopeRoot: candidateRoot,
    });
  }
  if (nextLinkedChildren.includes(candidateRoot)) {
    throw new PmError('PM_LINK_CYCLE', `Scope "${candidateRoot}" cannot link to itself as a child.`, {
      scopeRoot: candidateRoot,
    });
  }

  const adj = new Map<string, Set<string>>();
  const addEdge = (from: string, to: string): void => {
    let set = adj.get(from);
    if (!set) {
      set = new Set<string>();
      adj.set(from, set);
    }
    set.add(to);
  };

  for (const node of existingNodes) {
    if (node.scopeRoot === candidateRoot) continue;
    if (node.parentScopeRoot) addEdge(node.parentScopeRoot, node.scopeRoot);
    for (const child of node.linkedChildScopes) {
      addEdge(node.scopeRoot, child);
    }
  }

  if (nextParent) addEdge(nextParent, candidateRoot);
  for (const child of nextLinkedChildren) {
    addEdge(candidateRoot, child);
  }

  // Standard 3-color DFS cycle detection across the entire graph.
  const state = new Map<string, 1 | 2>(); // 1 = visiting, 2 = done
  const stack: string[] = [];

  const visit = (node: string): void => {
    state.set(node, 1);
    stack.push(node);
    const neighbors = adj.get(node);
    if (neighbors) {
      for (const next of neighbors) {
        const s = state.get(next);
        if (s === 1) {
          const cycleStart = stack.indexOf(next);
          const cycle = [...stack.slice(cycleStart), next];
          throw new PmError(
            'PM_LINK_CYCLE',
            `Scope hierarchy/link update would introduce a cycle: ${cycle.join(' -> ')}.`,
            { cycle },
          );
        }
        if (s === undefined) visit(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  };

  for (const node of adj.keys()) {
    if (!state.has(node)) visit(node);
  }
}

/**
 * Validate that adding a directed parent/sub_issue edge `fromId -> toId` does
 * not form a cycle in the Issue link graph.
 */
export function assertNoIssueCycle(
  existingEdges: ReadonlyArray<{ fromId: string; toId: string }>,
  fromId: string,
  toId: string,
): void {
  if (fromId === toId) {
    throw new PmError('PM_LINK_CYCLE', `Issue "${fromId}" cannot link to itself.`, { fromId, toId });
  }
  const adj = new Map<string, Set<string>>();
  for (const edge of existingEdges) {
    let set = adj.get(edge.fromId);
    if (!set) {
      set = new Set<string>();
      adj.set(edge.fromId, set);
    }
    set.add(edge.toId);
  }

  // If `fromId` is reachable from `toId`, adding `fromId -> toId` creates a cycle.
  const visited = new Set<string>();
  const queue: string[] = [toId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current === fromId) {
      throw new PmError(
        'PM_LINK_CYCLE',
        `Issue link ${fromId} -> ${toId} would introduce a cycle.`,
        { fromId, toId },
      );
    }
    if (visited.has(current)) continue;
    visited.add(current);
    const nexts = adj.get(current);
    if (nexts) {
      for (const next of nexts) {
        if (!visited.has(next)) queue.push(next);
      }
    }
  }
}

/**
 * Render a relative short reference for an Issue (`#N`) or PR (`!M`) (§4.3).
 */
export function formatRelativeShortRef(params: {
  viewerScope: string;
  targetScope: string;
  targetLabel?: string;
  number: number;
  symbol: '#' | '!';
  isLinkedChild?: boolean;
}): string {
  const viewer = stripTrailingSeparators(params.viewerScope);
  const target = stripTrailingSeparators(params.targetScope);
  const suffix = `${params.symbol}${params.number}`;

  if (viewer === target) {
    return suffix;
  }

  if (isPathWithinOrEqual(target, viewer)) {
    const rel = path.relative(viewer, target).split(path.sep).join('/');
    if (rel && !rel.startsWith('..')) {
      return `${rel}${suffix}`;
    }
  }

  const label = params.targetLabel && params.targetLabel.trim().length > 0
    ? params.targetLabel.trim()
    : path.basename(target) || 'scope';

  if (params.isLinkedChild) {
    return `${label}${suffix}`;
  }

  const shortScopeId = sha256Hex(target).slice(0, 6);
  return `${label}@${shortScopeId}${suffix}`;
}

/**
 * Parse a short reference like `#1`, `!2`, `frontend#1`, `backend/auth-core!2`.
 * Returns `null` if the string looks like a global ULID or unrecognized format.
 */
export function parseShortRef(
  ref: string,
  symbol: '#' | '!',
): { qualifier: string | null; number: number } | null {
  const trimmed = ref.trim();
  const escaped = symbol === '#' ? '#' : '!';
  const match = new RegExp(`^(?:([A-Za-z0-9._/@-]+))?${escaped}([1-9]\\d*)$`).exec(trimmed);
  if (!match) return null;
  const qualifier = match[1] && match[1].length > 0 ? match[1] : null;
  const number = Number.parseInt(match[2]!, 10);
  if (!Number.isSafeInteger(number) || number < 1) return null;
  return { qualifier, number };
}

/**
 * ASCII slug per §4.1: lowercase `[a-z0-9-]`, max 48 chars, fallback `'item'`.
 */
export function slugifyTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return slug.length > 0 ? slug : 'item';
}

export function formatNumberedDir(number: number, title: string): string {
  const numStr = String(number).padStart(4, '0');
  return `${numStr}-${slugifyTitle(title)}`;
}

export function formatAuthorTag(authorKind: string, authorId: string): string {
  const raw = authorKind === 'system' ? 'system-pr' : authorKind === 'agent' ? `agent-${authorId}` : authorId;
  const sanitized = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');
  return sanitized.length > 0 ? sanitized : authorKind;
}

export function formatCompactUtcTimestamp(iso: string): string {
  const date = new Date(iso);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}` +
    `${pad(date.getUTCMonth() + 1)}` +
    `${pad(date.getUTCDate())}T` +
    `${pad(date.getUTCHours())}` +
    `${pad(date.getUTCMinutes())}` +
    `${pad(date.getUTCSeconds())}Z`
  );
}

export function formatCommentFilename(seq: number, createdAtIso: string, authorTag: string): string {
  const numStr = String(seq).padStart(4, '0');
  const ts = formatCompactUtcTimestamp(createdAtIso);
  const safeTag = authorTag
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'actor';
  return `${numStr}-${ts}-${safeTag}.md`;
}
