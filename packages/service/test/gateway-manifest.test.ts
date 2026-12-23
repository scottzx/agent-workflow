/**
 * Step ②b: `@1agents/dreammate-network@^0.10.0` manifest alignment, the read-only `GET /manifest`
 * endpoint, and the real top-level `returns` schema of every core cross-repository RPC.
 *
 * Every case drives the real modules: the installed L0 package, the real `serveA2AGateway` HTTP
 * server, a real A2A execution host and a real HTTP session host. The reconciliation case is the
 * important one — it calls the RPCs and validates the values they actually return, so a schema that
 * drifts from the implementation fails here instead of on a consumer.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createA2AServer } from '../src/a2a/server.js';
import { sessionHostSchema } from '../src/a2a/session-hosts.js';
import {
  buildGatewayServiceManifest, methodContractViolations, REMOTE_AGENT_METHODS, serveA2AGateway,
  type A2AGatewayConfig,
} from '../src/a2a/gateway.js';
import { CORE_RETURNS_METHODS, TICKET_RETURNS } from '../src/a2a/method-returns.js';
import { DISCOVERY_METHODS } from '../src/execution/project-discovery.js';
import { EXEMPLAR_METHODS } from '../src/execution/exemplar.js';
import { TARGET_METHODS } from '../src/execution/targets.js';
import type { A2ABackend, A2APrepareInput, A2APreflightInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { testCapacity } from './capacity-fixture.js';

const require = createRequire(import.meta.url);

type Schema = Record<string, unknown>;

// ---------------------------------------------------------------------------------------------
// A Draft 2020-12 subset validator: the same shape of checker dsh-superagent runs over `returns`.
// It intentionally understands only what the contract is allowed to use, so an accidental `$ref`
// or an unsupported keyword shows up as an unvalidated schema rather than silently passing.
// ---------------------------------------------------------------------------------------------
const jsonType = (value: unknown): string =>
  value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;

function validateAgainst(schema: Schema, value: unknown, path = '$'): string[] {
  const errors: string[] = [];
  const declared = schema.type;
  if (declared !== undefined) {
    const allowed = (Array.isArray(declared) ? declared : [declared]).map(String);
    const actual = jsonType(value);
    const accepted = allowed.some(candidate => candidate === actual
      || (candidate === 'integer' && actual === 'number' && Number.isInteger(value)));
    if (!accepted) return [`${path}: expected ${allowed.join(' | ')}, got ${actual}`];
  }
  if (Array.isArray(schema.enum)
    && !schema.enum.some(candidate => JSON.stringify(candidate) === JSON.stringify(value))) {
    errors.push(`${path}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  }
  if (typeof value === 'number' && typeof schema.minimum === 'number' && value < schema.minimum) {
    errors.push(`${path}: ${value} is less than minimum ${schema.minimum}`);
  }
  if (Array.isArray(schema.anyOf)) {
    const branches = schema.anyOf as Schema[];
    const matched = branches.some(branch => validateAgainst(branch, value, path).length === 0);
    if (!matched) errors.push(`${path}: does not match anyOf`);
  }
  if (Array.isArray(value) && schema.items && typeof schema.items === 'object') {
    value.forEach((item, index) => errors.push(...validateAgainst(schema.items as Schema, item, `${path}[${index}]`)));
  }
  if (jsonType(value) === 'object') {
    const record = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, Schema>;
    for (const name of (schema.required ?? []) as string[]) {
      if (!Object.hasOwn(record, name) || record[name] === undefined) errors.push(`${path}.${name}: required`);
    }
    for (const [name, child] of Object.entries(properties)) {
      if (Object.hasOwn(record, name) && record[name] !== undefined) {
        errors.push(...validateAgainst(child, record[name], `${path}.${name}`));
      }
    }
    const extra = schema.additionalProperties;
    if (extra === false) {
      for (const name of Object.keys(record)) if (!Object.hasOwn(properties, name)) errors.push(`${path}.${name}: not allowed`);
    } else if (extra && typeof extra === 'object') {
      for (const name of Object.keys(record)) {
        if (!Object.hasOwn(properties, name)) errors.push(...validateAgainst(extra as Schema, record[name], `${path}.${name}`));
      }
    }
  }
  return errors;
}

/** Any `$ref` / `$defs` / `definitions` key, as a dotted path, so a reference cannot hide in a nested schema. */
function schemaReferences(value: unknown, at = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => schemaReferences(item, `${at}[${index}]`));
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => {
    const path = at ? `${at}.${key}` : key;
    if (key === '$ref' || key === '$defs' || key === 'definitions') return [path];
    return schemaReferences(child, path);
  });
}

// ---------------------------------------------------------------------------------------------
// Fixtures: a real A2A execution host, a real DSH session host, and the real gateway server.
// ---------------------------------------------------------------------------------------------
class Backend implements A2ABackend {
  readonly preflights: A2APreflightInput[] = [];
  failNextPreflight?: string;
  async preflight(input: A2APreflightInput) {
    this.preflights.push(structuredClone(input));
    if (this.failNextPreflight) {
      const reason = this.failNextPreflight;
      this.failNextPreflight = undefined;
      return { ok: false, cwd: input.cwd, checkedAt: new Date().toISOString(), checks: [{ id: 'fixture-host', ok: false, detail: reason }] };
    }
    return { ok: true, cwd: input.cwd, checkedAt: new Date().toISOString(), checks: [{ id: 'fixture-host', ok: true }] };
  }
  readonly runs: Array<{ target: A2ATarget; prompt: string; signal: AbortSignal; finish: (result: A2ARunResult) => void }> = [];
  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    return { sessionId: input.sessionId ?? 'fixture-session', cwd: input.cwd!, agentPreset: input.agentPreset };
  }
  async run(target: A2ATarget, prompt: string, options: { signal: AbortSignal }): Promise<A2ARunResult> {
    return new Promise((resolve, reject) => {
      const abort = () => reject(options.signal.reason);
      options.signal.addEventListener('abort', abort, { once: true });
      this.runs.push({ target, prompt, signal: options.signal,
        finish: result => { options.signal.removeEventListener('abort', abort); resolve(result); } });
      if (options.signal.aborted) abort();
    });
  }
}

