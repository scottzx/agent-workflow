import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PM_TOOL_NAMES,
  TOOL_CATALOG_SERVICE_NAME,
  buildDefaultToolCatalog,
  createToolCatalogService,
  resolveCoordinatorToolsForSession,
  resolvePmToolsForSession,
  resolveSessionCapabilityRole,
  resolveToolsForCapabilityRole,
} from '../dist/tool-catalog.js';
import { COORDINATOR_TOOL_NAMES } from '../dist/coordinator-spec.js';
import { ROOM_TOOL_NAMES } from '../dist/room-tools.js';

test('buildDefaultToolCatalog matches locked Phase A CapabilityPack[] contract and covers all coordinator tools', () => {
  assert.equal(TOOL_CATALOG_SERVICE_NAME, 'oneagentsToolCatalog');
  const catalog = buildDefaultToolCatalog({ hasGateway: true });
  assert.equal(catalog.version, 1);
  assert.deepEqual(catalog.packs.map(p => p.id), ['communication', 'planning', 'delegation', 'observability', 'pm']);

  const byId = Object.fromEntries(catalog.packs.map(p => [p.id, p]));
  assert.deepEqual(byId.communication.tools, [
    'session_bind',
    'conversation_send',
    'conversation_reply',
    'conversation_inbox',
    ...ROOM_TOOL_NAMES,
  ]);
  assert.deepEqual(byId.communication.defaultFor, ['all', 'pm', 'specialist', 'companion', 'org-builder', 'worker', 'short-lived']);

  assert.deepEqual(byId.planning.tools, ['todo']);
  assert.deepEqual(byId.planning.defaultFor, ['pm', 'worker', 'short-lived']);

  assert.deepEqual(byId.delegation.tools, ['task', 'approval', 'discover']);
  assert.deepEqual(byId.delegation.requires, ['planning']);
  assert.deepEqual(byId.delegation.skillIds, ['acp-service']);
  assert.deepEqual(byId.delegation.defaultFor, ['pm', 'short-lived']);
  assert.equal(byId.delegation.defaultFor.includes('worker'), false);

  assert.deepEqual(byId.observability.tools, ['observe', 'discover']);
  assert.deepEqual(byId.observability.defaultFor, ['pm', 'companion']);

  assert.deepEqual(byId.pm.tools, [...PM_TOOL_NAMES]);
  assert.deepEqual(byId.pm.tools, ['issue', 'pr']);
  assert.deepEqual(byId.pm.defaultFor, ['pm', 'specialist', 'org-builder', 'worker', 'short-lived']);
  assert.equal(byId.pm.defaultFor.includes('all'), false);

  // Every single coordinator tool must be covered by planning + delegation + observability.
  const covered = new Set([
    ...byId.planning.tools,
    ...byId.delegation.tools,
    ...byId.observability.tools,
  ]);
  assert.deepEqual([...covered].sort(), [...COORDINATOR_TOOL_NAMES].sort());
});

test('buildDefaultToolCatalog supports opt-in extraPacks (omitted defaultFor) and reports empty packs when no gateway', () => {
  const withOptIn = buildDefaultToolCatalog({
    hasGateway: true,
    extraPacks: [
      {
        id: 'project-management',
        title: '项目管理',
        description: '项目管理扩展能力包',
        tools: ['project_plan', 'project_milestone'],
        requires: ['planning'],
        skillIds: ['project-management'],
      },
    ],
  });
  const pmPack = withOptIn.packs.find(p => p.id === 'project-management');
  assert.ok(pmPack);
  assert.equal(pmPack.defaultFor, undefined);
  assert.deepEqual(pmPack.requires, ['planning']);
  assert.deepEqual(pmPack.skillIds, ['project-management']);

  const empty = buildDefaultToolCatalog({ hasGateway: false });
  assert.deepEqual(empty.packs, []);
});

