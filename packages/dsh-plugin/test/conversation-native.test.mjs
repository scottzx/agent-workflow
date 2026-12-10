import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pluginRoot = fileURLToPath(new URL('..', import.meta.url));

test('native conversation tools register routes, inject identity, and call the gateway contract', () => {
  const runner = join(pluginRoot, 'test/helpers/mcp-registry-integration-run.mjs');
  const result = spawnSync(process.execPath, [runner, 'conversation-native'], {
    cwd: pluginRoot,
    env: { ...process.env },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  const report = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.deepEqual(report, {
    ok: true,
    scenario: 'conversation-native',
    tools: ['conversation_send', 'conversation_reply', 'conversation_inbox'],
    requests: ['session_message_send', 'session_message_reply', 'session_message_inbox',
      'session_message_reply', 'session_message_send'],
  });
});
