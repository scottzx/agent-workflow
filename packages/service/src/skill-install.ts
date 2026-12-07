/**
 * Multi-agent global skill sync for the bundled `acp-service` skill.
 *
 * One bundled copy (`skills/acp-service/`) serves every mainstream agent, because they all load
 * `<skillsDir>/<name>/SKILL.md` with the same YAML frontmatter. Two install modes:
 *
 * - `link` (default): a symlink to the bundled directory, so `npm i -g @1agents/acp-service`
 *   updates every agent for free.
 * - `copy`  (escape hatch): a recursive copy plus a marker file, so the entry can still be proven
 *   ours — and reported `stale` — later, without trusting a same-named directory.
 *
 * Pure `node:fs`, no external dependency, no shell. Every write path is fail-closed:
 * - a same-named entry this installer cannot prove it created is `foreign` and is never touched
 *   without `--force`;
 * - `dryRun` performs no `mkdir`/`link`/`cp`/`rm` at all;
 * - `SKILL.md` is validated with the same frontmatter rules the worktree projection enforces.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateSkillFrontmatter } from './roles/worktree-projection.js';

/** The bundled skill's directory name, used as the entry name in every agent. */
export const ACP_SKILL_NAME = 'acp-service';

/** Marker written next to a `copy` install: it is the only proof of ownership for a real directory. */
export const ACP_SKILL_MARKER = '.acp-service-skill.json';

/** ACP isolated profile homes live here, one directory per profile (`<home>/.1agents/acp-profiles`). */
export const ACP_PROFILE_DIR = '.1agents/acp-profiles';

/** Every mainstream agent whose global skill directory this installer knows how to reach. */
export const ACP_SKILL_AGENTS = [
  'agents',
  'claude',
  'codex',
  'dsh',
  'gemini',
  'antigravity',
  'grok',
  'magpie',
] as const;

export type AcpSkillAgent = typeof ACP_SKILL_AGENTS[number];

export function isAcpSkillAgent(value: string): value is AcpSkillAgent {
  return (ACP_SKILL_AGENTS as readonly string[]).includes(value);
}

export type AcpSkillInstallMode = 'link' | 'copy';

/**
 * One place the skill can be installed.
 *
 * `installed` is decided by the agent's own home directory: if that does not exist, the agent is
 * not installed on this host and an implicit install skips it instead of creating its tree.
 * A discovered ACP profile reports `agent: 'agents'` (it loads `.agents/skills`) plus `profile`.
 */
export interface AcpSkillTarget {
  agent: AcpSkillAgent;
  /** ACP isolated profile name, present only for `<home>/.1agents/acp-profiles/<name>` targets. */
  profile?: string;
  homeDir: string;
  skillsDir: string;
}

/** What an entry at the install path currently is, before we touch anything. */
export type AcpSkillEntryState =
  | { kind: 'absent' }
  | { kind: 'linked'; target: string; current: boolean }
  | { kind: 'copied'; current: boolean; digest: string }
  | { kind: 'foreign'; reason: string };

export interface AcpSkillStatus extends AcpSkillTarget {
  /** Whether the agent (or ACP profile) home directory exists on this host. */
  installed: boolean;
  /** Absolute path of the `<skillsDir>/acp-service` entry. */
  entryPath: string;
  state: AcpSkillEntryState;
  /** Short human summary of `state`; same text the CLI prints. */
  summary: string;
}

export interface AcpSkillTargetOptions {
  /** Base home directory; defaults to the current user's home. Tests always pass their own. */
  home?: string;
  /** Restrict to these agents. Omitted means every agent. */
  agents?: readonly AcpSkillAgent[];
  /** Discover `<home>/.1agents/acp-profiles/*` as extra targets. Defaults to `true`. */
  includeAcpProfiles?: boolean;
}

export interface AcpSkillInstallOptions extends AcpSkillTargetOptions {
  /** `link` (default) symlinks the bundled directory; `copy` writes an owned snapshot. */
  mode?: AcpSkillInstallMode;
  /** Replace an entry this installer did not create. Without it such an entry is `blocked`. */
  force?: boolean;
  /** Report the plan without creating, replacing or deleting a single filesystem entry. */
  dryRun?: boolean;
}

export type AcpSkillInstallAction = 'linked' | 'copied' | 'unchanged' | 'skipped' | 'blocked';

export interface AcpSkillInstallResult {
  agent: AcpSkillAgent;
  profile?: string;
  entryPath: string;
  action: AcpSkillInstallAction;
  note: string;
}

export interface AcpSkillUninstallOptions extends AcpSkillTargetOptions {
  force?: boolean;
  dryRun?: boolean;
}

export type AcpSkillUninstallAction = 'removed' | 'absent' | 'blocked';

