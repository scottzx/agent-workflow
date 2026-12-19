/**
 * Live DSH 0.3 design-token bridge for the embedded `/workbench/ui/` iframe.
 *
 * DSH 0.3 defines the `--dsw-static-*` / `--dsw-alias-*` / `--dsw-font-*` /
 * `--dsw-elevation-*` token families on `body`, and flips dark mode with the boolean
 * `body[data-ds-dark-theme]` attribute. Only `--dsw-radius-*`, `--dsw-font-family`,
 * `--ds-font-family-code` and the `--dsh-content-font-size*` reading-size tokens
 * live on `:root` (content size is also written as an inline `body` style).
 *
 * When the workbench is opened inside a same-origin DSH host (`<iframe src="/workbench/ui/">`),
 * this module mirrors the host document's active CSS custom properties — reading both
 * `documentElement` and `body`, with `body` taking precedence over `:root` — and its theme
 * attributes onto the iframe, and watches both host roots for live theme switches via
 * `MutationObserver`.
 *
 * When opened standalone (or cross-origin), it is a safe no-op and `app.css`'s built-in DSH
 * `--dsw-*` token sheet provides full light/dark parity.
 */

/**
 * Canonical DSH 0.3 `@deepseek-ai/dsh-client-ui-theme` tokens mirrored when present.
 * `extractDswTokenOverrides` also enumerates every other `--dsw-*` custom property.
 */
export const DSW_CANONICAL_TOKENS = [
    // DSH 0.3 alias surfaces, borders, ink and states (declared on `body`).
    '--dsw-alias-bg-base',
    '--dsw-alias-bg-layer-1',
    '--dsw-alias-bg-layer-2',
    '--dsw-alias-bg-layer-3',
    '--dsw-alias-bg-module-platform',
    '--dsw-alias-bg-overlay',
    '--dsw-alias-bg-document-preview',
    '--dsw-alias-border-l1',
    '--dsw-alias-border-l2',
    '--dsw-alias-border-l3',
    '--dsw-alias-border-l4',
    '--dsw-alias-border-selected',
    '--dsw-alias-label-primary',
    '--dsw-alias-label-secondary',
    '--dsw-alias-label-tertiary',
    '--dsw-alias-label-caption',
    '--dsw-alias-label-dimmed',
    '--dsw-alias-brand-primary',
    '--dsw-alias-link',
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
    '--dsw-alias-scrollbar-bg-l1',
    '--dsw-alias-scrollbar-bg-l2',
    '--dsw-alias-scrollbar-hover-l1',
    '--dsw-alias-scrollbar-hover-l2',
    '--dsw-alias-settings-card-fill',
    '--dsw-alias-settings-card-stroke',
    // DSH 0.3 geometry (declared on `:root`).
    '--dsw-radius-xs',
    '--dsw-radius-sm',
    '--dsw-radius-md',
    '--dsw-radius-lg',
    '--dsw-radius-xl',
    '--dsw-radius-panel',
    // DSH 0.3 elevation (declared on `body` / `body *`).
    '--dsw-elevation-subtle',
    '--dsw-elevation-stroke-color',
    '--dsw-elevation-stroke',
    '--dsw-elevation-panel',
    '--dsw-elevation-prominent',
    '--dsw-elevation-soft',
    // DSH 0.3 typography: font families plus the content-size knobs.
    '--dsw-font-family',
    '--dsw-font-family-brand',
    '--dsw-font-sans',
    '--dsw-font-mono',
    '--ds-font-family-code',
    '--dsh-content-font-size',
    '--dsh-content-font-size-secondary',
    // DSH 0.3 focus rings.
    '--dsw-focus-ring-width',
    '--dsw-focus-ring-color',
    // Common alias palette neighbours used by DSH 0.3 surfaces.
    '--dsw-alias-state-idle-primary',
    '--dsw-alias-state-error-secondary',
    '--dsw-alias-state-success-secondary',
    '--dsw-alias-state-warn-secondary',
    '--dsw-alias-state-warn-label',
    '--dsw-alias-label-primary-foreground',
    '--dsw-alias-label-primary-inverted',
    '--dsw-alias-label-primary-dimmed',
    '--dsw-alias-label-document-preview',
    '--dsw-alias-bg-skeleton',
    '--dsw-alias-bg-mask-1',
    '--dsw-alias-bg-mask-2',
    '--dsw-alias-bg-mask-3',
    '--dsw-alias-interactive-bg-hover-accent',
    '--dsw-alias-interactive-bg-hover-danger',
    '--dsw-alias-button-primary-fill',
    '--dsw-alias-button-primary-hover',
    '--dsw-alias-button-info-fill',
    '--dsw-alias-markdown-code-block',
    '--dsw-alias-markdown-inline-code',
    '--dsw-alias-menu-icon',
    '--dsw-alias-tooltip-bg',
    '--dsw-alias-toast-bg',
    '--dsw-shadow-lv1',
    '--dsw-shadow-lv2',
    '--dsw-shadow-lv3',
    '--dsw-linear-gradient-think',
    '--dsw-linear-think-select',
    '--dsw-mask-blur',
    '--dsw-menu-backdrop-filter',
] as const;

/** Non-`--dsw-*` host tokens carried by the DSH 0.3 token snapshot. */
export const DSW_HOST_EXTRA_TOKENS = [
    '--ds-font-family-code',
    '--dsh-content-font-size',
    '--dsh-content-font-size-secondary',
] as const;

/** True for the custom properties that belong to the DSH 0.3 host snapshot. */
export function isDswHostToken(name: string): boolean {
    return name.startsWith('--dsw-') || (DSW_HOST_EXTRA_TOKENS as readonly string[]).includes(name);
}

