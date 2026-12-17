/**
 * Read-only Cordis service (`oneagentsToolCatalog`) advertising the live Layer A / Layer B
 * tool catalog and capability groups registered by `oneagents-acp` in DSH.
 *
 * External plugins (such as `dsh-superagent`) consume `ctx.inject(['oneagentsToolCatalog'], ...)`
 * instead of hardcoding tool names, and subscribe via `onChange(...)` alongside DSH `tools/change`
 * for zero-restart policy refreshes when tools or capability groups evolve.
 */
import { COORDINATOR_TOOL_NAMES } from './coordinator-spec.js';
import {
  CONVERSATION_INBOX_TOOL,
  CONVERSATION_REPLY_TOOL,
  CONVERSATION_SEND_TOOL,
  SESSION_BIND_TOOL,
} from './review.js';
import { ROOM_TOOL_NAMES } from './room-tools.js';

/** Cordis service name provided unconditionally by `oneagents-acp`. */
export const TOOL_CATALOG_SERVICE_NAME = 'oneagentsToolCatalog';

export interface ToolCatalogGroup {
  readonly description?: string;
  readonly tools: readonly string[];
  /** Default admission layer; `'opt-in'` groups are omitted from top-level `layerA`/`layerB`. */
  readonly defaultLayer?: 'layerA' | 'layerB' | 'opt-in';
  /** Optional companion Skill name for opt-in or domain workflows. */
  readonly skill?: string;
}

export interface OneAgentsToolCatalog {
  readonly version: 1;
  readonly layerA: readonly string[];
  readonly layerB: readonly string[];
  readonly groups?: Readonly<Record<string, ToolCatalogGroup>>;
}

export type OneAgentsToolCatalogListener = (catalog: OneAgentsToolCatalog) => void;

/** Public read-only Cordis service facade exposed as `oneagentsToolCatalog`. */
export interface OneAgentsToolCatalogService {
  get(): OneAgentsToolCatalog;
  onChange(listener: OneAgentsToolCatalogListener): () => void;
}

function uniqueStrings(values: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || !value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return Object.freeze(out);
}

function cloneAndFreezeCatalog(input: OneAgentsToolCatalog): OneAgentsToolCatalog {
  const groupsOut: Record<string, ToolCatalogGroup> = {};
  const layerASet = new Set<string>(input.layerA);
  const layerBSet = new Set<string>(input.layerB);

  if (input.groups) {
    for (const [key, group] of Object.entries(input.groups)) {
      const tools = uniqueStrings(group.tools);
      const frozenGroup: ToolCatalogGroup = Object.freeze({
        ...(group.description !== undefined ? { description: group.description } : {}),
        tools,
        ...(group.defaultLayer !== undefined ? { defaultLayer: group.defaultLayer } : {}),
        ...(group.skill !== undefined ? { skill: group.skill } : {}),
      });
      groupsOut[key] = frozenGroup;
      if (frozenGroup.defaultLayer === 'layerA') {
        for (const name of tools) layerASet.add(name);
      } else if (frozenGroup.defaultLayer === 'layerB') {
        for (const name of tools) layerBSet.add(name);
      }
    }
  }

  return Object.freeze({
    version: 1 as const,
    layerA: uniqueStrings([...layerASet]),
    layerB: uniqueStrings([...layerBSet]),
    groups: Object.freeze(groupsOut),
  });
}

/**
 * Builds the canonical 1ACP tool catalog snapshot from the single sources of truth.
 * When no A2A gateway is configured (`hasGateway: false`), gateway-backed tools are not registered,
 * so the catalog truthfully reports empty lists.
 */
export function buildDefaultToolCatalog(options: {
  hasGateway?: boolean;
  extraGroups?: Readonly<Record<string, ToolCatalogGroup>>;
} = {}): OneAgentsToolCatalog {
  const groups: Record<string, ToolCatalogGroup> = {};
  if (options.hasGateway !== false) {
    groups.conversation = {
      description: '跨会话绑定与消息收发（会话绑定、跨会话留言与收件箱）',
      defaultLayer: 'layerA',
      tools: [
        SESSION_BIND_TOOL,
        CONVERSATION_SEND_TOOL,
        CONVERSATION_REPLY_TOOL,
        CONVERSATION_INBOX_TOOL,
      ],
    };
    groups.room = {
      description: '小型多会话群聊协作（建群、成员管理、发言与历史）',
      defaultLayer: 'layerA',
      tools: [...ROOM_TOOL_NAMES],
    };
    groups['coordinator-core'] = {
      description: 'PM 协调者核心领域工具（待办、派单、审批、探查、观测）',
      defaultLayer: 'layerB',
      tools: [...COORDINATOR_TOOL_NAMES],
    };
  }
  if (options.extraGroups) {
    for (const [key, group] of Object.entries(options.extraGroups)) {
      groups[key] = group;
    }
  }
  return cloneAndFreezeCatalog({
    version: 1,
    layerA: [],
    layerB: [],
    groups,
  });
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
