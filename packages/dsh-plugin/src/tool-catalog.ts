/**
 * Read-only Cordis service (`oneagentsToolCatalog`) advertising the live business-semantic
 * `CapabilityPack[]` catalog registered by `oneagents-acp` in DSH.
 *
 * External plugins (such as `dsh-superagent`) consume `ctx.inject(['oneagentsToolCatalog'], ...)`
 * instead of hardcoding tool names or legacy layerA/layerB buckets, and subscribe via `onChange(...)`
 * alongside DSH `tools/change` for zero-restart policy refreshes.
 */
import { COORDINATOR_TOOL_NAMES, type CoordinatorToolName } from './coordinator-spec.js';
import {
  CONVERSATION_INBOX_TOOL,
  CONVERSATION_REPLY_TOOL,
  CONVERSATION_SEND_TOOL,
  SESSION_BIND_TOOL,
} from './review.js';
import { ROOM_TOOL_NAMES } from './room-tools.js';

/** Cordis service name provided unconditionally by `oneagents-acp`. */
export const TOOL_CATALOG_SERVICE_NAME = 'oneagentsToolCatalog';

export type CapabilityPackId =
  | 'communication'
  | 'planning'
  | 'delegation'
  | 'observability'
  | 'pm'
  | (string & {});

/** PM pack tool names (`issue`, `pr`). Resolved separately from coordinator delegation tools. */
export const PM_TOOL_NAMES = ['issue', 'pr'] as const;
export type PmToolName = typeof PM_TOOL_NAMES[number];

/** Optional explicit role classification stamped via `session_capability_declare`. */
export type SessionCapabilityRoleKind = 'alice' | 'bob' | 'pm' | 'specialist';

export interface SessionCapabilityRoleOptions {
  isA2AWorker: boolean;
  pm?: boolean | null;
  roleKind?: SessionCapabilityRoleKind;
}

export type CapabilityPackRole =
  | 'all'
  | 'pm'
  | 'specialist'
  | 'companion'
  | 'org-builder'
  | 'worker'
  | 'short-lived';

export interface CapabilityPack {
  /** Business-semantic pack ID (replaces legacy layerA/layerB naming). */
  readonly id: CapabilityPackId;
  readonly title: string;
  readonly description?: string;
  /** Tool names provided by this pack. */
  readonly tools: readonly string[];
  /** Hard pack dependencies (e.g. `delegation` requires `planning`). */
  readonly requires?: readonly CapabilityPackId[];
  /** Skill IDs referenced by this pack (pointers only; body owned by skill manager). */
  readonly skillIds?: readonly string[];
  /** Recommended default roles/session forms; omitted or empty means opt-in only. */
  readonly defaultFor?: readonly CapabilityPackRole[];
}

export interface OneAgentsToolCatalog {
  readonly version: 1;
  readonly packs: readonly CapabilityPack[];
}

export type OneAgentsToolCatalogListener = (catalog: OneAgentsToolCatalog) => void;

/** Public read-only Cordis service facade exposed as `oneagentsToolCatalog`. */
export interface OneAgentsToolCatalogService {
  get(): OneAgentsToolCatalog;
  onChange(listener: OneAgentsToolCatalogListener): () => void;
}

function uniqueStrings<T extends string>(values: readonly T[]): readonly T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || !value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return Object.freeze(out);
}

function freezePack(pack: CapabilityPack): CapabilityPack {
  const requires = pack.requires ? uniqueStrings(pack.requires) : undefined;
  const skillIds = pack.skillIds ? uniqueStrings(pack.skillIds) : undefined;
  const defaultFor = pack.defaultFor ? uniqueStrings(pack.defaultFor) : undefined;
  return Object.freeze({
    id: pack.id,
    title: pack.title,
    ...(pack.description !== undefined ? { description: pack.description } : {}),
    tools: uniqueStrings(pack.tools),
    ...(requires && requires.length > 0 ? { requires } : {}),
    ...(skillIds && skillIds.length > 0 ? { skillIds } : {}),
    ...(defaultFor && defaultFor.length > 0 ? { defaultFor } : {}),
  });
}

function cloneAndFreezeCatalog(input: OneAgentsToolCatalog): OneAgentsToolCatalog {
  const seenIds = new Set<string>();
  const packs: CapabilityPack[] = [];
  for (const pack of input.packs) {
    if (!pack || typeof pack.id !== 'string' || !pack.id || seenIds.has(pack.id)) continue;
    seenIds.add(pack.id);
    packs.push(freezePack(pack));
  }
  return Object.freeze({
    version: 1 as const,
    packs: Object.freeze(packs),
  });
}

