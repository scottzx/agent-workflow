import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { discoverPresets } from '../dist/discovery.js';

test('discovery preserves the underlying Agent type for profile aliases', async t => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ agents: [
      { id: 'antigravity', label: 'Antigravity', type: 'antigravity', chat_ready: true },
      { id: 'agy2', label: 'Antigravity · 账号2', type: 'antigravity', chat_ready: true },
      { id: 'grok-build', label: 'Grok', type: 'grok-build', chat_ready: true },
      { id: 'hidden', label: 'Hidden', type: 'antigravity', chat_ready: false },
    ] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const discovered = await discoverPresets(`http://127.0.0.1:${server.address().port}`);
  assert.deepEqual(discovered.map(entry => [entry.id, entry.type]), [
    ['antigravity', 'antigravity'],
    ['agy2', 'antigravity'],
    ['grok-build', 'grok-build'],
  ]);
});
