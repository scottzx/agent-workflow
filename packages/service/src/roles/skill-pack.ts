/**
 * Incremental, source-bound skill-pack projection. `skill.json` is optional composition metadata;
 * DSH skill discovery still depends exclusively on the unchanged `SKILL.md` frontmatter contract.
 */
import { createHash, randomUUID } from 'node:crypto';
import { cp, lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

const SKILLS_DIRECTORY = '.agents/skills';
const CLAUDE_SKILLS_DIRECTORY = '.claude/skills';
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const LEGACY_INVOCATION_KEYS: Record<string, string> = {
  disableModelInvocation: 'disable-model-invocation',
  modelInvocable: 'disable-model-invocation',
  userInvocable: 'user-invocable',
};

async function linkClaudeSkills(cwd: string, names: string[]): Promise<void> {
  const source = join(cwd, SKILLS_DIRECTORY), link = join(cwd, CLAUDE_SKILLS_DIRECTORY);
  await mkdir(dirname(link), { recursive: true });
  let info;
  try { info = await lstat(link); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (!info) { await symlink(relative(dirname(link), source), link, 'dir'); return; }
  if (info.isSymbolicLink()) {
    if (await realpath(link).catch(() => undefined) !== await realpath(source)) {
      throw new Error(`${CLAUDE_SKILLS_DIRECTORY} is a link to somewhere other than ${SKILLS_DIRECTORY}`);
    }
    return;
  }
  if (!info.isDirectory()) throw new Error(`${CLAUDE_SKILLS_DIRECTORY} is not a directory`);
  for (const name of names) {
    const entry = join(link, name);
    const exists = await lstat(entry).catch(() => undefined);
    if (exists) continue;
    await symlink(relative(link, join(source, name)), entry, 'dir');
  }
}

function validateSkillFrontmatter(text: string, expectedName: string): { name: string; description: string } {
  if (!SKILL_NAME.test(expectedName)) throw new Error(`Expected skill name "${expectedName}" is not kebab-case`);
  if (text.charCodeAt(0) === 0xfeff) throw new Error('Skill frontmatter rejects a UTF-8 BOM');
  const fence = /^(---)\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!fence) throw new Error('Skill frontmatter requires an opening --- fence');
  const data: Record<string, { kind: 'string'; value: string } | { kind: 'other' }> = {};
  for (const rawLine of fence[2]!.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const match = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*:\s*(.*)$/.exec(line);
    if (!match) throw new Error(`Skill frontmatter has an unreadable line: ${line.slice(0, 80)}`);
    const key = match[1] ?? match[2] ?? match[3];
    if (!key) throw new Error('Skill frontmatter has an empty key');
    if (Object.hasOwn(data, key)) throw new Error(`Skill frontmatter has duplicate key "${key}"`);
    const trimmed = (match[4] ?? '').trim();
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith('\'') && trimmed.endsWith('\''))) {
      data[key] = { kind: 'string', value: trimmed.slice(1, -1).trim() };
    } else {
      const comment = trimmed.indexOf(' #');
      const bare = (comment === -1 ? trimmed : trimmed.slice(0, comment)).trim();
      data[key] = /^(?:true|false|null|~|yes|no|on|off)$/i.test(bare) || /^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(bare)
        ? { kind: 'other' }
        : { kind: 'string', value: bare };
    }
  }
  for (const key of Object.keys(data)) {
    const canonical = LEGACY_INVOCATION_KEYS[key];
    if (canonical) throw new Error(`Skill frontmatter rejects legacy key "${key}"; use "${canonical}"`);
  }
  const name = data.name;
  if (!name || name.kind !== 'string' || !SKILL_NAME.test(name.value) || name.value !== expectedName) {
    throw new Error(`Skill frontmatter name does not match ${expectedName}`);
  }
  const description = data.description;
  if (!description || description.kind !== 'string' || description.value.trim() === '') {
    throw new Error('Skill frontmatter requires a non-empty description');
  }
  return { name: name.value, description: description.value };
}
const MANIFEST_LIMIT = 256 * 1024;
const ACCEPTANCE_LIMIT = 1024 * 1024;
const SKILL_FILE_LIMIT = 1024 * 1024;
const SKILL_TREE_LIMIT = 8 * 1024 * 1024;
const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const MANIFEST_FILE = '.manifest.json';