export interface AcpSkillUninstallResult {
  agent: AcpSkillAgent;
  profile?: string;
  entryPath: string;
  action: AcpSkillUninstallAction;
  note: string;
}

/** Marker content for a `copy` install. `digest` is the SHA-256 of the whole bundled tree. */
interface AcpSkillMarker {
  schemaVersion: 1;
  installer: 'acp-service';
  skill: string;
  version: string;
  source: string;
  digest: string;
  installedAt: string;
}

/**
 * Both the current package root and the OS home are resolved through `realpath` where possible:
 * on macOS `mkdtemp` hands back `/var/...` while `realpath` says `/private/var/...`, and a symlink
 * comparison that mixes the two would report a current link as "points elsewhere".
 */
function realpathOr(candidate: string): string {
  try {
    return fs.realpathSync(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

function defaultHome(): string {
  return os.homedir();
}

/** Every agent's own global skill directory. */
export function agentSkillTargets(home: string = defaultHome()): AcpSkillTarget[] {
  const at = (agent: AcpSkillAgent, homeDir: string, skillsDir: string): AcpSkillTarget => ({
    agent,
    homeDir: path.join(home, homeDir),
    skillsDir: path.join(home, homeDir, skillsDir),
  });
  return [
    // The shared `~/.agents` convention: DSH `standard` and most 1agents roles read it project-wide
    // or globally, so it is listed first.
    at('agents', '.agents', 'skills'),
    at('claude', '.claude', 'skills'),
    at('codex', '.codex', 'skills'),
    at('dsh', '.dsh', 'skills'),
    at('gemini', '.gemini', 'skills'),
    // Antigravity has its own tree under `.gemini`; it is NOT gemini-cli's `~/.gemini/skills`.
    at('antigravity', path.join('.gemini', 'antigravity'), 'skills'),
    at('grok', '.grok', 'skills'),
    at('magpie', path.join('.config', 'magpie', 'library'), 'skills'),
  ];
}

/** A profile directory name must be usable as one path segment. */
const PROFILE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

/**
 * ACP isolated profiles: `~/.1agents/acp-profiles/<name>` each get their own `.agents/skills`.
 * Hidden directories and symlinks are ignored (fail-closed): a profile home is a real directory
 * inside the base home, never a pointer somewhere else.
 */
export function discoverAcpProfileHomes(baseHome: string = defaultHome()): AcpSkillTarget[] {
  const profilesRoot = path.join(baseHome, ACP_PROFILE_DIR);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(profilesRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const targets: AcpSkillTarget[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (entry.name.startsWith('.') || !PROFILE_NAME.test(entry.name)) continue;
    const profileHome = path.join(profilesRoot, entry.name);
    targets.push({
      agent: 'agents',
      profile: entry.name,
      homeDir: profileHome,
      skillsDir: path.join(profileHome, '.agents', 'skills'),
    });
  }
  return targets;
}

/** All targets for this host: the known agent homes, then every discovered ACP profile. */
export function acpSkillTargets(options: AcpSkillTargetOptions = {}): AcpSkillTarget[] {
  const home = options.home ?? defaultHome();
  const profiles = options.includeAcpProfiles === false ? [] : discoverAcpProfileHomes(home);
  return [...agentSkillTargets(home), ...profiles];
}

/**
 * Walks up from this module to the package root that holds the bundled skill, so the same lookup
 * works from `src/` under tsx and from `dist/src/` once built.
 */
export function bundledAcpSkillDir(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, 'skills', ACP_SKILL_NAME);
    if (fs.existsSync(path.join(candidate, 'SKILL.md'))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`bundled ${ACP_SKILL_NAME} skill not found — is the package installed completely?`);
}

/** Package version recorded in the marker; `unknown` only when `package.json` is unreadable. */
function bundledVersion(skillDir: string): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(skillDir), '..', 'package.json'), 'utf8')) as {
      version?: unknown;
    };
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Deterministic SHA-256 over a skill tree: sorted relative paths plus file bytes, with the marker
 * file itself excluded so writing it cannot change what it records. A symlink is recorded as a name
 * only — a bundled skill never contains one, and following it would make the digest unreproducible.
 */
export function skillTreeDigest(root: string, options: { ignore?: readonly string[] } = {}): string {
  const ignore = new Set(options.ignore ?? []);
  const hash = createHash('sha256');
  const walk = (dir: string, prefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (ignore.has(rel)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        hash.update(`dir\0${rel}\0`);
        walk(abs, rel);
      } else if (entry.isSymbolicLink()) {
        hash.update(`link\0${rel}\0`);
      } else if (entry.isFile()) {
        let bytes: Buffer;
        try {
          bytes = fs.readFileSync(abs);
        } catch {
          hash.update(`unreadable\0${rel}\0`);
          continue;
        }
        hash.update(`file\0${rel}\0${bytes.length}\0`);
        hash.update(bytes);
      }
    }
  };
  walk(root, '');
  return hash.digest('hex');
}

