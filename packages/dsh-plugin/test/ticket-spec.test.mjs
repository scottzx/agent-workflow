import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'dsh-zod';
import {
  TICKET_FORBIDDEN_ARGUMENT_KEYS,
  TICKET_TOOL_SPECS,
  ticketDshParameters,
  ticketMcpTools,
  ticketSubmitRpcFields,
  validateTicketArguments,
} from '../dist/ticket-spec.js';

/** Compile a DSH parameter map (`ticketDshParameters(spec)`) into a strict Zod object schema. */
function compileDshParametersToZod(params) {
  const shape = {};
  for (const [key, node] of Object.entries(params)) {
    let field;
    if (node.type === 'string') {
      field = Array.isArray(node.enum) ? z.enum(node.enum) : z.string().min(1);
    } else if (node.type === 'boolean') {
      field = z.boolean();
    } else {
      throw new Error(`Unsupported DSH parameter type for ${key}: ${node.type}`);
    }
    shape[key] = node.required === true ? field : field.optional();
  }
  return z.object(shape).strict();
}

test('submitSchema.parse accepts empty and optional ticket_submit arguments and rejects forbidden/invalid fields', () => {
  const submitSpec = TICKET_TOOL_SPECS.find(spec => spec.name === 'ticket_submit');
  assert.ok(submitSpec, 'ticket_submit spec must exist');

  const dshParams = ticketDshParameters(submitSpec);
  const submitSchema = compileDshParametersToZod(dshParams);

  // Empty payload and every subset of optional fields parse cleanly.
  assert.deepEqual(submitSchema.parse({}), {});
  assert.deepEqual(submitSchema.parse({ clientRequestId: 'req-1' }), { clientRequestId: 'req-1' });
  assert.deepEqual(submitSchema.parse({ summary: 'done summary' }), { summary: 'done summary' });
  assert.deepEqual(submitSchema.parse({ guidanceMessageId: 'msg-9' }), { guidanceMessageId: 'msg-9' });
  assert.deepEqual(submitSchema.parse({ forceResubmit: true }), { forceResubmit: true });
  assert.deepEqual(
    submitSchema.parse({ clientRequestId: 'req-2', guidanceMessageId: 'msg-10', forceResubmit: false }),
    { clientRequestId: 'req-2', guidanceMessageId: 'msg-10', forceResubmit: false },
  );

  // Type mismatches and empty strings are rejected by both submitSchema.parse and validateTicketArguments.
  for (const bad of [
    { clientRequestId: 123 },
    { clientRequestId: '' },
    { guidanceMessageId: false },
    { guidanceMessageId: '' },
    { forceResubmit: 'true' },
    { forceResubmit: 1 },
    { unknownField: 'nope' },
  ]) {
    assert.throws(() => submitSchema.parse(bad), `submitSchema.parse must reject ${JSON.stringify(bad)}`);
    assert.equal(validateTicketArguments('ticket_submit', bad).ok, false);
  }

  // Every forbidden key (including questions and seal) is rejected.
  for (const forbidden of TICKET_FORBIDDEN_ARGUMENT_KEYS) {
    const payload = { [forbidden]: 'x' };
    assert.throws(() => submitSchema.parse(payload), `submitSchema.parse must reject forbidden key ${forbidden}`);
    assert.equal(validateTicketArguments('ticket_submit', payload).ok, false);
  }

  // Forwarded RPC fields match the parsed optional fields.
  const parsed = submitSchema.parse({ clientRequestId: 'idem-1', guidanceMessageId: 'hint-2', forceResubmit: true });
  assert.deepEqual(ticketSubmitRpcFields(parsed), {
    clientRequestId: 'idem-1',
    guidanceMessageId: 'hint-2',
    forceResubmit: true,
  });
});

test('ticket_* three-channel schema parity (spec, DSH native DSL, HTTP/stdio MCP inputSchema)', () => {
  const mcpTools = ticketMcpTools();
  assert.deepEqual(
    TICKET_TOOL_SPECS.map(s => s.name),
    ['ticket_show', 'ticket_mark', 'ticket_self_check', 'ticket_submit'],
  );
  assert.deepEqual(
    mcpTools.map(t => t.name),
    TICKET_TOOL_SPECS.map(s => s.name),
  );

  for (const spec of TICKET_TOOL_SPECS) {
    const dsh = ticketDshParameters(spec);
    const mcp = mcpTools.find(t => t.name === spec.name);
    assert.ok(mcp, `MCP tool ${spec.name} must exist`);

    const specKeys = Object.keys(spec.parameters).sort();
    const dshKeys = Object.keys(dsh).sort();
    const mcpKeys = Object.keys(mcp.inputSchema.properties).sort();
    assert.deepEqual(dshKeys, specKeys, `${spec.name}: DSH keys must match spec`);
    assert.deepEqual(mcpKeys, specKeys, `${spec.name}: MCP keys must match spec`);

    assert.equal(mcp.inputSchema.type, 'object');
    assert.equal(mcp.inputSchema.additionalProperties, false);
    assert.deepEqual([...mcp.inputSchema.required].sort(), [...spec.required].sort());

    for (const key of specKeys) {
      assert.equal(dsh[key].type, spec.parameters[key].type);
      assert.equal(mcp.inputSchema.properties[key].type, spec.parameters[key].type);
      const isRequired = spec.required.includes(key);
      assert.equal(dsh[key].required === true, isRequired, `${spec.name}.${key} required flag mismatch`);
      if (spec.parameters[key].enum) {
        assert.deepEqual(dsh[key].enum, [...spec.parameters[key].enum]);
        assert.deepEqual(mcp.inputSchema.properties[key].enum, [...spec.parameters[key].enum]);
      }
    }

    for (const forbidden of TICKET_FORBIDDEN_ARGUMENT_KEYS) {
      assert.equal(forbidden in dsh, false, `${spec.name} DSH schema must not expose ${forbidden}`);
      assert.equal(forbidden in mcp.inputSchema.properties, false, `${spec.name} MCP schema must not expose ${forbidden}`);
    }
  }

  // Explicitly lock ticket_submit optional fields across all three channels.
  const submitSpec = TICKET_TOOL_SPECS.find(s => s.name === 'ticket_submit');
  const submitDsh = ticketDshParameters(submitSpec);
  const submitMcp = mcpTools.find(t => t.name === 'ticket_submit');
  assert.deepEqual(Object.keys(submitDsh).sort(), ['clientRequestId', 'forceResubmit', 'guidanceMessageId', 'summary']);
  assert.deepEqual(Object.keys(submitMcp.inputSchema.properties).sort(), ['clientRequestId', 'forceResubmit', 'guidanceMessageId', 'summary']);
  assert.deepEqual(submitMcp.inputSchema.required, []);
  for (const key of ['clientRequestId', 'forceResubmit', 'guidanceMessageId', 'summary']) {
    assert.notEqual(submitDsh[key].required, true);
  }
});