export const skillManifestSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.enum(['atomic', 'composite']),
  dependsOn: z.array(z.union([z.string().min(1), z.object({ name: z.string().min(1) }).strict()])).max(1000).optional(),
}).strict();
export type SkillManifest = z.infer<typeof skillManifestSchema>;
export type SkillPackKind = SkillManifest['kind'];
export interface MountedSkill { kind: SkillPackKind; revision: string }
export interface SkillPackGraphSkill extends MountedSkill { name: string; directory: string }
export interface SkillPackGraph {
  skills: SkillPackGraphSkill[];
  mountedSkills: Record<string, MountedSkill>;
  revision: string;
}
export interface AcceptanceLock {
  checklistRef?: string; checklistDigest?: string; rubricRef?: string; rubricDigest?: string; lockedAt: string;
}
export interface SkillPackMaterializeResult {
  mounted: SkillPackGraphSkill[]; updated: SkillPackGraphSkill[]; unchanged: SkillPackGraphSkill[];
  /** Manifest skills removed in this materialization, in stable name order. */
  removed: string[];
  mountedSkills: Record<string, MountedSkill>;
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
function assertName(name: string): void {
  if (!SKILL_NAME.test(name) || name === '.' || name === '..') throw new Error(`Unsafe skill name: ${JSON.stringify(name)}`);
}
async function optionalLstat(file: string) {
  try { return await lstat(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}
async function regularFile(file: string, limit: number, label: string): Promise<Buffer> {
  const info = await optionalLstat(file);
  if (!info?.isFile() || info.isSymbolicLink() || info.size > limit) throw new Error(`${label} must be a regular non-symlink file of at most ${limit} bytes`);
  return readFile(file);
}

/** `.claude/skills` may be the one intentional symlink, but it must point at the projected root. */
async function assertClaudeSkillsPath(cwd: string, target: string): Promise<boolean> {
  const claude = join(cwd, CLAUDE_SKILLS_DIRECTORY);
  await assertSafePath(cwd, join(cwd, '.claude'));
  const info = await optionalLstat(claude);
  if (!info) return false;
  if (info.isSymbolicLink()) {
    const expected = await realpath(target).catch(() => undefined);
    const actual = await realpath(claude).catch(() => undefined);
    if (!expected || actual !== expected) throw new Error(`${CLAUDE_SKILLS_DIRECTORY} must link to ${SKILLS_DIRECTORY}`);
    return true;
  }
  if (!info.isDirectory()) throw new Error(`${CLAUDE_SKILLS_DIRECTORY} must be a directory or a symlink to ${SKILLS_DIRECTORY}`);
  await assertSafePath(cwd, claude);
  return false;
}

/** A real Claude skills directory only exposes links owned by this exact projection target. */
async function assertOwnedClaudeSkillLink(claude: string, target: string, name: string): Promise<void> {
  const link = join(claude, name), expected = resolve(target, name);
  const info = await optionalLstat(link);
  if (!info) return;
  if (!info.isSymbolicLink()) throw new Error(`Removed Claude skill path must be a symlink: ${link}`);
  const linked = resolve(dirname(link), await readlink(link));
  if (linked !== expected || !inside(target, linked)) throw new Error(`Unsafe Claude skill link: ${link}`);
  if (await optionalLstat(expected)) {
    const actual = await realpath(link);
    if (!inside(target, actual) || actual !== await realpath(expected)) throw new Error(`Unsafe Claude skill link: ${link}`);
  }
}

/** Reject links in every existing path segment, including the final component, within root. */
async function assertSafePath(root: string, target: string): Promise<void> {
  if (!inside(root, target)) throw new Error(`Path escapes ${root}: ${target}`);
  let current = root;
  for (const part of relative(root, target).split(sep).filter(Boolean)) {
    current = join(current, part);
    const info = await optionalLstat(current);
    if (!info) return;
    if (info.isSymbolicLink()) throw new Error(`Symlink is not allowed in skill path: ${current}`);
    if (!await realpath(current).then(real => inside(root, real))) throw new Error(`Path escapes ${root}: ${current}`);
  }
}

async function treeFiles(directory: string, root: string): Promise<Array<{ path: string; bytes: Buffer }>> {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Skill directory must be a real directory: ${directory}`);
  const files: Array<{ path: string; bytes: Buffer }> = [];
  let totalBytes = 0;
  const visit = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Skill tree contains a symlink: ${full}`);
      if (entry.isDirectory()) await visit(full);
      else if (entry.isFile()) {
        const stat = await lstat(full);
        if (stat.size > SKILL_FILE_LIMIT) throw new Error(`Skill file must not exceed ${SKILL_FILE_LIMIT} bytes: ${full}`);
        totalBytes += stat.size;
        if (totalBytes > SKILL_TREE_LIMIT) throw new Error(`Skill tree must not exceed ${SKILL_TREE_LIMIT} bytes: ${directory}`);
        files.push({ path: relative(root, full).split(sep).join('/'), bytes: await readFile(full) });
      } else throw new Error(`Skill tree contains a special file: ${full}`);
    }
  };
  await visit(directory);
  return files;
}
async function treeRevision(directory: string): Promise<string> {
  const hash = createHash('sha256');
  for (const file of await treeFiles(directory, directory)) {
    hash.update(file.path); hash.update('\0'); hash.update(file.bytes); hash.update('\0');
  }
  return hash.digest('hex');
}

