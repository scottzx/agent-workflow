import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildGatewayServiceManifest, serveA2AGateway } from '../src/a2a/gateway.js';
import {
  LOGICAL_SHELL_CHAIN_LIMIT,
  backfillA2ALogicalSessions,
  backfillLogicalSessions,
  ensureA2AWorkerLogicalSession,
  ensureBoundLogicalSession,
  ensureObservedOriginLogicalSession,
  listLogicalSessions,
  redactProjection,
  type LogicalSessionState,
} from '../src/a2a/logical-session.js';
import { createA2AServer } from '../src/a2a/server.js';
import { sessionHostSchema } from '../src/a2a/session-hosts.js';
import type { A2ABackend, A2APrepareInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';
import { testCapacity } from './capacity-fixture.js';

class ControlledBackend implements A2ABackend {
  private seq = 0;
  forceNewSession = false;

  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    this.seq += 1;
    const sessionId = this.forceNewSession ? `sess-rotated-${this.seq}` : (input.sessionId ?? `sess-${this.seq}`);
    this.forceNewSession = false;
    return { sessionId, cwd: input.cwd!, agentPreset: input.agentPreset };
  }

  async run(_target: A2ATarget, prompt: string): Promise<A2ARunResult> {
    return { outcome: 'completed', text: `done:${prompt}` };
  }

  async close() { return { processReleased: true as const, acp: false }; }
  async status() { return { attached: true, activeTurn: false }; }
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as { port: number };
  return `http://127.0.0.1:${port}`;
}

async function stop(server: Server): Promise<void> {
  if (!server.listening) return;
  const done = new Promise<void>(resolve => server.close(() => resolve()));
  server.closeAllConnections();
  await done;
}

async function startFixture(t: TestContext, storageBackend: 'json' | 'sqlite', options?: { seedState?: (dir: string) => void }) {
  const dir = mkdtempSync(join(tmpdir(), `a2a-logical-session-${storageBackend}-`));
  const workDir = mkdtempSync(join(tmpdir(), `a2a-logical-session-cwd-${storageBackend}-`));
  const stateDirectory = join(dir, 'gw');
  const capacity = testCapacity(dir);
  const backend = new ControlledBackend();
  const delivered: Array<{ sessionId?: string; messageId?: string; text?: string }> = [];

  let host: Awaited<ReturnType<typeof createA2AServer>>;
  const a2aServer: Server = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') host.cardHandler(req, res);
    else void host.handler(req, res);
  });
  const a2aUrl = await listen(a2aServer);
  host = await createA2AServer({
    backend,
    capacity,
    publicUrl: a2aUrl,
    stateDirectory: join(dir, 'a2a-host'),
    token: 'host-tok',
    defaultAgentPreset: 'standard',
  });

  const dshServer: Server = createServer((req, res) => {
    void (async () => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) as {
        rpcId?: string;
        args?: { sessionId?: string; messageId?: string; text?: string };
        payload?: { args?: { request?: { sessionId?: string; requestId?: string; text?: string } } };
      } : {};
      const reqArgs = body.payload?.args?.request;
      delivered.push({
        sessionId: reqArgs?.sessionId ?? body.args?.sessionId,
        messageId: reqArgs?.requestId ?? body.args?.messageId,
        text: reqArgs?.text ?? body.args?.text,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { accepted: true } } }));
    })().catch(() => { if (!res.headersSent) { res.writeHead(400); res.end(); } });
  });
  const dshUrl = await listen(dshServer);

  options?.seedState?.(stateDirectory);

  let app: Awaited<ReturnType<typeof open>> | undefined;
  t.after(async () => {
    if (app) await app.close();
    await host.close();
    await stop(a2aServer);
    await stop(dshServer);
    rmSync(dir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  });

  const open = () => serveA2AGateway({
    stateDirectory,
    port: 0,
    pollIntervalMs: 50,
    capacityDirectory: capacity.directory,
    storageBackend,
    remotes: { local: { url: a2aUrl, token: 'host-tok' } },
    workbench: { token: 'wb-tok', reviewerId: 'local-owner', reviewerName: 'Local Owner' },
    sessionHosts: {
      'dsh-local': sessionHostSchema.parse({ kind: 'dsh', url: dshUrl, timeoutMs: 2000 }),
    },
  }, { report: false });

  app = await open();

  return {
    dir,
    stateDirectory,
    workDir,
    backend,
    delivered,
    get app() { return app!; },
    async restart() {
      if (app) await app.close();
      app = await open();
      return app;
    },
  };
}

