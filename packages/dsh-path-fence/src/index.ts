/**
 * Cordis plugin entry for the independent DSH path fence.
 *
 * `apply(ctx, config)` wires the whole feature:
 * - registers the `ctx.pathFence` service (grant/revoke/boundary resolution +
 *   worktree grant detection) for PR-2 to call;
 * - installs the `tools/pre-execute` / `tools/post-execute` 1A fence;
 * - registers the 3A `request_directory_access` tool;
 * - injects the `oneagents:path-fence` runtime-context section under `strict`.
 *
 * `PathFenceSandboxProvider` is exported both here and as the standalone
 * `./sandbox` entry (to replace `id: sandbox` in a profile patch).
 *
 * @module @1agents/dsh-path-fence
 */
import { installToolFence } from './tool-fence.js';
import type { ToolFenceContext } from './tool-fence.js';
import { createRequestDirectoryAccessTool } from './directory-tool.js';
import type { DirectoryToolContext } from './directory-tool.js';
import { PathFenceService, resolveEffectiveSessionFence } from './session-state.js';
import type { EffectiveSessionFence, PathFenceConfig, SessionLike } from './session-state.js';

export * from './types.js';
export * from './roots.js';
export * from './session-state.js';
export * from './sandbox-provider.js';
export * from './tool-fence.js';
export * from './directory-tool.js';
export * from './readonly-shell.js';

/**
 * Cordis plugin identity. Declared as top-level named exports so the Cordis
 * Loader reads the ESM namespace `{ name, inject, apply }` directly — this
 * package intentionally ships **no** `export default`, because the Loader would
 * otherwise load the `default` object instead of the namespace
 * (`scripts/smoke-dsh-package.mjs`).
 */
export const name = 'oneagents-path-fence';

/**
 * The host services this plugin needs before it can mount: the 1A waterfall
 * (`tools`), subagent lineage + projections (`sessions`, `sessionProjections`)
 * and the 3A approval channel (`approval`).
 */
export const inject = ['tools', 'sessions', 'sessionProjections', 'approval'];

/** Structural `ctx.systemPrompt` service used to inject runtime context. */
export interface SystemPromptLike {
  context(definition: {
    name: string;
    order?: number;
    text: (context: { agent?: { session?: SessionLike } }) => string;
  }): unknown;
  getContextOrder?(name: string): number;
}

/** The structural host context the plugin needs. */
export interface PathFencePluginContext extends ToolFenceContext, DirectoryToolContext {
  systemPrompt?: SystemPromptLike;
  provide?(name: string, value: unknown): void;
  /** Cordis `ctx.get(name)` — returns the live service or `undefined`. */
  get?(name: string): unknown;
  /** Cordis `ctx.effect(factory)` — registers a fiber-scoped disposer. */
  effect?(callback: () => (() => void) | void): unknown;
  /**
   * Cordis `ctx.inject(deps, callback)` — runs `callback` with a child scope in
   * which every declared dependency is a readable service; the scope is disposed
   * with the fiber. This is the ONLY safe way to reach a service like
   * `systemPrompt` on a real Cordis 4.1.0 proxy.
   */
  inject?(deps: string[], callback: (scope: PathFencePluginContext) => void): unknown;
  pathFence?: PathFenceService;
  tools?: DirectoryToolContext['tools'];
}

/** Render the concise `oneagents:path-fence` runtime context (strict sessions only). */
export function renderPathFenceContext(effective: EffectiveSessionFence, session: SessionLike | undefined): string {
  if (effective.boundary !== 'strict') return '';
  const workspace = session?.header?.cwd ?? '(unknown workspace)';
  const extra = effective.extraRoots.map((root) => `${root.path} (${root.access})`);
  const lines = [
    'Current oneagents path-fence: boundary=strict.',
    `Workspace: ${JSON.stringify(workspace)}.`,
    `Authorized add-dir roots: ${extra.length > 0 ? extra.join(', ') : '(none)'}.`,
  ];
  // A read-only session CAN write its own isolated temp dir; say so explicitly so a
  // reviewer does not conclude "no temp writes at all" and escalate to 3A.
  if (effective.isolatedTempDir !== undefined && effective.isolatedTempDir.length > 0) {
    lines.push(`Isolated temp dir (TMPDIR): ${JSON.stringify(effective.isolatedTempDir)}.`);
  }
  lines.push('Prefer relative paths inside the workspace. To work across directories, call request_directory_access to request access.');
  return lines.join(' ');
}