/** Resolve a dependency-first, de-duplicated closure; the whole batch validates before any target is touched. */
export async function resolveSkillPackGraph(input: { skillNames: string[]; sourceRoots: string[] }): Promise<SkillPackGraph> {
  if (!Array.isArray(input.skillNames) || input.skillNames.length > 1000) throw new Error('skillNames must be an array of at most 1000 names');
  if (!Array.isArray(input.sourceRoots) || !input.sourceRoots.length) throw new Error('skillRoots must not be empty');
  const roots: string[] = [];
  for (const sourceRoot of input.sourceRoots) {
    const real = await realpath(resolve(sourceRoot));
    const info = await lstat(real);
    if (!info.isDirectory()) throw new Error(`Skill source root is not a directory: ${sourceRoot}`);
    if (!roots.includes(real)) roots.push(real);
  }
  const ordered: SkillPackGraphSkill[] = [];
  const byName = new Map<string, SkillPackGraphSkill>();
  const visiting = new Set<string>();
  const visit = async (name: string): Promise<void> => {
    assertName(name);
    if (byName.has(name)) return;
    if (visiting.has(name)) throw new Error(`Cyclic skill dependency: ${name}`);
    visiting.add(name);
    let directory: string | undefined;
    for (const root of roots) {
      const candidate = join(root, name);
      const info = await optionalLstat(candidate);
      if (!info) continue;
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`Unsafe skill directory: ${candidate}`);
      directory = await realpath(candidate);
      if (!inside(root, directory)) throw new Error(`Skill directory escapes source root: ${name}`);
      break;
    }
    if (!directory) throw new Error(`Missing skill: ${name}`);
    const skillFile = join(directory, 'SKILL.md');
    await assertSafePath(directory, skillFile);
    validateSkillFrontmatter((await regularFile(skillFile, ACCEPTANCE_LIMIT, `SKILL.md for ${name}`)).toString('utf8'), name);
    const manifestFile = join(directory, 'skill.json');
    let manifest: SkillManifest | undefined;
    const manifestInfo = await optionalLstat(manifestFile);
    if (manifestInfo) {
      await assertSafePath(directory, manifestFile);
      const bytes = await regularFile(manifestFile, MANIFEST_LIMIT, `skill.json for ${name}`);
      try { manifest = skillManifestSchema.parse(JSON.parse(bytes.toString('utf8'))); }
      catch (error) { throw new Error(`Invalid skill.json for ${name}: ${(error as Error).message}`); }
    }
    const kind = manifest?.kind ?? 'atomic';
    for (const dependency of manifest?.dependsOn ?? []) await visit(typeof dependency === 'string' ? dependency : dependency.name);
    const revision = await treeRevision(directory);
    const skill = { name, kind, revision, directory };
    byName.set(name, skill); ordered.push(skill);
  };
  // Deliberately sequential: both root precedence and dependency-first order are part of the public contract.
  for (const name of input.skillNames) await visit(name);
  return { skills: ordered, mountedSkills: Object.fromEntries(ordered.map(skill => [skill.name, { kind: skill.kind, revision: skill.revision }])),
    revision: sha256(JSON.stringify(ordered.map(({ name, revision }) => [name, revision]))) };
}

const manifestEntrySchema = z.object({
  name: z.string().regex(SKILL_NAME), kind: z.enum(['atomic', 'composite']), revision: z.string().regex(/^[a-f0-9]{64}$/), updatedAt: z.string(),
}).strict();
const projectionManifestSchema = z.object({ schemaVersion: z.literal(1), skills: z.array(manifestEntrySchema).max(2000) }).strict();