test('redactProjection drops credential-shaped keys recursively', () => {
  const redacted = redactProjection({
    logicalSessionId: 'sa-1',
    hostFingerprint: 'fp-secret',
    nested: { token: 'abc', password: 'pw', safe: 'ok', authorization: 'Bearer x', credentialRef: 'c1', apiSecret: 's1' },
  });
  assert.deepEqual(redacted, { logicalSessionId: 'sa-1', nested: { safe: 'ok' } });
});

test('backfillLogicalSessions collapses rotation chains and preserves idempotency and chain depth cap', () => {
  const state: LogicalSessionState = {};
  const t0 = '2026-12-20T00:00:00.000Z';
  const t1 = '2026-12-21T00:00:00.000Z';
  const t2 = '2026-12-22T00:00:00.000Z';
  const created = backfillLogicalSessions(
    state,
    [
      { originSessionId: 'session-s1', host: 'dsh-local', sessionId: 'session-s1', createdAt: t0, capabilities: { pm: true, resident: true, homeCwd: '/repo' } },
      { originSessionId: 'session-s2', host: 'dsh-local', sessionId: 'session-s2', createdAt: t1, capabilities: { pm: true, resident: true, homeCwd: '/repo', roleKind: 'pm', roleId: 'pm-1' } },
      { originSessionId: 'session-s3', host: 'dsh-local', sessionId: 'session-s3', createdAt: t2, capabilities: { pm: true, resident: true, homeCwd: '/repo', roleKind: 'pm', roleId: 'pm-1' } },
      { originSessionId: 'person-abc', host: 'dsh-local', sessionId: 'person-abc', createdAt: t0 },
      { originSessionId: 'session-user', host: 'dsh-local', sessionId: 'session-user', createdAt: t0 },
    ],
    [
      { fromOriginSessionId: 'session-s1', toOriginSessionId: 'session-s2', host: 'dsh-local', rotatedAt: t1, reason: 'hop1' },
      { fromOriginSessionId: 'session-s2', toOriginSessionId: 'session-s3', host: 'dsh-local', rotatedAt: t2, reason: 'hop2' },
    ],
    t2,
  );
  assert.equal(created, 3);
  const chain = state.logicalSessions!['session-s1']!;
  assert.equal(chain.kind, 'resident');
  assert.equal(chain.currentShell.sessionId, 'session-s3');
  assert.deepEqual(chain.shells.map(s => s.sessionId), ['session-s1', 'session-s2', 'session-s3']);
  assert.equal(chain.shells[0]!.archived, true);
  assert.equal(chain.shells[0]!.rotatedOutTo, 'session-s2');
  assert.equal(chain.shells[0]!.reason, 'hop1');
  assert.equal(chain.shells[1]!.archived, true);
  assert.equal(chain.shells[1]!.rotatedOutTo, 'session-s3');
  assert.equal(chain.shells[2]!.retiredAt, undefined);
  assert.equal(chain.capabilities?.roleKind, 'pm');
  assert.equal(chain.capabilities?.roleId, 'pm-1');
  assert.equal(state.sessionShellIndex!['session-s1'], 'session-s1');
  assert.equal(state.sessionShellIndex!['session-s2'], 'session-s1');
  assert.equal(state.sessionShellIndex!['session-s3'], 'session-s1');
  assert.equal(state.logicalSessions!['person-abc']!.kind, 'human');
  assert.equal(state.logicalSessions!['session-user']!.kind, 'user');

  // Re-running backfill is a no-op.
  const second = backfillLogicalSessions(
    state,
    [{ originSessionId: 'session-s1', host: 'dsh-local', sessionId: 'session-s1', createdAt: t0 }],
    [{ fromOriginSessionId: 'session-s1', toOriginSessionId: 'session-s2', host: 'dsh-local', rotatedAt: t1 }],
    t2,
  );
  assert.equal(second, 0);

  // Oversized chains are capped at LOGICAL_SHELL_CHAIN_LIMIT.
  const bigState: LogicalSessionState = {};
  const bigRots = Array.from({ length: LOGICAL_SHELL_CHAIN_LIMIT + 5 }, (_, idx) => ({
    fromOriginSessionId: `s-${idx}`,
    toOriginSessionId: `s-${idx + 1}`,
    host: 'dsh-local',
    rotatedAt: t2,
  }));
  backfillLogicalSessions(bigState, [], bigRots, t2);
  assert.equal(bigState.logicalSessions!['s-0']!.shells.length, LOGICAL_SHELL_CHAIN_LIMIT);
});

