/**
 * Per-session loopback MCP bridge descriptor for ACP adapters that drop `session/new` `mcpServers`
 * (such as `pi-acp`). Written synchronously by the DSH plugin on `onSessionBound` so a lightweight
 * Pi extension can call `pi.registerMcpServer('oneagents-conversation', ...)` without modifying
 * `pi` or `pi-acp`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CONVERSATION_MCP_SERVER_NAME } from './mcp-registry.js';

export interface PiMcpBridgeDescriptor {
  version: 1;
  agentSessionId: string;
  dshSessionId: string;
  serverName: string;
  url: string;
  headers: Record<string, string>;
  updatedAt: string;
}

export function defaultPiMcpBridgeDirectory(): string {
  return process.env.ONEAGENTS_PI_MCP_BRIDGE_DIR?.trim() || join(homedir(), '.1agents', 'pi-mcp-bridge');
}

export function piMcpBridgePath(agentSessionId: string, directory = defaultPiMcpBridgeDirectory()): string {
  return join(directory, `${createHash('sha256').update(agentSessionId).digest('hex')}.json`);
}

/**
 * Atomically persist a 0o600 per-session HTTP MCP descriptor keyed by `sha256(agentSessionId)`.
 * Only loopback URLs are written.
 */
export function writePiMcpBridgeDescriptor(input: {
  agentSessionId: string;
  dshSessionId: string;
  url: string;
  headers: Record<string, string>;
  directory?: string;
}): string {
  const dir = input.directory ?? defaultPiMcpBridgeDirectory();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = piMcpBridgePath(input.agentSessionId, dir);
  const temp = `${target}.${randomUUID()}`;
  const payload: PiMcpBridgeDescriptor = {
    version: 1,
    agentSessionId: input.agentSessionId,
    dshSessionId: input.dshSessionId,
    serverName: CONVERSATION_MCP_SERVER_NAME,
    url: input.url,
    headers: { ...input.headers },
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  renameSync(temp, target);
  return target;
}