/** A local DSH stand-in that accepts the structured notice route the session ledger delivers on. */
async function recordingSessionHost(t: TestContext): Promise<string> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as { rpcId?: string; params?: { text?: string } };
      if (raw.includes('FORCE_REJECT')) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: false } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { accepted: true } } }));
    })().catch(() => { if (!res.headersSent) { res.writeHead(400); res.end(); } });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function until<T>(operation: () => Promise<T>, predicate: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = await operation();
    if (predicate(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

/**
 * A manifest-only gateway: no remotes, no session hosts, registration off. `port: 0` is the point —
 * the manifest must report the port the socket really bound, not the configured zero.
 */
async function manifestGateway(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'gateway-manifest-'));
  const served = await serveA2AGateway({ stateDirectory: join(root, 'state'), port: 0, remotes: {}, pollIntervalMs: 60_000 },
    { report: false });
  t.after(async () => { await served.close(); await rm(root, { recursive: true, force: true }); });
  return { root, served };
}

/** A gateway wired to a real execution host and a real session host, for the returns reconciliation. */
async function liveGateway(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'gateway-returns-'));
  const backend = new Backend();
  let host: Awaited<ReturnType<typeof createA2AServer>>;
  const bridge = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') host.cardHandler(req, res);
    else void host.handler(req, res);
  });
  const url = await listen(bridge);
  host = await createA2AServer({ backend, capacity: testCapacity(root), publicUrl: url,
    stateDirectory: join(root, 'host'), token: 'host-token' });
  const sessionUrl = await recordingSessionHost(t);
  const config: A2AGatewayConfig = {
    stateDirectory: join(root, 'client'),
    port: 0,
    remotes: { local: { url, token: 'host-token' } },
    sessionHosts: { dsh: sessionHostSchema.parse({ kind: 'dsh', url: sessionUrl }) },
    // `execution_process_requests` reads the workbench projection of the task, so the page must exist.
    workbench: { reviewerId: 'review-owner' },
    projectDiscovery: { readerExecutable: process.execPath, allowedRoots: [root], explicitRoots: [root], timeoutMs: 2000, maxProjects: 10 },
    pollIntervalMs: 60_000,
  };
  const served = await serveA2AGateway(config, { report: false });
  t.after(async () => {
    await served.close();
    await host.close();
    bridge.closeAllConnections();
    await new Promise<void>(resolve => bridge.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  return { root, backend, served };
}

/** One `POST /invoke` over the real socket; a non-200 answer fails with the gateway's own message. */
async function rpc(port: number, method: string, params: unknown): Promise<Record<string, any>> {
  const response = await fetch(`http://127.0.0.1:${port}/invoke`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method, params }),
  });
  const body = await response.json().catch(() => undefined) as { error?: string } | undefined;
  assert.equal(response.status, 200, `${method} failed: ${body?.error ?? 'no body'}`);
  return body as unknown as Record<string, any>;
}

// ---------------------------------------------------------------------------------------------
// 1. The endpoint and the definition it publishes.
// ---------------------------------------------------------------------------------------------
test('GET /manifest serves the same definition the node is registered with, on the real bound port', async t => {
  const { served } = await manifestGateway(t);
  const base = `http://127.0.0.1:${served.port}`;

  const response = await fetch(`${base}/manifest`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /application\/json/);
  const body = await response.json() as Record<string, any>;

  // The same definition, exported, and the same port the socket really bound.
  assert.deepEqual(body, buildGatewayServiceManifest(served.port));
  assert.equal(body.port, served.port);
  assert.equal(body.port > 0, true, 'port: 0 must be replaced by the real ephemeral port');
  assert.equal(body.id, 'a2a-gateway');
  assert.equal(body.name, 'DSH 远端智能体');
  assert.equal(body.kind, 'agent_runtime');
  assert.equal(body.execution, 'http');
  assert.equal(body.reachability, 'localhost');
  assert.equal(body.health, '/health');
  assert.deepEqual(body.access, [{ protocol: 'http', base_url: `http://127.0.0.1:${served.port}`, endpoint: '/invoke' }]);
  assert.deepEqual(body.capabilities, Object.keys(REMOTE_AGENT_METHODS));
  assert.deepEqual(Object.keys(body.methods), Object.keys(REMOTE_AGENT_METHODS));
  assert.deepEqual(body.metadata.local_only_methods,
    [...Object.keys(TARGET_METHODS), ...Object.keys(DISCOVERY_METHODS), ...Object.keys(EXEMPLAR_METHODS)]);

  // Read-only: a write verb is refused instead of silently treated as a read.
  const post = await fetch(`${base}/manifest`, { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal((await post.json() as { error: string }).error, 'Method not allowed');
  for (const method of ['PUT', 'DELETE', 'PATCH']) {
    const other = await fetch(`${base}/manifest`, { method });
    assert.equal(other.status, 405, `${method} /manifest must be 405`);
    await other.body?.cancel();
  }

  // Health stays the liveness surface; the manifest is not a second health check.
  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json() as { service: string }).service, 'a2a-gateway');
});

