/**
 * Fail-fast dispatch/continue preflight validation for dynamic agent presets and selectedOptions.
 * Runs before ledger.prepare() so invalid parameters throw structured errors with zero side effects.
 */
import { z } from 'zod';
import { a2aModelCatalogSchema } from './model-catalog.js';
import { isAcpAgentPreset } from './session-lifecycle.js';
import type {
  A2AAcpConfigOption,
  A2AAcpConfigOptionChoice,
  A2AAcpOptionItem,
  A2AAcpOptions,
  A2AOptionCatalog,
  A2ASelectedOptions,
} from './types.js';

export type DispatchPreflightErrorCode =
  | 'UNKNOWN_AGENT_PRESET'
  | 'OPTION_KIND_MISMATCH'
  | 'UNKNOWN_MODEL_OR_GROUP'
  | 'UNKNOWN_REASONING_EFFORT'
  | 'INVALID_ACP_MODE'
  | 'INVALID_ACP_OPTION';

export class DispatchPreflightError extends Error {
  constructor(
    readonly code: DispatchPreflightErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DispatchPreflightError';
  }
}

export const DEFAULT_OPTION_CATALOG_CACHE_TTL_MS = 45_000;
export const DEFAULT_OPTION_CATALOG_TIMEOUT_MS = 5_000;
const MAX_CACHE_ENTRIES = 256;
const MAX_SUMMARY_ITEMS = 12;

const boundedId = z.string().min(1).max(256);
const boundedLabel = z.string().min(1).max(512);

export const a2aOptionCatalogSchema: z.ZodType<A2AOptionCatalog> = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('standard'),
    preset: boundedId,
    default: a2aModelCatalogSchema.shape.default,
    groups: a2aModelCatalogSchema.shape.groups,
    failures: a2aModelCatalogSchema.shape.failures.optional(),
  }),
  z.object({
    kind: z.literal('acp'),
    preset: boundedId,
    agent: boundedId,
    current: z.object({
      modeId: boundedId.optional(),
      options: z.array(z.object({ id: boundedId, value: boundedLabel })).max(64),
    }),
    modes: z.array(z.object({ id: boundedId, name: boundedLabel.optional() })).max(64).optional(),
    configOptions: z.array(z.object({
      id: boundedId,
      name: boundedLabel.optional(),
      category: boundedId.optional(),
      currentValue: boundedLabel.optional(),
      options: z.array(z.object({ value: boundedLabel, name: boundedLabel.optional() })).max(256),
    })).max(64),
  }),
]);

export type OptionCatalogLookupResult =
  | { status: 'ok'; catalog: A2AOptionCatalog; fromCache?: boolean }
  | { status: 'unknown_preset'; preset: string; message?: string; availablePresets?: string[] }
  | { status: 'unavailable'; reason?: string };

/** Short model aliases shared across standard and ACP catalogs (e.g. gemini/helium -> gemini-helium). */
export const MODEL_ALIAS_CANONICAL: Readonly<Record<string, string>> = {
  gemini: 'gemini-helium',
  helium: 'gemini-helium',
};

/** Legacy ACP option id renames kept aligned with DSH session-settings. */
const ACP_OPTION_ID_RENAMES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  antigravity: { thinking_level: 'thought_level' },
};

export function migrateAcpOptionId(agent: string | undefined, id: string): string {
  const trimmed = id.trim();
  if (!agent) return trimmed;
  return ACP_OPTION_ID_RENAMES[agent]?.[trimmed] ?? trimmed;
}

/**
 * Strip control characters and collapse whitespace for safe diagnostic display while preserving
 * full Unicode/Chinese model names (e.g. `免费低能`).
 */
function cleanDisplayToken(value: string, maxLen = 128): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]+/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, maxLen);
}

/**
 * Resolve a requested model identifier against a standard provider's catalog models.
 * Exact id always wins; known short aliases (`gemini` / `helium` -> `gemini-helium`),
 * unambiguous folded id (or `group/<id>`) and unambiguous display name matches (including
 * Chinese/Unicode names such as `免费低能`) follow.
 */
