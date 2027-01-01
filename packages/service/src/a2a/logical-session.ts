/**
 * Unified logical-session binding model.
 *
 * A logical session is the stable business identity. A shell is one physical host session
 * (DSH / ACP / SuperAgent) that has embodied it:
 *   - logicalSessionId <-> currentShell is 1:1
 *   - logicalSessionId <-> historical shells is 1:N (bounded by LOGICAL_SHELL_CHAIN_LIMIT)
 *   - one physical shell belongs to only one logical session at a time
 *
 * Aliases (such as PI_SESSION_ID / acpSessionId) stay in the dedicated `session_aliases` table
 * rather than in a bounded array on each logical session record.
 *
 * Projections returned by get / resolve / list are plain redacted copies. They never expose
 * host fingerprints, tokens, secrets, passwords, authorizations, or credentials.
 */
import { z } from 'zod';
import { isRoleKindConsistentWithPm, sessionCapabilityRoleKindSchema } from './session-delivery.js';

export const LOGICAL_SESSION_KINDS = ['resident', 'a2a', 'human', 'user'] as const;
export type LogicalSessionKind = (typeof LOGICAL_SESSION_KINDS)[number];
export type LogicalSessionStatus = 'active' | 'retired';
export const LOGICAL_SHELL_CHAIN_LIMIT = 32;

const id = z.string().trim().min(1).max(256);
const kindSchema = z.enum(LOGICAL_SESSION_KINDS);

export const logicalCapabilitiesSchema = z.object({
  pm: z.boolean().optional(),
  resident: z.boolean().optional(),
  homeCwd: z.string().trim().min(1).max(4096).optional(),
  roleKind: sessionCapabilityRoleKindSchema.optional(),
  roleId: z.string().trim().min(1).max(128).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.pm !== undefined && !isRoleKindConsistentWithPm(value.pm, value.roleKind)) {
    ctx.addIssue({
      code: 'custom',
      path: ['roleKind'],
      message: `roleKind "${value.roleKind}" conflicts with pm=${value.pm} (alice/pm require pm=true; bob/specialist require pm=false)`,
    });
  }
});
export type LogicalCapabilities = z.infer<typeof logicalCapabilitiesSchema>;

export const logicalShellSchema = z.object({
  sessionId: id,
  host: id,
  boundAt: z.string().datetime(),
  retiredAt: z.string().datetime().optional(),
  archived: z.boolean().optional(),
  rotatedOutTo: id.optional(),
  reason: z.string().trim().min(1).max(512).optional(),
}).strict();
export type LogicalShell = z.infer<typeof logicalShellSchema>;

export const logicalA2AMetaSchema = z.object({
  jobId: id.optional(),
  originSessionId: id.optional(),
  targetId: id.optional(),
  role: z.string().trim().min(1).max(64).optional(),
  agentPreset: z.string().trim().min(1).max(128).optional(),
}).strict();
export type LogicalA2AMeta = z.infer<typeof logicalA2AMetaSchema>;

export const logicalSessionSchema = z.object({
  logicalSessionId: id,
  kind: kindSchema,
  capabilities: logicalCapabilitiesSchema.optional(),
  a2a: logicalA2AMetaSchema.optional(),
  status: z.enum(['active', 'retired']),
  currentShell: logicalShellSchema,
  shells: z.array(logicalShellSchema).min(1).max(LOGICAL_SHELL_CHAIN_LIMIT),
  /** Internal provenance; omitted from public projections. */
  source: z.enum(['backfill', 'register', 'bind', 'rotate', 'a2a']).optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
}).strict();
export type LogicalSessionRecord = z.infer<typeof logicalSessionSchema>;

export interface LogicalSessionState {
  logicalSessions?: Record<string, LogicalSessionRecord>;
  /** Physical shell id or logical id → logicalSessionId. */
  sessionShellIndex?: Record<string, string>;
}

export class LogicalSessionError extends Error {
  constructor(readonly status: 400 | 404 | 409, readonly code: string, message: string) {
    super(message);
    this.name = 'LogicalSessionError';
  }
}

export const sessionLogicalRegisterSchema = z.object({
  logicalSessionId: id.optional(),
  sessionId: id,
  host: id,
  kind: kindSchema.optional(),
  capabilities: logicalCapabilitiesSchema.optional(),
}).strict();

export const sessionLogicalGetSchema = z.object({
  logicalSessionId: id,
}).strict();

export const sessionLogicalResolveSchema = z.object({
  sessionId: id,
}).strict();

export const sessionLogicalListSchema = z.object({
  kind: kindSchema.optional(),
  resident: z.boolean().optional(),
  roleKind: sessionCapabilityRoleKindSchema.optional(),
  originSessionId: id.optional(),
  status: z.enum(['active', 'retired']).optional(),
  limit: z.number().int().min(1).max(200).optional(),
}).strict();

export interface LogicalSessionProjection {
  logicalSessionId: string;
  kind: LogicalSessionKind;
  capabilities?: LogicalCapabilities;
  a2a?: LogicalA2AMeta;
  status: LogicalSessionStatus;
  currentShell: LogicalShell;
  shells: LogicalShell[];
}

