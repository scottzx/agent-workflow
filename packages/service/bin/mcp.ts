/**
 * CLI entrypoint for the lightweight A2A approval & task-ticket MCP server (`acp-service mcp`).
 */
import { parseArgs } from 'node:util';
import {
  A2A_APPROVAL_MCP_SERVER_NAME,
  A2A_APPROVAL_MCP_SERVICE_ID,
  DEFAULT_A2A_GATEWAY_URL,
  DEFAULT_COACH_AGENT,
  runA2AApprovalMcpStdio,
} from '../src/a2a/approval-mcp.js';

const USAGE = `Usage: acp-service mcp [--url URL] [--agent NAME] [--session ID]
                       [--origin-session ID] [--session-host HOST] [--host-session ID]
                       [--project-root DIR] [--profile coordinator]
                       [--auto-bind | --no-auto-bind]

Starts the unified A2A Coordinator MCP server on stdio (newline-delimited JSON-RPC 2.0):
  Layer A (8 tools): session_identity, session_bind, conversation_send, conversation_inbox,
                     room_create, room_members, room_post, room_history
  Layer B (5 tools, PM-gated): todo, task, approval, discover, observe

Options:
  --url URL              a2a-gateway HTTP URL (default: $A2A_GATEWAY_URL or ${DEFAULT_A2A_GATEWAY_URL})
  --agent NAME           Default coach agent name for decidedBy (default: $A2A_MCP_COACH_AGENT or ${DEFAULT_COACH_AGENT})
  --session ID           Default coach sessionId for decidedBy (default: $A2A_MCP_COACH_SESSION_ID or originSessionId)
  --origin-session ID    Default owner originSessionId (default: $A2A_DEFAULT_ORIGIN_SESSION_ID)
  --session-host HOST    Default session host (default: $A2A_DEFAULT_SESSION_HOST)
  --host-session ID      Default host session id (default: $A2A_DEFAULT_HOST_SESSION_ID, else the origin session id)
  --project-root DIR     Fixed project root for discover(action="role_rules") (default: $A2A_PROJECT_ROOT, else cwd)
  --profile NAME         Only "coordinator" is supported (default).
  --auto-bind            Bind the default host session before a dispatch (default)
  --no-auto-bind         Do not bind automatically
  -h, --help             Show this help message`;

function parseProfile(value: string): 'coordinator' {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'coordinator') return 'coordinator';
  throw new Error(`--profile only supports "coordinator" (legacy "full" profile has been removed; got ${JSON.stringify(value)})`);
}

export async function runMcpCli(argv: string[]): Promise<void> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return;
  }
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      url: { type: 'string' },
      agent: { type: 'string' },
      session: { type: 'string' },
      'origin-session': { type: 'string' },
      'session-host': { type: 'string' },
      'host-session': { type: 'string' },
      'project-root': { type: 'string' },
      profile: { type: 'string' },
      'auto-bind': { type: 'boolean' },
      'no-auto-bind': { type: 'boolean' },
    },
  });
  const autoBind = values['no-auto-bind'] ? false : values['auto-bind'] ? true : undefined;
  await runA2AApprovalMcpStdio({
    ...(values.url ? { gatewayUrl: values.url } : {}),
    ...(values.agent ? { coachAgent: values.agent } : {}),
    ...(values.session ? { coachSessionId: values.session } : {}),
    ...(values['origin-session'] ? { defaultOriginSessionId: values['origin-session'] } : {}),
    ...(values['session-host'] ? { defaultSessionHost: values['session-host'] } : {}),
    ...(values['host-session'] ? { defaultHostSessionId: values['host-session'] } : {}),
    ...(values['project-root'] ? { projectRoot: values['project-root'] } : {}),
    ...(values.profile !== undefined ? { profile: parseProfile(values.profile) } : {}),
    ...(autoBind !== undefined ? { autoBindDefaultSession: autoBind } : {}),
  });
}