/** Atomically project new/changed skills only; callers can freeze the returned revision map in the ledger. */
export async function materializeSkillPack(input: {
  cwd: string; graph: SkillPackGraph; requireGitAnchor?: boolean; now?: string;
}): Promise<SkillPackMaterializeResult> {
  const cwd = await realpath(resolve(input.cwd));
  if (input.requireGitAnchor && !await optionalLstat(join(cwd, '.git'))) throw new Error(`Missing .git anchor in ${cwd}`);
  const target = join(cwd, SKILLS_DIRECTORY), claude = join(cwd, CLAUDE_SKILLS_DIRECTORY);
  await assertSafePath(cwd, target);
  const claudeIsLink = await assertClaudeSkillsPath(cwd, target);
  const manifestPath = join(target, MANIFEST_FILE);
  let previous: z.output<typeof projectionManifestSchema> = { schemaVersion: 1, skills: [] };
  if (await optionalLstat(manifestPath)) {
    const bytes = await regularFile(manifestPath, MANIFEST_LIMIT, 'Skill projection manifest');
    try { previous = projectionManifestSchema.parse(JSON.parse(bytes.toString('utf8'))); }
    catch (error) { throw new Error(`Invalid skill projection manifest: ${(error as Error).message}`); }
  }
  const byName = new Map(previous.skills.map(skill => [skill.name, skill]));
  const graphNames = new Set(input.graph.skills.map(skill => skill.name));
  const removed = previous.skills.map(skill => skill.name).filter(name => !graphNames.has(name))
    .sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const mounted: SkillPackGraphSkill[] = [], updated: SkillPackGraphSkill[] = [], unchanged: SkillPackGraphSkill[] = [];
  const changed: SkillPackGraphSkill[] = [];
  const changedNames = new Set<string>();
  const claudeRemovals: string[] = [];
  // Validate ALL destinations, sources and removal targets before the first staging directory or link is created.
  for (const name of removed) {
    assertName(name);
    const destination = join(target, name);
    await assertSafePath(target, destination);
    const info = await optionalLstat(destination);
    if (info && !info.isDirectory()) throw new Error(`Removed skill path must be a real directory: ${destination}`);
    if (!claudeIsLink && await optionalLstat(claude)) {
      const link = join(claude, name);
      await assertOwnedClaudeSkillLink(claude, target, name);
      if (await optionalLstat(link)) claudeRemovals.push(link);
    }
  }
  for (const skill of input.graph.skills) {
    assertName(skill.name);
    await assertSafePath(target, join(target, skill.name));
    const destination = join(target, skill.name), guide = join(destination, 'SKILL.md');
    await assertSafePath(cwd, guide);
    if (await realpath(skill.directory).catch(() => '') === await realpath(destination).catch(() => '')) throw new Error('Source and target skill directories must differ');
    if (await treeRevision(skill.directory) !== skill.revision) throw new Error(`Skill changed during projection: ${skill.name}`);
    const old = byName.get(skill.name);
    let complete = false;
    if (await optionalLstat(guide)) {
      const bytes = await regularFile(guide, ACCEPTANCE_LIMIT, `Projected SKILL.md for ${skill.name}`);
      validateSkillFrontmatter(bytes.toString('utf8'), skill.name);
      complete = true;
    }
    if (old?.revision === skill.revision && old.kind === skill.kind && complete) unchanged.push(skill);
    else { changed.push(skill); changedNames.add(skill.name); (old ? updated : mounted).push(skill); }
  }
  if (!claudeIsLink && await optionalLstat(claude)) {
    for (const name of [...input.graph.skills.map(skill => skill.name)]) {
      const link = join(claude, name), info = await optionalLstat(link);
      if (info?.isSymbolicLink()) {
        const expected = join(target, name);
        if (await realpath(link).catch(() => '') !== await realpath(expected).catch(() => '')) throw new Error(`Unsafe Claude skill link: ${name}`);
      } else if (info) throw new Error(`Claude skill path must be a symlink: ${name}`);
    }
  }
  let manifestBytes: string | undefined;
  if (changed.length || removed.length) {
    const timestamp = input.now ?? new Date().toISOString();
    // Rebuild exclusively from the new graph: removed manifest entries can never survive this write.
    const skills = input.graph.skills.map(skill => {
      const old = byName.get(skill.name);
      return changedNames.has(skill.name)
        ? { name: skill.name, kind: skill.kind, revision: skill.revision, updatedAt: timestamp }
        : old!;
    });
    skills.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    manifestBytes = `${JSON.stringify({ schemaVersion: 1, skills }, null, 2)}\n`;
    if (Buffer.byteLength(manifestBytes, 'utf8') > MANIFEST_LIMIT) throw new Error(`Skill projection manifest must not exceed ${MANIFEST_LIMIT} bytes`);
  }
  await mkdir(target, { recursive: true });
  // Re-check after mkdir: no write through a pre-existing link is permitted.
  await assertSafePath(cwd, target);
  await assertClaudeSkillsPath(cwd, target);
  for (const skill of changed) {
    const destination = join(target, skill.name), staging = join(cwd, '.agents', `.skill-pack-staging-${randomUUID()}`);
    const backup = join(cwd, '.agents', `.skill-pack-backup-${randomUUID()}`);
    let movedOld = false, installed = false;
    try {
      await cp(skill.directory, staging, { recursive: true, dereference: false, errorOnExist: true, force: false });
      if (await treeRevision(staging) !== skill.revision) throw new Error(`Skill changed while copying: ${skill.name}`);
      await assertSafePath(cwd, staging);
      if (await optionalLstat(destination)) { await rename(destination, backup); movedOld = true; }
      await rename(staging, destination); installed = true;
      if (movedOld) await rm(backup, { recursive: true, force: true });
    } catch (error) {
      if (installed) await rm(destination, { recursive: true, force: true });
      if (movedOld) await rename(backup, destination);
      throw error;
    } finally { await rm(staging, { recursive: true, force: true }); }
  }
  for (const name of removed) await rm(join(target, name), { recursive: true, force: true });
  for (const link of claudeRemovals) await rm(link, { force: true });
  await linkClaudeSkills(cwd, input.graph.skills.map(skill => skill.name));
  if (manifestBytes !== undefined) {
    const temporary = join(target, `.manifest-${randomUUID()}.tmp`);
    try { await writeFile(temporary, manifestBytes, { flag: 'wx' }); await rename(temporary, manifestPath); }
    finally { await rm(temporary, { force: true }); }
  }
  return { mounted, updated, unchanged, removed, mountedSkills: Object.fromEntries(input.graph.skills.map(skill => [skill.name, { kind: skill.kind, revision: skill.revision }])) };
}

