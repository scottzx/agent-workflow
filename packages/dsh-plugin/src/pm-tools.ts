/**
 * Shared executor for the `issue` and `pr` PM collaboration tools.
 *
 * Carries no DSH host dependency so the exact same implementation runs behind:
 *   - DSH native `ctx.tools.register` (`index.ts`)
 *   - In-process HTTP MCP `/1agents-acp/mcp` (`review.ts`, including Pi bridge)
 *   - Stdio fallback loopback `/1agents-acp/pm` (`review-mcp.ts`)
 */
import { validatePmArguments, type PmToolName } from './pm-spec.js';

export interface PmGatewayClient {
  invoke(method: string, params: Record<string, unknown>): Promise<unknown>;
}

export interface PmToolContext {
  /** Trusted authenticated session ID (never caller-supplied). */
  sessionId: string;
  /** Default workspace cwd of the calling session; injected only when `args.cwd` is omitted. */
  cwd?: string;
}

const PM_RPC_METHODS: Readonly<Record<PmToolName, 'pm_issue' | 'pm_pr'>> = {
  issue: 'pm_issue',
  pr: 'pm_pr',
};

/** Validate args fail-closed, inject trusted `originSessionId` + default `cwd`, and invoke the gateway PM RPC. */
export async function runPmTool(
  gateway: PmGatewayClient,
  ctx: PmToolContext,
  toolName: string,
  rawArgs: unknown,
): Promise<unknown> {
  const validated = validatePmArguments(toolName, rawArgs);
  if ('error' in validated) throw new Error(validated.error);
  const method = PM_RPC_METHODS[toolName as PmToolName];
  const params: Record<string, unknown> = {
    ...validated.value,
    originSessionId: ctx.sessionId,
  };
  if (params.cwd === undefined && typeof ctx.cwd === 'string' && ctx.cwd.trim().length > 0) {
    params.cwd = ctx.cwd;
  }
  return gateway.invoke(method, params);
}

/** Execute a PM tool and serialize the result as compact JSON text. */
export async function runPmToolText(
  gateway: PmGatewayClient,
  ctx: PmToolContext,
  toolName: string,
  rawArgs: unknown,
): Promise<string> {
  return JSON.stringify(await runPmTool(gateway, ctx, toolName, rawArgs));
}
