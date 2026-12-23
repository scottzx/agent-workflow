import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { activeSessions, pendingPermissions, runtime } from '../src/bridge.js';

const onPermissionRequest = Reflect.get(runtime, 'options').onPermissionRequest;

function fakeWs() {
  return { readyState: 1, send() {} };
}

async function fixture(t: test.TestContext, origin: string) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-perm-'));
  await mkdir(join(dir, '.1agents'), { recursive: true });
  const sessionId = `perm-regression-${origin}`;
  const ws = fakeWs();
  activeSessions.set(sessionId, { ws, handle: { cwd: dir }, activeTurn: { hostTurnId: 'turn', eventSequence: 0 },
    agentType: 'codex', permissionMode: 'approve-reads', origin, responsePolicy: 'summary' });
  t.after(() => {
    for (const [id, entry] of pendingPermissions) {
      if (entry.sessionId === sessionId) { clearTimeout(entry.timer); pendingPermissions.delete(id); }
    }
    activeSessions.delete(sessionId);
    return rm(dir, { recursive: true, force: true });
  });
  return { dir, sessionId };
}

function request(sessionId: string) {
  return {
    sessionId,
    raw: {
      toolCall: { toolCallId: 'tc-1', toolName: 'Bash', title: 'Bash', rawInput: { command: 'definitely-not-allowlisted' } },
      options: [{ optionId: 'yes', kind: 'allow_once', name: 'Allow' }],
    },
  };
}

test('a non-allowlisted interactive permission still opens a request (no ReferenceError)', async t => {
  const { dir, sessionId } = await fixture(t, 'user-opened');
  const pending = onPermissionRequest(request(sessionId), { signal: new AbortController().signal });
  let entry: { requestId: string; value: any };
  for (let i = 0; i < 50; i++) {
    const found = [...pendingPermissions.entries()].find(([, value]) => value.sessionId === sessionId);
    if (found) { entry = { requestId: found[0], value: found[1] }; break; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(entry!, 'permission request must be queued, not throw');
  assert.equal(entry!.value.workspacePath, dir);
  assert.equal(entry!.value.ruleKey, 'Bash definitely-not-allowlisted');
  assert.ok(entry!.value.payload?.event === 'permission_request');
  clearTimeout(entry!.value.timer);
  entry!.value.resolve({ outcome: 'allow_once' });
  pendingPermissions.delete(entry!.requestId);
  assert.deepEqual(await pending, { outcome: 'allow_once' });
});

test('an A2A job session ignores the project allow-rules cache', async t => {
  const { dir, sessionId } = await fixture(t, 'job');
  await writeFile(join(dir, '.1agents', 'allow-rules.json'), JSON.stringify(['Bash definitely-not-allowlisted']));
  const pending = onPermissionRequest(request(sessionId), { signal: new AbortController().signal });
  let entry: { requestId: string; value: any } | undefined;
  for (let i = 0; i < 50; i++) {
    const found = [...pendingPermissions.entries()].find(([, value]) => value.sessionId === sessionId);
    if (found) { entry = { requestId: found[0], value: found[1] }; break; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(entry, 'an A2A job must not be auto-allowed by allow-rules.json');
  clearTimeout(entry!.value.timer);
  entry!.value.resolve({ outcome: 'allow_once' });
  pendingPermissions.delete(entry!.requestId);
  await pending;
});