export interface LogicalResolveProjection extends LogicalSessionProjection {
  sessionId: string;
  via: 'logical' | 'current' | 'history' | 'alias';
  matchedShell?: LogicalShell;
}

export interface LogicalBackfillBinding {
  originSessionId: string;
  host: string;
  sessionId: string;
  createdAt: string;
  capabilities?: LogicalCapabilities;
}

export interface LogicalBackfillRotation {
  fromOriginSessionId: string;
  toOriginSessionId: string;
  host: string;
  rotatedAt: string;
  reason?: string;
}

const SECRET_KEY = /fingerprint|token|secret|password|authorization|credential/i;

function reject(status: 400 | 404 | 409, code: string, message: string): never {
  throw new LogicalSessionError(status, code, `${code}: ${message}`);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function canonicalLogicalCapabilities(caps: LogicalCapabilities): LogicalCapabilities {
  return {
    ...(caps.pm !== undefined ? { pm: caps.pm } : {}),
    ...(caps.resident !== undefined ? { resident: caps.resident } : {}),
    ...(caps.homeCwd !== undefined ? { homeCwd: caps.homeCwd } : {}),
    ...(caps.roleKind !== undefined ? { roleKind: caps.roleKind } : {}),
    ...(caps.roleId !== undefined ? { roleId: caps.roleId } : {}),
  };
}

/** Drop credential-shaped keys recursively from a projection copy. */
export function redactProjection<T>(value: T): T {
  if (Array.isArray(value)) return value.map(item => redactProjection(item)) as T;
  if (!value || typeof value !== 'object') return value;
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY.test(key)) continue;
    output[key] = redactProjection(item);
  }
  return output as T;
}

export function projectLogicalSession(record: LogicalSessionRecord): LogicalSessionProjection {
  const shells = record.shells.map(shell => redactProjection(clone(shell)));
  const current = shells.find(shell => shell.sessionId === record.currentShell.sessionId)
    ?? redactProjection(clone(record.currentShell));
  const projection: LogicalSessionProjection = {
    logicalSessionId: record.logicalSessionId,
    kind: record.kind,
    status: record.status,
    currentShell: current,
    shells,
  };
  if (record.capabilities) projection.capabilities = redactProjection(clone(record.capabilities));
  if (record.a2a) projection.a2a = redactProjection(clone(record.a2a));
  return projection;
}

export function inferLogicalKind(
  capabilities?: Pick<LogicalCapabilities, 'resident' | 'pm'>,
  sessionId?: string,
): LogicalSessionKind {
  if (capabilities?.resident === true || capabilities?.pm === true) return 'resident';
  if (sessionId?.startsWith('person-')) return 'human';
  return 'user';
}

function mergeCapabilities(
  existing: LogicalCapabilities | undefined,
  incoming: LogicalCapabilities | undefined,
  logicalSessionId: string,
  strict: boolean,
): { capabilities?: LogicalCapabilities; changed: boolean } {
  if (!incoming) return { ...(existing ? { capabilities: existing } : {}), changed: false };
  const nextIn = canonicalLogicalCapabilities(incoming);
  if (!existing) return { capabilities: nextIn, changed: true };
  const prev = canonicalLogicalCapabilities(existing);
  const coreKeys = ['pm', 'resident', 'homeCwd'] as const;
  for (const key of coreKeys) {
    if (prev[key] !== undefined && nextIn[key] !== undefined && prev[key] !== nextIn[key]) {
      if (strict) reject(409, 'LOGICAL_CAPABILITY_FROZEN', `Logical session ${logicalSessionId} capabilities are frozen (${key})`);
      return { capabilities: prev, changed: false };
    }
  }
  if (prev.roleKind !== undefined && nextIn.roleKind !== undefined && prev.roleKind !== nextIn.roleKind) {
    if (strict) reject(409, 'LOGICAL_CAPABILITY_FROZEN', `Logical session ${logicalSessionId} roleKind is frozen`);
    return { capabilities: prev, changed: false };
  }
  if (prev.roleId !== undefined && nextIn.roleId !== undefined && prev.roleId !== nextIn.roleId) {
    if (strict) reject(409, 'LOGICAL_CAPABILITY_FROZEN', `Logical session ${logicalSessionId} roleId is frozen`);
    return { capabilities: prev, changed: false };
  }
  const merged = canonicalLogicalCapabilities({
    pm: prev.pm ?? nextIn.pm,
    resident: prev.resident ?? nextIn.resident,
    homeCwd: prev.homeCwd ?? nextIn.homeCwd,
    roleKind: prev.roleKind ?? nextIn.roleKind,
    roleId: prev.roleId ?? nextIn.roleId,
  });
  if (merged.pm !== undefined && !isRoleKindConsistentWithPm(merged.pm, merged.roleKind)) {
    if (strict) reject(409, 'LOGICAL_CAPABILITY_FROZEN', `Logical session ${logicalSessionId} roleKind conflicts with pm`);
    return { capabilities: prev, changed: false };
  }
  const changed = JSON.stringify(prev) !== JSON.stringify(merged);
  return { capabilities: merged, changed };
}

function sessionsOf(state: LogicalSessionState): Record<string, LogicalSessionRecord> {
  return state.logicalSessions ?? (state.logicalSessions = {});
}

