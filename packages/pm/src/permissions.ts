/**
 * Action-level role permission enforcement matching §7.4 matrix.
 *
 * Capability packs / tools/list only control tool-name granularity (`issue` / `pr`).
 * Every write action is hard-gated here using server-injected `roleKind`, `roleId`,
 * and `scopeRoot` ownership.
 */
import { PmError, type IssueAction, type PmActor, type PrAction, type PrVerdict } from './schema.js';

export type ScopeRelation = 'self' | 'descendant' | 'outside';

export interface PermissionContext {
  actor: PmActor;
  targetScopeRoot: string;
  targetScopeRoleId: string | null;
  relation: ScopeRelation;
}

const ALICE_ISSUE_ACTIONS = new Set<IssueAction>(['list', 'get', 'comment', 'create']);
const ALICE_PR_ACTIONS = new Set<PrAction>(['list', 'get', 'comment', 'review']);

const BOB_ISSUE_ACTIONS = new Set<IssueAction>(['list', 'get']);
const BOB_PR_ACTIONS = new Set<PrAction>(['list', 'get']);

const SPECIALIST_ISSUE_ACTIONS = new Set<IssueAction>(['list', 'get', 'comment']);
const SPECIALIST_PR_ACTIONS = new Set<PrAction>(['list', 'get', 'open', 'update', 'comment']);

const WORKER_ISSUE_ACTIONS = new Set<IssueAction>(['list', 'get', 'comment']);
const WORKER_PR_ACTIONS = new Set<PrAction>(['list', 'get', 'open', 'update', 'comment']);

const CR_ISSUE_ACTIONS = new Set<IssueAction>(['list', 'get', 'comment']);
const CR_PR_ACTIONS = new Set<PrAction>(['list', 'get', 'comment', 'review']);

const PM_DESCENDANT_ISSUE_ACTIONS = new Set<IssueAction>(['list', 'get', 'comment']);
const PM_DESCENDANT_PR_ACTIONS = new Set<PrAction>(['list', 'get', 'comment', 'review']);

export function isReadOnlyIssueAction(action: IssueAction): boolean {
  return action === 'list' || action === 'get';
}

export function isReadOnlyPrAction(action: PrAction): boolean {
  return action === 'list' || action === 'get';
}

function assertPmRoleOwnership(actor: PmActor, targetScopeRoot: string, targetScopeRoleId: string | null): void {
  if (targetScopeRoleId !== null && actor.roleId !== targetScopeRoleId) {
    throw new PmError(
      'PM_SCOPE_FORBIDDEN',
      `PM role "${actor.roleId ?? '<missing>'}" does not own scope "${targetScopeRoot}" (bound to role "${targetScopeRoleId}").`,
      { targetScopeRoot, actorRoleId: actor.roleId ?? null, targetScopeRoleId },
    );
  }
}

export function assertIssuePermission(action: IssueAction, ctx: PermissionContext): void {
  const { actor, relation, targetScopeRoot, targetScopeRoleId } = ctx;

  switch (actor.roleKind) {
    case 'alice': {
      if (!ALICE_ISSUE_ACTIONS.has(action)) {
        throw new PmError(
          'PM_ROLE_FORBIDDEN',
          `Role "alice" is not permitted to perform issue(${action}).`,
          { roleKind: actor.roleKind, action, targetScopeRoot },
        );
      }
      return;
    }

    case 'bob': {
      if (!BOB_ISSUE_ACTIONS.has(action)) {
        throw new PmError(
          'PM_ROLE_FORBIDDEN',
          `Role "bob" is read-only and cannot perform issue(${action}).`,
          { roleKind: actor.roleKind, action, targetScopeRoot },
        );
      }
      return;
    }

    case 'pm': {
      if (relation === 'outside') {
        throw new PmError(
          'PM_SCOPE_FORBIDDEN',
          `PM cannot access issue(${action}) outside its scope subtree (${targetScopeRoot}).`,
          { roleKind: actor.roleKind, action, targetScopeRoot, relation },
        );
      }
      if (relation === 'descendant' && !PM_DESCENDANT_ISSUE_ACTIONS.has(action)) {
        throw new PmError(
          'PM_SCOPE_FORBIDDEN',
          `Parent PM cannot perform issue(${action}) on descendant scope "${targetScopeRoot}".`,
          { roleKind: actor.roleKind, action, targetScopeRoot, relation },
        );
      }
      if (relation === 'self' && !isReadOnlyIssueAction(action)) {
        assertPmRoleOwnership(actor, targetScopeRoot, targetScopeRoleId);
      }
      return;
    }

    case 'specialist': {
      if (!SPECIALIST_ISSUE_ACTIONS.has(action)) {
        throw new PmError(
          'PM_ROLE_FORBIDDEN',
          `Role "specialist" is not permitted to perform issue(${action}).`,
          { roleKind: actor.roleKind, action, targetScopeRoot },
        );
      }
      if (relation !== 'self') {
        throw new PmError(
          'PM_SCOPE_FORBIDDEN',
          `Role "specialist" is locked to its own scope and cannot access "${targetScopeRoot}".`,
          { roleKind: actor.roleKind, action, targetScopeRoot, relation },
        );
      }
      return;
    }

    case 'worker': {
      if (!WORKER_ISSUE_ACTIONS.has(action)) {
        throw new PmError(
          'PM_ROLE_FORBIDDEN',
          `Worker is not permitted to perform issue(${action}).`,
          { roleKind: actor.roleKind, action, targetScopeRoot },
        );
      }
      if (relation !== 'self') {
        throw new PmError(
          'PM_SCOPE_FORBIDDEN',
          `Worker is locked to its dispatched scope and cannot access "${targetScopeRoot}".`,
          { roleKind: actor.roleKind, action, targetScopeRoot, relation },
        );
      }
      return;
    }

    case 'cr': {
      if (!CR_ISSUE_ACTIONS.has(action)) {
        throw new PmError(
          'PM_ROLE_FORBIDDEN',
          `Read-only CR worker is not permitted to perform issue(${action}).`,
          { roleKind: actor.roleKind, action, targetScopeRoot },
        );
      }
      if (relation !== 'self') {
        throw new PmError(
          'PM_SCOPE_FORBIDDEN',
          `CR worker is restricted to its target scope and cannot access "${targetScopeRoot}".`,
          { roleKind: actor.roleKind, action, targetScopeRoot, relation },
        );
      }
      return;
    }

    case 'interactive': {
      if (relation === 'outside') {
        throw new PmError(
          'PM_SCOPE_FORBIDDEN',
          `Interactive session cannot access issue(${action}) outside its resolved scope subtree (${targetScopeRoot}).`,
          { roleKind: actor.roleKind, action, targetScopeRoot, relation },
        );
      }
      return;
    }
  }
}

