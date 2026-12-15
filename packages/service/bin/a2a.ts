import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveCapacityDirectory } from '../src/capacity.js';
import { serveA2AGateway, type A2AGatewayConfig } from '../src/a2a/gateway.js';

export async function runA2ACli(args: string[]): Promise<void> {
  const flag = (name: string): string | undefined => {
    const index = args.indexOf(name);
    if (index < 0) return undefined;
    if (!args[index + 1] || args[index + 1]!.startsWith('--')) throw new Error(`Missing value for ${name}`);
    return args[index + 1];
  };
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log(`Usage:
  acp-service a2a gateway --config <file> [--no-report]
  acp-service a2a invoke <method> [--url http://127.0.0.1:36814]
  acp-service a2a storage migrate --state-dir <dir> [--db <path>] [--dry-run]
  acp-service a2a storage verify --db <path> [--state-dir <dir>]
  acp-service a2a storage export-json --db <path> --out-dir <dir> [--overwrite]

invoke reads a JSON parameters object from stdin. Credentials stay in the
gateway config file (chmod 600), outside tool arguments. Remote cwd is absolute.
Methods: remote_agent_preflight, remote_agent_model_catalog, remote_agent_spawn, remote_agent_get, remote_agent_message,
         remote_agent_cancel, remote_agent_close, remote_agent_sessions, remote_agent_list, remote_agent_inbox, remote_agent_ack,
         session_bind, session_send, session_message_send, session_message_reply, session_message_inbox,
         session_delivery_get, session_delivery_resolve, session_host_migrate,
         execution_project_scan, execution_project_list,
         execution_discovery_config_get, execution_discovery_config_update,
         handoff_propose, handoff_decide, handoff_offer, handoff_space, handoff_get,
         case_open, case_get

session_host_migrate is a private operator RPC (loopback /invoke only, not in /manifest):
after a configured session host entry legitimately moved (new port/URL/proxy), pass
{"host":"<alias>","confirm":true,"note":"<audit note>"} to re-stamp every stored fingerprint
for that host alias in one transaction and release deliveries blocked by the old fingerprint.

handoff_* records a ledger edge. It does not open the next job; after
handoff_decide accepts, call execution_submit with the returned handoffId.
There is no acp-service handoff subcommand.

case_open registers one thing; handoff_space, handoff_offer and a submit
that names a caseId may only reference a thing that already exists.
handoff_decide on this channel records a coach's decision only: a person
accepts or rejects on the workbench page.

Project discovery requires trusted gateway projectDiscovery configuration.
It defaults to manual; scan/list only cache role candidates, without registering
execution targets or starting tasks. Optional interval mode runs in the gateway.`);
    return;
  }
  if (args[0] === 'gateway') {
    const file = flag('--config');
    if (!file) throw new Error('gateway requires --config <file>');
    const stat = fs.statSync(file);
    if (process.platform !== 'win32' && (stat.mode & 0o077)) throw new Error('Gateway config contains credentials; set chmod 600');
    const config = JSON.parse(fs.readFileSync(file, 'utf8')) as A2AGatewayConfig;
    if (!config.capacityDirectory) config.capacityDirectory = resolveCapacityDirectory();
    // The daemon enables the physical DSH session-archive scan by default and points it at the real DSH
    // home trees. A library/test caller that constructs `RemoteAgentGateway` directly never gets these
    // defaults, so its scanner stays inert unless it explicitly passes `sessionArchiveScan.sessionsDir`.
    if (config.sessionArchiveScan?.enabled !== false) {
      config.sessionArchiveScan = {
        ...config.sessionArchiveScan,
        enabled: config.sessionArchiveScan?.enabled ?? true,
        sessionsDir: config.sessionArchiveScan?.sessionsDir ?? path.join(os.homedir(), '.dsh', 'sessions'),
        sessionsArchiveDir: config.sessionArchiveScan?.sessionsArchiveDir ?? path.join(os.homedir(), '.dsh', 'sessions-archive'),
      };
    }
    const host = await serveA2AGateway(config, { report: !args.includes('--no-report') });
    const registration = host.registration?.ok ?? false;
    const reason = host.registration && !host.registration.ok ? ` reason=${host.registration?.reason ?? 'unknown reason'}` : '';
    console.log(`a2a-gateway listening on http://127.0.0.1:${host.port}; registration=${registration}${reason}`);
    if (host.automationPort !== undefined) console.log(`a2a automation listening on http://${host.gateway.config.automation!.host}:${host.automationPort}`);
    const stop = () => { void host.close().then(() => { process.exitCode = 0; }); };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    return;
  }
  if (args[0] === 'invoke' && args[1] && !args[1].startsWith('--')) {
    const url = new URL('/invoke', flag('--url') ?? 'http://127.0.0.1:36814');
    const { stampActor } = await import('./ticket.js');
    const params = stampActor(args[1], JSON.parse(fs.readFileSync(0, 'utf8')) as Record<string, unknown>);
    const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method: args[1], params }) });
    const data = await response.json();
    console.log(JSON.stringify(data, null, 2));
    if (!response.ok) process.exitCode = 1;
    return;
  }
  if (args[0] === 'storage') {
    // Loaded lazily and only here: importing this module pulls in `node:sqlite`, and Node prints an
    // ExperimentalWarning to stderr on first load. A plain `a2a invoke`/`a2a gateway` command must
    // never pay that cost, so the import stays inside this branch.
    const sub = args[1];
    if (!sub || sub === '--help' || sub === '-h') {
      console.log(`Usage:
  acp-service a2a storage migrate --state-dir <dir> [--db <path>] [--dry-run]
  acp-service a2a storage verify --db <path> [--state-dir <dir>]
  acp-service a2a storage export-json --db <path> --out-dir <dir> [--overwrite]

migrate imports the JSON gateway state into a new gateway.sqlite (never overwrites an existing one,
never deletes the source JSON). --dry-run verifies and discards the temporary database. verify
re-checks integrity, counts and key invariants. export-json reconstructs valid JSON files for an
offline rollback to storageBackend: 'json'.

export-json defaults to REFUSING to write into a directory that already holds gateway.json /
gateway-archive.json / gateway-archived-requests.json / session-delivery.json (or into the database's
own directory). Pass --overwrite to allow overwriting existing state files on purpose.`);
      return;
    }
    const { migrateJsonStateToSqlite, verifySqliteState, exportSqliteToJson } = await import('../src/a2a/sqlite-migration.js');
    if (sub === 'migrate') {
      const stateDir = flag('--state-dir');
      if (!stateDir) throw new Error('storage migrate requires --state-dir <dir>');
      const report = migrateJsonStateToSqlite(stateDir, { dbPath: flag('--db'), dryRun: args.includes('--dry-run') });
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    if (sub === 'verify') {
      const db = flag('--db');
      if (!db) throw new Error('storage verify requires --db <path>');
      const report = verifySqliteState(db, flag('--state-dir'));
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    if (sub === 'export-json') {
      const db = flag('--db');
      const outDir = flag('--out-dir');
      if (!db) throw new Error('storage export-json requires --db <path>');
      if (!outDir) throw new Error('storage export-json requires --out-dir <dir>');
      const report = exportSqliteToJson(db, outDir, { allowOverwrite: args.includes('--overwrite') });
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    throw new Error('Unknown storage command; run acp-service a2a storage --help');
  }
  throw new Error('Unknown A2A command; run acp-service a2a --help');
}