function indexOf(state: LogicalSessionState): Record<string, string> {
  return state.sessionShellIndex ?? (state.sessionShellIndex = {});
}

export function rebuildShellIndex(sessions: Record<string, LogicalSessionRecord>): Record<string, string> {
  const index: Record<string, string> = {};
  for (const record of Object.values(sessions)) {
    index[record.logicalSessionId] = record.logicalSessionId;
    index[record.currentShell.sessionId] = record.logicalSessionId;
    for (const shell of record.shells) index[shell.sessionId] = record.logicalSessionId;
  }
  return index;
}

export function logicalRecordFor(state: LogicalSessionState, sessionId: string): LogicalSessionRecord | undefined {
  const sessions = state.logicalSessions;
  if (!sessions) return undefined;
  if (Object.hasOwn(sessions, sessionId)) return sessions[sessionId];
  const index = state.sessionShellIndex;
  const logicalId = index && Object.hasOwn(index, sessionId) ? index[sessionId] : undefined;
  return logicalId && Object.hasOwn(sessions, logicalId) ? sessions[logicalId] : undefined;
}

export function retiredShell(state: LogicalSessionState, sessionId: string): LogicalShell | undefined {
  const record = logicalRecordFor(state, sessionId);
  if (!record) return undefined;
  return record.shells.find(shell => shell.sessionId === sessionId && Boolean(shell.retiredAt));
}

function claim(index: Record<string, string>, shellId: string, logicalSessionId: string): void {
  const owner = Object.hasOwn(index, shellId) ? index[shellId] : undefined;
  if (owner && owner !== logicalSessionId) {
    reject(409, 'SHELL_OWNED', `Physical shell ${shellId} already belongs to logical session ${owner}`);
  }
  index[shellId] = logicalSessionId;
}

function canUpgradeKind(existing: LogicalSessionRecord, targetKind: LogicalSessionKind): boolean {
  if (existing.kind === targetKind) return true;
  // A shell initially created by plain `session_bind` or `backfill` without capabilities starts as
  // `'user'`; promote it once when resident/pm capabilities are declared.
  return existing.kind === 'user' && targetKind === 'resident'
    && (existing.source === 'bind' || existing.source === 'backfill')
    && !existing.capabilities;
}

