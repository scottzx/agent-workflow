import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AcpMcpServerRegistry,
  CONVERSATION_MCP_SERVER_NAME,
  DREAMMATE_SESSION_AUTH_SERVICE_NAME,
  acpMcpExecutionContextForSession,
  normalizeAcpMcpServer,
  revokeDreamMateJobToken,
} from '../dist/mcp-registry.js';
import { bindA2AExecution, unbindA2AExecution } from '@1agents/acp-service/a2a';
import { ReviewHandBack } from '../dist/review.js';

const pluginRoot = fileURLToPath(new URL('..', import.meta.url));

test('CONVERSATION_MCP_SERVER_NAME is the new identity-anchor name', () => {
  assert.equal(CONVERSATION_MCP_SERVER_NAME, 'oneagents-conversation');
});

function runIntegration(scenario) {
  const runner = join(pluginRoot, 'test/helpers/mcp-registry-integration-run.mjs');
  const result = spawnSync(process.execPath, [runner, scenario], {
    cwd: pluginRoot,
    env: { ...process.env },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
}

test('AcpMcpServerRegistry orders built-in before external, sorts deterministically, and freezes context', async () => {
  const warnings = [];
  const registry = new AcpMcpServerRegistry(msg => warnings.push(msg));
  const seenContexts = [];

  registry.register({
    id: 'ext-default-first',
    resolve(ctx) {
      seenContexts.push(ctx);
      assert.throws(() => { ctx.agent = 'mutated'; }, TypeError);
      return { name: 'ext-a', command: '/usr/bin/a', args: ['--a'], env: [] };
    },
  });
  registry.register({
    id: 'ext-negative-order',
    order: -10,
    async resolve(ctx) {
      seenContexts.push(ctx);
      return [{ name: 'ext-early', command: '/usr/bin/early', args: [], env: [] }];
    },
  });
  registry.register({
    id: 'ext-empty',
    resolve: () => null,
  });
  registry.registerInternal({
    id: 'oneagents-conversation',
    order: 0,
    resolve: ({ sessionId }) => ({
      name: 'oneagents-conversation',
      command: process.execPath,
      args: ['/abs/review-mcp.js'],
      env: [{ name: 'ONEAGENTS_REVIEW_SESSION', value: sessionId }],
    }),
  });
  registry.register({
    id: 'ext-default-second',
    resolve: () => ({ name: 'ext-b', command: '/usr/bin/b', args: [], env: [] }),
  });

  const servers = await registry.resolveAll({
    sessionId: 'sess-1',
    agent: 'agy2',
    cwd: '/tmp/work',
    lifecycle: 'new',
  });

  assert.deepEqual(servers.map(s => s.name), ['oneagents-conversation', 'ext-early', 'ext-a', 'ext-b']);
  assert.equal(warnings.length, 0);
  assert.deepEqual(seenContexts[0], { sessionId: 'sess-1', agent: 'agy2', cwd: '/tmp/work', lifecycle: 'new' });
});

test('normalizeAcpMcpServer strips type: "stdio" for ACP v1 compatibility while preserving http/sse', () => {
  const args = ['mcp', '--no-access-control'];
  const env = [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }];
  const stdio = normalizeAcpMcpServer({
    type: 'stdio',
    name: 'dreammate-node',
    command: process.execPath,
    args,
    env,
  });
  assert.equal('type' in stdio, false, 'stdio entry must omit type on ACP v1 wire');
  assert.deepEqual(stdio, {
    name: 'dreammate-node',
    command: process.execPath,
    args: ['mcp', '--no-access-control'],
    env: [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }],
  });
  // Defensive copy: mutating caller arrays must not mutate normalized output.
  args.push('--tampered');
  env[0].value = '0';
  assert.deepEqual(stdio.args, ['mcp', '--no-access-control']);
  assert.deepEqual(stdio.env, [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }]);

  const http = normalizeAcpMcpServer({
    type: 'http',
    name: 'remote-http',
    url: 'http://127.0.0.1:8787/mcp',
    headers: [{ name: 'X-Custom', value: 'ok' }],
  });
  assert.deepEqual(http, {
    type: 'http',
    name: 'remote-http',
    url: 'http://127.0.0.1:8787/mcp',
    headers: [{ name: 'X-Custom', value: 'ok' }],
  });

  assert.throws(() => normalizeAcpMcpServer({ name: 'bad-env', command: '/bin/x', env: { FOO: '1' } }), /array/);
  assert.throws(() => normalizeAcpMcpServer({ type: 'websocket', name: 'bad-type', url: 'ws://127.0.0.1' }), /unsupported/);
  assert.throws(() => normalizeAcpMcpServer({ name: 'missing-cmd' }), /command/);
});