test('the published manifest never carries a credential, a token, a cookie or a private path', async t => {
  const { root, served } = await manifestGateway(t);
  const response = await fetch(`http://127.0.0.1:${served.port}/manifest`);
  const text = await response.text();
  const body = JSON.parse(text) as {
    methods: Record<string, { parameters?: Schema; returns?: Schema }>;
    metadata: Record<string, unknown>;
  };

  // No key anywhere in the schemas may be a credential field.
  const keys = new Set<string>();
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(walk); return; }
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) { keys.add(key); walk(child); }
  };
  walk(body.methods);
  const suspicious = [...keys].filter(key => /^(authorization|cookie|set-cookie|token|access_token|refresh_token|api_key|apikey|password|secret|credential)$/i.test(key));
  assert.deepEqual(suspicious, []);

  // The gateway's own state directory must not leak through the manifest either.
  assert.equal(text.includes(root), false, 'the manifest must not name the state directory');
  assert.equal(text.includes('host-token'), false);
  assert.equal(/authorization|bearer|set-cookie/i.test(text), false, 'no auth material in the payload');
});

// ---------------------------------------------------------------------------------------------
// 2. Structural compliance with the published L0 0.10.0 `service.schema.json`.
// ---------------------------------------------------------------------------------------------
test('the manifest satisfies the installed L0 0.10.0 service.schema.json and stays well under 256 KiB', async () => {
  const manifest = buildGatewayServiceManifest(36814);
  const schema = JSON.parse(await readFile(
    require.resolve('@1agents/dreammate-network/schemas/service.schema.json'), 'utf8')) as {
      $schema: string;
      required: string[];
      properties: {
        id: { type: string; minLength?: number };
        name: { type: string | string[] };
        kind: { enum: string[] };
        execution: { enum: string[] };
        reachability: { enum: string[] };
        port: { type: string | string[]; minimum?: number; maximum?: number };
        health: { type: string | string[] };
        capabilities: { type: string; items: { type: string } };
        access: { type: string; items: { $ref: string } };
        metadata: { type: string };
        methods: { type: string; additionalProperties: {
          required: string[];
          properties: { description: { type: string }; parameters: { required: string[]; properties: { type: { const: string } } } };
        } };
      };
      $defs: { access: { required: string[]; properties: { protocol: { enum: string[] } } } };
    };

  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');

  // Every rule below is read out of the installed document, never copied from it.
  for (const name of schema.required) assert.ok(Object.hasOwn(manifest, name), `missing required ${name}`);
  assert.equal(typeof manifest.id, 'string');
  assert.ok(manifest.id.length >= (schema.properties.id.minLength ?? 1));
  assert.equal(typeof manifest.name, 'string');
  assert.ok(schema.properties.kind.enum.includes(manifest.kind!));
  assert.ok(schema.properties.execution.enum.includes(manifest.execution!));
  assert.ok(schema.properties.reachability.enum.includes(manifest.reachability!));
  assert.equal(Number.isInteger(manifest.port), true);
  assert.ok(manifest.port! >= (schema.properties.port.minimum ?? 1));
  assert.ok(manifest.port! <= (schema.properties.port.maximum ?? 65535));
  assert.equal(typeof manifest.health, 'string');
  assert.ok(Array.isArray(manifest.capabilities));

  // `access` is a `$ref` in the published document; resolve the one definition it points at.
  assert.deepEqual(schema.properties.access.items.$ref, '#/$defs/access');
  const accessSchema = schema.$defs.access;
  for (const entry of manifest.access!) {
    for (const name of accessSchema.required) assert.ok(Object.hasOwn(entry, name), `access missing ${name}`);
    assert.ok(accessSchema.properties.protocol.enum.includes(entry.protocol));
    assert.equal(typeof entry.base_url, 'string');
    assert.equal(typeof entry.endpoint, 'string');
  }

  // 0.10.0: every method descriptor declares a description and an object `parameters` schema.
  const methodSchema = schema.properties.methods.additionalProperties;
  for (const [name, method] of Object.entries(manifest.methods!)) {
    for (const field of methodSchema.required) assert.ok(Object.hasOwn(method, field), `${name} missing ${field}`);
    const parameters = method.parameters as { type?: unknown };
    assert.deepEqual(methodSchema.properties.parameters.required.filter(field => !Object.hasOwn(parameters, field)), [],
      `${name} parameters must satisfy the published required list`);
    assert.equal(parameters.type, methodSchema.properties.parameters.properties.type.const, `${name} parameters.type`);
  }

  // Every core method declares a real top-level returns object; no schema uses a reference.
  assert.deepEqual(CORE_RETURNS_METHODS.filter(name => !manifest.methods![name]?.returns), []);
  assert.deepEqual(Object.keys(manifest.methods!).filter(name => name.startsWith('session_message_') && !manifest.methods![name]?.returns), [],
    'every public session_message_* method must declare returns');
  assert.deepEqual(CORE_RETURNS_METHODS.filter(name => (manifest.methods![name]?.returns as { type?: unknown }).type !== 'object'), []);
  assert.deepEqual(schemaReferences(manifest.methods), [], 'parameters and returns must not use $ref/$defs');
  assert.deepEqual(CORE_RETURNS_METHODS.filter(name => !Object.hasOwn(TICKET_RETURNS, name)),
    CORE_RETURNS_METHODS.filter(name => !name.startsWith('ticket_')), 'the ticket subset names exactly the ticket methods');
  assert.deepEqual(schemaReferences(REMOTE_AGENT_METHODS), []);

  const bytes = Buffer.byteLength(JSON.stringify(manifest), 'utf8');
  assert.ok(bytes < 256 * 1024, `manifest is ${bytes} bytes, over the 256 KiB safety headroom (half of dreammate-node 512 KiB /services limit)`);
  assert.ok(bytes < 512 * 1024, 'the node rejects registrations over 512 KiB');
});