export function registerLogicalSession(
  state: LogicalSessionState,
  input: z.output<typeof sessionLogicalRegisterSchema>,
  nowIso: string,
): { projection: LogicalSessionProjection; created: boolean; changed: boolean } {
  const sessions = sessionsOf(state);
  const index = indexOf(state);
  const indexedLogicalId = Object.hasOwn(index, input.sessionId) ? index[input.sessionId] : undefined;
  const logicalSessionId = input.logicalSessionId ?? indexedLogicalId ?? input.sessionId;
  const existingByLogical = Object.hasOwn(sessions, logicalSessionId) ? sessions[logicalSessionId] : undefined;
  const existingByShell = logicalRecordFor(state, input.sessionId);

  if (existingByShell && existingByShell.logicalSessionId !== logicalSessionId) {
    reject(409, 'SHELL_OWNED', `Physical shell ${input.sessionId} already belongs to logical session ${existingByShell.logicalSessionId}`);
  }
  const existing = existingByLogical ?? existingByShell;
  const inferredKind = input.kind ?? inferLogicalKind(input.capabilities, input.sessionId);

  if (!existing) {
    const owner = Object.hasOwn(index, input.sessionId) ? index[input.sessionId] : undefined;
    if (owner && owner !== logicalSessionId) {
      reject(409, 'SHELL_OWNED', `Physical shell ${input.sessionId} already belongs to logical session ${owner}`);
    }
    const shell: LogicalShell = { sessionId: input.sessionId, host: input.host, boundAt: nowIso };
    const record: LogicalSessionRecord = {
      logicalSessionId,
      kind: inferredKind,
      ...(input.capabilities ? { capabilities: canonicalLogicalCapabilities(input.capabilities) } : {}),
      status: 'active',
      currentShell: clone(shell),
      shells: [shell],
      source: 'register',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    sessions[logicalSessionId] = record;
    claim(index, logicalSessionId, logicalSessionId);
    claim(index, input.sessionId, logicalSessionId);
    return { projection: projectLogicalSession(record), created: true, changed: true };
  }

  // Switching shells (even to a historical one) must go through `session_rotate`.
  if (existing.currentShell.sessionId !== input.sessionId) {
    const historical = existing.shells.some(shell => shell.sessionId === input.sessionId);
    reject(
      409,
      'SHELL_SWITCH_REQUIRES_ROTATE',
      historical
        ? `Shell ${input.sessionId} is historical; switch the current shell with session_rotate`
        : `Logical session ${existing.logicalSessionId} already has current shell ${existing.currentShell.sessionId}`,
    );
  }
  if (existing.currentShell.host !== input.host) {
    if (existing.source === 'bind' && existing.currentShell.host === 'unbound') {
      existing.currentShell.host = input.host;
      const shell = existing.shells.find(item => item.sessionId === existing.currentShell.sessionId);
      if (shell) shell.host = input.host;
      existing.updatedAt = nowIso;
    } else {
      reject(409, 'SHELL_HOST_MISMATCH', `Shell ${input.sessionId} is already bound on host ${existing.currentShell.host}`);
    }
  }

  const desiredKind = input.kind
    ?? (input.capabilities ? inferLogicalKind(input.capabilities, input.sessionId) : existing.kind);
  if (existing.kind !== desiredKind && !canUpgradeKind(existing, desiredKind)) {
    reject(409, 'LOGICAL_KIND_FROZEN', `Logical session ${existing.logicalSessionId} is already ${existing.kind}`);
  }

  const capResult = mergeCapabilities(existing.capabilities, input.capabilities, existing.logicalSessionId, true);
  let changed = false;
  if (existing.kind !== desiredKind) {
    existing.kind = desiredKind;
    changed = true;
  }
  if (capResult.changed) {
    existing.capabilities = capResult.capabilities;
    changed = true;
  }
  if (existing.source !== 'register' && existing.source !== 'rotate') {
    existing.source = 'register';
    changed = true;
  }
  if (index[existing.logicalSessionId] !== existing.logicalSessionId || index[input.sessionId] !== existing.logicalSessionId) {
    claim(index, existing.logicalSessionId, existing.logicalSessionId);
    claim(index, input.sessionId, existing.logicalSessionId);
    changed = true;
  }
  if (changed) existing.updatedAt = nowIso;
  return { projection: projectLogicalSession(existing), created: false, changed };
}

/**
 * Keep the logical layer synchronized with `session_bind` / `session_capability_declare`.
 * If `originSessionId` or `sessionId` is already owned by a logical session (for example one
 * minted via `session_logical_register`), sync capabilities in place without replacing its id.
 * Otherwise create a single-shell `source: 'bind'` placeholder that `session_rotate` can absorb.
 */
export function ensureBoundLogicalSession(
  state: LogicalSessionState,
  binding: LogicalBackfillBinding,
  nowIso: string,
): { record: LogicalSessionRecord; changed: boolean } {
  const sessions = sessionsOf(state);
  const index = indexOf(state);
  const existing = logicalRecordFor(state, binding.originSessionId) ?? logicalRecordFor(state, binding.sessionId);
  if (existing) {
    let changed = false;
    if (existing.source === 'bind' && existing.currentShell.host === 'unbound' && binding.host && binding.host !== 'unbound'
      && existing.currentShell.sessionId === binding.sessionId) {
      existing.currentShell.host = binding.host;
      const shell = existing.shells.find(item => item.sessionId === existing.currentShell.sessionId);
      if (shell && shell.host === 'unbound') shell.host = binding.host;
      changed = true;
    }
    const capResult = mergeCapabilities(existing.capabilities, binding.capabilities, existing.logicalSessionId, false);
    if (capResult.changed) {
      existing.capabilities = capResult.capabilities;
      changed = true;
    }
    if (binding.capabilities) {
      const targetKind = inferLogicalKind(binding.capabilities, binding.sessionId);
      if (existing.kind === 'user' && targetKind === 'resident' && (existing.source === 'bind' || existing.source === 'backfill')) {
        existing.kind = 'resident';
        changed = true;
      }
    }
    if (!Object.hasOwn(index, binding.originSessionId)) {
      index[binding.originSessionId] = existing.logicalSessionId;
      changed = true;
    }
    if (!Object.hasOwn(index, binding.sessionId)) {
      index[binding.sessionId] = existing.logicalSessionId;
      changed = true;
    }
    if (changed) existing.updatedAt = nowIso;
    return { record: existing, changed };
  }

  const boundAt = binding.createdAt || nowIso;
  const shell: LogicalShell = { sessionId: binding.sessionId, host: binding.host, boundAt };
  const record: LogicalSessionRecord = {
    logicalSessionId: binding.originSessionId,
    kind: inferLogicalKind(binding.capabilities, binding.sessionId),
    ...(binding.capabilities ? { capabilities: canonicalLogicalCapabilities(binding.capabilities) } : {}),
    status: 'active',
    currentShell: clone(shell),
    shells: [shell],
    source: 'bind',
    createdAt: boundAt,
    updatedAt: nowIso,
  };
  sessions[record.logicalSessionId] = record;
  index[record.logicalSessionId] = record.logicalSessionId;
  index[shell.sessionId] = record.logicalSessionId;
  return { record, changed: true };
}

export function resolveLogicalSession(
  state: LogicalSessionState,
  sessionId: string,
  aliasResolvedId?: string,
): LogicalResolveProjection | undefined {
  let record = logicalRecordFor(state, sessionId);
  let matchedByAlias = false;
  if (!record && aliasResolvedId && aliasResolvedId !== sessionId) {
    record = logicalRecordFor(state, aliasResolvedId);
    matchedByAlias = Boolean(record);
  }
  if (!record) return undefined;
  const projection = projectLogicalSession(record);
  const probeId = matchedByAlias ? aliasResolvedId! : sessionId;
  const matched = projection.shells.find(shell => shell.sessionId === probeId);
  let via: LogicalResolveProjection['via'] = 'alias';
  if (matchedByAlias) via = 'alias';
  else if (sessionId === record.logicalSessionId) via = 'logical';
  else if (sessionId === record.currentShell.sessionId) via = 'current';
  else if (matched?.retiredAt) via = 'history';
  else if (matched) via = 'current';
  return { ...projection, sessionId, via, ...(matched ? { matchedShell: matched } : {}) };
}

export function listLogicalSessions(
  state: LogicalSessionState,
  filter: z.output<typeof sessionLogicalListSchema>,
): LogicalSessionProjection[] {
  const limit = filter.limit ?? 100;
  const rows = Object.values(state.logicalSessions ?? {})
    .filter(record => !filter.kind || record.kind === filter.kind)
    .filter(record => filter.resident === undefined || (record.capabilities?.resident === true) === filter.resident)
    .filter(record => !filter.roleKind || record.capabilities?.roleKind === filter.roleKind)
    .filter(record => !filter.originSessionId || record.a2a?.originSessionId === filter.originSessionId)
    .filter(record => !filter.status || record.status === filter.status)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.logicalSessionId.localeCompare(right.logicalSessionId));
  return rows.slice(0, limit).map(projectLogicalSession);
}