for (const storageBackend of ['json', 'sqlite'] as const) {
  test(`logical session lifecycle, rotation compatibility, routing, auth, and workbench endpoint (${storageBackend})`, async t => {
    const f = await startFixture(t, storageBackend);
    const previousToken = process.env.ONEAGENTS_SUPERAGENT_TOKEN;
    process.env.ONEAGENTS_SUPERAGENT_TOKEN = 'sa-secret-token';
    t.after(() => {
      if (previousToken === undefined) delete process.env.ONEAGENTS_SUPERAGENT_TOKEN;
      else process.env.ONEAGENTS_SUPERAGENT_TOKEN = previousToken;
    });

    const invokeHttp = (method: string, params: unknown, extraHeaders: Record<string, string> = {}) =>
      fetch(`http://127.0.0.1:${f.app.port}/invoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...extraHeaders },
        body: JSON.stringify({ method, params }),
      });

    // Public manifest stays byte-locked at 252,716 and never publishes private session_logical_* RPCs.
    const manifest = buildGatewayServiceManifest(36814);
    assert.equal(Buffer.byteLength(JSON.stringify(manifest), 'utf8'), 252_716);
    for (const priv of ['session_logical_register', 'session_logical_get', 'session_logical_resolve', 'session_logical_list']) {
      assert.equal(Object.hasOwn(manifest.methods!, priv), false);
    }

    const saId = 'sa-pm-1';
    const s1 = 'session-11111111-1111-4111-8111-111111111111';
    const s2 = 'session-22222222-2222-4222-8222-222222222222';
    const s3 = 'session-33333333-3333-4333-8333-333333333333';
    const userShell = 'session-44444444-4444-4444-8444-444444444444';

    // Registering resident/capabilities over HTTP /invoke requires SuperAgent token.
    const unauth = await invokeHttp('session_logical_register', {
      logicalSessionId: saId,
      sessionId: s1,
      host: 'dsh-local',
      kind: 'resident',
      capabilities: { pm: true, resident: true, homeCwd: f.workDir, roleKind: 'pm', roleId: saId },
    });
    assert.equal(unauth.status, 403);
    assert.equal(((await unauth.json()) as { error: string }).error, 'superagent_capability_auth_required');

    // Authorized registration creates logical session and is idempotent.
    const reg1 = await invokeHttp('session_logical_register', {
      logicalSessionId: saId,
      sessionId: s1,
      host: 'dsh-local',
      kind: 'resident',
      capabilities: { pm: true, resident: true, homeCwd: f.workDir, roleKind: 'pm', roleId: saId },
    }, { 'x-1agents-superagent-token': 'sa-secret-token' });
    assert.equal(reg1.status, 200);
    const reg1Body = await reg1.json() as { logicalSessionId: string; created: boolean; kind: string; currentShell: { sessionId: string } };
    assert.equal(reg1Body.logicalSessionId, saId);
    assert.equal(reg1Body.created, true);
    assert.equal(reg1Body.kind, 'resident');
    assert.equal(reg1Body.currentShell.sessionId, s1);

    const regAgain = await invokeHttp('session_logical_register', {
      logicalSessionId: saId,
      sessionId: s1,
      host: 'dsh-local',
      kind: 'resident',
      capabilities: { pm: true, resident: true, homeCwd: f.workDir, roleKind: 'pm', roleId: saId },
    }, { 'x-1agents-superagent-token': 'sa-secret-token' });
    assert.equal(regAgain.status, 200);
    assert.equal(((await regAgain.json()) as { created: boolean }).created, false);

    // 1:1 ownership and immutability invariants.
    const ownedErr = await invokeHttp('session_logical_register', {
      logicalSessionId: 'sa-other',
      sessionId: s1,
      host: 'dsh-local',
      kind: 'user',
    });
    assert.equal(ownedErr.status, 409);
    assert.equal(((await ownedErr.json()) as { error: string }).error, 'SHELL_OWNED');

    const switchErr = await invokeHttp('session_logical_register', {
      logicalSessionId: saId,
      sessionId: s2,
      host: 'dsh-local',
      kind: 'resident',
    }, { 'x-1agents-superagent-token': 'sa-secret-token' });
    assert.equal(switchErr.status, 409);
    assert.equal(((await switchErr.json()) as { error: string }).error, 'SHELL_SWITCH_REQUIRES_ROTATE');

    const kindErr = await invokeHttp('session_logical_register', {
      logicalSessionId: saId,
      sessionId: s1,
      host: 'dsh-local',
      kind: 'user',
    });
    assert.equal(kindErr.status, 409);
    assert.equal(((await kindErr.json()) as { error: string }).error, 'LOGICAL_KIND_FROZEN');

    const capErr = await invokeHttp('session_logical_register', {
      logicalSessionId: saId,
      sessionId: s1,
      host: 'dsh-local',
      kind: 'resident',
      capabilities: { pm: false, resident: true, homeCwd: f.workDir },
    }, { 'x-1agents-superagent-token': 'sa-secret-token' });
    assert.equal(capErr.status, 409);
    assert.equal(((await capErr.json()) as { error: string }).error, 'LOGICAL_CAPABILITY_FROZEN');

    // Bind user session without SuperAgent token works.
    const regUser = await invokeHttp('session_logical_register', { sessionId: userShell, host: 'dsh-local' });
    assert.equal(regUser.status, 200);
    assert.equal(((await regUser.json()) as { kind: string }).kind, 'user');

    // Simulate real dsh-superagent 3-step rotation: bind(s1), bind(s2) -> capability_declare(s2) -> rotate(s1 -> s2).
    await f.app.gateway.invoke('session_bind', { originSessionId: s1, host: 'dsh-local', sessionId: s1 });
    await f.app.gateway.invoke('session_capability_declare', {
      originSessionId: s1,
      host: 'dsh-local',
      sessionId: s1,
      capabilities: { pm: true, resident: true, homeCwd: f.workDir, roleKind: 'pm', roleId: saId },
    });
    await f.app.gateway.invoke('session_bind', { originSessionId: s2, host: 'dsh-local', sessionId: s2 });
    await f.app.gateway.invoke('session_capability_declare', {
      originSessionId: s2,
      host: 'dsh-local',
      sessionId: s2,
      capabilities: { pm: true, resident: true, homeCwd: f.workDir, roleKind: 'pm', roleId: saId },
    });
    const rot1 = await f.app.gateway.invoke('session_rotate', {
      fromOriginSessionId: s1,
      toOriginSessionId: s2,
      host: 'dsh-local',
      clientRequestId: 'rot-1',
      reason: 'model upgrade',
    }) as { successionDepth: number };
    assert.equal(rot1.successionDepth, 1);

    // Hop 2: s2 -> s3.
    await f.app.gateway.invoke('session_bind', { originSessionId: s3, host: 'dsh-local', sessionId: s3 });
    await f.app.gateway.invoke('session_capability_declare', {
      originSessionId: s3,
      host: 'dsh-local',
      sessionId: s3,
      capabilities: { pm: true, resident: true, homeCwd: f.workDir, roleKind: 'pm', roleId: saId },
    });
    const rot2 = await f.app.gateway.invoke('session_rotate', {
      fromOriginSessionId: s2,
      toOriginSessionId: s3,
      host: 'dsh-local',
      clientRequestId: 'rot-2',
    }) as { successionDepth: number };
    assert.equal(rot2.successionDepth, 2);

    // Logical get / resolve work for logical ID, current shell, and historical shells; alias resolves too.
    await f.app.gateway.invoke('session_alias_register', { originSessionId: s3, aliases: ['pi-legacy-1'], agent: 'pi' });
    const byLogical = await f.app.gateway.invoke('session_logical_resolve', { sessionId: saId }) as { via: string; currentShell: { sessionId: string }; shells: Array<{ sessionId: string; archived?: boolean }> };
    assert.equal(byLogical.via, 'logical');
    assert.equal(byLogical.currentShell.sessionId, s3);
    assert.deepEqual(byLogical.shells.map(s => s.sessionId), [s1, s2, s3]);
    assert.equal(byLogical.shells[0]!.archived, true);
    assert.equal(byLogical.shells[1]!.archived, true);
    assert.equal(byLogical.shells[2]!.archived, undefined);

    const byOldShell = await f.app.gateway.invoke('session_logical_resolve', { sessionId: s1 }) as { via: string; logicalSessionId: string; currentShell: { sessionId: string } };
    assert.equal(byOldShell.via, 'history');
    assert.equal(byOldShell.logicalSessionId, saId);
    assert.equal(byOldShell.currentShell.sessionId, s3);

    const byAlias = await f.app.gateway.invoke('session_logical_resolve', { sessionId: 'pi-legacy-1' }) as { via: string; logicalSessionId: string; currentShell: { sessionId: string } };
    assert.equal(byAlias.via, 'alias');
    assert.equal(byAlias.logicalSessionId, saId);
    assert.equal(byAlias.currentShell.sessionId, s3);

    // session_capability_get / session_binding_get resolve logical ID to current shell.
    const capViaLogical = await f.app.gateway.invoke('session_capability_get', { originSessionId: saId }) as { capabilities: { roleKind?: string } };
    assert.equal(capViaLogical.capabilities?.roleKind, 'pm');
    const bindViaLogical = await f.app.gateway.invoke('session_binding_get', { originSessionId: saId }) as { bound: boolean; binding?: { sessionId: string } };
    assert.equal(bindViaLogical.bound, true);
    assert.equal(bindViaLogical.binding?.sessionId, s3);

    // Write RPC on retired physical shell STILL fails closed with 409 SESSION_ROTATED_OUT.
    const staleWrite = await invokeHttp('execution_submit', {
      originSessionId: s1,
      targetId: 'host:local',
      clientRequestId: 'stale-submit-1',
      input: { prompt: 'should fail', cwd: f.workDir, agentPreset: 'standard' },
    });
    assert.equal(staleWrite.status, 409);
    assert.equal(((await staleWrite.json()) as { error: string }).error, 'SESSION_ROTATED_OUT');

    // Inbound message addressed to logical ID OR retired shell routes to current shell s3.
    await f.app.gateway.invoke('session_message_send', {
      fromSessionId: userShell,
      fromHost: 'dsh-local',
      toSessionId: s1,
      text: 'hello retired shell',
      messageId: 'session-msg:route-retired-1',
    });
    await f.app.gateway.invoke('session_message_send', {
      fromSessionId: userShell,
      fromHost: 'dsh-local',
      toSessionId: saId,
      text: 'hello logical id',
      messageId: 'session-msg:route-logical-1',
    });
    assert.equal(f.delivered.filter(d => d.sessionId === s3).length >= 2, true);
    assert.equal(f.delivered.some(d => d.sessionId === s1 || d.sessionId === saId), false);

    // GET /workbench/logical-sessions enforces auth, method, strict query, redaction, and restart persistence.
    const wbUnauth = await fetch(`http://127.0.0.1:${f.app.port}/workbench/logical-sessions`);
    assert.equal(wbUnauth.status, 401);
    const wbMethod = await fetch(`http://127.0.0.1:${f.app.port}/workbench/logical-sessions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer wb-tok' },
    });
    assert.equal(wbMethod.status, 405);
    const wbBadQuery = await fetch(`http://127.0.0.1:${f.app.port}/workbench/logical-sessions?bogus=1`, {
      headers: { Authorization: 'Bearer wb-tok' },
    });
    assert.equal(wbBadQuery.status, 400);
    const wbList = await fetch(`http://127.0.0.1:${f.app.port}/workbench/logical-sessions?resident=true&roleKind=pm&limit=20`, {
      headers: { Authorization: 'Bearer wb-tok' },
    });
    assert.equal(wbList.status, 200);
    const wbBody = await wbList.json() as { sessions: Array<Record<string, unknown>>; total: number };
    assert.equal(wbBody.total, 1);
    assert.equal(wbBody.sessions[0]!.logicalSessionId, saId);
    assert.equal('source' in wbBody.sessions[0]!, false);
    assert.equal(JSON.stringify(wbBody).includes('Fingerprint'), false);

    // Restart preserves logical sessions and shell index losslessly.
    await f.restart();
    const afterRestart = await f.app.gateway.invoke('session_logical_get', { logicalSessionId: saId }) as { found: boolean; session: { currentShell: { sessionId: string }; shells: Array<{ sessionId: string }> } };
    assert.equal(afterRestart.found, true);
    assert.equal(afterRestart.session.currentShell.sessionId, s3);
    assert.deepEqual(afterRestart.session.shells.map(s => s.sessionId), [s1, s2, s3]);
  });
}