// ---------------------------------------------------------------------------------------------
// 3. The important case: validate what the RPCs really return, at runtime.
// ---------------------------------------------------------------------------------------------
test('every core cross-repository RPC returns a value its declared returns schema accepts', async t => {
  const { backend, served } = await liveGateway(t);
  const manifest = buildGatewayServiceManifest(served.port);
  const validated: string[] = [];
  const expectReturns = (method: string, value: unknown): void => {
    const declared = manifest.methods[method]?.returns;
    assert.ok(declared, `${method} must declare returns`);
    const errors = validateAgainst(declared!, value);
    assert.deepEqual(errors, [], `${method} returned a value its schema rejects:\n${errors.join('\n')}`);
    validated.push(method);
  };
  const invoke = (method: string, params: unknown) => rpc(served.port, method, params);

  const origin = 'coach-session';
  // --- session delivery -----------------------------------------------------------------------
  const binding = await invoke('session_bind', { originSessionId: origin, host: 'dsh', sessionId: 'owner-session' });
  expectReturns('session_bind', binding);
  assert.equal(binding.sessionId, 'owner-session');

  const sent = await invoke('session_send', { originSessionId: origin, messageId: 'msg-1', text: 'stand by' });
  expectReturns('session_send', sent);
  assert.equal(sent.messageId, 'msg-1');
  assert.ok(['pending', 'dispatching', 'accepted'].includes(sent.status));

  const delivery = await invoke('session_delivery_get', { originSessionId: origin, messageId: 'msg-1' });
  expectReturns('session_delivery_get', delivery);
  assert.equal(delivery.messageId, 'msg-1');

  const bindingStatus = await invoke('session_binding_get', { originSessionId: origin });
  expectReturns('session_binding_get', bindingStatus);
  assert.equal(bindingStatus.bound, true);
  assert.equal(typeof bindingStatus.deliveries.total, 'number');

  const crossSession = await invoke('session_message_send', { fromSessionId: 'other-coach', fromHost: 'dsh', toSessionId: 'owner-session', text: 'handing over', expectsReply: true });
  expectReturns('session_message_send', crossSession);
  assert.equal(crossSession.queuedOn, 'owner');
  assert.equal(crossSession.mode, 'queue');
  const crossSessionReply = await invoke('session_message_reply', {
    fromSessionId: 'owner-session', fromHost: 'dsh', replyToMessageId: crossSession.messageId, text: 'acknowledged',
  });
  expectReturns('session_message_reply', crossSessionReply);
  assert.equal(crossSessionReply.threadId, crossSession.threadId);
  const messageInbox = await invoke('session_message_inbox', { sessionId: 'other-coach', host: 'dsh', direction: 'received' });
  expectReturns('session_message_inbox', messageInbox);
  assert.equal(messageInbox.items[0].replyState, 'replied');

  // Force one rejected session delivery so `session_delivery_resolve` is also runtime-reconciled.
  await invoke('session_send', { originSessionId: origin, messageId: 'msg-reject', text: 'FORCE_REJECT delivery' });
  await until(
    () => invoke('session_delivery_get', { originSessionId: origin, messageId: 'msg-reject' }),
    value => value.status === 'rejected', 'the forced-reject delivery to reach rejected status');
  const resolvedDelivery = await invoke('session_delivery_resolve', {
    originSessionId: origin, messageId: 'msg-reject', accepted: true, note: 'confirmed externally',
  });
  expectReturns('session_delivery_resolve', resolvedDelivery);
  assert.equal(resolvedDelivery.status, 'accepted');

  // --- execution ------------------------------------------------------------------------------
  const submitted = await invoke('execution_submit', { originSessionId: origin, targetId: 'host:local',
    input: { cwd: '/project', prompt: 'build the package', agentPreset: 'standard' } });
  expectReturns('execution_submit', submitted);
  const jobId = submitted.jobId as string, attemptId = submitted.attemptId as string, sessionId = submitted.sessionId as string;
  assert.ok(jobId && attemptId && sessionId);
  await until(async () => backend.runs.length, count => count === 1, 'the execution host to start the round');

  const plain = await invoke('execution_get', { originSessionId: origin, jobId });
  expectReturns('execution_get', plain);
  assert.equal(Object.hasOwn(plain, 'delegationMirror'), false, 'the mirror stays opt-in');

  const mirrored = await invoke('execution_get', { originSessionId: origin, jobId, includeDelegationMirror: true });
  expectReturns('execution_get', mirrored);
  const mirror = mirrored.delegationMirror as Record<string, unknown>;
  assert.deepEqual(Object.keys(mirror).sort(), ['a2a_task_id', 'attempt_id', 'job_id', 'lifecycle_mode', 'pending_approval_id',
    'pending_proposal_count', 'result_digest', 'result_revision', 'review_status', 'role_id', 'session_id', 'status',
    'target_id', 'updated_at'], 'the mirror is the L0 14-key snake_case record');

  const list = await invoke('execution_list', { originSessionId: origin });
  expectReturns('execution_list', list);
  assert.equal(list.total, 1);
  assert.equal(list.jobs.length, 1);

  const events = await invoke('execution_events', { originSessionId: origin, jobId });
  expectReturns('execution_events', events);
  assert.ok((events.events as Array<{ type: string }>).some(event => event.type === 'job.created'));

  const emptyRequests = await invoke('execution_process_requests', { originSessionId: origin, jobId });
  expectReturns('execution_process_requests', emptyRequests);
  assert.deepEqual(emptyRequests.requests, []);

  const inbox = await invoke('execution_inbox', { originSessionId: origin });
  expectReturns('execution_inbox', inbox);
  assert.deepEqual(inbox.notices, []);

  // --- ticket ---------------------------------------------------------------------------------
  const opened = await invoke('ticket_open', { originSessionId: origin, jobId, roleId: 'pr-delivery', caseId: 'case-1',
    selfChecks: [{ id: 'S1', kind: 'self', severity: 'must', rule: 'run the tests' }] });
  expectReturns('ticket_open', opened);
  assert.equal(opened.status, 'drafting');

  const read = await invoke('ticket_get', { originSessionId: origin, jobId });
  expectReturns('ticket_get', read);
  assert.equal(read.items.length, 0);

  const shown = await invoke('ticket_show', { jobId, attemptId, sessionId });
  expectReturns('ticket_show', shown);
  assert.equal(shown.status, 'drafting');

  const selfChecked = await invoke('ticket_self_check', { jobId, attemptId, sessionId, checkId: 'S1', status: 'pass', note: 'ran the suite' });
  expectReturns('ticket_self_check', selfChecked);
  assert.equal(selfChecked.selfChecks[0].state, 'pass');

  const ticketSubmitted = await invoke('ticket_submit', { jobId, attemptId, sessionId });
  expectReturns('ticket_submit', ticketSubmitted);
  assert.equal(ticketSubmitted.status, 'ready_for_review');

  const submissionProjection = await invoke('ticket_submission_get', { originSessionId: origin, jobId });
  expectReturns('ticket_submission_get', submissionProjection);
  assert.equal(submissionProjection.history.length, 1);

  const reviewerBinding = await invoke('reviewer_session_bind', {
    originSessionId: origin, jobId, bindByOriginSessionId: origin,
    reviewerHost: 'dsh', reviewerSessionId: 'owner-session',
  });
  expectReturns('reviewer_session_bind', reviewerBinding);

  const reviewerRead = await invoke('reviewer_session_get', { originSessionId: origin, jobId });
  expectReturns('reviewer_session_get', reviewerRead);
  assert.equal(reviewerRead.bound, true);

  const checkedTicket = await invoke('ticket_checks', {
    originSessionId: origin, jobId, results: [{ itemId: 'C1', pass: true, evidence: ['ok'] }],
  });
  expectReturns('ticket_checks', checkedTicket);
  assert.equal(checkedTicket.status, 'in_review');

  const reviewedTicket = await invoke('ticket_review', {
    originSessionId: origin, jobId,
    review: {
      verdict: 'revise', summary: 'fix one item', scores: { quality: 3 },
      issues: [{ where: 'gateway.ts', problem: 'missing check', suggestion: 'add check', severity: 'must' }],
      proposals: [{ kind: 'check', text: 'add a manifest regression check' }],
    },
  });
  expectReturns('ticket_review', reviewedTicket);
  assert.equal(reviewedTicket.items.length, 1);

  const revisedTicket = await invoke('ticket_revise', { originSessionId: origin, jobId, note: 'please fix' });
  expectReturns('ticket_revise', revisedTicket);
  assert.equal(revisedTicket.status, 'in_revision');

  const markedTicket = await invoke('ticket_mark', {
    jobId, attemptId, sessionId, itemId: reviewedTicket.items[0].id, state: 'done', note: 'fixed',
  });
  expectReturns('ticket_mark', markedTicket);
  assert.equal(markedTicket.items[0].state, 'done');

  const raised = await invoke('ticket_proposal_raise', { originSessionId: origin, jobId, kind: 'eval_change',
    text: 'cover the manifest endpoint in the eval set', evidence: 'gateway-manifest.test.ts' });
  expectReturns('ticket_proposal_raise', raised);
  const governanceId = raised.proposals.find((p: { kind: string }) => p.kind === 'eval_change').id;
  assert.equal(raised.proposals.find((p: { id: string }) => p.id === governanceId).state, 'open');

  // Over /invoke a governance proposal can never be settled by a claimed person: HTTP 403, still `open`.
  const forgePerson = await fetch(`http://127.0.0.1:${served.port}/invoke`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'ticket_proposal', params: { originSessionId: origin, jobId,
      proposalId: governanceId, state: 'accepted', note: 'agreed', by: { kind: 'person' } } }),
  });
  assert.equal(forgePerson.status, 403, 'a claimed person over /invoke is refused');
  assert.equal((await forgePerson.json() as { error: string }).error, 'forbidden');
  const untouched = await invoke('ticket_get', { originSessionId: origin, jobId });
  assert.equal(untouched.proposals.find((p: { id: string }) => p.id === governanceId).state, 'open', 'the governance proposal is untouched');

  // A coach may settle an ordinary (non-governance) proposal over /invoke, and the return shape still validates.
  const checkProposal = reviewedTicket.proposals.find((p: { kind: string }) => p.kind === 'check');
  assert.ok(checkProposal, 'the review added an ordinary check proposal');
  const settled = await invoke('ticket_proposal', { originSessionId: origin, jobId, proposalId: checkProposal.id,
    state: 'accepted', note: 'agreed', by: { kind: 'coach', agent: 'coordinator', sessionId: origin } });
  expectReturns('ticket_proposal', settled);
  assert.equal(settled.proposals.find((p: { id: string }) => p.id === checkProposal.id).state, 'accepted');

  // The coordinator alias shares the same return contract and ledger record through a coach `decidedBy`.
  const aliasSettled = await invoke('ticket_proposal_decide', { originSessionId: origin, jobId, proposalId: checkProposal.id,
    state: 'done', note: 'coordinator alias', decidedBy: { kind: 'coach', agent: 'coordinator', sessionId: origin } });
  expectReturns('ticket_proposal_decide', aliasSettled);
  assert.equal(aliasSettled.proposals.find((p: { id: string }) => p.id === checkProposal.id).state, 'done');

  // --- process request: opened by the executor bridge, answered by the coach over /invoke ------
  const openedRequest = await (served.gateway as unknown as {
    openProcessRequest: (jobId: string, input: unknown) => Promise<Record<string, any>>;
  }).openProcessRequest(jobId, { jobId, attemptId, sessionId, kind: 'permission', toolTitle: 'Bash', toolDetail: 'pnpm test' });
  const pendingApprovals = await invoke('execution_pending_approvals', { originSessionId: origin, jobId });
  expectReturns('execution_pending_approvals', pendingApprovals);
  assert.equal(pendingApprovals.counts.pendingProcessRequests, 1);

  const duringApproval = await invoke('execution_get', { originSessionId: origin, jobId, includeDelegationMirror: true });
  expectReturns('execution_get', duringApproval);
  assert.equal(duringApproval.pendingProcessRequestCount, 1);
  assert.equal(duringApproval.pendingApprovalId, openedRequest.requestId);
  assert.equal(duringApproval.pendingProcessRequest.requestId, openedRequest.requestId);
  assert.equal(duringApproval.delegationMirror.pending_approval_id, openedRequest.requestId);

  const answered = await invoke('execution_process_answer', { originSessionId: origin, jobId,
    requestId: openedRequest.requestId, clientRequestId: 'answer-1', outcome: 'approved', note: 'allowed for this run',
    decidedBy: { kind: 'coach', agent: 'magpie', sessionId: 'coach-1' } });
  expectReturns('execution_process_answer', answered);
  assert.equal(answered.status, 'answered');
  assert.equal(answered.canAnswer, false);

  const requests = await invoke('execution_process_requests', { originSessionId: origin, jobId });
  expectReturns('execution_process_requests', requests);
  assert.equal(requests.requests.length, 1);
  assert.equal(requests.requests[0].answer.outcome, 'approved');

  // --- completion, business review, ticket close/reopen ---------------------------------------
  backend.runs[0]!.finish({ outcome: 'completed', text: 'package delivered' });
  // Poll the internal gateway read here: this test is about every RPC's declared return shape and
  // must not be short-circuited by the 30s courtesy window on the external `/invoke` query route
  // (that behaviour has its own regression in execution-query-polling-reminder.test.ts).
  const completed = await until(
    () => served.gateway.invoke('execution_get', { originSessionId: origin, jobId }) as Promise<Record<string, any>>,
    value => value.executionStatus === 'completed', 'the round to complete');
  expectReturns('execution_get', completed);

  const reviewed = await invoke('execution_review', { originSessionId: origin, jobId, attemptId: completed.attemptId,
    resultRevision: completed.resultRevision, resultDigest: completed.resultDigest, reviewStatus: 'accepted',
    note: 'looks right', decidedBy: { kind: 'coach', agent: 'magpie', sessionId: 'coach-1' } });
  expectReturns('execution_review', reviewed);
  assert.equal(reviewed.reviewStatus, 'accepted');

  const stopped = await invoke('ticket_close', { originSessionId: origin, jobId, status: 'stopped', stopReason: 'pause' });
  expectReturns('ticket_close', stopped);
  assert.equal(stopped.status, 'stopped');

  const reopened = await invoke('ticket_reopen', { originSessionId: origin, jobId, note: 'carry on' });
  expectReturns('ticket_reopen', reopened);
  assert.notEqual(reopened.status, 'stopped');

  const closed = await invoke('ticket_close', { originSessionId: origin, jobId, status: 'closed' });
  expectReturns('ticket_close', closed);
  assert.equal(closed.status, 'closed');

  // --- another round: continue, unwatch, rewatch, cancel --------------------------------------
  const continued = await invoke('execution_continue', { originSessionId: origin, jobId, input: { prompt: 'one more pass' } });
  expectReturns('execution_continue', continued);
  assert.notEqual(continued.attemptId, attemptId);
  await until(async () => backend.runs.length, count => count === 2, 'the second round to start');

  const unwatched = await invoke('execution_unwatch', { originSessionId: origin, jobId, reason: 'caller timed out' });
  expectReturns('execution_unwatch', unwatched);
  assert.equal(unwatched.attempts.at(-1).unwatched.reason, 'caller timed out');

  const rewatched = await invoke('execution_rewatch', { originSessionId: origin, jobId });
  expectReturns('execution_rewatch', rewatched);
  assert.equal(rewatched.attempts.at(-1).unwatched, undefined);

  const canceled = await invoke('execution_cancel', { originSessionId: origin, jobId });
  expectReturns('execution_cancel', canceled);
  assert.equal(canceled.cancellation.status, 'completed');

  // Seed one real execution notice so both non-empty `execution_inbox` and `execution_ack` are runtime-reconciled.
  (served.gateway as unknown as {
    executionNotice: (run: Record<string, unknown>, summary: string, links: unknown[]) => void;
  }).executionNotice({
    sourceId: completed.sourceId, jobId, attemptId: completed.attemptId, originSessionId: origin,
    revision: 'r1', executionStatus: 'completed', phase: 'done', input: { projectName: 'manifest-drill' },
    diagnostics: [],
  }, 'delivery complete', []);
  const populatedInbox = await invoke('execution_inbox', { originSessionId: origin });
  expectReturns('execution_inbox', populatedInbox);
  assert.equal(populatedInbox.notices.length, 1);
  const acked = await invoke('execution_ack', { originSessionId: origin, noticeId: populatedInbox.notices[0].noticeId });
  expectReturns('execution_ack', acked);
  assert.equal(acked.acknowledged, true);

  // M1 regression: real dispatch failures on `execution_submit` and `execution_continue` return
  // `{ ...ledgerView, error: diagnosticString }` (`gateway.ts` catch path); the declared `returns`
  // schema must accept that real string `error` instead of triggering `INVALID_RETURNS` on consumers.
  backend.failNextPreflight = 'simulated host preflight refusal';
  const failedSubmit = await invoke('execution_submit', {
    originSessionId: origin, targetId: 'host:local',
    input: { cwd: '/project', prompt: 'trigger preflight failure', agentPreset: 'standard', deliveryMode: 'none', preflight: {} },
  });
  assert.equal(typeof failedSubmit.error, 'string', 'dispatch failure overlays a diagnostic string');
  assert.match(String(failedSubmit.error), /Remote preflight rejected dispatch/);
  expectReturns('execution_submit', failedSubmit);

  backend.failNextPreflight = 'simulated continue preflight refusal';
  const failedContinue = await invoke('execution_continue', {
    originSessionId: origin, jobId: failedSubmit.jobId, input: { prompt: 'retry while preflight fails', deliveryMode: 'none', preflight: {} },
  });
  assert.equal(typeof failedContinue.error, 'string', 'continue dispatch failure overlays a diagnostic string');
  assert.match(String(failedContinue.error), /Remote preflight rejected dispatch/);
  expectReturns('execution_continue', failedContinue);

  // --- targets & discovery (5 read/probe RPCs) ------------------------------------------------
  const targetList = await invoke('execution_target_list', {});
  expectReturns('execution_target_list', targetList);
  assert.ok((targetList.targets as Array<{ targetId: string }>).some(item => item.targetId === 'host:local'));

  const targetGet = await invoke('execution_target_get', { targetId: 'host:local' });
  expectReturns('execution_target_get', targetGet);
  assert.equal(targetGet.targetId, 'host:local');

  const targetProbe = await invoke('execution_target_probe', { targetId: 'host:local' });
  expectReturns('execution_target_probe', targetProbe);
  assert.equal(targetProbe.targetId, 'host:local');

  const projectList = await invoke('execution_project_list', {});
  expectReturns('execution_project_list', projectList);
  assert.equal(projectList.config.mode, 'manual');

  const projectScan = await invoke('execution_project_scan', {});
  expectReturns('execution_project_scan', projectScan);
  assert.ok(['complete', 'partial', 'error'].includes(projectScan.snapshot.status));

  // --- exemplar capture / get / list (3 deterministic RPCs) -----------------------------------
  const capturedExemplar = await invoke('exemplar_capture', {
    originSessionId: origin,
    source: { kind: 'job', jobId },
    annotation: {
      whyWorthDistilling: 'Reproducible package build baseline',
      humanRedlines: ['Never mutate outside workspace'],
    },
    businessLine: 'eng-build',
    targetRoleId: 'pkg-builder',
    exemplarId: 'pkg-builder-manifest-test',
  });
  expectReturns('exemplar_capture', capturedExemplar);
  assert.equal(capturedExemplar.exemplarId, 'pkg-builder-manifest-test');
  assert.equal(capturedExemplar.lifecycle, 'frozen_readonly');
  assert.equal(capturedExemplar.idempotentReplay, false);

  const fetchedExemplar = await invoke('exemplar_get', { exemplarId: 'pkg-builder-manifest-test' });
  expectReturns('exemplar_get', fetchedExemplar);
  assert.equal(fetchedExemplar.digest, capturedExemplar.digest);

  const listedExemplars = await invoke('exemplar_list', {});
  expectReturns('exemplar_list', listedExemplars);
  assert.equal(listedExemplars.total, 1);
  assert.equal(listedExemplars.exemplars[0].exemplarId, 'pkg-builder-manifest-test');

  // Every declared core returns method must be runtime-reconciled (zero unverified gaps).
  assert.deepEqual(CORE_RETURNS_METHODS.filter(method => !validated.includes(method)), [],
    'every declared core returns method must be reconciled against a real runtime response');
  assert.equal(new Set(validated).size, CORE_RETURNS_METHODS.length);
});

