import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runPresetsCli } from '../bin/presets.js';

const AGENTS = [
  { id: 'agy1', label: 'Antigravity · 账号1', chat_ready: true },
  { id: 'grok-build', label: 'Grok', chat_ready: true },
  { id: 'codex', label: 'Codex', chat_ready: true },
  { id: 'claude', label: 'Claude Code', chat_ready: false },
];

async function fixture(t: test.TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'acp-presets-cli-'));
  const file = join(directory, 'preset-visibility.json');
  const server = http.createServer((request, response) => {
    if (request.url === '/agents') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ agents: AGENTS }));
      return;
    }
    response.writeHead(404).end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  const run = async (args: string[]) => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (...values: unknown[]) => { lines.push(values.join(' ')); };
    try {
      await runPresetsCli([...args, '--service-url', `http://127.0.0.1:${port}`, '--file', file]);
    } finally {
      console.log = original;
    }
    return lines.join('\n');
  };
  const hidden = () => JSON.parse(readFileSync(file, 'utf8')).hidden as string[];
  return { file, run, hidden };
}

test('list shows every ready Agent and reports the current split', async t => {
  const f = await fixture(t);
  const output = await f.run(['list']);
  assert.match(output, /agy1/);
  assert.match(output, /grok-build/);
  assert.doesNotMatch(output, /Claude Code/, 'chat_ready:false Agents are not candidates');
  assert.match(output, /显示 3 个，隐藏 0 个/);
});

test('only keeps the named Agents and hides the rest', async t => {
  const f = await fixture(t);
  const output = await f.run(['only', 'agy1', 'grok-build']);
  assert.deepEqual(f.hidden(), ['codex']);
  assert.match(output, /已写入/);
  assert.match(output, /显示 2 个，隐藏 1 个/);
});

test('hide and show move one Agent at a time', async t => {
  const f = await fixture(t);
  await f.run(['hide', 'codex']);
  assert.deepEqual(f.hidden(), ['codex']);
  await f.run(['show', 'codex']);
  assert.deepEqual(f.hidden(), []);
});

test('reset clears the hidden list', async t => {
  const f = await fixture(t);
  await f.run(['only', 'agy1']);
  await f.run(['reset']);
  assert.deepEqual(f.hidden(), []);
});

test('an unknown Agent id is rejected before the file is touched', async t => {
  const f = await fixture(t);
  await assert.rejects(f.run(['hide', 'nope']), /未知 Agent id：nope/);
});
