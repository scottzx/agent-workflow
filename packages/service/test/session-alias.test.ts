import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { RemoteAgentGateway } from '../src/a2a/gateway.js';
import { createA2AServer } from '../src/a2a/server.js';
import { sessionHostSchema } from '../src/a2a/session-hosts.js';
import { testCapacity } from './capacity-fixture.js';
import type { A2ABackend, A2APrepareInput, A2ARunResult, A2ATarget } from '../src/a2a/types.js';

class CompletingBackend implements A2ABackend {
  readonly runs: string[] = [];
  async prepare(input: A2APrepareInput): Promise<A2ATarget> {
    return { sessionId: input.sessionId ?? `sess-${this.runs.length + 1}`, cwd: input.cwd!, agentPreset: input.agentPreset };
  }
  async run(_target: A2ATarget, prompt: string): Promise<A2ARunResult> {
    this.runs.push(prompt);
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

async function startFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-session-alias-'));
  const workDir = mkdtempSync(join(tmpdir(), 'a2a-session-alias-cwd-'));
  const capacity = testCapacity(dir);

  let host: Awaited<ReturnType<typeof createA2AServer>>;
  const a2aServer: Server = createServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') host.cardHandler(req, res);
    else void host.handler(req, res);
  });
  const a2aUrl = await listen(a2aServer);
  host = await createA2AServer({
    backend: new CompletingBackend(),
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
      const body = raw ? JSON.parse(raw) as { rpcId?: string } : {};
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { accepted: true } } }));
    })().catch(() => { if (!res.headersSent) { res.writeHead(400); res.end(); } });
  });
  const dshUrl = await listen(dshServer);

  const gateways = new Set<RemoteAgentGateway>();
  t.after(async () => {
    for (const gw of gateways) await gw.close();
    await host.close();
    await stop(a2aServer);
    await stop(dshServer);
    rmSync(dir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  });

  const openGateway = (storageBackend: 'json' | 'sqlite', stateDir: string): RemoteAgentGateway => {
    const gw = new RemoteAgentGateway({
      stateDirectory: stateDir,
      port: 0,
      pollIntervalMs: 50,
      capacityDirectory: capacity.directory,
      storageBackend,
      remotes: {
        local: { url: a2aUrl, token: 'host-tok' },
      },
      sessionHosts: {
        'dsh-local': sessionHostSchema.parse({ kind: 'dsh', url: dshUrl, timeoutMs: 2000 }),
      },
    });
    gateways.add(gw);
    return gw;
  };

  return { dir, workDir, openGateway };
}

for (const storageBackend of ['json', 'sqlite'] as const) {
  test(`session alias canonicalizes originSessionId across dispatch, query, bind and restart (${storageBackend})`, async t => {
    const { dir, workDir, openGateway } = await startFixture(t);
    const stateDir = join(dir, `gw-${storageBackend}`);
    const dshOrigin = 'session-3c6c0a6a-c525-4100-81b0-c23493549874';
    const piNativeId = '01a2638e-4877-736a-8606-820d17ab2010';
    const acpRecordId = 'cb55ed40-f1a1-418e-b210-5a6895046d71';

    const gateway = openGateway(storageBackend, stateDir);
    try {
      // 1. Register native & ACP session aliases for the canonical DSH session ID.
      const reg = await gateway.invoke('session_alias_register', {
        originSessionId: dshOrigin,
        aliases: [piNativeId, acpRecordId, dshOrigin],
        agent: 'pi',
      }) as { originSessionId: string; registered: string[]; skipped: string[] };
      assert.equal(reg.originSessionId, dshOrigin);
      assert.deepEqual(reg.registered.sort(), [acpRecordId, piNativeId].sort());
      assert.deepEqual(reg.skipped, [dshOrigin]);

      // 2. Resolve check.
      const resolved = await gateway.invoke('session_alias_resolve', { sessionId: piNativeId }) as {
        sessionId: string; originSessionId: string; aliased: boolean; agent?: string;
      };
      assert.deepEqual(resolved, {
        sessionId: piNativeId,
        originSessionId: dshOrigin,
        aliased: true,
        agent: 'pi',
      });

      // 3. Dispatch using the native PI_SESSION_ID (as pi does when falling back to CLI).
      const submitted = await gateway.invoke('execution_submit', {
        originSessionId: piNativeId,
        targetId: 'legacy:local',
        clientRequestId: `alias-submit-${storageBackend}`,
        title: 'Pi CLI dispatch via alias',
        input: { cwd: workDir, prompt: 'hello via pi alias' },
      }) as { jobId: string; originSessionId: string };
      assert.equal(submitted.originSessionId, dshOrigin, 'stored job must belong to the canonical DSH originSessionId');

      // 4. Both the alias (PI_SESSION_ID) and the canonical DSH session ID can read the job.
      const viaAlias = await gateway.invoke('execution_get', {
        originSessionId: piNativeId,
        jobId: submitted.jobId,
      }) as { jobId: string; originSessionId: string };
      assert.equal(viaAlias.originSessionId, dshOrigin);

      const viaDsh = await gateway.invoke('execution_get', {
        originSessionId: dshOrigin,
        jobId: submitted.jobId,
      }) as { jobId: string; originSessionId: string };
      assert.equal(viaDsh.jobId, submitted.jobId);
      assert.equal(viaDsh.originSessionId, dshOrigin);

      const listed = await gateway.invoke('execution_list', {
        originSessionId: dshOrigin,
      }) as { jobs: Array<{ jobId: string; originSessionId: string }> };
      assert.equal(listed.jobs.length, 1);
      assert.equal(listed.jobs[0]!.jobId, submitted.jobId);

      // 5. session_bind via alias canonicalizes both originSessionId and matching sessionId.
      await gateway.invoke('session_bind', {
        originSessionId: piNativeId,
        host: 'dsh-local',
        sessionId: piNativeId,
      });
      const binding = await gateway.invoke('session_binding_get', {
        originSessionId: dshOrigin,
      }) as { originSessionId: string; bound: boolean; binding?: { sessionId: string } };
      assert.equal(binding.bound, true);
      assert.equal(binding.originSessionId, dshOrigin);
      assert.equal(binding.binding?.sessionId, dshOrigin);
    } finally {
      await gateway.close();
    }

    // 6. Restart gateway and verify alias mapping survives persistence.
    const restarted = openGateway(storageBackend, stateDir);
    try {
      const resolvedAfter = await restarted.invoke('session_alias_resolve', { sessionId: piNativeId }) as {
        originSessionId: string; aliased: boolean; agent?: string;
      };
      assert.equal(resolvedAfter.originSessionId, dshOrigin);
      assert.equal(resolvedAfter.aliased, true);
      assert.equal(resolvedAfter.agent, 'pi');

      const submitted2 = await restarted.invoke('execution_submit', {
        originSessionId: acpRecordId,
        targetId: 'legacy:local',
        clientRequestId: `alias-submit-after-restart-${storageBackend}`,
        title: 'Post-restart dispatch via acpSessionId alias',
        input: { cwd: workDir, prompt: 'hello after restart' },
      }) as { jobId: string; originSessionId: string };
      assert.equal(submitted2.originSessionId, dshOrigin);
    } finally {
      await restarted.close();
    }
  });
}
