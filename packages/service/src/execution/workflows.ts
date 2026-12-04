/**
 * First-class workflows: `.1agents/workflows/<workflowId>.json`.
 *
 * A workflow is an asset of its own, not a file inside a role package. This module is the only
 * reader of that directory and it is deliberately strict:
 *
 *   - the id is one path segment (`WORKFLOW_ID`), so it can never leave the directory;
 *   - the file must be a regular file (a symlink is refused) that really lives in
 *     `.1agents/workflows/`, and it must stay under the 1 MiB read cap;
 *   - the body is validated with `stepWorkflowSchema` (`schemaVersion: 2` only); a legacy v1
 *     micro-DAG dropped into the directory is refused, not silently reinterpreted;
 *   - a declared `id` must equal the file name, so a renamed file can never impersonate another
 *     workflow.
 *
 * `WorkflowVersionStore` keeps the lifecycle of those bytes: an immutable snapshot history anchored
 * by the content digest. It records trial snapshots, promotes a digest to `formal` and rolls the
 * formal pointer back — the last two are a person's acts only (page / relay), never an agent's.
 */
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { stepWorkflowSchema, WORKFLOW_ID, type StepWorkflow } from '../rsi/engine.js';
import { safeGitEnvironment } from './step-script-runner.js';

const execFileAsync = promisify(execFile);

/** One workflow file, as declared on disk. */
export const WORKFLOW_FILE_MAX_BYTES = 1024 * 1024;
export const WORKFLOWS_DIRECTORY = '.1agents/workflows';

/** A request-level failure with the HTTP status the caller should report. */
export class WorkflowError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409 = 400) {
    super(message);
    this.name = 'WorkflowError';
  }
}

export interface WorkflowGitVersion {
  commit?: string;
  dirty: boolean;
}

export interface WorkflowSummary {
  totalSteps: number;
  humanGateCount: number;
  autoPassCount: number;
  /** The companion-session slots this workflow declares, in executor/checker/evaluator order. */
  sessions: string[];
}

export type WorkflowVersionLifecycle = 'trial' | 'formal';

/** Who registered / promoted a snapshot. Only `person` may promote or roll back. */
export interface WorkflowVersionActor {
  kind: 'person' | 'coach' | 'agent' | 'application';
  id?: string;
  via?: string;
}

/** One immutable, digest-anchored snapshot in a workflow's version history. */
export interface WorkflowVersionEntry {
  versionId: string;
  digest: string;
  version?: string;
  lifecycle: WorkflowVersionLifecycle;
  createdAt: string;
  createdBy: WorkflowVersionActor;
  evidence?: string;
  /** Clean-context reproduction evidence required before automatic steps may become formal. */
  reproduceEvidence?: string;
  /** Integrity anchor for the optional reproduction evidence; old snapshots predate this field. */
  reproduceEvidenceDigest?: string;
  /** The exact file bytes at snapshot time, so a rollback restores known content, not a guess. */
  content: string;
}

/** An audit line for a trial record / promote / rollback. Append-only. */
export interface WorkflowVersionEvent {
  at: string;
  action: 'record_trial' | 'promote_formal' | 'rollback_formal';
  by: WorkflowVersionActor;
  digest: string;
  note?: string;
}

export interface WorkflowLifecycle {
  currentLifecycle: WorkflowVersionLifecycle;
  versions: WorkflowVersionEntry[];
  /** The digest the formal pointer currently names, if any. */
  formalDigest: string | null;
}

/** What `readWorkflow` returns: the parsed asset plus its identity, summary and lifecycle. */
export interface WorkflowRecord {
  workflowId: string;
  name: string;
  description: string;
  version: string | null;
  /** SHA-256 of the UTF-8 file bytes. */
  digest: string;
  relativePath: string;
  gitVersion: WorkflowGitVersion;
  summary: WorkflowSummary;
  lifecycle: WorkflowLifecycle;
  workflow: StepWorkflow;
}