function isAbsorbablePlaceholder(record: LogicalSessionRecord, toSessionId: string): boolean {
  return record.logicalSessionId === toSessionId
    && record.shells.length === 1
    && (record.source === 'bind' || record.source === 'backfill');
}

/**
 * Side-effect-free preflight check before `session_rotate` mutates the execution ledger.
 * Guarantees conflicting logical-session state never leaves a partial rotation.
 */
export function validateRotateLogicalShell(
  state: LogicalSessionState,
  fromSessionId: string,
  toSessionId: string,
): void {
  if (fromSessionId === toSessionId) {
    reject(400, 'INVALID_PARAMS', 'fromOriginSessionId and toOriginSessionId must differ');
  }
  const fromRecord = logicalRecordFor(state, fromSessionId);
  const toRecord = logicalRecordFor(state, toSessionId);
  if (fromRecord && toRecord && fromRecord.logicalSessionId === toRecord.logicalSessionId) {
    reject(409, 'ROTATION_CYCLE', `Shell ${toSessionId} is already in the chain for ${fromRecord.logicalSessionId}`);
  }
  if (fromRecord && fromRecord.shells.some(shell => shell.sessionId === toSessionId)) {
    reject(409, 'ROTATION_CYCLE', `Shell ${toSessionId} is already in the chain for ${fromRecord.logicalSessionId}`);
  }
  if (toRecord && !isAbsorbablePlaceholder(toRecord, toSessionId)) {
    reject(409, 'SHELL_OWNED', `Physical shell ${toSessionId} already belongs to logical session ${toRecord.logicalSessionId}`);
  }
  if (fromRecord && fromRecord.shells.length >= LOGICAL_SHELL_CHAIN_LIMIT) {
    reject(409, 'ROTATION_CYCLE', `Logical session ${fromRecord.logicalSessionId} shell chain is at the ${LOGICAL_SHELL_CHAIN_LIMIT} depth limit`);
  }
}

export interface SwitchLogicalShellOnRotateInput {
  fromOriginSessionId: string;
  toOriginSessionId: string;
  host: string;
  rotatedAt: string;
  reason?: string;
  fromBinding?: LogicalBackfillBinding;
  toBinding?: LogicalBackfillBinding;
}

/**
 * Switch a logical session's `currentShell` during `session_rotate`.
 * Absorbs a single-shell `bind`/`backfill` placeholder for `toOriginSessionId` (merging any newly
 * declared capabilities into the logical record), retires the previous shell in `shells[]`, and
 * keeps `sessionShellIndex` consistent for both logical and physical IDs.
 */
export function switchLogicalShellOnRotate(
  state: LogicalSessionState,
  input: SwitchLogicalShellOnRotateInput,
): LogicalSessionRecord {
  validateRotateLogicalShell(state, input.fromOriginSessionId, input.toOriginSessionId);
  const sessions = sessionsOf(state);
  const index = indexOf(state);

  let fromRecord = logicalRecordFor(state, input.fromOriginSessionId);
  if (!fromRecord) {
    const seed: LogicalBackfillBinding = input.fromBinding ?? {
      originSessionId: input.fromOriginSessionId,
      host: input.host,
      sessionId: input.fromOriginSessionId,
      createdAt: input.rotatedAt,
    };
    fromRecord = ensureBoundLogicalSession(state, seed, input.rotatedAt).record;
  }

  const toRecord = logicalRecordFor(state, input.toOriginSessionId);
  const absorbedCaps = toRecord?.capabilities ?? input.toBinding?.capabilities;
  if (toRecord && toRecord.logicalSessionId !== fromRecord.logicalSessionId) {
    delete sessions[toRecord.logicalSessionId];
    for (const [key, owner] of Object.entries(index)) {
      if (owner === toRecord.logicalSessionId) delete index[key];
    }
  }

  if (absorbedCaps) {
    const merged = mergeCapabilities(fromRecord.capabilities, absorbedCaps, fromRecord.logicalSessionId, false);
    if (merged.capabilities) fromRecord.capabilities = merged.capabilities;
    if (fromRecord.kind === 'user' && inferLogicalKind(fromRecord.capabilities, input.toOriginSessionId) === 'resident') {
      fromRecord.kind = 'resident';
    }
  }

  const toShellId = input.toBinding?.sessionId ?? toRecord?.currentShell.sessionId ?? input.toOriginSessionId;
  let previous = fromRecord.shells.find(shell => shell.sessionId === fromRecord!.currentShell.sessionId);
  if (!previous) {
    previous = clone(fromRecord.currentShell);
    fromRecord.shells.push(previous);
  }
  previous.retiredAt = input.rotatedAt;
  previous.archived = true;
  previous.rotatedOutTo = toShellId;
  if (input.reason !== undefined) previous.reason = input.reason;

  const nextShell: LogicalShell = {
    sessionId: toShellId,
    host: input.host,
    boundAt: input.toBinding?.createdAt ?? input.rotatedAt,
  };
  fromRecord.shells.push(nextShell);
  fromRecord.currentShell = clone(nextShell);
  fromRecord.status = 'active';
  fromRecord.source = 'rotate';
  fromRecord.updatedAt = input.rotatedAt;

  index[fromRecord.logicalSessionId] = fromRecord.logicalSessionId;
  index[input.fromOriginSessionId] = fromRecord.logicalSessionId;
  index[previous.sessionId] = fromRecord.logicalSessionId;
  index[input.toOriginSessionId] = fromRecord.logicalSessionId;
  index[toShellId] = fromRecord.logicalSessionId;
  return fromRecord;
}