// ---------------------------------------------------------------------------------------------
// 4. Negative cases: the validator must fail on tampered values, or test 3 could pass vacuously.
// ---------------------------------------------------------------------------------------------
test('the returns validator rejects a tampered required field or a wrong type instead of passing everything', async t => {
  const { backend, served } = await liveGateway(t);
  const manifest = buildGatewayServiceManifest(served.port);
  const origin = 'coach-session';
  const submitted = await rpc(served.port, 'execution_submit', { originSessionId: origin, targetId: 'host:local',
    input: { cwd: '/project', prompt: 'build', agentPreset: 'standard' } });
  await until(async () => backend.runs.length, count => count === 1, 'the round to start');
  const opened = await rpc(served.port, 'ticket_open', { originSessionId: origin, jobId: submitted.jobId, roleId: 'pr-delivery', caseId: 'case-1' });
  const binding = await rpc(served.port, 'session_bind', { originSessionId: origin, host: 'dsh', sessionId: 'owner-session' });

  const ledgerReturns = manifest.methods.execution_get!.returns!;
  assert.deepEqual(validateAgainst(ledgerReturns, submitted), []);
  const missing = structuredClone(submitted);
  delete (missing as Record<string, unknown>).jobId;
  assert.match(validateAgainst(ledgerReturns, missing).join('\n'), /\.jobId: required/);
  const wrongType = structuredClone(submitted);
  wrongType.attempts = 'not-an-array';
  assert.match(validateAgainst(ledgerReturns, wrongType).join('\n'), /\.attempts: expected array/);
  // The domain `result` property is not an RPC envelope: a wrapper is not what the gateway returns.
  assert.match(validateAgainst(ledgerReturns, { result: submitted }).join('\n'), /\.jobId: required/);
  // `error` accepts a SafeErrorSummary object or a dispatch diagnostic string, never a number or empty object.
  assert.deepEqual(validateAgainst(ledgerReturns, { ...submitted, error: 'preflight failed' }), []);
  assert.deepEqual(validateAgainst(ledgerReturns, { ...submitted, error: { message: 'timed out', retryable: true } }), []);
  assert.match(validateAgainst(ledgerReturns, { ...submitted, error: 123 }).join('\n'), /\.error: does not match anyOf/);
  assert.match(validateAgainst(ledgerReturns, { ...submitted, error: {} }).join('\n'), /\.error: does not match anyOf/);

  const ticketReturns = manifest.methods.ticket_get!.returns!;
  assert.deepEqual(validateAgainst(ticketReturns, opened), []);
  const badStatus = structuredClone(opened);
  badStatus.status = 'unknown-status';
  assert.match(validateAgainst(ticketReturns, badStatus).join('\n'), /\.status: "unknown-status" is not one of/);
  const badItems = structuredClone(opened);
  badItems.items = {};
  assert.match(validateAgainst(ticketReturns, badItems).join('\n'), /\.items: expected array/);

  const bindingReturns = manifest.methods.session_bind!.returns!;
  assert.deepEqual(validateAgainst(bindingReturns, binding), []);
  const badBinding = structuredClone(binding);
  badBinding.createdAt = 7;
  assert.match(validateAgainst(bindingReturns, badBinding).join('\n'), /\.createdAt: expected string/);

  // The delegation mirror's 14 keys are the one closed vocabulary: dropping one is a contract break.
  const mirrored = await rpc(served.port, 'execution_get', { originSessionId: origin, jobId: submitted.jobId, includeDelegationMirror: true });
  const mirrorReturns = (manifest.methods.execution_get!.returns! as { properties: Record<string, Schema> }).properties.delegationMirror!;
  assert.deepEqual(validateAgainst(mirrorReturns, mirrored.delegationMirror), []);
  const brokenMirror = structuredClone(mirrored.delegationMirror) as Record<string, unknown>;
  delete brokenMirror.updated_at;
  assert.match(validateAgainst(mirrorReturns, brokenMirror).join('\n'), /\.updated_at: required/);

  // Negative checks for the target & discovery returns schemas.
  const targetListReturns = manifest.methods.execution_target_list!.returns!;
  const realTargetList = await rpc(served.port, 'execution_target_list', {});
  assert.deepEqual(validateAgainst(targetListReturns, realTargetList), []);
  const badTargetList = structuredClone(realTargetList);
  badTargetList.targets[0].kind = 'invalid_kind';
  assert.match(validateAgainst(targetListReturns, badTargetList).join('\n'), /\.targets\[0\]\.kind:/);

  const discoveryReturns = manifest.methods.execution_project_list!.returns!;
  const realDiscovery = await rpc(served.port, 'execution_project_list', {});
  assert.deepEqual(validateAgainst(discoveryReturns, realDiscovery), []);
  const badDiscovery = structuredClone(realDiscovery);
  badDiscovery.snapshot.status = 'bogus';
  assert.match(validateAgainst(discoveryReturns, badDiscovery).join('\n'), /\.snapshot\.status:/);
});