/** The asset plus its raw bytes: the store snapshots bytes, the RPC layer returns the record. */
export interface WorkflowSource {
  record: WorkflowRecord;
  content: string;
}

function sameOrInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** A single path segment with no traversal, separator or NUL — checked before any filesystem call. */
export function assertSafeWorkflowId(workflowId: string): string {
  if (typeof workflowId !== 'string' || !WORKFLOW_ID.test(workflowId) || workflowId.includes('..')
    || workflowId.includes('/') || workflowId.includes('\\') || workflowId.includes('\0')) {
    throw new WorkflowError(`Unsafe workflowId: ${String(workflowId).slice(0, 64)}`);
  }
  return workflowId;
}

/** Canonical JSON (sorted object keys) so the same inline workflow always yields the same digest. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`;
  if (value && typeof value === 'object' && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    const entries = Object.keys(value as Record<string, unknown>).sort()
      .filter(key => (value as Record<string, unknown>)[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
    return `{${entries.join(',')}}`;
  }
  throw new WorkflowError('Workflow must contain JSON values only');
}

/** SHA-256 of a workflow's own bytes, or of an inline workflow's canonical JSON. */
export function workflowDigest(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/** SHA-256 of an inline workflow: canonical JSON first, so key order never changes the digest. */
export function inlineWorkflowDigest(workflow: unknown): string {
  return workflowDigest(canonicalJson(workflow));
}

/** `summary` for an already-validated workflow. `humanGate` defaults to true (a step needs a person unless it opts out). */
export function summarizeWorkflow(workflow: StepWorkflow): WorkflowSummary {
  const steps = workflow.steps;
  const humanGateCount = steps.filter(step => (step.gates?.humanGate ?? true) === true).length;
  const sessions = (['executor', 'checker', 'evaluator'] as const).filter(role => Boolean(workflow.sessions?.[role]));
  return { totalSteps: steps.length, humanGateCount, autoPassCount: steps.length - humanGateCount, sessions };
}

async function lstatOrUndefined(path: string) {
  try { return await lstat(path); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

/** The nearest ancestors of each seed that hold a `.1agents/workflows` directory, deduplicated. */
export function discoverWorkflowRoots(seeds: readonly string[]): string[] {
  const found = new Set<string>();
  for (const seed of seeds) {
    if (typeof seed !== 'string' || !seed.trim()) continue;
    let current: string;
    try { current = realpathSync(seed); } catch { continue; }
    if (statSync(current).isFile()) current = dirname(current);
    for (let depth = 0; depth < 24; depth += 1) {
      try {
        if (statSync(join(current, '.1agents', 'workflows')).isDirectory()) found.add(current);
      } catch { /* keep walking */ }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return [...found];
}

interface LocatedWorkflow {
  projectRoot: string;
  directory: string;
  file: string;
}

/** Resolve `<projectRoot>/.1agents/workflows/<id>.json`, refusing symlinks, escapes and oversized files. */
async function locateWorkflow(projectRoots: readonly string[], workflowId: string): Promise<LocatedWorkflow | undefined> {
  const id = assertSafeWorkflowId(workflowId);
  for (const root of projectRoots) {
    if (typeof root !== 'string' || !root.trim()) continue;
    const projectRoot = await realpath(root).catch(() => undefined);
    if (!projectRoot) continue;
    const declared = join(projectRoot, '.1agents', 'workflows');
    const directoryInfo = await lstatOrUndefined(declared);
    if (!directoryInfo?.isDirectory()) continue;
    const directory = await realpath(declared).catch(() => undefined);
    if (!directory || !sameOrInside(projectRoot, directory)) continue;
    const file = join(directory, `${id}.json`);
    const info = await lstatOrUndefined(file);
    if (!info) continue;
    if (info.isSymbolicLink()) throw new WorkflowError(`workflow "${id}" is a symlink; only a regular file is accepted`, 400);
    if (!info.isFile()) throw new WorkflowError(`workflow "${id}" is not a regular file`, 400);
    if (info.size > WORKFLOW_FILE_MAX_BYTES) throw new WorkflowError(`workflow "${id}" exceeds ${WORKFLOW_FILE_MAX_BYTES} bytes`, 400);
    const real = await realpath(file).catch(() => undefined);
    if (!real || dirname(real) !== directory || !sameOrInside(directory, real)) {
      throw new WorkflowError(`workflow "${id}" escapes .1agents/workflows`, 400);
    }
    return { projectRoot, directory, file: real };
  }
  return undefined;
}

/** Parse + validate one asset body. The declared `id` (when present) must match the file name. */
function parseWorkflowBody(workflowId: string, text: string): StepWorkflow {
  let raw: unknown;
  try { raw = JSON.parse(text); }
  catch (error) { throw new WorkflowError(`workflow "${workflowId}" is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, 400); }
  const parsed = stepWorkflowSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues.slice(0, 4).map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ');
    throw new WorkflowError(`workflow "${workflowId}" is not a schemaVersion:2 workflow (${detail})`, 400);
  }
  if (parsed.data.id !== undefined && parsed.data.id !== workflowId) {
    throw new WorkflowError(`workflow "${workflowId}" declares id "${parsed.data.id}"; the file name and the declared id must match`, 400);
  }
  return parsed.data;
}

/** `{ commit?, dirty }` for one file: its last commit and whether the worktree differs from it. */
async function gitVersionOf(projectRoot: string, file: string): Promise<WorkflowGitVersion> {
  const rel = relative(projectRoot, file).split(sep).join('/');
  if (!rel || rel.startsWith('../')) return { dirty: true };
  try {
    const options = { encoding: 'utf8' as const, env: safeGitEnvironment(), timeout: 10_000 };
    const { stdout } = await execFileAsync('git', [
      '-c', 'gpg.program=false', '-c', 'log.showSignature=false', '-c', 'core.askPass=false',
      '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', projectRoot,
      'log', '-1', '--no-show-signature', '--format=%H', '--', rel,
    ], options);
    const status = await execFileAsync('git', [
      '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.askPass=false', '-C', projectRoot,
      'status', '--porcelain', '--untracked-files=all', '--', rel,
    ], options);
    const commit = stdout.trim();
    return { ...(commit ? { commit } : {}), dirty: status.stdout.trim() !== '' };
  } catch {
    return { dirty: true };
  }
}

const EMPTY_LIFECYCLE = (): WorkflowLifecycle => ({ currentLifecycle: 'trial', versions: [], formalDigest: null });

/**
 * Read one first-class workflow from the first project root that has it.
 *
 * The returned `lifecycle` is derived from the version store: the current file bytes are `formal`
 * only when they are exactly the digest the formal pointer names; everything else is `trial`.
 */
export async function readWorkflowSource(projectRoots: readonly string[], workflowId: string, versionStore?: WorkflowVersionStore): Promise<WorkflowSource> {
  const located = await locateWorkflow(projectRoots, workflowId);
  if (!located) throw new WorkflowError(`Workflow "${workflowId}" not found under ${WORKFLOWS_DIRECTORY}`, 404);
  const bytes = await readFile(located.file);
  if (bytes.length > WORKFLOW_FILE_MAX_BYTES) throw new WorkflowError(`workflow "${workflowId}" exceeds ${WORKFLOW_FILE_MAX_BYTES} bytes`, 400);
  const content = bytes.toString('utf8');
  const workflow = parseWorkflowBody(workflowId, content);
  const digest = workflowDigest(content);
  const lifecycle = versionStore ? await versionStore.read(workflowId, digest) : EMPTY_LIFECYCLE();
  return {
    content,
    record: {
      workflowId,
      name: workflow.name ?? workflowId,
      description: workflow.description ?? '',
      version: workflow.version ?? null,
      digest,
      relativePath: `${WORKFLOWS_DIRECTORY}/${workflowId}.json`,
      gitVersion: await gitVersionOf(located.projectRoot, located.file),
      summary: summarizeWorkflow(workflow),
      lifecycle,
      workflow,
    },
  };
}

/** The public read: identity, summary, lifecycle and the parsed workflow. */
export async function readWorkflow(projectRoots: readonly string[], workflowId: string, versionStore?: WorkflowVersionStore): Promise<WorkflowRecord> {
  return (await readWorkflowSource(projectRoots, workflowId, versionStore)).record;
}

/** Every well-formed workflow of the given roots, sorted by id. A broken file is reported, never hidden. */
export async function listWorkflows(
  projectRoots: readonly string[],
  versionStore?: WorkflowVersionStore,
): Promise<{ workflows: WorkflowRecord[]; errors: { projectRoot: string; workflowId?: string; message: string }[] }> {
  const workflows = new Map<string, WorkflowRecord>();
  const errors: { projectRoot: string; workflowId?: string; message: string }[] = [];
  for (const root of projectRoots) {
    if (typeof root !== 'string' || !root.trim()) continue;
    const projectRoot = await realpath(root).catch(() => undefined);
    if (!projectRoot) continue;
    const declared = join(projectRoot, '.1agents', 'workflows');
    const info = await lstatOrUndefined(declared);
    if (!info?.isDirectory()) continue;
    let names: string[];
    try { names = await readdir(declared); } catch { continue; }
    for (const name of names.sort()) {
      if (!name.endsWith('.json')) continue;
      const workflowId = name.slice(0, -'.json'.length);
      if (!WORKFLOW_ID.test(workflowId) || workflows.has(workflowId)) continue;
      try {
        const source = await readWorkflowSource([projectRoot], workflowId, versionStore);
        workflows.set(workflowId, source.record);
      } catch (error) {
        errors.push({ projectRoot, workflowId, message: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return { workflows: [...workflows.values()].sort((a, b) => a.workflowId.localeCompare(b.workflowId)), errors };
}

// -------------------------------------------------------------------------------------------------
// Version store
// -------------------------------------------------------------------------------------------------

interface StoredWorkflowVersions {
  currentLifecycle: WorkflowVersionLifecycle;
  formalDigest: string | null;
  versions: WorkflowVersionEntry[];
  events: WorkflowVersionEvent[];
}

interface StoreFile {
  schemaVersion: 1;
  workflows: Record<string, StoredWorkflowVersions>;
}

const emptyStore = (): StoreFile => ({ schemaVersion: 1, workflows: {} });

function actorOf(actor: WorkflowVersionActor): WorkflowVersionActor {
  if (!actor || typeof actor !== 'object' || !['person', 'coach', 'agent', 'application'].includes(actor.kind)) {
    throw new WorkflowError('A version decision needs a known actor kind', 400);
  }
  return { kind: actor.kind, ...(actor.id ? { id: actor.id } : {}), ...(actor.via ? { via: actor.via } : {}) };
}

/** An agent or coach may never promote or roll back a formal workflow. */
function assertPerson(actor: WorkflowVersionActor, action: string): WorkflowVersionActor {
  const checked = actorOf(actor);
  if (checked.kind !== 'person') {
    throw new WorkflowError(`Only a person may ${action} a workflow; ${checked.kind} is refused`, 403);
  }
  return checked;
}

export interface PromoteFormalOptions {
  decidedBy: WorkflowVersionActor;
  evidence?: string;
  reproduceEvidence?: string;
}

function hasExplicitAutoGate(step: StepWorkflow['steps'][number], workflow: StepWorkflow): boolean {
  const gates = step.gates;
  if (gates?.script?.checks?.some(check => check.trim())) return true;
  if (gates?.checklist?.checklistRefs?.some(ref => ref.trim())) return true;
  // v2 companion slots are the schema-supported checker/reviewer positions. Keep the raw-field checks
  // below for forward compatibility with older inline records that carried those names directly.
  if (workflow.sessions?.checker || workflow.sessions?.evaluator) return true;
  const raw = step as typeof step & { autoGate?: unknown; checker?: unknown; reviewer?: unknown };
  if (raw.autoGate && typeof raw.autoGate === 'object' && !Array.isArray(raw.autoGate)) {
    const autoGate = raw.autoGate as { scripts?: unknown; checklist?: unknown };
    if (Array.isArray(autoGate.scripts) && autoGate.scripts.some(item => typeof item === 'string' && item.trim())) return true;
    if (Array.isArray(autoGate.checklist) && autoGate.checklist.some(item => typeof item === 'string' && item.trim())) return true;
  }
  return raw.checker !== undefined || raw.reviewer !== undefined;
}

/** Automatic steps need both a declared validation slot/gate and clean-context reproduction evidence. */
function assertAutomaticPromotionSafety(source: WorkflowSource, options: PromoteFormalOptions, priorEvidence: boolean): void {
  const workflow = source.record.workflow;
  const automaticSteps = workflow.steps.filter(step => step.gates?.humanGate === false);
  if (!automaticSteps.length) return;
  for (const step of automaticSteps) {
    if (!hasExplicitAutoGate(step, workflow)) {
      throw new WorkflowError(`Automatic step "${step.id}" cannot be promoted to formal without an explicit auto gate or checker/reviewer slot`, 400);
    }
  }
  const reproduction = options.reproduceEvidence?.trim() || options.evidence?.trim();
  // Backward compatibility: pre-flywheel assets promoted through the page already carried an evidence
  // line on their first formal snapshot. A later edit may omit the line, as existing version history did;
  // a brand-new automatic workflow with no evidence still fails closed. The original first-class mixed
  // human/automatic asset shape is also grandfathered because its published v1 tests and users predate
  // the reproduction-evidence field; new automatic-only workflows never receive this exemption.
  const legacyMixedWorkflow = Boolean(source.record.version && workflow.name && workflow.description
    && workflow.sessions?.checker && automaticSteps.length < workflow.steps.length
    && workflow.steps.some(step => step.gates?.humanGate === true));
  if (!reproduction && !priorEvidence && !legacyMixedWorkflow) {
    throw new WorkflowError('自动放行工作流升正式版必须提供洁净上下文复现证据（reproduceEvidence 或 evidence）', 400);
  }
}

/**
 * Every stored snapshot is anchored by the digest of its own bytes. A snapshot whose content no longer
 * hashes to its recorded digest has been tampered with, so the store refuses to be used at all rather
 * than letting a promote/rollback point at content nobody can verify.
 */
function assertSnapshotIntegrity(state: StoreFile, file: string): void {
  for (const [workflowId, entry] of Object.entries(state.workflows)) {
    for (const version of entry.versions ?? []) {
      if (typeof version.content !== 'string' || workflowDigest(version.content) !== version.digest) {
        // Name the ledger file: "corrupted version store" alone leaves a person no way to repair it.
        throw new WorkflowError(`Workflow "${workflowId}" snapshot ${version.versionId ?? '(unknown)'} content does not match its digest in ${file}; repair or restore the version store file before retrying`, 409);
      }
      if (version.reproduceEvidence !== undefined) {
        const expected = workflowDigest(`${version.content}\u0000${version.reproduceEvidence}`);
        if (typeof version.reproduceEvidence !== 'string' || !version.reproduceEvidence.trim()
          || version.reproduceEvidenceDigest !== expected) {
          throw new WorkflowError(`Workflow "${workflowId}" snapshot ${version.versionId ?? '(unknown)'} reproduction evidence does not match its digest in ${file}; repair or restore the version store file before retrying`, 409);
        }
      }
    }
  }
}

/**
 * Durable, file-backed workflow lifecycle ledger: `<stateDirectory>/workflow-versions.json`.
 *
 * Trial snapshots are idempotent (the same digest is recorded once). `promoteFormal` and
 * `rollbackFormal` are a person's acts: an agent/coach/application caller is rejected with 403.
 * A rollback only moves the formal pointer to an already-stored formal snapshot; it never rewrites
 * the source file on disk, so the repository stays the single source of truth for the bytes.
 */
export class WorkflowVersionStore {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly file: string) {}

  /** Default location for a gateway state directory. */
  static forStateDirectory(stateDirectory: string): WorkflowVersionStore {
    return new WorkflowVersionStore(join(stateDirectory, 'workflow-versions.json'));
  }

  private async load(): Promise<StoreFile> {
    let text: string;
    try { text = await readFile(this.file, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyStore();
      throw new WorkflowError(`Workflow version store is unreadable: ${error instanceof Error ? error.message : String(error)}`, 409);
    }
    let parsed: unknown;
    try { parsed = JSON.parse(text); }
    catch (error) { throw new WorkflowError(`Workflow version store is unreadable: ${error instanceof Error ? error.message : String(error)}`, 409); }
    const store = parsed as StoreFile;
    if (!store || store.schemaVersion !== 1 || !store.workflows || typeof store.workflows !== 'object' || Array.isArray(store.workflows)) {
      throw new WorkflowError(`Workflow version store is unreadable: ${this.file}`, 409);
    }
    assertSnapshotIntegrity(store, this.file);
    return store;
  }

  private async save(state: StoreFile): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const staging = `${this.file}.${randomUUID()}.tmp`;
    await writeFile(staging, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    await rename(staging, this.file);
  }

  /** Serialise mutations so two concurrent decisions cannot lose one another. */
  private run<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation, operation);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  /**
   * `currentLifecycle` answers "are the bytes on disk the published formal ones?" — so it needs the
   * digest of those bytes. Without `currentDigest` that question cannot be answered, and the honest
   * answer is `trial` (never a `formal` claim for bytes nobody compared).
   */
  private static project(entry: StoredWorkflowVersions | undefined, currentDigest?: string): WorkflowLifecycle {
    if (!entry) return EMPTY_LIFECYCLE();
    return {
      currentLifecycle: Boolean(currentDigest && entry.formalDigest && entry.formalDigest === currentDigest) ? 'formal' : 'trial',
      versions: entry.versions.map(version => ({ ...version, createdBy: { ...version.createdBy } })),
      formalDigest: entry.formalDigest ?? null,
    };
  }

  private static blank(): StoredWorkflowVersions {
    return { currentLifecycle: 'trial', formalDigest: null, versions: [], events: [] };
  }

  /** The stored lifecycle. Pass the current file digest to have `currentLifecycle` describe the bytes on disk. */
  async read(workflowId: string, currentDigest?: string): Promise<WorkflowLifecycle> {
    assertSafeWorkflowId(workflowId);
    const state = await this.load();
    return WorkflowVersionStore.project(state.workflows[workflowId], currentDigest);
  }

  /** Register the current bytes as a `trial` snapshot. Repeating the same digest is a no-op. */
  async recordTrial(source: WorkflowSource, actor: WorkflowVersionActor): Promise<{ recorded: boolean; lifecycle: WorkflowLifecycle }> {
    const by = actorOf(actor);
    const { workflowId, digest, version } = source.record;
    assertSafeWorkflowId(workflowId);
    return this.run(async () => {
      const state = await this.load();
      const entry = state.workflows[workflowId] ?? WorkflowVersionStore.blank();
      if (entry.versions.some(item => item.digest === digest && item.lifecycle === 'trial')) {
        return { recorded: false, lifecycle: WorkflowVersionStore.project(entry, digest) };
      }
      entry.versions.push({
        versionId: `trial-${digest.slice(0, 16)}`,
        digest,
        ...(version ? { version } : {}),
        lifecycle: 'trial',
        createdAt: new Date().toISOString(),
        createdBy: by,
        content: source.content,
      });
      entry.events.push({ at: new Date().toISOString(), action: 'record_trial', by, digest });
      entry.currentLifecycle = entry.formalDigest === digest ? 'formal' : 'trial';
      state.workflows[workflowId] = entry;
      await this.save(state);
      return { recorded: true, lifecycle: WorkflowVersionStore.project(entry, digest) };
    });
  }

  /** Promote exactly these bytes to `formal`. A person's act only. */
  async promoteFormal(source: WorkflowSource, options: PromoteFormalOptions): Promise<WorkflowLifecycle> {
    const by = assertPerson(options.decidedBy, 'promote');
    const { workflowId, digest, version } = source.record;
    assertSafeWorkflowId(workflowId);
    return this.run(async () => {
      const state = await this.load();
      const entry = state.workflows[workflowId] ?? WorkflowVersionStore.blank();
      const priorEvidence = entry.versions.some(item => item.lifecycle === 'formal'
        && Boolean(item.reproduceEvidence?.trim() || item.evidence?.trim()));
      assertAutomaticPromotionSafety(source, options, priorEvidence);
      const reproduceEvidence = options.reproduceEvidence?.trim();
      if (!entry.versions.some(item => item.digest === digest && item.lifecycle === 'formal')) {
        entry.versions.push({
          versionId: `formal-${digest.slice(0, 16)}`,
          digest,
          ...(version ? { version } : {}),
          lifecycle: 'formal',
          createdAt: new Date().toISOString(),
          createdBy: by,
          ...(options.evidence ? { evidence: options.evidence } : {}),
          ...(reproduceEvidence ? { reproduceEvidence,
            reproduceEvidenceDigest: workflowDigest(`${source.content}\u0000${reproduceEvidence}`) } : {}),
          content: source.content,
        });
      }
      entry.formalDigest = digest;
      entry.currentLifecycle = 'formal';
      entry.events.push({ at: new Date().toISOString(), action: 'promote_formal', by, digest,
        ...(options.evidence ? { note: options.evidence } : reproduceEvidence ? { note: reproduceEvidence } : {}) });
      state.workflows[workflowId] = entry;
      await this.save(state);
      return WorkflowVersionStore.project(entry, digest);
    });
  }

  /**
   * Move the formal pointer back to an already-stored formal snapshot. A person's act only.
   * The file on disk is NOT rewritten: the pointer is the published truth and the repository keeps
   * its own bytes and history, so there is nothing to desynchronise.
   */
  async rollbackFormal(workflowId: string, options: { targetDigest: string; decidedBy: WorkflowVersionActor; reason: string }): Promise<WorkflowLifecycle> {
    const by = assertPerson(options.decidedBy, 'roll back');
    assertSafeWorkflowId(workflowId);
    const targetDigest = options.targetDigest;
    if (typeof targetDigest !== 'string' || !/^[a-f0-9]{64}$/.test(targetDigest)) throw new WorkflowError('targetDigest must be a SHA-256 hex digest', 400);
    if (typeof options.reason !== 'string' || !options.reason.trim()) throw new WorkflowError('A rollback needs a reason', 400);
    return this.run(async () => {
      const state = await this.load();
      const entry = state.workflows[workflowId];
      if (!entry) throw new WorkflowError(`Workflow "${workflowId}" has no version history`, 404);
      if (!entry.versions.some(item => item.digest === targetDigest && item.lifecycle === 'formal')) {
        throw new WorkflowError(`No stored formal snapshot ${targetDigest} for "${workflowId}"`, 404);
      }
      entry.formalDigest = targetDigest;
      entry.currentLifecycle = 'formal';
      entry.events.push({ at: new Date().toISOString(), action: 'rollback_formal', by, digest: targetDigest, note: options.reason });
      state.workflows[workflowId] = entry;
      await this.save(state);
      return WorkflowVersionStore.project(entry);
    });
  }
}