/**
 * Chain-aware idempotent backfill from legacy `session_bindings` + `session_rotations`.
 * Collapses each rotation chain `[s_0 -> s_1 -> ... -> s_k]` into a single logical session rooted
 * at `s_0` with `currentShell = s_k`, then creates single-shell records for remaining bindings.
 */
export function backfillLogicalSessions(
  state: LogicalSessionState,
  bindings: readonly LogicalBackfillBinding[],
  rotations: readonly LogicalBackfillRotation[],
  nowIso: string,
): number {
  const sessions = sessionsOf(state);
  const index = indexOf(state);
  const bindingByOrigin = new Map<string, LogicalBackfillBinding>();
  for (const binding of bindings) bindingByOrigin.set(binding.originSessionId, binding);

  const rotationByFrom = new Map<string, LogicalBackfillRotation>();
  const rotationTargets = new Set<string>();
  for (const rotation of rotations) {
    if (!rotationByFrom.has(rotation.fromOriginSessionId)) {
      rotationByFrom.set(rotation.fromOriginSessionId, rotation);
    }
    rotationTargets.add(rotation.toOriginSessionId);
  }

  let created = 0;
  const heads = [...rotationByFrom.keys()]
    .filter(from => !rotationTargets.has(from))
    .sort((left, right) => left.localeCompare(right));

  const tryBuildChain = (head: string): void => {
    const chainNodes: string[] = [head];
    const visited = new Set<string>([head]);
    let cursor = head;
    while (rotationByFrom.has(cursor) && chainNodes.length < LOGICAL_SHELL_CHAIN_LIMIT) {
      const next = rotationByFrom.get(cursor)!.toOriginSessionId;
      if (visited.has(next)) break;
      visited.add(next);
      chainNodes.push(next);
      cursor = next;
    }

    const occupied = chainNodes.some(node => {
      const binding = bindingByOrigin.get(node);
      const keys = binding ? [node, binding.sessionId] : [node];
      return keys.some(key => Object.hasOwn(index, key) || Object.hasOwn(sessions, key));
    });
    if (occupied) return;

    const shells: LogicalShell[] = [];
    for (let i = 0; i < chainNodes.length; i += 1) {
      const node = chainNodes[i]!;
      const binding = bindingByOrigin.get(node);
      const rot = i < chainNodes.length - 1 ? rotationByFrom.get(node) : undefined;
      const prevRot = i > 0 ? rotationByFrom.get(chainNodes[i - 1]!) : undefined;
      const boundAt = binding?.createdAt || prevRot?.rotatedAt || rot?.rotatedAt || nowIso;
      const host = binding?.host ?? rot?.host ?? prevRot?.host ?? 'unknown';
      const shellId = binding?.sessionId ?? node;
      const nextNode = i < chainNodes.length - 1 ? chainNodes[i + 1]! : undefined;
      const nextShellId = nextNode ? (bindingByOrigin.get(nextNode)?.sessionId ?? nextNode) : undefined;
      shells.push({
        sessionId: shellId,
        host,
        boundAt,
        ...(rot ? {
          retiredAt: rot.rotatedAt,
          archived: true,
          rotatedOutTo: nextShellId!,
          ...(rot.reason ? { reason: rot.reason } : {}),
        } : {}),
      });
    }

    // Prefer the latest shell's capabilities, falling back backwards along the chain.
    let capabilities: LogicalCapabilities | undefined;
    for (let i = chainNodes.length - 1; i >= 0; i -= 1) {
      const caps = bindingByOrigin.get(chainNodes[i]!)?.capabilities;
      if (caps) {
        capabilities = canonicalLogicalCapabilities(caps);
        break;
      }
    }
    const currentShell = clone(shells[shells.length - 1]!);
    const createdAt = shells[0]!.boundAt;
    const record: LogicalSessionRecord = {
      logicalSessionId: head,
      kind: inferLogicalKind(capabilities, currentShell.sessionId),
      ...(capabilities ? { capabilities } : {}),
      status: 'active',
      currentShell,
      shells,
      source: 'backfill',
      createdAt,
      updatedAt: nowIso,
    };
    sessions[head] = record;
    index[head] = head;
    for (const node of chainNodes) {
      index[node] = head;
      const binding = bindingByOrigin.get(node);
      if (binding) index[binding.sessionId] = head;
    }
    created += 1;
  };

  for (const head of heads) tryBuildChain(head);

  for (const binding of bindings) {
    const existingLogicalId = Object.hasOwn(index, binding.originSessionId)
      ? index[binding.originSessionId]
      : Object.hasOwn(index, binding.sessionId)
        ? index[binding.sessionId]
        : undefined;
    const existing = existingLogicalId && Object.hasOwn(sessions, existingLogicalId)
      ? sessions[existingLogicalId]
      : Object.hasOwn(sessions, binding.originSessionId)
        ? sessions[binding.originSessionId]
        : undefined;
    if (existing) {
      if (existing.source === 'backfill' && binding.capabilities && !existing.capabilities) {
        existing.capabilities = canonicalLogicalCapabilities(binding.capabilities);
        existing.kind = inferLogicalKind(existing.capabilities, existing.currentShell.sessionId);
        existing.updatedAt = nowIso;
      }
      continue;
    }
    const boundAt = binding.createdAt || nowIso;
    const shell: LogicalShell = { sessionId: binding.sessionId, host: binding.host, boundAt };
    const record: LogicalSessionRecord = {
      logicalSessionId: binding.originSessionId,
      kind: inferLogicalKind(binding.capabilities, binding.sessionId),
      ...(binding.capabilities ? { capabilities: canonicalLogicalCapabilities(binding.capabilities) } : {}),
      status: 'active',
      currentShell: clone(shell),
      shells: [shell],
      source: 'backfill',
      createdAt: boundAt,
      updatedAt: nowIso,
    };
    sessions[record.logicalSessionId] = record;
    index[record.logicalSessionId] = record.logicalSessionId;
    index[shell.sessionId] = record.logicalSessionId;
    created += 1;
  }

  return created;
}

