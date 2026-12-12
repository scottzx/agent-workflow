import test from 'node:test';
import assert from 'node:assert/strict';
import { ROOM_MCP_TOOL_DEFS, roomDshParameters } from '../dist/room-tools.js';

test('room native parameters obey the DSH value-schema DSL', () => {
  for (const definition of ROOM_MCP_TOOL_DEFS) {
    const parameters = roomDshParameters(definition.name);
    const encoded = JSON.stringify(parameters);
    for (const unsupported of ['maxItems', 'minItems', 'minimum', 'maximum', 'minLength', 'maxLength']) {
      assert.equal(encoded.includes(`"${unsupported}"`), false, `${definition.name} must not emit ${unsupported}`);
    }
    assert.equal(encoded.includes('"required":['), false, `${definition.name} must not emit required arrays`);
    const walk = (node, path = '') => {
      if (!node || typeof node !== 'object') return;
      if ('required' in node) assert.equal(node.required, true, `${path} required must be true when present`);
      if (node.type === 'object') assert.equal(typeof node.additionalProperties, 'boolean', `${path} object must declare additionalProperties`);
      for (const [key, value] of Object.entries(node)) {
        if (key === 'required' || key === 'enum' || key === 'description' || key === 'additionalProperties') continue;
        if (Array.isArray(value)) for (const item of value) walk(item, `${path}.${key}`);
        else walk(value, `${path}.${key}`);
      }
    };
    walk(parameters, definition.name);
  }
  const create = roomDshParameters('room_create');
  assert.equal(create.members.items.additionalProperties, false);
  assert.deepEqual(create.members.items.properties.sessionId, { type: 'string', required: true });
  assert.deepEqual(create.members.items.properties.host, { type: 'string', required: true });
});