/**
 * The Cordis plugin apply function.
 *
 * @returns an idempotent disposer that removes the waterfall listeners, the
 *   3A tool registration and, when the host supports it, the registered service.
 */
export async function apply(ctx: PathFencePluginContext, config: PathFenceConfig = {}): Promise<() => void> {
  const service = new PathFenceService(ctx, config);
  await service.init();

  // Register `ctx.pathFence` through Cordis' own service channel. A real Cordis
  // 4.1.0 `Context` exposes every service as a READ-ONLY proxy getter, so a plain
  // `ctx.pathFence = service` throws `Error ("cannot set property ... without
  // provide")`; only assign the property on a plain structural mock whose
  // `get('pathFence')` does not already return us.
  if (typeof ctx.provide === 'function') ctx.provide('pathFence', service);
  if (ctx.get?.('pathFence') !== service) {
    try {
      ctx.pathFence = service;
    } catch {
      // Real Cordis Context: `pathFence` is a read-only getter, already provided above.
    }
  }

  const disposers: Array<() => void> = [];
  // The 1A waterfall listeners (`tools/pre-execute`, `tools/post-execute`,
  // `working-directory/access`) each return a Cordis disposer.
  disposers.push(installToolFence(ctx, service));

  // The 3A `request_directory_access` tool. `ctx.tools.register` returns a
  // cancel function (the same handle `packages/dsh-plugin` captures with
  // `track(ctx.tools.register(...))`); capture it so a hot reload removes the
  // tool instead of leaking a stale registration. `installDirectoryTool` in
  // `directory-tool.ts` returns the tool object and drops that handle, so the
  // registration is done here to keep the disposer.
  const tool = createRequestDirectoryAccessTool(ctx, service);
  if (ctx.tools !== undefined && typeof ctx.tools.register === 'function') {
    const handle = ctx.tools.register(tool);
    if (typeof handle === 'function') disposers.push(handle as () => void);
  }

  // Inject the `oneagents:path-fence` runtime-context section. A real Cordis
  // 4.1.0 `Context` exposes services only through its inject proxy, so reading
  // `ctx.systemPrompt` directly throws `cannot get property "systemPrompt"
  // without inject`. Declare the dependency via `ctx.inject`; the registered
  // context is attached to the child scope and disposed with it. Minimal hosts
  // that lack `systemPrompt` (e.g. `smoke-dsh-package.mjs`) simply never fire the
  // callback and never throw. Plain structural mocks fall back to a safe read.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (scope) => {
      const prompt = scope.systemPrompt;
      if (prompt !== undefined && typeof prompt.context === 'function') {
        const order = typeof prompt.getContextOrder === 'function' ? prompt.getContextOrder('SANDBOX_POLICY') : 100;
        prompt.context({
          name: 'oneagents:path-fence',
          order,
          text: (context) => {
            const session = context?.agent?.session;
            return renderPathFenceContext(resolveEffectiveSessionFence(ctx, session, { service }), session);
          },
        });
      }
    });
  } else {
    const prompt = typeof ctx.get === 'function' ? (ctx.get('systemPrompt') as SystemPromptLike | undefined) : ctx.systemPrompt;
    if (prompt !== undefined && typeof prompt.context === 'function') {
      const order = typeof prompt.getContextOrder === 'function' ? prompt.getContextOrder('SANDBOX_POLICY') : 100;
      prompt.context({
        name: 'oneagents:path-fence',
        order,
        text: (context) => {
          const session = context?.agent?.session;
          return renderPathFenceContext(resolveEffectiveSessionFence(ctx, session, { service }), session);
        },
      });
    }
  }

  // One idempotent dispose: both the Cordis effect/`dispose` listener and the
  // returned handle may invoke it (e.g. the Loader disposes the fiber AND a
  // legacy caller calls the return value), so it must never double-run.
  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const fn of disposers) fn();
  };

  // Cordis unload lifecycle: the REAL-host cleanup relies on `ctx.effect` and the
  // returned disposer — Cordis runs the effect factory and invokes the returned
  // disposer when the fiber is disposed. `ctx.on('dispose')` is ONLY a non-Cordis
  // compatibility fallback for plain structural mocks and is NOT a dependency of
  // the real host path. Always return `dispose` for standalone callers/tests.
  if (typeof ctx.effect === 'function') ctx.effect(() => dispose);
  else if (typeof ctx.on === 'function') ctx.on('dispose', dispose);

  return dispose;
}

/** The standard Cordis plugin object (named import compatibility; no default export). */
export const plugin = { name, inject, apply };