function normalizeA2AMeta(input: {
  jobId?: string;
  originSessionId?: string;
  targetId?: string;
  role?: string;
  agentPreset?: string;
}): LogicalA2AMeta | undefined {
  const meta: LogicalA2AMeta = {
    ...(input.jobId?.trim() ? { jobId: input.jobId.trim() } : {}),
    ...(input.originSessionId?.trim() ? { originSessionId: input.originSessionId.trim() } : {}),
    ...(input.targetId?.trim() ? { targetId: input.targetId.trim() } : {}),
    ...(input.role?.trim() ? { role: input.role.trim() } : {}),
    ...(input.agentPreset?.trim() ? { agentPreset: input.agentPreset.trim() } : {}),
  };
  return Object.keys(meta).length > 0 ? meta : undefined;
}

function mergeA2AMeta(existing: LogicalA2AMeta | undefined, incoming: LogicalA2AMeta | undefined): { a2a?: LogicalA2AMeta; changed: boolean } {
  if (!incoming) return { ...(existing ? { a2a: existing } : {}), changed: false };
  if (!existing) return { a2a: incoming, changed: true };
  const merged: LogicalA2AMeta = {
    ...incoming,
    ...existing,
  };
  const changed = JSON.stringify(existing) !== JSON.stringify(merged);
  return { a2a: merged, changed };
}

export interface EnsureA2AWorkerLogicalSessionInput {
  logicalSessionId: string;
  sessionId: string;
  host: string;
  boundAt?: string;
  originSessionId?: string;
  jobId?: string;
  targetId?: string;
  role?: string;
  agentPreset?: string;
  reason?: string;
}

/**
 * Idempotently register or advance an A2A worker logical session (`kind: 'a2a'`).
 * Never throws and never steals a physical shell already owned by another logical session.
 */