const COORDINATOR_SET: ReadonlySet<string> = new Set<string>(COORDINATOR_TOOL_NAMES);

function coordinatorTools(...names: readonly string[]): readonly string[] {
  return names.filter(name => COORDINATOR_SET.has(name));
}

/**
 * Builds the Phase A canonical 1ACP `CapabilityPack[]` catalog from single sources of truth.
 * When no A2A gateway is configured (`hasGateway: false`), gateway-backed tools are not registered,
 * so the catalog truthfully reports an empty pack list.
 */
export function buildDefaultToolCatalog(options: {
  hasGateway?: boolean;
  extraPacks?: readonly CapabilityPack[];
} = {}): OneAgentsToolCatalog {
  const packs: CapabilityPack[] = [];
  if (options.hasGateway !== false) {
    packs.push(
      {
        id: 'communication',
        title: '跨会话通讯与群聊',
        description: '跨会话绑定、点对点留言/收件箱与小型多会话群聊协作',
        tools: [
          SESSION_BIND_TOOL,
          CONVERSATION_SEND_TOOL,
          CONVERSATION_REPLY_TOOL,
          CONVERSATION_INBOX_TOOL,
          ...ROOM_TOOL_NAMES,
        ],
        defaultFor: ['all', 'pm', 'specialist', 'companion', 'org-builder', 'worker', 'short-lived'],
      },
      {
        id: 'planning',
        title: '异步待办规划',
        description: '管理当前会话的异步待办板与子任务拆解（非删除项必填有效 goal）',
        tools: coordinatorTools('todo'),
        defaultFor: ['pm', 'worker', 'short-lived'],
      },
      {
        id: 'delegation',
        title: 'A2A 任务委派与审批',
        description: '派发/续派/查询/验收/取消 A2A 子任务、处理过程审批与探查执行目标',
        tools: coordinatorTools('task', 'approval', 'discover'),
        requires: ['planning'],
        skillIds: ['acp-service'],
        defaultFor: ['pm', 'short-lived'],
      },
      {
        id: 'observability',
        title: '遥测观测与蒸馏',
        description: '只读读取工作台遥测与交接单、收藏蒸馏样板与探查执行环境',
        tools: coordinatorTools('observe', 'discover'),
        defaultFor: ['pm', 'companion'],
      },
      {
        id: 'pm',
        title: '分层项目管理（Issue 与泛化 PR）',
        description: '在已登记白名单 PM Scope 内管理跨会话 Issue、提交与评审泛化 PR，并支持根 PM 多级子树穿透检索',
        tools: [...PM_TOOL_NAMES],
        defaultFor: ['pm', 'specialist', 'org-builder', 'worker', 'short-lived'],
      },
    );
  }
  if (options.extraPacks) {
    for (const pack of options.extraPacks) packs.push(pack);
  }
  return cloneAndFreezeCatalog({ version: 1, packs });
}

/**
 * Resolves the tool names granted to a role (or explicit pack list) from a `CapabilityPack[]`
 * catalog, transitively expanding each pack's `requires` dependencies.
 */
export function resolveToolsForCapabilityRole(
  catalog: OneAgentsToolCatalog,
  role: CapabilityPackRole,
  explicitPacks?: readonly CapabilityPackId[],
): ReadonlySet<string> {
  const byId = new Map<string, CapabilityPack>();
  for (const pack of catalog.packs) byId.set(pack.id, pack);
  const queue: string[] = [];
  if (explicitPacks) {
    for (const id of explicitPacks) queue.push(id);
  } else {
    for (const pack of catalog.packs) {
      if (pack.defaultFor?.includes(role)) queue.push(pack.id);
    }
  }
  const visited = new Set<string>();
  const tools = new Set<string>();
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const pack = byId.get(id);
    if (!pack) continue;
    for (const tool of pack.tools) tools.add(tool);
    if (pack.requires) {
      for (const req of pack.requires) {
        if (!visited.has(req)) queue.push(req);
      }
    }
  }
  return tools;
}

