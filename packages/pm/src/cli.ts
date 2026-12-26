/**
 * Standalone `acp-service pm` CLI core (§8.2).
 *
 * Commands:
 *   scope register <dir> [--parent <dir>] [--label <name>] [--role <roleId>] [--link <childDir>...]
 *   scope update   <dir> [--parent <dir>|none] [--label <name>] [--role <roleId>|none] [--link <childDir>...]
 *   scope archive  <dir> [--reason <text>]
 *   scope list     [--root <dir>] [--include-archived] [--json]
 *   reindex        [rootDir] [--include-archived] [--force] [--json]
 *   issue list|get|create|update|comment|close|reopen [--cwd <dir>] [--json] ...
 *   pr    list|get|open|update|comment|review|merge|close [--cwd <dir>] [--json] ...
 */
import os from 'node:os';
import path from 'node:path';
import { ZodError } from 'zod';
import { PmError, isPmError, type IssueKind, type PmActor, type PrKind, type PrVerdict, type ScopeMode, type GroupBy } from './schema.js';
import { PmService } from './service.js';

export const DEFAULT_PM_DB_PATH = path.join(os.homedir(), '.1agents', 'state', 'a2a-gateway', 'pm-index.sqlite');

export interface PmCliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string[]>;
  booleans: Set<string>;
}

const VALUE_FLAGS = new Set([
  'db', 'cwd', 'parent', 'label', 'role', 'link', 'reason', 'root',
  'scope-mode', 'max-depth', 'group-by', 'state', 'kind', 'limit', 'offset',
  'title', 'summary', 'body', 'labels', 'acceptance', 'parent-issue', 'todo',
  'closes', 'relates', 'payload', 'verdict', 'expected-revision', 'expected-digest',
  'key-change', 'verification', 'open-question', 'ref', 'idempotency-key',
  'actor-id',
]);

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const booleans = new Set<string>();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const eqIdx = token.indexOf('=');
    if (eqIdx !== -1) {
      const name = token.slice(2, eqIdx);
      const val = token.slice(eqIdx + 1);
      const list = flags.get(name) ?? [];
      list.push(val);
      flags.set(name, list);
      continue;
    }
    const name = token.slice(2);
    if (name.startsWith('no-')) {
      booleans.add(name);
      continue;
    }
    if (VALUE_FLAGS.has(name) && i + 1 < argv.length) {
      const val = argv[++i]!;
      const list = flags.get(name) ?? [];
      list.push(val);
      flags.set(name, list);
      continue;
    }
    booleans.add(name);
  }

  return { positionals, flags, booleans };
}

function getOne(parsed: ParsedArgs, name: string): string | undefined {
  const vals = parsed.flags.get(name);
  return vals && vals.length > 0 ? vals[vals.length - 1] : undefined;
}

function getMany(parsed: ParsedArgs, name: string): string[] | undefined {
  const vals = parsed.flags.get(name);
  if (!vals || vals.length === 0) return undefined;
  return vals;
}

function parseIntFlag(parsed: ParsedArgs, name: string): number | undefined {
  const raw = getOne(parsed, name);
  if (raw === undefined) return undefined;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) {
    throw new PmError('PM_INVALID_STATE', `Flag --${name} must be an integer (got "${raw}").`);
  }
  return n;
}

function splitCsv(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  return raw.split(',').map(s => s.trim()).filter(Boolean);
}

export function formatPmCliUsage(): string {
  return [
    'Usage: acp-service pm <command> [options]',
    '',
    'Scope commands:',
    '  scope register <dir> [--parent <dir>] [--label <name>] [--role <roleId>] [--link <childDir>...]',
    '  scope update   <dir> [--parent <dir>|none] [--label <name>] [--role <roleId>|none] [--link <childDir>...]',
    '  scope archive  <dir> [--reason <text>]',
    '  scope list     [--root <dir>] [--include-archived] [--json]',
    '',
    'Index command:',
    '  reindex [rootDir] [--include-archived] [--force] [--json]',
    '',
    'Issue commands:',
    '  issue list|get|create|update|comment|close|reopen [id] [--cwd <dir>] [--json] ...',
    '',
    'PR commands:',
    '  pr list|get|open|update|comment|review|merge|close [id] [--cwd <dir>] [--json] ...',
    '',
    'Common options: --db <path>  --cwd <dir>  --json',
  ].join('\n');
}

