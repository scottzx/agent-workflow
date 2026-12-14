import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const SERVER_NAME = 'oneagents-conversation';
const TOOL_PREFIX = 'mcp__oneagents_conversation__';

function bridgePath(sessionId) {
  const dir = process.env.ONEAGENTS_PI_MCP_BRIDGE_DIR?.trim() || join(homedir(), '.1agents', 'pi-mcp-bridge');
  const hash = createHash('sha256').update(sessionId).digest('hex');
  return join(dir, `${hash}.json`);
}

function isLoopbackHttpUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
  } catch {
    return false;
  }
}

function readDescriptor(sessionId) {
  try {
    const raw = JSON.parse(readFileSync(bridgePath(sessionId), 'utf8'));
    if (typeof raw?.url !== 'string' || !isLoopbackHttpUrl(raw.url)) return undefined;
    const headers = {};
    if (raw.headers && typeof raw.headers === 'object' && !Array.isArray(raw.headers)) {
      for (const [key, value] of Object.entries(raw.headers)) {
        if (typeof value === 'string') headers[key] = value;
      }
    }
    return { url: raw.url, headers };
  } catch {
    return undefined;
  }
}

/** @param {import('@earendil-works/pi-coding-agent').ExtensionAPI} pi */
export default function (pi) {
  let lastSignature = '';

  const syncBridge = ctx => {
    const sessionId = ctx?.sessionManager?.getSessionId?.() || process.env.PI_SESSION_ID || '';
    if (!sessionId) return false;
    const desc = readDescriptor(sessionId);
    if (!desc) return false;
    const signature = JSON.stringify([desc.url, desc.headers]);
    if (signature === lastSignature) return false;
    pi.registerMcpServer(SERVER_NAME, {
      url: desc.url,
      headers: desc.headers,
      exposure: 'direct',
      description: 'DSH session identity anchor, A2A coordinator, conversation and ticket tools',
    });
    lastSignature = signature;
    return true;
  };

  pi.on('session_start', (_event, ctx) => {
    lastSignature = '';
    syncBridge(ctx);
  });

  pi.on('before_agent_start', async (_event, ctx) => {
    const registeredNow = syncBridge(ctx);
    if (!registeredNow) return;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (pi.getAllTools().some(tool => tool.name.startsWith(TOOL_PREFIX))) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  });
}