test('session_capability_declare supports one-time roleKind/roleId backfill and rejects conflicts', async t => {
  const f = await startFixture(t, 'sqlite');
  const sid = 'session-55555555-5555-4555-8555-555555555555';
  await f.app.gateway.invoke('session_bind', { originSessionId: sid, host: 'dsh-local', sessionId: sid });
  await f.app.gateway.invoke('session_capability_declare', {
    originSessionId: sid,
    host: 'dsh-local',
    sessionId: sid,
    capabilities: { pm: false, resident: true, homeCwd: f.workDir },
  });
  const backfilled = await f.app.gateway.invoke('session_capability_declare', {
    originSessionId: sid,
    host: 'dsh-local',
    sessionId: sid,
    capabilities: { pm: false, resident: true, homeCwd: f.workDir, roleKind: 'bob', roleId: 'master-bob' },
  }) as { capabilities: { roleKind?: string; roleId?: string } };
  assert.equal(backfilled.capabilities.roleKind, 'bob');
  assert.equal(backfilled.capabilities.roleId, 'master-bob');

  await assert.rejects(
    f.app.gateway.invoke('session_capability_declare', {
      originSessionId: sid,
      host: 'dsh-local',
      sessionId: sid,
      capabilities: { pm: false, resident: true, homeCwd: f.workDir, roleKind: 'specialist', roleId: 'master-bob' },
    }),
    /roleKind cannot be changed/,
  );

  await assert.rejects(
    f.app.gateway.invoke('session_capability_declare', {
      originSessionId: 'session-66666666-6666-4666-8666-666666666666',
      host: 'dsh-local',
      sessionId: 'session-66666666-6666-4666-8666-666666666666',
      capabilities: { pm: true, resident: true, homeCwd: f.workDir, roleKind: 'bob' },
    }),
    /conflicts with pm=true/,
  );
});