export function ensureA2AWorkerLogicalSession(
  state: LogicalSessionState,
  input: EnsureA2AWorkerLogicalSessionInput,
  nowIso: string,
): { record?: LogicalSessionRecord; changed: boolean } {
  const logicalSessionId = input.logicalSessionId.trim();
  const sessionId = input.sessionId.trim();
  const host = input.host.trim() || 'a2a';
  if (!logicalSessionId || !sessionId) return { changed: false };

  const sessions = sessionsOf(state);
  const index = indexOf(state);
  const existingOwner = Object.hasOwn(index, sessionId) ? index[sessionId] : undefined;
  if (existingOwner && existingOwner !== logicalSessionId) {
    return { changed: false };
  }

  const incomingMeta = normalizeA2AMeta(input);
  const boundAt = input.boundAt?.trim() || nowIso;
  const existing = Object.hasOwn(sessions, logicalSessionId) ? sessions[logicalSessionId] : undefined;

  if (!existing) {
    const shell: LogicalShell = { sessionId, host, boundAt };
    const record: LogicalSessionRecord = {
      logicalSessionId,
      kind: 'a2a',
      ...(incomingMeta ? { a2a: incomingMeta } : {}),
      status: 'active',
      currentShell: clone(shell),
      shells: [shell],
      source: 'a2a',
      createdAt: boundAt,
      updatedAt: boundAt,
    };
    sessions[logicalSessionId] = record;
    index[logicalSessionId] = logicalSessionId;
    index[sessionId] = logicalSessionId;
    return { record, changed: true };
  }

  if (existing.kind !== 'a2a') return { changed: false };

  let changed = false;
  const metaResult = mergeA2AMeta(existing.a2a, incomingMeta);
  if (metaResult.changed) {
    existing.a2a = metaResult.a2a;
    changed = true;
  }

  if (existing.currentShell.sessionId === sessionId) {
    if (index[logicalSessionId] !== logicalSessionId || index[sessionId] !== logicalSessionId) {
      index[logicalSessionId] = logicalSessionId;
      index[sessionId] = logicalSessionId;
      changed = true;
    }
    if (changed) existing.updatedAt = nowIso;
    return { record: existing, changed };
  }

  // An out-of-order poll for an older shell must never rewind `currentShell` or create a cycle.
  if (existing.shells.some(shell => shell.sessionId === sessionId)) {
    if (changed) existing.updatedAt = nowIso;
    return { record: existing, changed };
  }
  if (existing.shells.length >= LOGICAL_SHELL_CHAIN_LIMIT) {
    if (changed) existing.updatedAt = nowIso;
    return { record: existing, changed };
  }

  let previous = existing.shells.find(shell => shell.sessionId === existing.currentShell.sessionId);
  if (!previous) {
    previous = clone(existing.currentShell);
    existing.shells.push(previous);
  }
  previous.retiredAt = nowIso;
  previous.archived = true;
  previous.rotatedOutTo = sessionId;
  previous.reason = input.reason?.trim() || 'a2a_continue';

  const nextShell: LogicalShell = { sessionId, host, boundAt };
  existing.shells.push(nextShell);
  existing.currentShell = clone(nextShell);
  existing.status = 'active';
  existing.updatedAt = nowIso;
  index[logicalSessionId] = logicalSessionId;
  index[sessionId] = logicalSessionId;
  return { record: existing, changed: true };
}

/**
 * Ensure an unbound dispatching origin session is represented in `logical_sessions` as a
 * single-shell placeholder (`host: 'unbound'` when no sessionHost binding exists yet).
 */
export function ensureObservedOriginLogicalSession(
  state: LogicalSessionState,
  input: { originSessionId: string; host?: string; boundAt?: string },
  nowIso: string,
): { record?: LogicalSessionRecord; changed: boolean } {
  const originSessionId = input.originSessionId.trim();
  if (!originSessionId) return { changed: false };
  if (logicalRecordFor(state, originSessionId)) return { changed: false };

  const sessions = sessionsOf(state);
  const index = indexOf(state);
  const boundAt = input.boundAt?.trim() || nowIso;
  const host = input.host?.trim() || 'unbound';
  const shell: LogicalShell = { sessionId: originSessionId, host, boundAt };
  const record: LogicalSessionRecord = {
    logicalSessionId: originSessionId,
    kind: inferLogicalKind(undefined, originSessionId),
    status: 'active',
    currentShell: clone(shell),
    shells: [shell],
    source: 'bind',
    createdAt: boundAt,
    updatedAt: boundAt,
  };
  sessions[originSessionId] = record;
  index[originSessionId] = originSessionId;
  return { record, changed: true };
}

export interface LogicalBackfillA2AEntry {
  logicalSessionId: string;
  originSessionId?: string;
  jobId?: string;
  targetId?: string;
  role?: string;
  agentPreset?: string;
  shells: Array<{ sessionId: string; host: string; boundAt: string }>;
}

/**
 * Idempotent startup backfill for historical A2A worker shells (and their observed origin
 * sessions). Replays each entry's chronologically ordered `shells` into one logical shell chain.
 */
export function backfillA2ALogicalSessions(
  state: LogicalSessionState,
  entries: readonly LogicalBackfillA2AEntry[],
  nowIso: string,
): number {
  let touched = 0;
  for (const entry of entries) {
    if (entry.originSessionId) {
      const originBoundAt = entry.shells[0]?.boundAt || nowIso;
      if (ensureObservedOriginLogicalSession(state, { originSessionId: entry.originSessionId, boundAt: originBoundAt }, nowIso).changed) {
        touched += 1;
      }
    }
    let entryChanged = false;
    for (const shell of entry.shells) {
      const res = ensureA2AWorkerLogicalSession(state, {
        logicalSessionId: entry.logicalSessionId,
        sessionId: shell.sessionId,
        host: shell.host,
        boundAt: shell.boundAt,
        ...(entry.originSessionId ? { originSessionId: entry.originSessionId } : {}),
        ...(entry.jobId ? { jobId: entry.jobId } : {}),
        ...(entry.targetId ? { targetId: entry.targetId } : {}),
        ...(entry.role ? { role: entry.role } : {}),
        ...(entry.agentPreset ? { agentPreset: entry.agentPreset } : {}),
      }, shell.boundAt || nowIso);
      if (res.changed) entryChanged = true;
    }
    if (entryChanged) touched += 1;
  }
  return touched;
}