function readMarker(entryPath: string): AcpSkillMarker | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(entryPath, ACP_SKILL_MARKER), 'utf8')) as Partial<AcpSkillMarker>;
    if (raw.installer !== 'acp-service' || raw.skill !== ACP_SKILL_NAME) return undefined;
    if (typeof raw.digest !== 'string' || !raw.digest) return undefined;
    return {
      schemaVersion: 1,
      installer: 'acp-service',
      skill: ACP_SKILL_NAME,
      version: typeof raw.version === 'string' ? raw.version : 'unknown',
      source: typeof raw.source === 'string' ? raw.source : '',
      digest: raw.digest,
      installedAt: typeof raw.installedAt === 'string' ? raw.installedAt : '',
    };
  } catch {
    return undefined;
  }
}

/**
 * Inspect one entry. `source` must already be a realpath; `sourceDigest` is the digest of that tree.
 *
 * A real directory counts as `copied` only when it carries our marker. A directory with a
 * `SKILL.md` but no marker — or a symlink that points somewhere else — is `foreign`: it might be a
 * hand-written skill, another installer's, or a leftover pointer, and none of those may be replaced
 * or deleted on a guess.
 */
function inspectEntry(entryPath: string, source: string, sourceDigest: string): AcpSkillEntryState {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(entryPath);
  } catch {
    return { kind: 'absent' };
  }
  if (stat.isSymbolicLink()) {
    let raw: string;
    try {
      raw = fs.readlinkSync(entryPath);
    } catch {
      return { kind: 'foreign', reason: 'unreadable_link' };
    }
    const target = realpathOr(path.resolve(path.dirname(entryPath), raw));
    return { kind: 'linked', target, current: target === source };
  }
  if (!stat.isDirectory()) return { kind: 'foreign', reason: 'not_a_skill_dir' };
  if (!fs.existsSync(path.join(entryPath, 'SKILL.md'))) return { kind: 'foreign', reason: 'not_a_skill_dir' };
  const marker = readMarker(entryPath);
  if (!marker) return { kind: 'foreign', reason: 'unmarked_copy' };
  // Two independent checks: the marker must claim the current source, and the bytes on disk must
  // still match it. A hand-edited copy therefore reads as stale instead of "current".
  const digest = skillTreeDigest(entryPath, { ignore: [ACP_SKILL_MARKER] });
  return { kind: 'copied', current: marker.digest === sourceDigest && digest === sourceDigest, digest };
}

/** Read the bundled skill, validate its frontmatter and return its realpath plus tree digest. */
function loadBundledSkill(): { source: string; digest: string; version: string } {
  const source = realpathOr(bundledAcpSkillDir());
  const skillText = fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8');
  // Fail-closed before any filesystem write: an invalid guide must never be fanned out to 8+ agents.
  validateSkillFrontmatter(skillText, ACP_SKILL_NAME);
  return { source, digest: skillTreeDigest(source, { ignore: [ACP_SKILL_MARKER] }), version: bundledVersion(source) };
}

/** Short human summary of an entry state; the CLI prints exactly this text. */
export function describeAcpSkillState(state: AcpSkillEntryState): string {
  switch (state.kind) {
    case 'absent':
      return '未安装';
    case 'linked':
      return state.current ? '链接 → 当前包' : `链接 → ${state.target}（指向别处）`;
    case 'copied':
      return state.current ? '拷贝（current，与当前包一致）' : '拷贝（stale，与当前包不一致，重装以更新）';
    case 'foreign':
      return `已存在同名条目但不归本安装器管理（${state.reason}）`;
  }
}

function wantedAgents(options: AcpSkillTargetOptions): Set<AcpSkillAgent> | undefined {
  return options.agents?.length ? new Set(options.agents) : undefined;
}

/** Status of every target, without writing anything. */
export function acpSkillStatus(options: AcpSkillTargetOptions = {}): AcpSkillStatus[] {
  const { source, digest } = loadBundledSkill();
  const wanted = wantedAgents(options);
  const statuses: AcpSkillStatus[] = [];
  for (const target of acpSkillTargets(options)) {
    if (wanted && !wanted.has(target.agent)) continue;
    const entryPath = path.join(target.skillsDir, ACP_SKILL_NAME);
    const state = inspectEntry(entryPath, source, digest);
    statuses.push({
      ...target,
      installed: fs.existsSync(target.homeDir),
      entryPath,
      state,
      summary: describeAcpSkillState(state),
    });
  }
  return statuses;
}