test('createToolCatalogService returns frozen snapshots, deduplicates updates, isolates throwing listeners, and supports idempotent dispose', () => {
  const registry = createToolCatalogService(buildDefaultToolCatalog({ hasGateway: true }));
  const svc = registry.service();

  const snap = svc.get();
  assert.equal(Object.isFrozen(snap), true);
  assert.equal(Object.isFrozen(snap.packs), true);
  assert.equal(Object.isFrozen(snap.packs[0]), true);
  assert.equal(Object.isFrozen(snap.packs[0].tools), true);

  const seen = [];
  const stopBad = svc.onChange(() => { throw new Error('bad subscriber'); });
  const stopGood = svc.onChange(next => { seen.push(next); });

  // No-op update does not fire listeners.
  assert.equal(registry.update(buildDefaultToolCatalog({ hasGateway: true })), false);
  assert.equal(seen.length, 0);

  // Real update notifies good listener even if another listener throws.
  const next = buildDefaultToolCatalog({
    hasGateway: true,
    extraPacks: [
      { id: 'pm-extra', title: 'PM Extra', tools: ['pm_board'], skillIds: ['pm-sop'] },
    ],
  });
  assert.equal(registry.update(next), true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].packs.some(p => p.id === 'pm-extra'), true);
  assert.equal(svc.get().packs.some(p => p.id === 'pm-extra'), true);

  // Idempotent disposer stops further notifications.
  stopBad();
  stopGood();
  stopGood();
  assert.equal(registry.update(buildDefaultToolCatalog({ hasGateway: false })), true);
  assert.equal(seen.length, 1);

  registry.dispose();
  assert.equal(registry.update(buildDefaultToolCatalog({ hasGateway: true })), false);
});

test('CapabilityPack role resolution bridges planning + delegation to external ACP sessions while blocking workers and non-PM specialists', () => {
  const catalog = buildDefaultToolCatalog({ hasGateway: true });

  // Transitive `requires` expansion: explicitly requesting delegation pulls in planning (`todo`).
  const delegationWithDeps = resolveToolsForCapabilityRole(catalog, 'specialist', ['delegation']);
  assert.deepEqual([...delegationWithDeps].sort(), ['approval', 'discover', 'task', 'todo']);

  assert.equal(resolveSessionCapabilityRole({ isA2AWorker: true, pm: true }), 'worker');
  assert.equal(resolveSessionCapabilityRole({ isA2AWorker: false, pm: true }), 'pm');
  assert.equal(resolveSessionCapabilityRole({ isA2AWorker: false, pm: false }), 'specialist');
  assert.equal(resolveSessionCapabilityRole({ isA2AWorker: false, pm: null }), 'short-lived');
  assert.equal(resolveSessionCapabilityRole({ isA2AWorker: false }), 'short-lived');

  // Active L3 A2A Worker never receives coordinator tools even if pm was true.
  assert.deepEqual([...resolveCoordinatorToolsForSession(catalog, { isA2AWorker: true, pm: true })], []);
  assert.deepEqual([...resolveCoordinatorToolsForSession(catalog, { isA2AWorker: true, pm: null })], []);

  // Explicitly stamped non-PM specialist receives 0 coordinator tools.
  assert.deepEqual([...resolveCoordinatorToolsForSession(catalog, { isA2AWorker: false, pm: false })], []);

  // Undeclared external ACP session (`short-lived`) automatically receives planning + delegation (NOT observe).
  assert.deepEqual(
    [...resolveCoordinatorToolsForSession(catalog, { isA2AWorker: false, pm: null })].sort(),
    ['approval', 'discover', 'task', 'todo'],
  );

  // Declared PM receives planning + delegation + observability (all 5).
  assert.deepEqual(
    [...resolveCoordinatorToolsForSession(catalog, { isA2AWorker: false, pm: true })].sort(),
    ['approval', 'discover', 'observe', 'task', 'todo'],
  );
});

