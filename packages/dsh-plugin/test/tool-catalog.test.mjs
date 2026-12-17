import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TOOL_CATALOG_SERVICE_NAME,
  buildDefaultToolCatalog,
  createToolCatalogService,
} from '../dist/tool-catalog.js';
import { COORDINATOR_TOOL_NAMES } from '../dist/coordinator-spec.js';
import { ROOM_TOOL_NAMES } from '../dist/room-tools.js';

test('buildDefaultToolCatalog matches locked v1 contract and derives layerA/layerB from defaultLayer groups', () => {
  assert.equal(TOOL_CATALOG_SERVICE_NAME, 'oneagentsToolCatalog');
  const catalog = buildDefaultToolCatalog({ hasGateway: true });
  assert.equal(catalog.version, 1);
  assert.deepEqual(catalog.layerA, [
    'session_bind',
    'conversation_send',
    'conversation_reply',
    'conversation_inbox',
    ...ROOM_TOOL_NAMES,
  ]);
  assert.deepEqual(catalog.layerB, [...COORDINATOR_TOOL_NAMES]);
  assert.deepEqual(Object.keys(catalog.groups ?? {}), ['conversation', 'room', 'coordinator-core']);
  assert.equal(catalog.groups?.conversation?.defaultLayer, 'layerA');
  assert.equal(catalog.groups?.room?.defaultLayer, 'layerA');
  assert.equal(catalog.groups?.['coordinator-core']?.defaultLayer, 'layerB');
});

test('buildDefaultToolCatalog keeps opt-in groups out of default layerA/layerB and reports empty when no gateway', () => {
  const withOptIn = buildDefaultToolCatalog({
    hasGateway: true,
    extraGroups: {
      'project-management': {
        description: '项目管理扩展包',
        defaultLayer: 'opt-in',
        skill: 'project-management',
        tools: ['project_plan', 'project_milestone'],
      },
    },
  });
  assert.equal(withOptIn.layerA.includes('project_plan'), false);
  assert.equal(withOptIn.layerB.includes('project_plan'), false);
  assert.deepEqual(withOptIn.groups?.['project-management']?.tools, ['project_plan', 'project_milestone']);
  assert.equal(withOptIn.groups?.['project-management']?.skill, 'project-management');

  const empty = buildDefaultToolCatalog({ hasGateway: false });
  assert.deepEqual(empty.layerA, []);
  assert.deepEqual(empty.layerB, []);
  assert.deepEqual(empty.groups, {});
});

test('createToolCatalogService returns frozen snapshots, deduplicates updates, isolates throwing listeners, and supports idempotent dispose', () => {
  const registry = createToolCatalogService(buildDefaultToolCatalog({ hasGateway: true }));
  const svc = registry.service();

  const snap = svc.get();
  assert.equal(Object.isFrozen(snap), true);
  assert.equal(Object.isFrozen(snap.layerB), true);
  assert.equal(Object.isFrozen(snap.groups), true);

  const seen = [];
  const stopBad = svc.onChange(() => { throw new Error('bad subscriber'); });
  const stopGood = svc.onChange(next => { seen.push(next); });

  // No-op update does not fire listeners.
  assert.equal(registry.update(buildDefaultToolCatalog({ hasGateway: true })), false);
  assert.equal(seen.length, 0);

  // Real update notifies good listener even if another listener throws.
  const next = buildDefaultToolCatalog({
    hasGateway: true,
    extraGroups: {
      pm: { defaultLayer: 'opt-in', tools: ['pm_board'], skill: 'pm-sop' },
    },
  });
  assert.equal(registry.update(next), true);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].groups.pm.tools, ['pm_board']);
  assert.deepEqual(svc.get().groups.pm.tools, ['pm_board']);

  // Idempotent disposer stops further notifications.
  stopBad();
  stopGood();
  stopGood();
  assert.equal(registry.update(buildDefaultToolCatalog({ hasGateway: false })), true);
  assert.equal(seen.length, 1);

  registry.dispose();
  assert.equal(registry.update(buildDefaultToolCatalog({ hasGateway: true })), false);
});