test('Phase 4 domain helpers track A2A worker shell chains, guard ownership, upgrade unbound origins, and backfill idempotently', () => {
  const state: LogicalSessionState = {};
  const t0 = '2027-01-01T00:00:00.000Z';
  const t1 = '2027-01-01T01:00:00.000Z';
  const t2 = '2027-01-01T02:00:00.000Z';

  // Unbound origin placeholder upgrades cleanly when a real host binds later.
  assert.equal(ensureObservedOriginLogicalSession(state, { originSessionId: 'origin-u1', boundAt: t0 }, t0).changed, true);
  assert.equal(state.logicalSessions!['origin-u1']!.currentShell.host, 'unbound');
  assert.equal(ensureBoundLogicalSession(state, { originSessionId: 'origin-u1', sessionId: 'origin-u1', host: 'dsh-local', createdAt: t1 }, t1).changed, true);
  assert.equal(state.logicalSessions!['origin-u1']!.currentShell.host, 'dsh-local');

  // Cannot steal a shell already owned by another logical session.
  assert.equal(ensureA2AWorkerLogicalSession(state, {
    logicalSessionId: 'a2a:steal',
    sessionId: 'origin-u1',
    host: 'local',
    originSessionId: 'origin-u1',
  }, t1).changed, false);
  assert.equal(state.logicalSessions!['a2a:steal'], undefined);

  // Backfill chronologically ordered A2A shells into one shell chain and stay idempotent.
  const touched1 = backfillA2ALogicalSessions(state, [{
    logicalSessionId: 'a2a:job-hist',
    originSessionId: 'origin-h1',
    jobId: 'job-hist',
    targetId: 'host:local',
    role: 'executor',
    agentPreset: 'standard',
    shells: [
      { sessionId: 'worker-old', host: 'local', boundAt: t0 },
      { sessionId: 'worker-new', host: 'local', boundAt: t1 },
    ],
  }], t2);
  assert.equal(touched1, 2); // origin-h1 + a2a:job-hist
  const hist = state.logicalSessions!['a2a:job-hist']!;
  assert.equal(hist.kind, 'a2a');
  assert.equal(hist.currentShell.sessionId, 'worker-new');
  assert.deepEqual(hist.shells.map(s => s.sessionId), ['worker-old', 'worker-new']);
  assert.equal(hist.shells[0]!.archived, true);
  assert.equal(hist.shells[0]!.rotatedOutTo, 'worker-new');
  assert.equal(hist.a2a?.jobId, 'job-hist');
  assert.equal(hist.a2a?.originSessionId, 'origin-h1');

  // Out-of-order older shell poll never rewinds currentShell.
  assert.equal(ensureA2AWorkerLogicalSession(state, {
    logicalSessionId: 'a2a:job-hist',
    sessionId: 'worker-old',
    host: 'local',
    boundAt: t0,
  }, t2).changed, false);
  assert.equal(state.logicalSessions!['a2a:job-hist']!.currentShell.sessionId, 'worker-new');

  // Re-running backfill is a no-op, and listLogicalSessions orders newest updatedAt first + filters originSessionId.
  assert.equal(backfillA2ALogicalSessions(state, [{
    logicalSessionId: 'a2a:job-hist',
    originSessionId: 'origin-h1',
    jobId: 'job-hist',
    shells: [
      { sessionId: 'worker-old', host: 'local', boundAt: t0 },
      { sessionId: 'worker-new', host: 'local', boundAt: t1 },
    ],
  }], t2), 0);
  const filtered = listLogicalSessions(state, { kind: 'a2a', originSessionId: 'origin-h1' });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0]!.logicalSessionId, 'a2a:job-hist');
});