/**
 * Maps a session's execution state and optional gateway capability stamp to its
 * `CapabilityPackRole`:
 *   - Active A2A Worker (`isA2AWorker: true`) -> `'worker'` (never granted `delegation`)
 *   - Explicit `roleKind: 'bob'` -> `'org-builder'`
 *   - Explicit `roleKind: 'alice' | 'pm'` -> `'pm'`
 *   - Explicit `roleKind: 'specialist'` -> `'specialist'`
 *   - When `roleKind` is omitted, preserves backward-compatible `pm` boolean mapping:
 *     - `pm: true` -> `'pm'` (`planning` + `delegation` + `observability` + `pm`)
 *     - `pm: false` -> `'specialist'` (`communication` + `pm`)
 *     - `pm: null | undefined` -> `'short-lived'` (`communication` + `planning` + `delegation` + `pm`)
 */
export function resolveSessionCapabilityRole(options: SessionCapabilityRoleOptions): CapabilityPackRole {
  if (options.isA2AWorker) return 'worker';
  if (options.roleKind === 'bob') return 'org-builder';
  if (options.roleKind === 'alice' || options.roleKind === 'pm') return 'pm';
  if (options.roleKind === 'specialist') return 'specialist';
  if (options.pm === true) return 'pm';
  if (options.pm === false) return 'specialist';
  return 'short-lived';
}

/**
 * Resolves the subset of coordinator tools (`todo`, `task`, `approval`, `discover`, `observe`)
 * allowed for a session from the live `CapabilityPack[]` catalog. Active A2A Workers always
 * fail closed to an empty set (preserving the M3 worker-isolation invariant).
 */
export function resolveCoordinatorToolsForSession(
  catalog: OneAgentsToolCatalog,
  options: SessionCapabilityRoleOptions,
): ReadonlySet<CoordinatorToolName> {
  if (options.isA2AWorker) return new Set();
  const role = resolveSessionCapabilityRole(options);
  const roleTools = resolveToolsForCapabilityRole(catalog, role);
  const allowed = new Set<CoordinatorToolName>();
  for (const name of COORDINATOR_TOOL_NAMES) {
    if (roleTools.has(name)) allowed.add(name);
  }
  return allowed;
}

/**
 * Resolves the subset of PM collaboration tools (`issue`, `pr`) allowed for a session from the
 * live `CapabilityPack[]` catalog. Intentionally independent of `resolveCoordinatorToolsForSession`
 * so active A2A Workers receive `pm` tools without ever opening `delegation`.
 */
export function resolvePmToolsForSession(
  catalog: OneAgentsToolCatalog,
  options: SessionCapabilityRoleOptions,
): ReadonlySet<PmToolName> {
  const role = resolveSessionCapabilityRole(options);
  const roleTools = resolveToolsForCapabilityRole(catalog, role);
  const allowed = new Set<PmToolName>();
  for (const name of PM_TOOL_NAMES) {
    if (roleTools.has(name)) allowed.add(name);
  }
  return allowed;
}

export interface OneAgentsToolCatalogRegistry {
  service(): OneAgentsToolCatalogService;
  get(): OneAgentsToolCatalog;
  update(next: OneAgentsToolCatalog): boolean;
  dispose(): void;
}

/**
 * Creates a live, immutable-snapshot tool catalog registry with idempotent `onChange` disposers.
 */
export function createToolCatalogService(initial: OneAgentsToolCatalog): OneAgentsToolCatalogRegistry {
  let current = cloneAndFreezeCatalog(initial);
  let currentJson = JSON.stringify(current);
  const listeners = new Set<OneAgentsToolCatalogListener>();
  let disposed = false;

  const get = (): OneAgentsToolCatalog => cloneAndFreezeCatalog(current);

  const onChange = (listener: OneAgentsToolCatalogListener): (() => void) => {
    if (disposed || typeof listener !== 'function') return () => {};
    listeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      listeners.delete(listener);
    };
  };

  const update = (next: OneAgentsToolCatalog): boolean => {
    if (disposed) return false;
    const normalized = cloneAndFreezeCatalog(next);
    const nextJson = JSON.stringify(normalized);
    if (nextJson === currentJson) return false;
    current = normalized;
    currentJson = nextJson;
    for (const listener of [...listeners]) {
      try {
        listener(cloneAndFreezeCatalog(current));
      } catch {
        // Isolate listener failures so one bad subscriber never breaks catalog updates.
      }
    }
    return true;
  };

  const dispose = (): void => {
    disposed = true;
    listeners.clear();
  };

  const facade: OneAgentsToolCatalogService = Object.freeze({ get, onChange });

  return {
    service: () => facade,
    get,
    update,
    dispose,
  };
}