export function resolveStandardCatalogModel<T extends { id: string; name?: string }>(
  models: readonly T[],
  requestedModel: string,
): T | undefined {
  const trimmed = requestedModel.trim();
  if (!trimmed) return undefined;
  const exact = models.find(model => model.id === trimmed);
  if (exact) return exact;
  const lower = trimmed.toLowerCase();
  const aliasTarget = MODEL_ALIAS_CANONICAL[lower];
  if (aliasTarget) {
    const aliasMatch = models.find(model =>
      model.id.toLowerCase() === aliasTarget
      || model.id.toLowerCase() === `group/${aliasTarget}`);
    if (aliasMatch) return aliasMatch;
  }
  const byFoldedId = models.filter(model =>
    model.id.toLowerCase() === lower || model.id.toLowerCase() === `group/${lower}`);
  if (byFoldedId.length === 1) return byFoldedId[0];
  const byName = models.filter(model => typeof model.name === 'string' && model.name.trim().toLowerCase() === lower);
  if (byName.length === 1) return byName[0];
  return undefined;
}

/**
 * Resolve a requested value against an ACP config option's advertised choices.
 * For model options (`category === 'model'` or `id === 'model'`), applies the shared
 * alias normalization (`gemini` / `helium` -> `gemini-helium`) and unambiguous folded matches.
 */
export function resolveAcpOptionChoice(
  option: A2AAcpConfigOption,
  requestedValue: string,
): A2AAcpConfigOptionChoice | undefined {
  const trimmed = requestedValue.trim();
  if (!trimmed) return undefined;
  const exact = option.options.find(choice => choice.value === trimmed);
  if (exact) return exact;
  const isModelOption = option.category === 'model' || option.id === 'model';
  if (!isModelOption) return undefined;
  const lower = trimmed.toLowerCase();
  const aliasTarget = MODEL_ALIAS_CANONICAL[lower];
  if (aliasTarget) {
    const directMatches = option.options.filter(choice => {
      const candidate = choice.value.toLowerCase();
      return candidate === aliasTarget || candidate === `group/${aliasTarget}`;
    });
    if (directMatches.length === 1) return directMatches[0];
    if (directMatches.length > 1) return undefined;
    const suffixMatches = option.options.filter(choice =>
      choice.value.toLowerCase().endsWith(`/${aliasTarget}`));
    if (suffixMatches.length === 1) return suffixMatches[0];
    if (suffixMatches.length > 1) return undefined;
  }
  const byFoldedValue = option.options.filter(choice => {
    const candidate = choice.value.toLowerCase();
    return candidate === lower || candidate === `group/${lower}`;
  });
  if (byFoldedValue.length === 1) return byFoldedValue[0];
  const byName = option.options.filter(choice => typeof choice.name === 'string' && choice.name.trim().toLowerCase() === lower);
  if (byName.length === 1) return byName[0];
  return undefined;
}

const UNKNOWN_PRESET_MESSAGE_PATTERN =
  /(?:\b(?:unknown|unsupported|invalid|unrecognized|not\s+found|not\s+enabled)\b[^\n]{0,64}\bpreset\b|\bpreset\b[^\n]{0,64}\b(?:not\s+found|unknown|unsupported|unrecognized|not\s+enabled|does\s+not\s+exist)\b)/i;

/**
 * Determine whether a remote error payload explicitly reports an unknown/unsupported agentPreset.
 * Must NEVER treat plain route-404 ("No route") or transport/5xx errors as unknown preset.
 */