test('Phase 4 auto-registers A2A worker shells on execution_submit, tracks continue shell switch, and serves workbench filter', async t => {
  const f = await startFixture(t, 'sqlite');
  const origin = 'session-77777777-7777-4777-8777-777777777777';
  const manifest = buildGatewayServiceManifest(36814);
  assert.equal(Buffer.byteLength(JSON.stringify(manifest), 'utf8'), 252_716);

  const waitTerminal = async (jobId: string, expectedMinAttempts = 1) => {
    const deadline = Date.now() + 5000;
    for (;;) {
      const view = await f.app.gateway.invoke('execution_get', { originSessionId: origin, jobId }) as {
        executionStatus: string;
        attempts?: Array<{ backendRunRef?: { sessionId?: string } }>;
      };
      if ((view.attempts?.length ?? 0) >= expectedMinAttempts
        && ['completed', 'failed', 'canceled'].includes(view.executionStatus)) {
        return view;
      }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for terminal job ${jobId} (status=${view.executionStatus})`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };

  // First round on unbound origin creates both user placeholder (host: 'unbound') and a2a worker logical session.
  const sub = await f.app.gateway.invoke('execution_submit', {
    originSessionId: origin,
    targetId: 'host:local',
    clientRequestId: 'phase4-submit-1',
    input: { prompt: 'first worker turn', cwd: f.workDir, agentPreset: 'standard' },
  }) as { jobId: string };
  const firstDone = await waitTerminal(sub.jobId, 1);
  const firstShellId = firstDone.attempts?.[0]?.backendRunRef?.sessionId;
  assert.ok(firstShellId, 'first attempt reports backendRunRef.sessionId');

  // Continue while simulating backend opening a fresh physical worker shell.
  f.backend.forceNewSession = true;
  await f.app.gateway.invoke('execution_continue', {
    originSessionId: origin,
    jobId: sub.jobId,
    clientRequestId: 'phase4-continue-1',
    input: { prompt: 'second worker turn on new shell' },
  });
  const secondDone = await waitTerminal(sub.jobId, 2);
  const secondShellId = secondDone.attempts?.at(-1)?.backendRunRef?.sessionId;
  assert.ok(secondShellId && secondShellId !== firstShellId, 'continue opens a new physical worker shell');

  // Workbench endpoint filters kind=a2a + originSessionId and exposes full ordered shell chain without internal keys.
  const res = await fetch(`http://127.0.0.1:${f.app.port}/workbench/logical-sessions?kind=a2a&originSessionId=${encodeURIComponent(origin)}`, {
    headers: { Authorization: 'Bearer wb-tok' },
  });
  assert.equal(res.status, 200);
  const body = await res.json() as {
    total: number;
    sessions: Array<{
      logicalSessionId: string;
      kind: string;
      a2a?: { jobId?: string; originSessionId?: string; agentPreset?: string };
      currentShell: { sessionId: string };
      shells: Array<{ sessionId: string; archived?: boolean; rotatedOutTo?: string }>;
    }>;
  };
  assert.equal(body.total, 1);
  const worker = body.sessions[0]!;
  assert.equal(worker.logicalSessionId, `a2a:${sub.jobId}`);
  assert.equal(worker.kind, 'a2a');
  assert.equal(worker.a2a?.jobId, sub.jobId);
  assert.equal(worker.a2a?.originSessionId, origin);
  assert.equal(worker.a2a?.agentPreset, 'standard');
  assert.equal(worker.currentShell.sessionId, secondShellId);
  assert.deepEqual(worker.shells.map(s => s.sessionId), [firstShellId, secondShellId]);
  assert.equal(worker.shells[0]!.archived, true);
  assert.equal(worker.shells[0]!.rotatedOutTo, secondShellId);
  assert.equal('source' in worker, false);

  // Observed origin placeholder exists as kind=user, host=unbound, and does not break session_message_send routing.
  const originRec = await f.app.gateway.invoke('session_logical_get', { logicalSessionId: origin }) as {
    found: boolean;
    session: { kind: string; currentShell: { host: string } };
  };
  assert.equal(originRec.found, true);
  assert.equal(originRec.session.kind, 'user');
  assert.equal(originRec.session.currentShell.host, 'unbound');

  // Restart keeps A2A logical session and shell chain intact.
  await f.restart();
  const afterRestart = await f.app.gateway.invoke('session_logical_get', { logicalSessionId: `a2a:${sub.jobId}` }) as {
    found: boolean;
    session: { currentShell: { sessionId: string }; shells: Array<{ sessionId: string }> };
  };
  assert.equal(afterRestart.found, true);
  assert.equal(afterRestart.session.currentShell.sessionId, secondShellId);
  assert.deepEqual(afterRestart.session.shells.map(s => s.sessionId), [firstShellId, secondShellId]);
});