/** Compact dispatch pointer head; an unchanged delta is exactly the empty string (zero token overhead). */
export function formatSkillPointerHeader(input: {
  mode: 'initial' | 'delta'; skills: SkillPackGraphSkill[]; mountedSkills?: Record<string, MountedSkill>; removed?: readonly string[];
}): string {
  const removed = [...(input.removed ?? [])].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const selected = input.mode === 'initial' ? input.skills : input.skills.filter(skill => {
    const old = input.mountedSkills?.[skill.name];
    return !old || old.revision !== skill.revision || old.kind !== skill.kind;
  });
  if (!selected.length && !removed.length) return '';
  const title = input.mode === 'initial' ? 'Mounted Skills' : 'Updated Skills';
  const lines = selected.map(skill => `- ${skill.name} (${skill.kind}, rev=${skill.revision.slice(0, 12)}): ${SKILLS_DIRECTORY}/${skill.name}/SKILL.md`);
  if (input.mode === 'delta') lines.push(...removed.map(name => `- ${name} (removed)`));
  return `[${title}]\n${lines.join('\n')}\n`;
}

function safeAcceptanceRef(cwd: string, ref: string): string {
  if (!ref.trim() || isAbsolute(ref) || ref.includes('\\') || ref.includes('\0') || ref.split('/').includes('..')) throw new Error(`Unsafe acceptance reference: ${ref}`);
  const path = resolve(cwd, ref);
  if (!inside(cwd, path)) throw new Error(`Acceptance reference escapes cwd: ${ref}`);
  return path;
}

/** Hash the exact acceptance bytes once. A continue must compare against this frozen object, never re-lock it. */
export async function computeAcceptanceLock(input: { cwd: string; checklistRef?: string; rubricRef?: string; lockedAt?: string }): Promise<AcceptanceLock> {
  const cwd = await realpath(resolve(input.cwd));
  const digestRef = async (ref: string): Promise<{ digest: string }> => {
    const safe = safeAcceptanceRef(cwd, ref);
    await assertSafePath(cwd, safe);
    return { digest: sha256(await regularFile(safe, ACCEPTANCE_LIMIT, `Acceptance file ${ref}`)) };
  };
  const checklistDigest = input.checklistRef === undefined ? undefined : (await digestRef(input.checklistRef)).digest;
  const rubricDigest = input.rubricRef === undefined ? undefined : (await digestRef(input.rubricRef)).digest;
  return { ...(input.checklistRef !== undefined ? { checklistRef: input.checklistRef, checklistDigest } : {}),
    ...(input.rubricRef !== undefined ? { rubricRef: input.rubricRef, rubricDigest } : {}), lockedAt: input.lockedAt ?? new Date().toISOString() };
}