export function classifyUnknownPresetError(
  payload: unknown,
): { isUnknownPreset: boolean; message?: string; availablePresets?: string[] } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { isUnknownPreset: false };
  }
  const record = payload as Record<string, unknown>;
  const code = typeof record.code === 'string' ? record.code.trim() : '';
  const rawMessage = typeof record.message === 'string' && record.message.trim()
    ? record.message.trim()
    : (typeof record.error === 'string' && record.error.trim() ? record.error.trim() : '');
  const isUnknownPreset =
    code === 'UNKNOWN_AGENT_PRESET'
    || code === 'PRESET_UNSUPPORTED'
    || (rawMessage.length > 0 && UNKNOWN_PRESET_MESSAGE_PATTERN.test(rawMessage));
  if (!isUnknownPreset) return { isUnknownPreset: false };
  const availablePresets = Array.isArray(record.availablePresets)
    ? record.availablePresets
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map(item => cleanDisplayToken(item, 128))
      .filter(Boolean)
      .slice(0, 32)
    : undefined;
  return {
    isUnknownPreset: true,
    ...(rawMessage ? { message: cleanDisplayToken(rawMessage, 300) } : {}),
    ...(availablePresets?.length ? { availablePresets } : {}),
  };
}

export function optionCatalogCacheKey(remote: string, endpointUrl: string, agentPreset: string | undefined): string {
  return `${remote}\0${endpointUrl}\0${agentPreset ?? 'standard'}`;
}

interface CacheEntry {
  catalog: A2AOptionCatalog;
  expiresAt: number;
}

/**
 * Lightweight short-TTL in-memory cache for remote option catalog lookups with single-flight coalescing.
 * Only caches successful catalog hits; transient network/timeout errors and unknown-preset errors are not cached.
 */