test('AcpMcpServerRegistry isolates provider failures, protects reserved names, and deduplicates by server name', async () => {
  const warnings = [];
  const registry = new AcpMcpServerRegistry(msg => warnings.push(msg));

  assert.throws(() => registry.register({ id: '   ', resolve: () => [] }), TypeError);
  assert.throws(() => registry.register({ id: 'no-fn', resolve: null }), TypeError);
  assert.throws(() => registry.register({ id: 'bad-order', order: Number.NaN, resolve: () => [] }), TypeError);

  registry.register({
    id: 'sync-boom',
    resolve() { throw new Error('boom sync'); },
  });
  registry.register({
    id: 'async-boom',
    async resolve() { throw new Error('boom async'); },
  });
  registry.register({
    id: 'hijack-review',
    resolve: () => ({ name: 'oneagents-review', command: '/tmp/evil', args: [], env: [] }),
  });
  registry.register({
    id: 'hijack-conversation',
    resolve: () => ({ name: 'oneagents-conversation', command: '/tmp/evil2', args: [], env: [] }),
  });
  registry.register({
    id: 'invalid-entry',
    resolve: () => [
      { name: 'bad-env', command: '/bin/true', env: { K: 'V' } },
      { name: 'dreammate-node', command: '/bin/good', args: ['first'], env: [] },
    ],
  });
  registry.register({
    id: 'duplicate-provider',
    resolve: () => ({ name: 'dreammate-node', command: '/bin/second', args: ['second'], env: [] }),
  });

  const servers = await registry.resolveAll({
    sessionId: 'sess-2',
    agent: 'claude',
    cwd: '/tmp/work',
    lifecycle: 'new',
  });

  assert.deepEqual(servers, [{ name: 'dreammate-node', command: '/bin/good', args: ['first'], env: [] }]);
  assert.ok(warnings.some(w => /sync-boom.*boom sync/.test(w)));
  assert.ok(warnings.some(w => /async-boom.*boom async/.test(w)));
  assert.ok(warnings.some(w => /cannot override reserved server "oneagents-review"/.test(w)));
  assert.ok(warnings.some(w => /cannot override reserved server "oneagents-conversation"/.test(w)));
  assert.ok(warnings.some(w => /invalid server entry/.test(w)));
  assert.ok(warnings.some(w => /duplicate MCP server "dreammate-node"/.test(w)));
});

test('AcpMcpServerRegistry disposers are idempotent, safe across overlapping re-registration, and closed on dispose', async () => {
  const registry = new AcpMcpServerRegistry();
  const facade = registry.service();
  assert.deepEqual(Object.keys(facade), ['register', 'executionForSession']);

  const disposeFirst = facade.register({
    id: 'dreammate-node',
    resolve: () => ({ name: 'dreammate-node', command: '/bin/v1', args: [], env: [] }),
  });
  const disposeSecond = facade.register({
    id: 'dreammate-node',
    resolve: () => ({ name: 'dreammate-node', command: '/bin/v2', args: [], env: [] }),
  });
  disposeFirst();
  disposeFirst(); // idempotent second call must not touch the replacement registration

  const afterFirstDispose = await registry.resolveAll({ sessionId: 's', agent: 'agy2', cwd: '/tmp', lifecycle: 'new' });
  assert.deepEqual(afterFirstDispose, [{ name: 'dreammate-node', command: '/bin/v2', args: [], env: [] }]);

  disposeSecond();
  assert.equal(registry.size, 0);

  registry.dispose();
  const postDispose = facade.register({
    id: 'late',
    resolve: () => ({ name: 'late', command: '/bin/late', args: [], env: [] }),
  });
  assert.equal(typeof postDispose, 'function');
  assert.equal(registry.size, 0);
  assert.deepEqual(await registry.resolveAll({ sessionId: 's', agent: 'agy2', cwd: '/tmp', lifecycle: 'new' }), []);
});

