/**
 * Which discovered ACP Agents get a session preset.
 *
 * Every discovered Agent is registered as a new-session preset by default. Users who
 * keep some Agents installed but rarely start them (for example `claude`) can hide a
 * preset without uninstalling the CLI or narrowing the `agents` whitelist: the Agent
 * stays available for existing sessions and for explicit `agents` configuration, it
 * simply stops appearing in the new-session picker.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface PresetEntry {
  id: string;
  label: string;
  /** Service-owned Agent type; profile aliases keep their underlying type. */
  type?: string;
}

const AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/i;
const MAX_HIDDEN = 200;

/** Validates the `hiddenAgents` row-config field. Throws instead of silently ignoring entries. */
export function normalizeHiddenAgents(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error('hiddenAgents 必须是 Agent id 数组');
  if (value.length > MAX_HIDDEN) throw new Error(`hiddenAgents 最多 ${MAX_HIDDEN} 项`);
  const hidden = new Set<string>();
  for (const item of value) {
    const id = typeof item === 'string' ? item.trim() : '';
    if (!AGENT_ID.test(id)) throw new Error(`hiddenAgents 含非法 Agent id：${String(item)}`);
    hidden.add(id);
  }
  return [...hidden].sort();
}

/** Splits discovered presets into the ones that keep a preset and the ones that do not. */
export function partitionPresets<T extends PresetEntry>(
  presets: readonly T[],
  hidden: readonly string[],
): { visible: T[]; hidden: T[] } {
  const hiddenSet = new Set(hidden);
  return {
    visible: presets.filter(preset => !hiddenSet.has(preset.id)),
    hidden: presets.filter(preset => hiddenSet.has(preset.id)),
  };
}

/** The panel's view of the catalog: every discovered Agent plus whether it is hidden. */
export function presetCatalog(
  presets: readonly PresetEntry[],
  hidden: readonly string[],
): Array<PresetEntry & { hidden: boolean }> {
  const hiddenSet = new Set(hidden);
  return presets
    .map(preset => ({ id: preset.id, label: preset.label, ...(preset.type !== undefined ? { type: preset.type } : {}), hidden: hiddenSet.has(preset.id) }))
    .sort((left, right) => left.label.localeCompare(right.label));
}


/** `<DSH_HOME>/plugins/1agents-acp/preset-visibility.json` — the CLI writes, the plugin polls. */
export function presetVisibilityFile(home: string): string {
  return join(home, 'plugins', '1agents-acp', 'preset-visibility.json');
}

/** Reads the CLI-owned visibility file. `undefined` means it has never been written. */
export function readPresetVisibility(file: string): string[] | undefined {
  if (!existsSync(file)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot parse preset visibility ${file}: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid preset visibility ${file}: expected an object with "hidden"`);
  }
  return normalizeHiddenAgents((parsed as { hidden?: unknown }).hidden);
}

/** Atomically replaces the visibility file so a half-written list is never observed. */
export function writePresetVisibility(file: string, hidden: readonly string[]): void {
  const normalized = normalizeHiddenAgents([...hidden]);
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ hidden: normalized }, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}

/** Order-insensitive comparison used by the plugin's poller. */
export function sameHidden(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const rightSet = new Set(right);
  return left.every(id => rightSet.has(id));
}