export class OptionCatalogCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<OptionCatalogLookupResult>>();
  private generation = 0;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options?: { ttlMs?: number; maxEntries?: number; now?: () => number }) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_OPTION_CATALOG_CACHE_TTL_MS;
    this.maxEntries = options?.maxEntries ?? MAX_CACHE_ENTRIES;
    this.now = options?.now ?? (() => Date.now());
  }

  get(key: string): A2AOptionCatalog | undefined {
    if (this.ttlMs <= 0) return undefined;
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (this.now() >= hit.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    return structuredClone(hit.catalog);
  }

  set(key: string, catalog: A2AOptionCatalog): void {
    if (this.ttlMs <= 0) return;
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, { catalog: structuredClone(catalog), expiresAt: this.now() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  async getOrFetch(
    key: string,
    fetcher: () => Promise<OptionCatalogLookupResult>,
  ): Promise<OptionCatalogLookupResult> {
    const cached = this.get(key);
    if (cached) return { status: 'ok', catalog: cached, fromCache: true };
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const gen = this.generation;
    const promise = (async () => {
      const result = await fetcher();
      if (result.status === 'ok' && this.generation === gen) this.set(key, result.catalog);
      return result;
    })();
    this.inFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
    }
  }

  clear(): void {
    this.generation += 1;
    this.entries.clear();
    this.inFlight.clear();
  }

  size(): number {
    return this.entries.size;
  }
}

export interface ValidateDispatchOptionsInput {
  remote: string;
  agentPreset?: string;
  selectedOptions?: A2ASelectedOptions;
  provider?: string;
  model?: string;
  reasoning?: string;
  lookup: OptionCatalogLookupResult;
}

export interface ValidateDispatchOptionsResult {
  normalizedProvider?: string;
  normalizedModel?: string;
  normalizedReasoning?: string;
  normalizedAcpOptions?: A2AAcpOptions;
  normalizedSelectedOptions?: A2ASelectedOptions;
  catalog?: A2AOptionCatalog;
}

/**
 * Validate preset, kind, standard model/reasoning, or ACP mode/options against a fetched catalog.
 * Throws `DispatchPreflightError` on definite mismatches; safely passes through when `lookup` is `unavailable`.
 */
export function validateDispatchOptionsAgainstCatalog(
  input: ValidateDispatchOptionsInput,
): ValidateDispatchOptionsResult {
  const { remote, agentPreset, selectedOptions, provider, model, reasoning, lookup } = input;
  const presetLabel = agentPreset ?? 'standard';

  if (lookup.status === 'unknown_preset') {
    const shownPresets = lookup.availablePresets
      ?.map(p => cleanDisplayToken(p))
      .filter(Boolean)
      .slice(0, MAX_SUMMARY_ITEMS);
    const presets = shownPresets?.length
      ? `. Available presets: ${shownPresets.join(', ')}`
      : '';
    const detail = !presets && lookup.message ? ` (${cleanDisplayToken(lookup.message, 300)})` : '';
    throw new DispatchPreflightError(
      'UNKNOWN_AGENT_PRESET',
      `Unknown agent preset "${cleanDisplayToken(lookup.preset || presetLabel)}" on remote "${cleanDisplayToken(remote)}"${detail}${presets}`,
      {
        remote,
        agentPreset: lookup.preset || presetLabel,
        ...(shownPresets?.length ? { availablePresets: shownPresets } : {}),
      },
    );
  }

  if (lookup.status === 'unavailable') {
    const expectedKind = isAcpAgentPreset(agentPreset) ? 'acp' : 'standard';
    if (selectedOptions !== undefined && selectedOptions.kind !== expectedKind) {
      throw new DispatchPreflightError(
        'OPTION_KIND_MISMATCH',
        `selectedOptions.kind "${selectedOptions.kind}" does not match preset "${presetLabel}" (expected "${expectedKind}")`,
        { preset: presetLabel, expectedKind, actualKind: selectedOptions.kind },
      );
    }
    if ((provider !== undefined || model !== undefined) && expectedKind === 'acp') {
      throw new DispatchPreflightError(
        'OPTION_KIND_MISMATCH',
        `provider and model apply only to standard presets, not "${presetLabel}" (expected "acp")`,
        { preset: presetLabel, expectedKind: 'acp', actualKind: 'standard' },
      );
    }
    const degradedProvider = selectedOptions?.kind === 'standard' && !selectedOptions.confirmDefault && selectedOptions.provider !== undefined
      ? selectedOptions.provider
      : provider;
    const degradedModel = selectedOptions?.kind === 'standard' && !selectedOptions.confirmDefault && selectedOptions.model !== undefined
      ? selectedOptions.model
      : model;
    const degradedReasoning = selectedOptions?.kind === 'standard' && !selectedOptions.confirmDefault
      ? (selectedOptions.reasoning ?? reasoning)
      : reasoning;
    return {
      ...(degradedProvider !== undefined ? { normalizedProvider: degradedProvider } : {}),
      ...(degradedModel !== undefined ? { normalizedModel: degradedModel } : {}),
      ...(degradedReasoning !== undefined ? { normalizedReasoning: degradedReasoning } : {}),
      ...(selectedOptions ? { normalizedSelectedOptions: selectedOptions } : {}),
      ...(selectedOptions?.kind === 'acp' && !selectedOptions.confirmDefault
        ? {
            normalizedAcpOptions: {
              ...(selectedOptions.modeId ? { modeId: selectedOptions.modeId } : {}),
              ...(selectedOptions.options?.length ? { options: selectedOptions.options } : {}),
            },
          }
        : {}),
    };
  }

  const { catalog } = lookup;
  if (selectedOptions !== undefined && selectedOptions.kind !== catalog.kind) {
    throw new DispatchPreflightError(
      'OPTION_KIND_MISMATCH',
      `selectedOptions.kind "${selectedOptions.kind}" does not match preset "${catalog.preset}" (expected "${catalog.kind}")`,
      { preset: catalog.preset, expectedKind: catalog.kind, actualKind: selectedOptions.kind },
    );
  }
  if ((provider !== undefined || model !== undefined) && catalog.kind === 'acp') {
    throw new DispatchPreflightError(
      'OPTION_KIND_MISMATCH',
      `provider and model apply only to standard presets, not "${catalog.preset}" (expected "acp")`,
      { preset: catalog.preset, expectedKind: 'acp', actualKind: 'standard' },
    );
  }

  if (selectedOptions?.confirmDefault === true) {
    return { normalizedSelectedOptions: selectedOptions, catalog };
  }

  if (catalog.kind === 'standard') {
    const effProvider = selectedOptions?.kind === 'standard' && selectedOptions.provider !== undefined
      ? selectedOptions.provider
      : provider;
    const effModel = selectedOptions?.kind === 'standard' && selectedOptions.model !== undefined
      ? selectedOptions.model
      : model;
    const effReasoning = selectedOptions?.kind === 'standard'
      ? (selectedOptions.reasoning ?? reasoning)
      : reasoning;

    if (effProvider === undefined || effModel === undefined) {
      return {
        ...(selectedOptions ? { normalizedSelectedOptions: selectedOptions } : {}),
        catalog,
      };
    }

    const providerGroup = catalog.groups.find(group => group.id === effProvider);
    const matchedModel = providerGroup ? resolveStandardCatalogModel(providerGroup.models, effModel) : undefined;
    const isHostDefault = catalog.default.provider === effProvider && catalog.default.model === effModel;

    if (!matchedModel && !isHostDefault) {
      const groupCandidates = providerGroup?.models.map(m => `${providerGroup.id}/${cleanDisplayToken(m.id)}`) ?? [];
      const allCandidates = groupCandidates.length
        ? groupCandidates
        : catalog.groups.flatMap(g => g.models.map(m => `${cleanDisplayToken(g.id)}/${cleanDisplayToken(m.id)}`));
      const shown = allCandidates.filter(Boolean).slice(0, MAX_SUMMARY_ITEMS);
      const availableProviders = catalog.groups.map(g => cleanDisplayToken(g.id)).filter(Boolean).slice(0, MAX_SUMMARY_ITEMS);
      const suffix = shown.length
        ? `. Available: ${shown.join(', ')}`
        : (availableProviders.length ? `. Available providers: ${availableProviders.join(', ')}` : '');
      throw new DispatchPreflightError(
        'UNKNOWN_MODEL_OR_GROUP',
        `Unknown model or routing group: ${cleanDisplayToken(effProvider)}/${cleanDisplayToken(effModel)}${suffix}`,
        {
          provider: effProvider,
          model: effModel,
          ...(shown.length ? { available: shown } : {}),
          ...(availableProviders.length ? { availableProviders } : {}),
        },
      );
    }

    const resolvedModel = matchedModel ? matchedModel.id : effModel;
    if (effReasoning !== undefined && matchedModel?.reasoning?.efforts?.length) {
      const efforts = matchedModel.reasoning.efforts.map(e => e.id);
      if (!efforts.includes(effReasoning)) {
        const shownEfforts = efforts.map(e => cleanDisplayToken(e)).filter(Boolean).slice(0, MAX_SUMMARY_ITEMS);
        throw new DispatchPreflightError(
          'UNKNOWN_REASONING_EFFORT',
          `Unknown reasoning effort "${cleanDisplayToken(effReasoning)}" for ${cleanDisplayToken(effProvider)}/${cleanDisplayToken(resolvedModel)}. Available efforts: ${shownEfforts.join(', ')}`,
          {
            provider: effProvider,
            model: resolvedModel,
            reasoning: effReasoning,
            availableEfforts: shownEfforts,
          },
        );
      }
    }

    const normalizedSelectedOptions: A2ASelectedOptions | undefined = selectedOptions?.kind === 'standard'
      ? {
          kind: 'standard',
          provider: effProvider,
          model: resolvedModel,
          ...(effReasoning !== undefined ? { reasoning: effReasoning } : {}),
        }
      : selectedOptions;

    return {
      normalizedProvider: effProvider,
      normalizedModel: resolvedModel,
      ...(effReasoning !== undefined ? { normalizedReasoning: effReasoning } : {}),
      ...(normalizedSelectedOptions ? { normalizedSelectedOptions } : {}),
      catalog,
    };
  }

  // catalog.kind === 'acp'
  if (selectedOptions?.kind !== 'acp') {
    return { catalog };
  }

  if (selectedOptions.modeId !== undefined) {
    const advertisedModes = catalog.modes ?? [];
    const modeMatch = advertisedModes.find(m => m.id === selectedOptions.modeId);
    if (!modeMatch) {
      const availableModes = advertisedModes
        .map(m => cleanDisplayToken(m.id))
        .filter(Boolean)
        .slice(0, MAX_SUMMARY_ITEMS);
      const suffix = availableModes.length
        ? `. Available modes: ${availableModes.join(', ')}`
        : '. This agent advertises no selectable modes';
      throw new DispatchPreflightError(
        'INVALID_ACP_MODE',
        `Invalid ACP mode "${cleanDisplayToken(selectedOptions.modeId)}" for preset "${cleanDisplayToken(catalog.preset)}"${suffix}`,
        {
          preset: catalog.preset,
          modeId: selectedOptions.modeId,
          availableModes,
        },
      );
    }
  }

  const normalizedItems: A2AAcpOptionItem[] = [];
  for (const item of selectedOptions.options ?? []) {
    const migratedId = migrateAcpOptionId(catalog.agent, item.id);
    const configOpt = catalog.configOptions.find(opt => opt.id === migratedId);
    if (!configOpt) {
      const availableOptionIds = catalog.configOptions
        .map(opt => cleanDisplayToken(opt.id))
        .filter(Boolean)
        .slice(0, MAX_SUMMARY_ITEMS);
      const suffix = availableOptionIds.length
        ? `. Available options: ${availableOptionIds.join(', ')}`
        : '. This agent advertises no configurable options';
      throw new DispatchPreflightError(
        'INVALID_ACP_OPTION',
        `Invalid ACP option "${cleanDisplayToken(item.id)}" for preset "${cleanDisplayToken(catalog.preset)}"${suffix}`,
        {
          preset: catalog.preset,
          optionId: item.id,
          availableOptionIds,
        },
      );
    }
    if (configOpt.options.length > 0) {
      const choice = resolveAcpOptionChoice(configOpt, item.value);
      if (!choice) {
        const availableValues = configOpt.options
          .map(c => cleanDisplayToken(c.value))
          .filter(Boolean)
          .slice(0, MAX_SUMMARY_ITEMS);
        throw new DispatchPreflightError(
          'INVALID_ACP_OPTION',
          `Invalid value "${cleanDisplayToken(item.value)}" for ACP option "${cleanDisplayToken(configOpt.id)}" on preset "${cleanDisplayToken(catalog.preset)}". Available values for ${cleanDisplayToken(configOpt.id)}: ${availableValues.join(', ')}`,
          {
            preset: catalog.preset,
            optionId: configOpt.id,
            value: item.value,
            availableValues,
          },
        );
      }
      normalizedItems.push({ id: configOpt.id, value: choice.value });
    } else {
      normalizedItems.push({ id: configOpt.id, value: item.value.trim() });
    }
  }

  const normalizedAcpOptions: A2AAcpOptions | undefined =
    selectedOptions.modeId !== undefined || normalizedItems.length > 0
      ? {
          ...(selectedOptions.modeId !== undefined ? { modeId: selectedOptions.modeId } : {}),
          ...(normalizedItems.length > 0 ? { options: normalizedItems } : {}),
        }
      : undefined;

  const normalizedSelectedOptions: A2ASelectedOptions = {
    kind: 'acp',
    ...(selectedOptions.modeId !== undefined ? { modeId: selectedOptions.modeId } : {}),
    ...(normalizedItems.length > 0 ? { options: normalizedItems } : {}),
  };

  return {
    ...(normalizedAcpOptions ? { normalizedAcpOptions } : {}),
    normalizedSelectedOptions,
    catalog,
  };
}