export function assertPrPermission(
  action: PrAction,
  ctx: PermissionContext,
  options: { verdict?: PrVerdict } = {},
): void {
  const { actor, relation, targetScopeRoot, targetScopeRoleId } = ctx;

  switch (actor.roleKind) {
    case 'alice': {
      if (!ALICE_PR_ACTIONS.has(action)) {
        throw new PmError(
          'PM_ROLE_FORBIDDEN',
          `Role "alice" is not permitted to perform pr(${action}).`,
          { roleKind: actor.roleKind, action, targetScopeRoot },
        );
      }
      return;
    }

    case 'bob': {
      if (!BOB_PR_ACTIONS.has(action)) {
        throw new PmError(
          'PM_ROLE_FORBIDDEN',
          `Role "bob" is read-only and cannot perform pr(${action}).`,
          { roleKind: actor.roleKind, action, targetScopeRoot },
        );
      }
      return;
    }

    case 'pm': {
      if (relation === 'outside') {
        throw new PmError(
          'PM_SCOPE_FORBIDDEN',
          `PM cannot access pr(${action}) outside its scope subtree (${targetScopeRoot}).`,
          { roleKind: actor.roleKind, action, targetScopeRoot, relation },
        );
      }
      if (relation === 'descendant' && !PM_DESCENDANT_PR_ACTIONS.has(action)) {
        throw new PmError(
          'PM_SCOPE_FORBIDDEN',
          `Parent PM cannot perform pr(${action}) on descendant scope "${targetScopeRoot}".`,
          { roleKind: actor.roleKind, action, targetScopeRoot, relation },
        );
      }
      if (relation === 'self' && !isReadOnlyPrAction(action)) {
        assertPmRoleOwnership(actor, targetScopeRoot, targetScopeRoleId);
      }
      return;
    }

    case 'specialist': {
      if (!SPECIALIST_PR_ACTIONS.has(action)) {
        throw new PmError(
          'PM_ROLE_FORBIDDEN',
          `Role "specialist" is not permitted to perform pr(${action}${options.verdict ? `:${options.verdict}` : ''}).`,
          { roleKind: actor.roleKind, action, verdict: options.verdict, targetScopeRoot },
        );
      }
      if (relation !== 'self') {
        throw new PmError(
          'PM_SCOPE_FORBIDDEN',
          `Role "specialist" is locked to its own scope and cannot access "${targetScopeRoot}".`,
          { roleKind: actor.roleKind, action, targetScopeRoot, relation },
        );
      }
      return;
    }

    case 'worker': {
      if (!WORKER_PR_ACTIONS.has(action)) {
        throw new PmError(
          'PM_ROLE_FORBIDDEN',
          `Worker is not permitted to perform pr(${action}${options.verdict ? `:${options.verdict}` : ''}).`,
          { roleKind: actor.roleKind, action, verdict: options.verdict, targetScopeRoot },
        );
      }
      if (relation !== 'self') {
        throw new PmError(
          'PM_SCOPE_FORBIDDEN',
          `Worker is locked to its dispatched scope and cannot access "${targetScopeRoot}".`,
          { roleKind: actor.roleKind, action, targetScopeRoot, relation },
        );
      }
      return;
    }

    case 'cr': {
      if (!CR_PR_ACTIONS.has(action)) {
        throw new PmError(
          'PM_ROLE_FORBIDDEN',
          `Read-only CR worker is not permitted to perform pr(${action}).`,
          { roleKind: actor.roleKind, action, targetScopeRoot },
        );
      }
      if (relation !== 'self') {
        throw new PmError(
          'PM_SCOPE_FORBIDDEN',
          `CR worker is restricted to its target scope and cannot access "${targetScopeRoot}".`,
          { roleKind: actor.roleKind, action, targetScopeRoot, relation },
        );
      }
      return;
    }

    case 'interactive': {
      if (relation === 'outside') {
        throw new PmError(
          'PM_SCOPE_FORBIDDEN',
          `Interactive session cannot access pr(${action}) outside its resolved scope subtree (${targetScopeRoot}).`,
          { roleKind: actor.roleKind, action, targetScopeRoot, relation },
        );
      }
      return;
    }
  }
}
