/** The tab modules and the hash that names each one. Kept free of `location` so the page shell and
 * the tests can agree on the mapping without a DOM: the hash is the browser's only routing state. */
export type AcpModule = 'approvals' | 'todos' | 'pm' | 'cases' | 'tasks' | 'workflows' | 'agents' | 'telemetry';

export type TelemetrySubtab = 'spectrum' | 'topology' | 'logical';

export const modules: readonly AcpModule[] = ['approvals', 'todos', 'pm', 'cases', 'tasks', 'workflows', 'agents', 'telemetry'];

/** A detail hash (`#acp/tasks/<jobId>?mode=drawer`) still names its module, so opening a detail keeps the tab. */
const MODULE_HASH = /^#acp\/(approvals|todos|pm|cases|tasks|workflows|agents|telemetry)(?:[/?]|$)/;

export function moduleFromHash(hash: string): AcpModule | undefined {
    const match = MODULE_HASH.exec(hash);
    return match ? (match[1] as AcpModule) : undefined;
}

/** Whether a module belongs under the top-level "Sessions & Collaboration" umbrella. */
export function isCollaborationModule(module: AcpModule): boolean {
    return module === 'telemetry' || module === 'tasks' || module === 'cases';
}

/** Optional `?tab=topology|logical|spectrum` query on `#acp/telemetry`. Defaults to `'spectrum'` when omitted. */
export function telemetrySubtabFromHash(hash: string): TelemetrySubtab {
    const queryIndex = hash.indexOf('?');
    if (queryIndex < 0) return 'spectrum';
    const params = new URLSearchParams(hash.slice(queryIndex + 1));
    const tab = params.get('tab');
    if (tab === 'topology' || tab === 'logical') return tab;
    return 'spectrum';
}

/** What a module switch writes. A hash that already names this module (including a detail) is left alone. */
export function hashForModule(module: AcpModule, telemetrySubtab?: TelemetrySubtab): string {
    if (module === 'telemetry' && (telemetrySubtab === 'topology' || telemetrySubtab === 'logical')) {
        return `#acp/telemetry?tab=${telemetrySubtab}`;
    }
    return `#acp/${module}`;
}

export type WorkbenchEmbedMode = 'trajectory';

export interface WorkbenchEmbedConfig {
    embed?: WorkbenchEmbedMode;
    sessionId?: string;
}

/** Parse optional `?embed=trajectory&sessionId=...` query parameters safely without a DOM. */
export function embedConfigFromSearch(search: string): WorkbenchEmbedConfig {
    const raw = search.startsWith('?') ? search.slice(1) : search;
    if (!raw) return {};
    const params = new URLSearchParams(raw);
    const embedRaw = (params.get('embed') ?? '').trim();
    const embed: WorkbenchEmbedMode | undefined = embedRaw === 'trajectory' ? 'trajectory' : undefined;
    const sidRaw = (params.get('sessionId') ?? '').trim();
    const sessionId = sidRaw && sidRaw.length <= 512 && !/[\u0000-\u001f\u007f]/.test(sidRaw) ? sidRaw : undefined;
    return {
        ...(embed ? { embed } : {}),
        ...(sessionId ? { sessionId } : {}),
    };
}

export interface TelemetryHashFocus {
    sessionId?: string;
    traceId?: string;
}

function safeFocusValue(raw: string | null): string | undefined {
    const value = (raw ?? '').trim();
    if (!value || value.length > 512 || /[\u0000-\u001f\u007f]/.test(value)) return undefined;
    return value;
}

/**
 * Parse the read-only telemetry deep link written by the Todo "轨迹 →" button:
 * `#acp/telemetry?session=<sessionId>&trace=<traceId>` (either part optional). Returns `undefined`
 * for any other hash so an unrelated route can never smuggle a focus target in.
 */
export function telemetryFocusFromHash(hash: string): TelemetryHashFocus | undefined {
    if (moduleFromHash(hash) !== 'telemetry') return undefined;
    const queryAt = hash.indexOf('?');
    if (queryAt < 0) return undefined;
    const params = new URLSearchParams(hash.slice(queryAt + 1));
    const sessionId = safeFocusValue(params.get('session'));
    const traceId = safeFocusValue(params.get('trace'));
    if (!sessionId && !traceId) return undefined;
    return {
        ...(sessionId ? { sessionId } : {}),
        ...(traceId ? { traceId } : {}),
    };
}
