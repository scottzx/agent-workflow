/** The tab modules and the hash that names each one. Kept free of `location` so the page shell and
 * the tests can agree on the mapping without a DOM: the hash is the browser's only routing state. */
export type AcpModule = 'approvals' | 'todos' | 'cases' | 'tasks' | 'workflows' | 'agents' | 'telemetry';

export type TelemetrySubtab = 'spectrum' | 'topology';

export const modules: readonly AcpModule[] = ['approvals', 'todos', 'cases', 'tasks', 'workflows', 'agents', 'telemetry'];

/** A detail hash (`#acp/tasks/<jobId>?mode=drawer`) still names its module, so opening a detail keeps the tab. */
const MODULE_HASH = /^#acp\/(approvals|todos|cases|tasks|workflows|agents|telemetry)(?:[/?]|$)/;

export function moduleFromHash(hash: string): AcpModule | undefined {
    const match = MODULE_HASH.exec(hash);
    return match ? (match[1] as AcpModule) : undefined;
}

/** Whether a module belongs under the top-level "Sessions & Collaboration" umbrella. */
export function isCollaborationModule(module: AcpModule): boolean {
    return module === 'telemetry' || module === 'tasks' || module === 'cases';
}

/** Optional `?tab=topology|spectrum` query on `#acp/telemetry`. Defaults to `'spectrum'` when omitted. */
export function telemetrySubtabFromHash(hash: string): TelemetrySubtab {
    const queryIndex = hash.indexOf('?');
    if (queryIndex < 0) return 'spectrum';
    const params = new URLSearchParams(hash.slice(queryIndex + 1));
    return params.get('tab') === 'topology' ? 'topology' : 'spectrum';
}

/** What a module switch writes. A hash that already names this module (including a detail) is left alone. */
export function hashForModule(module: AcpModule, telemetrySubtab?: TelemetrySubtab): string {
    if (module === 'telemetry' && telemetrySubtab === 'topology') {
        return '#acp/telemetry?tab=topology';
    }
    return `#acp/${module}`;
}
