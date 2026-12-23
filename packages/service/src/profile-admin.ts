/**
 * Declarative side of `acp-service profile add|remove`: edit `profiles.json` safely.
 *
 * Every edit is validated by the same loader the service uses (`loadAgentProfiles`),
 * written through a temporary file and renamed, so a half-written or invalid file can
 * never replace a working one, and unrelated entries keep their content.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadAgentProfiles, type AgentProfileLaunch } from './agent-profiles.js';

export interface ProfileDraft {
  id: string;
  agent: string;
  label?: string;
  home?: string;
  launch?: AgentProfileLaunch;
}

export interface ProfileDeclarationResult {
  file: string;
  id: string;
  home?: string;
  /** True when the id was already declared (no write happened). */
  existing: boolean;
}

function readRaw(file: string): { profiles: Record<string, unknown> } {
  if (!existsSync(file)) return { profiles: {} };
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  const profiles = (parsed as { profiles?: unknown })?.profiles;
  if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) {
    throw new Error(`Invalid agent profiles in ${file}: "profiles" must be an object keyed by Agent id`);
  }
  return { profiles: { ...(profiles as Record<string, unknown>) } };
}

/** Writes through a validated temporary file, then replaces the real one atomically. */
function writeValidated(file: string, data: { profiles: Record<string, unknown> }): void {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  try {
    // Validation reads exactly what will be published; a bad draft never lands.
    loadAgentProfiles({ file: temporary });
  } catch (error) {
    renameSync(temporary, `${temporary}.rejected`);
    throw error;
  }
  renameSync(temporary, file);
}

/** Adds one declaration. Identical re-adds are a no-op so scripts stay idempotent. */
export function addProfileDeclaration(file: string, draft: ProfileDraft): ProfileDeclarationResult {
  const data = readRaw(file);
  const entry: Record<string, unknown> = { agent: draft.agent };
  if (draft.label) entry.label = draft.label;
  if (draft.home) entry.home = draft.home;
  if (draft.launch) entry.launch = draft.launch;
  const current = data.profiles[draft.id];
  if (current !== undefined) {
    const same = JSON.stringify(current) === JSON.stringify(entry);
    if (!same) {
      throw new Error(`Profile "${draft.id}" 已存在且内容不同；先 remove 或直接编辑 ${file}`);
    }
    const resolved = loadAgentProfiles({ file }).byId.get(draft.id);
    return { file, id: draft.id, ...(resolved?.home ? { home: resolved.home } : {}), existing: true };
  }
  data.profiles[draft.id] = entry;
  writeValidated(file, data);
  const resolved = loadAgentProfiles({ file }).byId.get(draft.id);
  return { file, id: draft.id, ...(resolved?.home ? { home: resolved.home } : {}), existing: false };
}

/** Removes one declaration. Returns whether anything was removed. */
export function removeProfileDeclaration(file: string, id: string): { file: string; removed: boolean } {
  const data = readRaw(file);
  if (data.profiles[id] === undefined) return { file, removed: false };
  delete data.profiles[id];
  writeValidated(file, data);
  return { file, removed: true };
}

/** Default isolated home for one profile; `~` is expanded by the loader later. */
export function defaultProfileHome(id: string, homeRoot: string): string {
  return join(homeRoot, '.1agents', 'acp-profiles', id);
}
