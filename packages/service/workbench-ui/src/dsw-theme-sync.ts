/**
 * Live DSH `--dsw-*` design-token bridge for the embedded `/workbench/ui/` iframe.
 *
 * When the workbench is opened inside a same-origin DSH host (`<iframe src="/workbench/ui/">`),
 * this module mirrors the host document's active `--dsw-*` CSS custom properties and theme
 * attributes (`data-theme` / `data-color-scheme` / `color-scheme`) onto the iframe's `:root`,
 * and watches for live theme switches via `MutationObserver`.
 *
 * When opened standalone (or cross-origin), it is a safe no-op and `app.css`'s built-in DSH
 * `--dsw-*` token sheet provides full light/dark parity.
 */

/** Canonical DSH `@deepseek-ai/dsh-client-ui-theme` semantic tokens mirrored when present. */
export const DSW_CANONICAL_TOKENS = [
    '--dsw-alias-bg-base',
    '--dsw-alias-bg-layer-1',
    '--dsw-alias-bg-layer-2',
    '--dsw-alias-bg-layer-3',
    '--dsw-alias-border-l1',
    '--dsw-alias-border-l2',
    '--dsw-alias-border-l3',
    '--dsw-alias-border-l4',
    '--dsw-alias-border-selected',
    '--dsw-alias-label-primary',
    '--dsw-alias-label-secondary',
    '--dsw-alias-label-tertiary',
    '--dsw-alias-brand-primary',
    '--dsw-alias-state-business-primary',
    '--dsw-alias-state-business-tertiary',
    '--dsw-alias-state-success-primary',
    '--dsw-alias-state-success-tertiary',
    '--dsw-alias-state-warn-primary',
    '--dsw-alias-state-warn-tertiary',
    '--dsw-alias-state-error-primary',
    '--dsw-alias-state-error-tertiary',
    '--dsw-alias-interactive-bg-hover',
    '--dsw-alias-interactive-bg-active',
    '--dsw-alias-scrollbar-thumb',
    '--dsw-alias-scrollbar-thumb-hover',
    '--dsw-radius-sm',
    '--dsw-radius-md',
    '--dsw-radius-lg',
    '--dsw-elevation-subtle',
    '--dsw-elevation-prominent',
    '--dsw-font-sans',
    '--dsw-font-mono',
] as const;

export interface CssStyleLike {
    getPropertyValue(name: string): string;
    readonly length?: number;
    readonly [index: number]: string;
}

/**
 * Extract every non-empty `--dsw-*` CSS custom property from a computed style object.
 * Pure & DOM-free so unit tests can verify token extraction directly.
 */
export function extractDswTokenOverrides(style: CssStyleLike): Record<string, string> {
    const out: Record<string, string> = {};
    const seen = new Set<string>();
    const read = (name: string) => {
        if (!name.startsWith('--dsw-') || seen.has(name)) return;
        seen.add(name);
        const value = style.getPropertyValue(name).trim();
        if (value) out[name] = value;
    };
    for (const name of DSW_CANONICAL_TOKENS) read(name);
    const len = typeof style.length === 'number' ? style.length : 0;
    for (let i = 0; i < len; i += 1) {
        const prop = style[i];
        if (typeof prop === 'string' && prop.startsWith('--dsw-')) read(prop);
    }
    return out;
}

/** Infer explicit `'light' | 'dark'` theme from host root attributes/classes/color-scheme. */
export function inferHostColorScheme(root: {
    getAttribute?: (name: string) => string | null;
    classList?: { contains?: (name: string) => boolean };
}, computedColorScheme?: string): 'light' | 'dark' | undefined {
    const attr = (root.getAttribute?.('data-theme') || root.getAttribute?.('data-color-scheme') || '').trim().toLowerCase();
    if (attr === 'dark' || attr === 'light') return attr;
    if (root.classList?.contains?.('dark')) return 'dark';
    if (root.classList?.contains?.('light')) return 'light';
    const scheme = (computedColorScheme || '').trim().toLowerCase();
    if (scheme === 'dark' || scheme === 'light') return scheme;
    return undefined;
}

interface DomStyleDeclarationLike extends CssStyleLike {
    colorScheme?: string;
    setProperty(name: string, value: string): void;
    removeProperty(name: string): string;
}

interface DomElementLike {
    style: DomStyleDeclarationLike;
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
    removeAttribute(name: string): void;
    classList?: { contains(name: string): boolean };
}

interface DomDocumentLike {
    documentElement?: DomElementLike | null;
    defaultView?: DomWindowLike | null;
}

interface MediaQueryListLike {
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
}

interface DomWindowLike {
    parent?: DomWindowLike | null;
    document?: DomDocumentLike | null;
    getComputedStyle: (el: DomElementLike) => DomStyleDeclarationLike;
    matchMedia?: (query: string) => MediaQueryListLike;
}

interface MutationObserverLike {
    observe(target: DomElementLike, options: { attributes?: boolean; attributeFilter?: string[] }): void;
    disconnect(): void;
}

interface BrowserGlobalLike {
    window?: DomWindowLike;
    document?: DomDocumentLike;
    MutationObserver?: new (callback: () => void) => MutationObserverLike;
}

/**
 * Mirror live `--dsw-*` tokens from a same-origin DSH parent window onto this document's `:root`.
 * Returns a disposer that disconnects observers; safe no-op outside a same-origin iframe.
 */
export function installDswHostThemeSync(): () => void {
    const env = globalThis as unknown as BrowserGlobalLike;
    const win = env.window;
    const doc = env.document;
    if (!win || !doc) return () => {};
    let parentDoc: DomDocumentLike | null | undefined;
    try {
        if (!win.parent || win.parent === win) return () => {};
        parentDoc = win.parent.document;
    } catch {
        // Cross-origin parent: keep built-in `--dsw-*` token sheet cleanly.
        return () => {};
    }
    const parentRoot = parentDoc?.documentElement;
    const localRoot = doc.documentElement;
    if (!parentRoot || !localRoot) return () => {};

    let appliedKeys: string[] = [];

    const sync = () => {
        try {
            const parentWin = parentDoc?.defaultView ?? win.parent;
            if (!parentWin?.getComputedStyle) return;
            const computed = parentWin.getComputedStyle(parentRoot);
            const tokens = extractDswTokenOverrides(computed);
            const nextKeys = Object.keys(tokens);
            for (const oldKey of appliedKeys) {
                if (!(oldKey in tokens)) localRoot.style.removeProperty(oldKey);
            }
            for (const [key, value] of Object.entries(tokens)) {
                localRoot.style.setProperty(key, value);
            }
            appliedKeys = nextKeys;
            const scheme = inferHostColorScheme(parentRoot, computed.colorScheme);
            if (scheme) localRoot.setAttribute('data-theme', scheme);
            else localRoot.removeAttribute('data-theme');
        } catch {
            /* Keep existing CSS fallback tokens if host document becomes inaccessible. */
        }
    };

    sync();

    let observer: MutationObserverLike | undefined;
    if (typeof env.MutationObserver === 'function') {
        observer = new env.MutationObserver(() => sync());
        observer.observe(parentRoot, {
            attributes: true,
            attributeFilter: ['class', 'style', 'data-theme', 'data-color-scheme'],
        });
    }

    const media = typeof win.matchMedia === 'function' ? win.matchMedia('(prefers-color-scheme: dark)') : undefined;
    const onMedia = () => sync();
    media?.addEventListener?.('change', onMedia);

    return () => {
        observer?.disconnect();
        media?.removeEventListener?.('change', onMedia);
    };
}
