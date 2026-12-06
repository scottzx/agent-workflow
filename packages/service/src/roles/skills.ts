/**
 * Role profile schema and instructions loader.
 *
 * Workspace asset distribution (skills, plugins, MCP servers, hooks, slash commands) is delegated
 * to Magpie Library (`WorkspaceProvisioner` + `.1agents/environments/<envId>.magpie.json`).
 * Role packages under `.1agents/roles/<roleId>/` stay focused on governance contracts
 * (`profile.json`, `ROLE.md`, `QA.md`, `checklist.json`, `rubric.json`, `checks/`).
 */
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';

const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
const requirement = z.object({ key: identifier, name: z.string().min(1) }).strict();

/**
 * Strict schema for `.1agents/roles/<roleId>/profile.json`.
 * `defaultWorkflowId` only recommends a first-class workflow (`.1agents/workflows/<workflowId>.json`).
 * `environment` optionally names a Magpie project manifest (`.1agents/environments/<id>.magpie.json`)
 * when a single-role session runs outside a v2 workflow.
 */
export const roleSkillProfileSchema = z.object({
  id: identifier,
  version: z.string().min(1),
  instructionsPath: z.string().min(1).optional(),
  defaultWorkflowId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/i, 'defaultWorkflowId must be a single safe path segment').optional(),
  environment: identifier.optional(),
  entryCommand: z.string().min(1).max(200).optional(),
  skills: z.array(requirement).max(100).optional().default([]),
  entrySkill: identifier.optional(),
}).strict().superRefine((value, ctx) => {
  if (new Set(value.skills.map(skill => skill.key)).size !== value.skills.length) {
    ctx.addIssue({ code: 'custom', message: 'Duplicate skill key' });
  }
  if (value.entrySkill && !value.skills.some(skill => skill.key === value.entrySkill)) {
    ctx.addIssue({ code: 'custom', message: 'Unknown entrySkill' });
  }
});

export type RoleSkillProfile = z.infer<typeof roleSkillProfileSchema>;

export interface RoleProfileLoad {
  roleId: string;
  roleVersion: string;
  roleDirectory: string;
  instructions: string;
  environment?: string;
  entryCommand?: string;
}

/** Read a role's `profile.json` and optional `ROLE.md` instructions without mutating any workspace. */
export async function loadRoleProfile(options: { profilePath: string }): Promise<RoleProfileLoad> {
  const profilePath = resolve(options.profilePath);
  const profile = roleSkillProfileSchema.parse(JSON.parse(await readFile(profilePath, 'utf8')));
  const roleDirectory = dirname(profilePath);
  const instructions = profile.instructionsPath
    ? await readFile(resolve(roleDirectory, profile.instructionsPath), 'utf8')
    : '';
  return {
    roleId: profile.id,
    roleVersion: profile.version,
    roleDirectory,
    instructions,
    ...(profile.environment ? { environment: profile.environment } : {}),
    ...(profile.entryCommand ? { entryCommand: profile.entryCommand } : {}),
  };
}