async function writeMarker(entryPath: string, marker: AcpSkillMarker): Promise<void> {
  await fsp.writeFile(path.join(entryPath, ACP_SKILL_MARKER), `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
}

/**
 * Place the entry via a temporary sibling and a single `rename`, so a crash mid-write cannot leave
 * a half-copied skill where an agent would load it. The temporary name never ends in `acp-service`.
 */
async function placeEntry(options: {
  entryPath: string;
  skillsDir: string;
  source: string;
  mode: AcpSkillInstallMode;
  marker: AcpSkillMarker;
}): Promise<void> {
  const { entryPath, skillsDir, source, mode, marker } = options;
  await fsp.mkdir(skillsDir, { recursive: true });
  const stamp = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const staging = path.join(skillsDir, `.acp-service-staging-${stamp}`);
  await fsp.rm(staging, { recursive: true, force: true });
  try {
    if (mode === 'link') {
      await fsp.symlink(source, staging, 'dir');
    } else {
      await fsp.cp(source, staging, { recursive: true });
      await writeMarker(staging, marker);
    }
    // `rm` before `rename`: replacing an existing directory with `rename` is not portable.
    await fsp.rm(entryPath, { recursive: true, force: true });
    await fsp.rename(staging, entryPath);
  } catch (error) {
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Symlink (or copy) the bundled skill into each agent's global skills directory.
 *
 * Without `--agent` only agents that are actually installed on this host are touched; a missing
 * agent is reported `skipped` instead of having its home directory invented. Naming an agent
 * explicitly opts into creating its directory, so a freshly installed agent picks the skill up later.
 */
export async function installAcpSkill(options: AcpSkillInstallOptions = {}): Promise<AcpSkillInstallResult[]> {
  const { mode = 'link', force = false, dryRun = false } = options;
  const { source, digest, version } = loadBundledSkill();
  const marker: AcpSkillMarker = {
    schemaVersion: 1,
    installer: 'acp-service',
    skill: ACP_SKILL_NAME,
    version,
    source,
    digest,
    installedAt: new Date().toISOString(),
  };
  const explicit = wantedAgents(options);
  const results: AcpSkillInstallResult[] = [];
  for (const status of acpSkillStatus(options)) {
    const { agent, profile, entryPath, skillsDir, state } = status;
    const result = (action: AcpSkillInstallAction, note: string): void => {
      results.push({ agent, ...(profile === undefined ? {} : { profile }), entryPath, action, note });
    };
    if (!status.installed && !explicit) {
      result('skipped', `未安装（${status.homeDir} 不存在）`);
      continue;
    }
    // Ownership, not shape, decides whether the entry may be replaced. `inspectEntry` only reports
    // `copied` for a directory carrying our marker, so those two shapes are exactly the owned ones.
    const owned = (state.kind === 'linked' && state.current) || state.kind === 'copied';
    if (state.kind !== 'absent' && !owned && !force) {
      result('blocked', `${describeAcpSkillState(state)}；确认无用后再加 --force 覆盖`);
      continue;
    }
    const alreadyRight = state.kind === 'linked' && state.current && mode === 'link';
    const copyRight = state.kind === 'copied' && state.current && mode === 'copy';
    if (alreadyRight || copyRight) {
      result('unchanged', mode === 'link' ? '已链接到当前包' : '已是当前版本');
      continue;
    }
    const action: AcpSkillInstallAction = mode === 'link' ? 'linked' : 'copied';
    const verb = mode === 'link' ? '链接' : '复制';
    if (dryRun) {
      result(action, `将${verb}（--dry-run 未执行）`);
      continue;
    }
    await placeEntry({ entryPath, skillsDir, source, mode, marker });
    result(action, mode === 'link' ? `→ ${source}` : `← ${source}`);
  }
  return results;
}

/**
 * Remove only entries this installer can prove it created: a symlink to the bundled directory, or
 * a directory carrying our marker. Anything else is `blocked` unless `force` is set.
 */
export async function uninstallAcpSkill(options: AcpSkillUninstallOptions = {}): Promise<AcpSkillUninstallResult[]> {
  const { force = false, dryRun = false } = options;
  const results: AcpSkillUninstallResult[] = [];
  for (const status of acpSkillStatus(options)) {
    const { agent, profile, entryPath, state } = status;
    const result = (action: AcpSkillUninstallAction, note: string): void => {
      results.push({ agent, ...(profile === undefined ? {} : { profile }), entryPath, action, note });
    };
    if (state.kind === 'absent') {
      result('absent', '未安装');
      continue;
    }
    const owned = state.kind === 'linked' ? state.current : state.kind === 'copied';
    if (!owned && !force) {
      result('blocked', `${describeAcpSkillState(state)}；确认无用后再加 --force 删除`);
      continue;
    }
    if (!dryRun) await fsp.rm(entryPath, { recursive: true, force: true });
    result('removed', dryRun
      ? '将删除（--dry-run 未执行）'
      : state.kind === 'linked' ? '已移除链接' : '已移除拷贝目录');
  }
  return results;
}