export interface CssStyleLike {
    getPropertyValue(name: string): string;
    readonly length?: number;
    readonly [index: number]: string;
}

/**
 * Extract every non-empty DSH 0.3 host token from a computed style object: all `--dsw-*`
 * custom properties plus `--ds-font-family-code` and the two `--dsh-content-font-size*`
 * reading-size tokens. Pure & DOM-free so unit tests can verify token extraction directly.
 */
export function extractDswTokenOverrides(style: CssStyleLike): Record<string, string> {
    const out: Record<string, string> = {};
    const seen = new Set<string>();
    const read = (name: string) => {
        if (!isDswHostToken(name) || seen.has(name)) return;
        seen.add(name);
        const value = style.getPropertyValue(name).trim();
        if (value) out[name] = value;
    };
    for (const name of DSW_CANONICAL_TOKENS) read(name);
    const len = typeof style.length === 'number' ? style.length : 0;
    for (let i = 0; i < len; i += 1) {
        const prop = style[i];
        if (typeof prop === 'string') read(prop);
    }
    return out;
}

/**
 * Merge the `:root` and `body` host snapshots. DSH 0.3 declares most tokens on `body`,
 * so the body value overrides the same `:root` token.
 */
export function mergeDswTokenOverrides(rootStyle: CssStyleLike, bodyStyle?: CssStyleLike | null): Record<string, string> {
    return {
        ...extractDswTokenOverrides(rootStyle),
        ...(bodyStyle ? extractDswTokenOverrides(bodyStyle) : {}),
    };
}

export interface HostThemeRootLike {
    getAttribute?: (name: string) => string | null;
    hasAttribute?: (name: string) => boolean;
    classList?: { contains?: (name: string) => boolean };
}

/**
 * Infer explicit `'light' | 'dark'` theme from host root attributes/classes/color-scheme.
 * DSH 0.3's `body[data-ds-dark-theme]` is a boolean attribute: its mere presence (even the
 * empty string) means dark. `data-theme` / `data-color-scheme` / `.dark` / `color-scheme`
 * stay supported for other DSH hosts.
 */
export function inferHostColorScheme(root: HostThemeRootLike, computedColorScheme?: string): 'light' | 'dark' | undefined {
    const darkThemeAttr = root.getAttribute?.('data-ds-dark-theme');
    if (darkThemeAttr !== null && darkThemeAttr !== undefined) return 'dark';
    if (root.hasAttribute?.('data-ds-dark-theme') === true) return 'dark';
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
    body?: DomElementLike | null;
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
 * Mirror live DSH 0.3 tokens from a same-origin DSH parent window onto this document.
 * Reads `parentDoc.documentElement` and `parentDoc.body` (body overrides :root), and
 * writes the resolved theme to both `documentElement[data-theme]` and
 * `body[data-ds-dark-theme]`. Returns a disposer that disconnects observers; safe no-op
 * outside a same-origin iframe.
 */
export function installDswHostThemeSync(env?: BrowserGlobalLike): () => void {
    const host = env ?? (globalThis as unknown as BrowserGlobalLike);
    const win = host.window;
    const doc = host.document;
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
    const parentBody = parentDoc?.body ?? null;
    const localRoot = doc.documentElement;
    const localBody = doc.body ?? null;
    if (!parentRoot || !localRoot) return () => {};

    let appliedKeys: string[] = [];

    const sync = () => {
        try {
            const parentWin = parentDoc?.defaultView ?? win.parent;
            if (!parentWin?.getComputedStyle) return;
            const rootComputed = parentWin.getComputedStyle(parentRoot);
            const bodyComputed = parentBody ? parentWin.getComputedStyle(parentBody) : undefined;
            const tokens = mergeDswTokenOverrides(rootComputed, bodyComputed);
            const nextKeys = Object.keys(tokens);
            for (const oldKey of appliedKeys) {
                if (!(oldKey in tokens)) {
                    localRoot.style.removeProperty(oldKey);
                    localBody?.style.removeProperty(oldKey);
                }
            }
            for (const [key, value] of Object.entries(tokens)) {
                localRoot.style.setProperty(key, value);
                localBody?.style.setProperty(key, value);
            }
            appliedKeys = nextKeys;

            const bodyScheme = parentBody ? inferHostColorScheme(parentBody, bodyComputed?.colorScheme) : undefined;
            const scheme = bodyScheme ?? inferHostColorScheme(parentRoot, rootComputed.colorScheme);
            if (scheme) localRoot.setAttribute('data-theme', scheme);
            else localRoot.removeAttribute('data-theme');
            if (localBody) {
                if (scheme === 'dark') localBody.setAttribute('data-ds-dark-theme', '');
                else localBody.removeAttribute('data-ds-dark-theme');
            }
        } catch {
            /* Keep existing CSS fallback tokens if host document becomes inaccessible. */
        }
    };

    sync();

    let observer: MutationObserverLike | undefined;
    if (typeof host.MutationObserver === 'function') {
        observer = new host.MutationObserver(() => sync());
        const observerOptions = {
            attributes: true,
            attributeFilter: ['class', 'style', 'data-theme', 'data-color-scheme', 'data-ds-dark-theme'],
        };
        observer.observe(parentRoot, observerOptions);
        if (parentBody) observer.observe(parentBody, observerOptions);
    }

    const media = typeof win.matchMedia === 'function' ? win.matchMedia('(prefers-color-scheme: dark)') : undefined;
    const onMedia = () => sync();
    media?.addEventListener?.('change', onMedia);

    let disposed = false;
    return () => {
        if (disposed) return;
        disposed = true;
        observer?.disconnect();
        media?.removeEventListener?.('change', onMedia);
    };
}
