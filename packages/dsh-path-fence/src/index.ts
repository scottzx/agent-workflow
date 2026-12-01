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
import { installDirectoryTool } from './directory-tool.js';
import type { DirectoryToolContext, RequestDirectoryAccessTool } from './directory-tool.js';
import { PathFenceService, resolveEffectiveSessionFence } from './session-state.js';
import type { EffectiveSessionFence, PathFenceConfig, SessionLike } from './session-state.js';

export * from './types.js';
export * from './roots.js';
export * from './session-state.js';
export * from './sandbox-provider.js';
export * from './tool-fence.js';
export * from './directory-tool.js';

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
    'Prefer relative paths inside the workspace. To work across directories, call request_directory_access to request access.',
  ];
  return lines.join(' ');
}

/**
 * The Cordis plugin apply function.
 *
 * @returns a disposer that removes the waterfall listeners and, when the host
 *   supports it, the registered service.
 */
export async function apply(ctx: PathFencePluginContext, config: PathFenceConfig = {}): Promise<() => void> {
  const service = new PathFenceService(ctx, config);
  await service.init();
  if (typeof ctx.provide === 'function') ctx.provide('pathFence', service);
  ctx.pathFence = service;

  const disposers: Array<() => void> = [];
  disposers.push(installToolFence(ctx, service));
  const tool: RequestDirectoryAccessTool = installDirectoryTool(ctx, service);

  const prompt = ctx.systemPrompt;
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

  // Keep a reference so the registered tool is observable to callers.
  void tool;

  return () => {
    for (const dispose of disposers) dispose();
  };
}

/** The standard Cordis plugin object. */
export const plugin = { name: '@1agents/dsh-path-fence', apply };

export default plugin;