test('roleKind mapping and resolvePmToolsForSession grant pm tools to every role including Workers without opening delegation', () => {
  const catalog = buildDefaultToolCatalog({ hasGateway: true });

  // roleKind explicit mapping and Worker precedence.
  assert.equal(resolveSessionCapabilityRole({ isA2AWorker: true, roleKind: 'alice', pm: true }), 'worker');
  assert.equal(resolveSessionCapabilityRole({ isA2AWorker: true, roleKind: 'pm', pm: true }), 'worker');
  assert.equal(resolveSessionCapabilityRole({ isA2AWorker: true, roleKind: 'bob', pm: false }), 'worker');
  assert.equal(resolveSessionCapabilityRole({ isA2AWorker: true, roleKind: 'specialist', pm: false }), 'worker');
  assert.equal(resolveSessionCapabilityRole({ isA2AWorker: false, roleKind: 'alice', pm: true }), 'pm');
  assert.equal(resolveSessionCapabilityRole({ isA2AWorker: false, roleKind: 'pm', pm: false }), 'pm');
  assert.equal(resolveSessionCapabilityRole({ isA2AWorker: false, roleKind: 'bob', pm: true }), 'org-builder');
  assert.equal(resolveSessionCapabilityRole({ isA2AWorker: false, roleKind: 'bob', pm: false }), 'org-builder');
  assert.equal(resolveSessionCapabilityRole({ isA2AWorker: false, roleKind: 'specialist', pm: true }), 'specialist');
  assert.equal(resolveSessionCapabilityRole({ isA2AWorker: false, roleKind: 'specialist', pm: false }), 'specialist');

  // Backward compatibility when roleKind is omitted.
  assert.equal(resolveSessionCapabilityRole({ isA2AWorker: false, pm: true }), 'pm');
  assert.equal(resolveSessionCapabilityRole({ isA2AWorker: false, pm: false }), 'specialist');
  assert.equal(resolveSessionCapabilityRole({ isA2AWorker: false, pm: null }), 'short-lived');
  assert.equal(resolveSessionCapabilityRole({ isA2AWorker: false }), 'short-lived');

  // Every role combination gets ['issue', 'pr'] via resolvePmToolsForSession,
  // while Worker coordinator tools stay strictly empty (no delegation leak!).
  const matrix = [
    { options: { isA2AWorker: true, pm: true }, expectedCoord: [] },
    { options: { isA2AWorker: true, pm: false, roleKind: 'specialist' }, expectedCoord: [] },
    { options: { isA2AWorker: true, pm: null }, expectedCoord: [] },
    { options: { isA2AWorker: true, roleKind: 'alice', pm: true }, expectedCoord: [] },
    { options: { isA2AWorker: false, roleKind: 'alice', pm: true }, expectedCoord: ['approval', 'discover', 'observe', 'task', 'todo'] },
    { options: { isA2AWorker: false, roleKind: 'pm', pm: true }, expectedCoord: ['approval', 'discover', 'observe', 'task', 'todo'] },
    { options: { isA2AWorker: false, roleKind: 'bob', pm: false }, expectedCoord: [] },
    { options: { isA2AWorker: false, roleKind: 'specialist', pm: false }, expectedCoord: [] },
    { options: { isA2AWorker: false, pm: null }, expectedCoord: ['approval', 'discover', 'task', 'todo'] },
    { options: { isA2AWorker: false }, expectedCoord: ['approval', 'discover', 'task', 'todo'] },
  ];
  for (const { options, expectedCoord } of matrix) {
    assert.deepEqual(
      [...resolvePmToolsForSession(catalog, options)].sort(),
      ['issue', 'pr'],
      `resolvePmToolsForSession must return ['issue', 'pr'] for ${JSON.stringify(options)}`,
    );
    assert.deepEqual(
      [...resolveCoordinatorToolsForSession(catalog, options)].sort(),
      expectedCoord,
      `resolveCoordinatorToolsForSession mismatch for ${JSON.stringify(options)}`,
    );
  }

  // No gateway -> empty catalog -> empty PM tools.
  const empty = buildDefaultToolCatalog({ hasGateway: false });
  assert.deepEqual([...resolvePmToolsForSession(empty, { isA2AWorker: true })], []);
  assert.deepEqual([...resolvePmToolsForSession(empty, { isA2AWorker: false, roleKind: 'pm' })], []);
});