// ---------------------------------------------------------------------------------------------
// 5. The registration contract check the gateway runs before reporting to the node.
// ---------------------------------------------------------------------------------------------
test('methodContractViolations rejects a declared returns that is not an object schema or that uses $ref', () => {
  const valid = { probe: { description: 'read one thing', parameters: { type: 'object' }, returns: { type: 'object', properties: { ok: { type: 'boolean' } } } } };
  assert.deepEqual(methodContractViolations(valid), []);

  // `returns` stays optional: a method without one is still registrable.
  assert.deepEqual(methodContractViolations({ probe: { description: 'plain', parameters: { type: 'object' } } }), []);

  assert.deepEqual(methodContractViolations({ probe: { description: 'x', parameters: { type: 'object' }, returns: 'object' } }),
    ['method "probe" returns must be a non-empty object schema with type: "object"']);
  assert.deepEqual(methodContractViolations({ probe: { description: 'x', parameters: { type: 'object' }, returns: [] } }),
    ['method "probe" returns must be a non-empty object schema with type: "object"']);
  assert.deepEqual(methodContractViolations({ probe: { description: 'x', parameters: { type: 'object' }, returns: {} } }),
    ['method "probe" returns must be a non-empty object schema with type: "object"']);
  assert.deepEqual(methodContractViolations({ probe: { description: 'x', parameters: { type: 'object' }, returns: { type: 'string' } } }),
    ['method "probe" returns must be a non-empty object schema with type: "object"']);
  assert.deepEqual(methodContractViolations({ probe: { description: 'x', parameters: { type: 'object' },
    returns: { type: 'object', properties: { job: { $ref: '#/$defs/job' } } } } }),
  ['method "probe" returns must not use properties.job.$ref; consumers do not expand schema references']);
  assert.deepEqual(methodContractViolations({ probe: { description: 'x', parameters: { type: 'object' },
    returns: { type: 'object', $defs: { job: { type: 'object' } } } } }),
  ['method "probe" returns must not use $defs; consumers do not expand schema references']);

  // And the real registry passes its own check.
  assert.deepEqual(methodContractViolations(REMOTE_AGENT_METHODS), []);
});