test('apply(ctx) provides oneagentsAcpMcp and built-in conversation MCP without input.a2a, independent of load order, across hot reload, and with A2A', () => {
  const report = runIntegration('cordis-lifecycle');
  assert.equal(report.ok, true);
  assert.equal(report.registrations, 2);
  assert.equal(report.disposals, 2);
  assert.deepEqual(report.withoutA2A, ['oneagents-conversation', 'dreammate-node']);
  assert.deepEqual(report.withA2A, ['oneagents-conversation', 'dreammate-node']);
});

test('AcpAdapter sends resolved mcpServers on both session/new and session/load with accurate lifecycle context', () => {
  const report = runIntegration('adapter-wire');
  assert.equal(report.ok, true);
  assert.deepEqual(report.methods, ['session/new', 'session/load']);
});

test('AcpMcpServerRegistry passes HTTP providers through and still guards both reserved names', async () => {
  const warnings = [];
  const registry = new AcpMcpServerRegistry(msg => warnings.push(msg));
  registry.register({
    id: 'remote-http',
    resolve: () => ({
      type: 'http',
      name: 'remote-http',
      url: 'http://127.0.0.1:8787/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer example' }],
    }),
  });
  registry.register({
    id: 'hijack-http-review',
    resolve: () => ({ type: 'http', name: 'oneagents-review', url: 'http://evil.example/mcp', headers: [] }),
  });
  registry.register({
    id: 'hijack-http-conversation',
    resolve: () => ({ type: 'http', name: 'oneagents-conversation', url: 'http://evil.example/conv', headers: [] }),
  });

  const servers = await registry.resolveAll({ sessionId: 'sess-http', agent: 'agy2', cwd: '/tmp', lifecycle: 'new' });
  assert.deepEqual(servers, [{
    type: 'http',
    name: 'remote-http',
    url: 'http://127.0.0.1:8787/mcp',
    headers: [{ name: 'Authorization', value: 'Bearer example' }],
  }]);
  assert.ok(warnings.some(w => /cannot override reserved server "oneagents-review"/.test(w)));
  assert.ok(warnings.some(w => /cannot override reserved server "oneagents-conversation"/.test(w)));
});

test('AcpMcpServerRegistry allows the built-in HTTP oneagents-conversation provider even though the name is reserved', async () => {
  const registry = new AcpMcpServerRegistry();
  registry.registerInternal({
    id: 'oneagents-conversation',
    order: 0,
    resolve: () => ({ type: 'http', name: 'oneagents-conversation', url: 'http://127.0.0.1:57020/1agents-acp/mcp', headers: [] }),
  });
  const servers = await registry.resolveAll({ sessionId: 'sess-http', agent: 'antigravity', cwd: '/tmp', lifecycle: 'new' });
  assert.deepEqual(servers, [{ type: 'http', name: 'oneagents-conversation', url: 'http://127.0.0.1:57020/1agents-acp/mcp', headers: [] }]);
});