export async function runPmCli(
  argv: readonly string[],
  io: PmCliIo = {
    stdout: line => process.stdout.write(`${line}\n`),
    stderr: line => process.stderr.write(`${line}\n`),
  },
): Promise<number> {
  const parsed = parseArgs(argv);
  const json = parsed.booleans.has('json');
  const group = parsed.positionals[0];

  if (!group || group === 'help' || parsed.booleans.has('help')) {
    io.stdout(formatPmCliUsage());
    return 0;
  }

  const env = io.env ?? process.env;
  const dbPath = getOne(parsed, 'db') ?? env.ONEAGENTS_PM_DB_PATH ?? DEFAULT_PM_DB_PATH;
  const cwd = path.resolve(getOne(parsed, 'cwd') ?? io.cwd ?? process.cwd());
  const actorId = getOne(parsed, 'actor-id') ?? env.USER ?? env.USERNAME ?? 'cli-user';

  let service: PmService | undefined;
  try {
    service = await PmService.open({ dbPath });
    const actor: PmActor = {
      roleKind: 'interactive',
      actorKind: 'person',
      actorId,
      cwd,
    };

    let result: unknown;

    if (group === 'scope') {
      const sub = parsed.positionals[1];
      if (sub === 'register') {
        const dir = parsed.positionals[2];
        if (!dir) throw new PmError('PM_INVALID_STATE', 'scope register requires <dir>.');
        result = service.scopeRegister({
          scopeRoot: path.resolve(cwd, dir),
          ...(getOne(parsed, 'parent') ? { parentScopeRoot: path.resolve(cwd, getOne(parsed, 'parent')!) } : {}),
          ...(getOne(parsed, 'label') ? { label: getOne(parsed, 'label') } : {}),
          ...(getOne(parsed, 'role') ? { roleId: getOne(parsed, 'role') } : {}),
          ...(getMany(parsed, 'link') ? { linkedChildScopes: getMany(parsed, 'link')!.map(p => path.resolve(cwd, p)) } : {}),
        });
      } else if (sub === 'update') {
        const dir = parsed.positionals[2];
        if (!dir) throw new PmError('PM_INVALID_STATE', 'scope update requires <dir>.');
        const parentRaw = getOne(parsed, 'parent');
        const roleRaw = getOne(parsed, 'role');
        result = service.scopeUpdate({
          scopeRoot: path.resolve(cwd, dir),
          ...(parentRaw !== undefined ? { parentScopeRoot: parentRaw === 'none' ? null : path.resolve(cwd, parentRaw) } : {}),
          ...(getOne(parsed, 'label') ? { label: getOne(parsed, 'label') } : {}),
          ...(roleRaw !== undefined ? { roleId: roleRaw === 'none' ? null : roleRaw } : {}),
          ...(getMany(parsed, 'link') ? { linkedChildScopes: getMany(parsed, 'link')!.map(p => path.resolve(cwd, p)) } : {}),
        });
      } else if (sub === 'archive') {
        const dir = parsed.positionals[2];
        if (!dir) throw new PmError('PM_INVALID_STATE', 'scope archive requires <dir>.');
        result = service.scopeArchive({
          scopeRoot: path.resolve(cwd, dir),
          ...(getOne(parsed, 'reason') ? { reason: getOne(parsed, 'reason') } : {}),
        });
      } else if (sub === 'list') {
        const rootRaw = getOne(parsed, 'root');
        result = service.scopeList({
          ...(rootRaw ? { rootScope: path.resolve(cwd, rootRaw) } : {}),
          includeArchived: parsed.booleans.has('include-archived'),
        });
      } else {
        throw new PmError('PM_INVALID_STATE', `Unknown scope subcommand: "${sub ?? ''}".`);
      }
    } else if (group === 'reindex') {
      const rootArg = parsed.positionals[1];
      result = service.reindex({
        ...(rootArg ? { rootScope: path.resolve(cwd, rootArg) } : {}),
        includeArchived: parsed.booleans.has('include-archived'),
        force: parsed.booleans.has('force'),
      });
    } else if (group === 'issue') {
      const action = parsed.positionals[1];
      if (!action) throw new PmError('PM_INVALID_STATE', 'issue requires an action (list|get|create|update|comment|close|reopen).');
      const issueIdArg = parsed.positionals[2];
      const payload: Record<string, unknown> = { action, cwd };
      if (issueIdArg) payload.issueId = issueIdArg;
      if (getOne(parsed, 'scope-mode')) payload.scopeMode = getOne(parsed, 'scope-mode') as ScopeMode;
      if (parseIntFlag(parsed, 'max-depth') !== undefined) payload.maxDepth = parseIntFlag(parsed, 'max-depth');
      if (parsed.booleans.has('include-archived')) payload.includeArchived = true;
      if (getOne(parsed, 'group-by')) payload.groupBy = getOne(parsed, 'group-by') as GroupBy;
      if (getOne(parsed, 'state')) payload.state = getOne(parsed, 'state');
      if (getOne(parsed, 'kind')) payload.kind = getOne(parsed, 'kind') as IssueKind;
      if (parseIntFlag(parsed, 'limit') !== undefined) payload.limit = parseIntFlag(parsed, 'limit');
      if (parseIntFlag(parsed, 'offset') !== undefined) payload.offset = parseIntFlag(parsed, 'offset');
      if (getOne(parsed, 'title') !== undefined) payload.title = getOne(parsed, 'title');
      if (getOne(parsed, 'summary') !== undefined) payload.summary = getOne(parsed, 'summary');
      if (getOne(parsed, 'body') !== undefined) payload.body = getOne(parsed, 'body');
      if (getOne(parsed, 'labels') !== undefined) payload.labels = splitCsv(getOne(parsed, 'labels'));
      if (getMany(parsed, 'acceptance') !== undefined) payload.acceptanceCriteria = getMany(parsed, 'acceptance');
      if (getOne(parsed, 'parent-issue') !== undefined) {
        const p = getOne(parsed, 'parent-issue')!;
        payload.parentIssueId = p === 'none' ? null : p;
      }
      if (getMany(parsed, 'ref') !== undefined) payload.refs = getMany(parsed, 'ref');
      if (getOne(parsed, 'idempotency-key') !== undefined) payload.idempotencyKey = getOne(parsed, 'idempotency-key');
      result = service.executeIssue(payload, actor);
    } else if (group === 'pr') {
      const action = parsed.positionals[1];
      if (!action) throw new PmError('PM_INVALID_STATE', 'pr requires an action (list|get|open|update|comment|review|merge|close).');
      const prIdArg = parsed.positionals[2];
      const payload: Record<string, unknown> = { action, cwd };
      if (prIdArg) payload.prId = prIdArg;
      if (getOne(parsed, 'scope-mode')) payload.scopeMode = getOne(parsed, 'scope-mode') as ScopeMode;
      if (parseIntFlag(parsed, 'max-depth') !== undefined) payload.maxDepth = parseIntFlag(parsed, 'max-depth');
      if (parsed.booleans.has('include-archived')) payload.includeArchived = true;
      if (getOne(parsed, 'state')) payload.state = getOne(parsed, 'state');
      if (getOne(parsed, 'kind')) payload.kind = getOne(parsed, 'kind') as PrKind;
      if (getOne(parsed, 'todo')) payload.todoId = getOne(parsed, 'todo');
      if (parsed.booleans.has('draft')) payload.draft = true;
      if (getOne(parsed, 'title') !== undefined) payload.title = getOne(parsed, 'title');
      if (getOne(parsed, 'summary') !== undefined) payload.summary = getOne(parsed, 'summary');
      if (getOne(parsed, 'body') !== undefined) payload.body = getOne(parsed, 'body');
      if (getOne(parsed, 'labels') !== undefined) payload.labels = splitCsv(getOne(parsed, 'labels'));
      if (getMany(parsed, 'key-change') !== undefined) payload.keyChanges = getMany(parsed, 'key-change');
      if (getMany(parsed, 'verification') !== undefined) payload.verification = getMany(parsed, 'verification');
      if (getMany(parsed, 'open-question') !== undefined) payload.openQuestions = getMany(parsed, 'open-question');
      if (getMany(parsed, 'closes') !== undefined) payload.closesIssues = getMany(parsed, 'closes');
      if (getMany(parsed, 'relates') !== undefined) payload.relatesIssues = getMany(parsed, 'relates');
      if (getOne(parsed, 'payload') !== undefined) {
        try {
          payload.payload = JSON.parse(getOne(parsed, 'payload')!);
        } catch {
          throw new PmError('PM_INVALID_STATE', 'Flag --payload must be valid JSON.');
        }
      }
      if (getOne(parsed, 'verdict')) payload.verdict = getOne(parsed, 'verdict') as PrVerdict;
      if (parseIntFlag(parsed, 'expected-revision') !== undefined) payload.expectedRevision = parseIntFlag(parsed, 'expected-revision');
      if (getOne(parsed, 'expected-digest') !== undefined) payload.expectedDeliveryDigest = getOne(parsed, 'expected-digest');
      if (parsed.booleans.has('auto-close-issues')) payload.autoCloseIssues = true;
      if (parsed.booleans.has('no-link-issue')) payload.linkIssue = false;
      if (getMany(parsed, 'ref') !== undefined) payload.refs = getMany(parsed, 'ref');
      if (parseIntFlag(parsed, 'limit') !== undefined) payload.limit = parseIntFlag(parsed, 'limit');
      if (parseIntFlag(parsed, 'offset') !== undefined) payload.offset = parseIntFlag(parsed, 'offset');
      if (getOne(parsed, 'idempotency-key') !== undefined) payload.idempotencyKey = getOne(parsed, 'idempotency-key');
      result = service.executePr(payload, actor);
    } else {
      throw new PmError('PM_INVALID_STATE', `Unknown pm command group: "${group}".`);
    }

    if (json) {
      io.stdout(JSON.stringify(result, null, 2));
    } else {
      io.stdout(formatHumanOutput(result));
    }
    return 0;
  } catch (error) {
    if (isPmError(error)) {
      io.stderr(JSON.stringify(error.toJSON()));
    } else if (error instanceof ZodError) {
      io.stderr(JSON.stringify({
        code: 'PM_INVALID_STATE',
        message: `Invalid PM input: ${error.issues.map(i => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ')}`,
        retryable: false,
        details: { issues: error.issues },
      }));
    } else {
      io.stderr(JSON.stringify({
        code: 'PM_INDEX_UNAVAILABLE',
        message: error instanceof Error ? error.message : String(error),
        retryable: false,
      }));
    }
    return 1;
  } finally {
    service?.close();
  }
}

function formatHumanOutput(result: unknown): string {
  if (typeof result === 'string') return result;
  return JSON.stringify(result, null, 2);
}