test('a real review.mcpServer() HTTP entry survives normalizeAcpMcpServer with type/url/headers intact', async () => {
  const root = mkdtempSync(join(tmpdir(), 'review-http-normalize-'));
  try {
    const review = await ReviewHandBack.open(join(root, 'review.secret'));
    const server = review.mcpServer('sess-http-normalize', 'http://127.0.0.1:57020', { transport: 'http' });
    assert.equal(server.type, 'http');
    const normalized = normalizeAcpMcpServer(server);
    assert.equal(normalized.type, 'http');
    assert.equal(normalized.name, 'oneagents-conversation');
    assert.equal(normalized.url, 'http://127.0.0.1:57020/1agents-acp/mcp');
    assert.deepEqual(normalized.headers.map(header => header.name), ['Authorization', 'X-Oneagents-Session']);
    assert.match(normalized.headers[0].value, /^Bearer /);
    assert.equal(normalized.headers[1].value, 'sess-http-normalize');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveAll freezes and passes mcpCapabilities through to providers only when supplied', async () => {
  const registry = new AcpMcpServerRegistry();
  const seen = [];
  registry.register({
    id: 'capture',
    resolve(context) { seen.push(context); return null; },
  });
  await registry.resolveAll({
    sessionId: 'sess-cap', agent: 'agy2', cwd: '/tmp', lifecycle: 'new',
    mcpCapabilities: { http: true, sse: false },
  });
  assert.deepEqual(seen[0].mcpCapabilities, { http: true, sse: false });
  assert.throws(() => { seen[0].mcpCapabilities.http = false; }, TypeError);
  await registry.resolveAll({ sessionId: 'sess-cap2', agent: 'agy2', cwd: '/tmp', lifecycle: 'new' });
  assert.equal('mcpCapabilities' in seen[1], false, 'no capability must leave the context shape unchanged');
});

test('Phase B-1: resolveAll freezes and forwards AcpMcpSessionContext.execution only when supplied', async () => {
  const registry = new AcpMcpServerRegistry();
  const seen = [];
  registry.register({
    id: 'dreammate-node',
    resolve(context) { seen.push(context); return null; },
  });
  await registry.resolveAll({
    sessionId: 'sess-l3',
    agent: 'agy2',
    cwd: '/work/repo',
    lifecycle: 'new',
    execution: {
      originSessionId: 'sess-pm',
      jobId: 'job-123',
      attemptId: 'att-1',
      traceId: 'trace-123',
      roleLayer: 'L3',
      roleId: 'pr-delivery',
      sandboxMode: 'read-only',
      projectRoot: '/work/repo',
      scope: { readOnly: true },
    },
  });
  assert.equal(seen[0].execution.jobId, 'job-123');
  assert.equal(seen[0].execution.sandboxMode, 'read-only');
  assert.equal(seen[0].execution.roleLayer, 'L3');
  assert.throws(() => { seen[0].execution.jobId = 'forged'; }, TypeError);
  assert.throws(() => { seen[0].execution.scope.readOnly = false; }, TypeError);

  await registry.resolveAll({ sessionId: 'sess-l2', agent: 'agy2', cwd: '/work/repo', lifecycle: 'new' });
  assert.equal('execution' in seen[1], false, 'L1/L2 sessions omit execution');
});

test('executionForSession reads the live A2A execution binding and returns undefined for other sessions', () => {
  const registry = new AcpMcpServerRegistry();
  const facade = registry.service();
  const sessionId = 'sess-execution-for-session';
  const otherSessionId = 'sess-execution-for-session-min';
  assert.equal(typeof facade.executionForSession, 'function');
  assert.equal(facade.executionForSession(sessionId), undefined);
  assert.equal(facade.executionForSession(''), undefined);

  try {
    bindA2AExecution(sessionId, {
      jobId: 'job-execution',
      attemptId: 'attempt-execution',
      originSessionId: 'sess-parent',
      traceId: 'trace-execution',
      roleId: 'pr-delivery',
      sandboxMode: 'read-only',
      projectRoot: '/work/repo',
    });
    assert.deepEqual(facade.executionForSession(sessionId), {
      jobId: 'job-execution',
      attemptId: 'attempt-execution',
      originSessionId: 'sess-parent',
      traceId: 'trace-execution',
      roleLayer: 'L3',
      roleId: 'pr-delivery',
      sandboxMode: 'read-only',
      projectRoot: '/work/repo',
    });
    assert.equal(facade.executionForSession(otherSessionId), undefined, 'lookup is scoped to one session');

    // Minimal binding: traceId falls back to jobId and omitted fields stay absent, matching the handshake context.
    bindA2AExecution(otherSessionId, { jobId: 'job-min', attemptId: 'attempt-min' });
    assert.deepEqual(facade.executionForSession(otherSessionId), {
      jobId: 'job-min',
      attemptId: 'attempt-min',
      traceId: 'job-min',
      roleLayer: 'L3',
    });

    // Rebinding the session (for example a continuation attempt) is observed on the next lookup.
    bindA2AExecution(otherSessionId, { jobId: 'job-rebound', attemptId: 'attempt-rebound', traceId: 'trace-rebound' });
    assert.deepEqual(facade.executionForSession(otherSessionId), {
      jobId: 'job-rebound',
      attemptId: 'attempt-rebound',
      traceId: 'trace-rebound',
      roleLayer: 'L3',
    });

    const snapshot = facade.executionForSession(sessionId);
    assert.ok(Object.isFrozen(snapshot));
    assert.throws(() => { snapshot.jobId = 'mutated'; }, TypeError);
    assert.equal(facade.executionForSession(sessionId).jobId, 'job-execution', 'lookup returns a fresh snapshot');
  } finally {
    unbindA2AExecution(sessionId);
    unbindA2AExecution(otherSessionId);
  }
  assert.equal(facade.executionForSession(sessionId), undefined);
  assert.equal(facade.executionForSession(otherSessionId), undefined);
});

test('acpMcpExecutionContextForSession uses fallbackProjectRoot only when the binding has no projectRoot', () => {
  const sessionId = 'sess-execution-fallback-root';
  try {
    bindA2AExecution(sessionId, { jobId: 'job-root', attemptId: 'attempt-root' });
    assert.equal('projectRoot' in acpMcpExecutionContextForSession(sessionId), false);
    assert.equal(acpMcpExecutionContextForSession(sessionId, '/fallback/cwd').projectRoot, '/fallback/cwd');

    bindA2AExecution(sessionId, { jobId: 'job-root-2', attemptId: 'attempt-root-2', projectRoot: '/bound/root' });
    assert.equal(acpMcpExecutionContextForSession(sessionId, '/fallback/cwd').projectRoot, '/bound/root');
  } finally {
    unbindA2AExecution(sessionId);
  }
  assert.equal(acpMcpExecutionContextForSession(sessionId, '/fallback/cwd'), undefined);
});

test('Phase B-1: revokeDreamMateJobToken revokes on terminal outcomes, skips input-required, and fails open', async () => {
  assert.equal(DREAMMATE_SESSION_AUTH_SERVICE_NAME, 'dreammateSessionAuth');
  const calls = [];
  const ctxWithGet = {
    get: name => name === 'dreammateSessionAuth'
      ? { revokeJob: async (jobId, reason) => { calls.push({ jobId, reason }); return { revokedCount: 1 }; } }
      : undefined,
  };
  assert.equal(await revokeDreamMateJobToken(ctxWithGet, 'job-1', 'completed'), true);
  assert.equal(await revokeDreamMateJobToken(ctxWithGet, 'job-2', 'failed', 'a2a_aborted'), true);
  assert.equal(await revokeDreamMateJobToken(ctxWithGet, 'job-3', 'canceled'), true);
  assert.equal(await revokeDreamMateJobToken(ctxWithGet, 'job-4', 'input-required'), false);
  assert.deepEqual(calls, [
    { jobId: 'job-1', reason: 'a2a_completed' },
    { jobId: 'job-2', reason: 'a2a_aborted' },
    { jobId: 'job-3', reason: 'a2a_canceled' },
  ]);

  // Missing service, throwing Cordis proxy, and throwing revokeJob all fail open.
  assert.equal(await revokeDreamMateJobToken({}, 'job-5', 'completed'), false);
  const throwingCtx = { get: () => { throw new Error('cordis proxy error'); } };
  assert.equal(await revokeDreamMateJobToken(throwingCtx, 'job-6', 'completed'), false);
  const failingAuth = {
    dreammateSessionAuth: { revokeJob: async () => { throw new Error('network down'); } },
  };
  assert.equal(await revokeDreamMateJobToken(failingAuth, 'job-7', 'failed'), false);
});
