import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { parseAgyUsageOutput, queryAgentUsage } from '../src/agent-usage.js';
import { createAcpServer } from '../src/server.js';

test('parseAgyUsageOutput parses usage-v1 JSON with windows, plan, and balance', () => {
  const report = parseAgyUsageOutput('agy2', JSON.stringify({
    schema: 'usage-v1',
    provider: 'antigravity',
    account: 'sensitive@example.com',
    plan: 'pro',
    status: 'live',
    error: null,
    retrieved_at: '2026-12-13T10:00:00Z',
    windows: [
      { name: '5-hour', scope: 'gemini', seconds: 18000, used_pct: 25, resets_at: '2026-12-13T15:00:00Z' },
      { name: 'weekly', scope: 'claude', seconds: 604800, remaining_fraction: 0.6, resets_at: null },
    ],
    balance: 42,
  }));
  assert.equal(report.supported, true);
  assert.equal(report.ok, true);
  assert.equal(report.plan, 'pro');
  assert.equal(report.balance, 42);
  assert.equal(report.windows?.length, 2);
  assert.deepEqual(report.windows?.[0], {
    name: '5-hour',
    scope: 'gemini',
    seconds: 18000,
    usedPct: 25,
    remainingPct: 75,
    resetsAt: '2026-12-13T15:00:00Z',
  });
  assert.deepEqual(report.windows?.[1], {
    name: 'weekly',
    scope: 'claude',
    seconds: 604800,
    usedPct: 40,
    remainingPct: 60,
    resetsAt: null,
  });
  assert.match(report.formatted ?? '', /Antigravity 配额（agy2）/);
  assert.match(report.formatted ?? '', /剩余 75%/);
  assert.doesNotMatch(report.formatted ?? '', /sensitive@example\.com/);
});

test('queryAgentUsage unlocks profile keychain and passes isolated HOME/env to agy usage --json', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-usage-profile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const profileHome = join(dir, 'agy2-home');
  const profilesFile = join(dir, 'profiles.json');
  writeFileSync(profilesFile, JSON.stringify({
    profiles: {
      agy2: {
        agent: 'antigravity',
        label: 'Antigravity · 账号2',
        home: profileHome,
        env: { JETSKI_APP_DATA_DIR: join(profileHome, 'appdata') },
      },
    },
  }));

  const unlocked: Array<[string, string]> = [];
  const calls: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
  const report = await queryAgentUsage('agy2', {
    profileOptions: { file: profilesFile, agents: ['antigravity', 'codex'] },
    findBinary: (bin) => bin === 'agy' ? '/usr/local/bin/agy' : undefined,
    unlockKeychain: (home, id) => { unlocked.push([home, id]); return true; },
    exec: async (file, args, opts) => {
      calls.push({ file, args, env: opts.env });
      return {
        stdout: JSON.stringify({
          schema: 'usage-v1',
          plan: 'ultra',
          status: 'live',
          windows: [{ name: '5-hour', used_pct: 10 }],
        }),
        stderr: '',
      };
    },
  });

  assert.equal(report.supported, true);
  assert.equal(report.ok, true);
  assert.equal(report.plan, 'ultra');
  assert.deepEqual(unlocked, [[profileHome, 'agy2']]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, '/usr/local/bin/agy');
  assert.deepEqual(calls[0].args, ['usage', '--json']);
  assert.equal(calls[0].env.HOME, profileHome);
  assert.equal(calls[0].env.JETSKI_APP_DATA_DIR, join(profileHome, 'appdata'));
});

test('queryAgentUsage returns supported=false for non-Antigravity agents without spawning', async () => {
  let executed = false;
  const report = await queryAgentUsage('codex', {
    profileOptions: { file: '/nonexistent/profiles.json', agents: ['antigravity', 'codex'] },
    exec: async () => { executed = true; return { stdout: '', stderr: '' }; },
  });
  assert.equal(report.supported, false);
  assert.equal(report.ok, false);
  assert.equal(executed, false);
});

test('queryAgentUsage falls back to plain agy usage text and strips ANSI when --json is unsupported', async () => {
  const seenArgs: string[][] = [];
  const report = await queryAgentUsage('antigravity', {
    profileOptions: { file: '/nonexistent/profiles.json', agents: ['antigravity'] },
    findBinary: () => '/usr/local/bin/agy',
    exec: async (_file, args) => {
      seenArgs.push(args);
      if (args.includes('--json')) {
        const err = new Error('unknown flag: --json') as Error & { stderr?: string };
        err.stderr = 'flag provided but not defined: -json';
        throw err;
      }
      return { stdout: '\x1B[32mQuota: 80% remaining\x1B[0m\n', stderr: '' };
    },
  });
  assert.deepEqual(seenArgs, [['usage', '--json'], ['usage']]);
  assert.equal(report.supported, true);
  assert.equal(report.ok, true);
  assert.equal(report.formatted, 'Quota: 80% remaining');
});

test('queryAgentUsage reports missing binary and redacts tokens in CLI errors', async () => {
  const missing = await queryAgentUsage('antigravity', {
    profileOptions: { file: '/nonexistent/profiles.json', agents: ['antigravity'] },
    findBinary: () => undefined,
  });
  assert.equal(missing.supported, true);
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? '', /not installed/);

  const failed = await queryAgentUsage('antigravity', {
    profileOptions: { file: '/nonexistent/profiles.json', agents: ['antigravity'] },
    findBinary: () => '/usr/local/bin/agy',
    exec: async () => {
      const err = new Error('auth failed') as Error & { stderr?: string };
      err.stderr = 'token rejected: ya29.super_secret_token_value_12345';
      throw err;
    },
  });
  assert.equal(failed.supported, true);
  assert.equal(failed.ok, false);
  assert.doesNotMatch(failed.error ?? '', /super_secret_token/);
  assert.match(failed.error ?? '', /\[redacted\]/);
});

test('GET /agents/:agent/usage maps supported, unsupported, invalid, and error states to HTTP codes', async t => {
  const { server } = createAcpServer({
    queryUsage: async (agent) => {
      if (agent === 'agy2') {
        return {
          supported: true,
          ok: true,
          agent,
          type: 'antigravity',
          source: 'agy-cli',
          plan: 'pro',
          windows: [{ name: '5-hour', usedPct: 20, remainingPct: 80 }],
          formatted: 'Antigravity 配额（agy2）',
        };
      }
      if (agent === 'antigravity-missing') {
        return { supported: true, ok: false, agent, type: 'antigravity', error: 'agy CLI is not installed on this host' };
      }
      if (agent === 'antigravity-fail') {
        return { supported: true, ok: false, agent, type: 'antigravity', error: 'Authentication required' };
      }
      return { supported: false, ok: false, agent, type: agent, error: 'Unsupported' };
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const okRes = await fetch(`${base}/agents/agy2/usage`);
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get('cache-control'), 'no-store');
  const okBody = await okRes.json() as { ok: boolean; plan: string };
  assert.equal(okBody.ok, true);
  assert.equal(okBody.plan, 'pro');

  const unsupportedRes = await fetch(`${base}/agents/codex/usage`);
  assert.equal(unsupportedRes.status, 404);

  const missingRes = await fetch(`${base}/agents/antigravity-missing/usage`);
  assert.equal(missingRes.status, 503);

  const failRes = await fetch(`${base}/agents/antigravity-fail/usage`);
  assert.equal(failRes.status, 502);

  const invalidRes = await fetch(`${base}/agents/bad%20agent/usage`);
  assert.equal(invalidRes.status, 400);
});

test('parseAgyUsageOutput extracts nested command.data.groups[].buckets[] and skips disabled buckets', () => {
  const report = parseAgyUsageOutput('agy2', JSON.stringify({
    conversation_id: '',
    status: 'SUCCESS',
    response: 'Gemini Models\tWeekly Limit Remaining\t98%\t2026-12-20T08:22:54Z',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0.9773116707801819,
                reset_time: '2026-12-20T08:22:54Z',
              },
              {
                id: 'gemini-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: 0.9292469620704651,
                reset_time: '2026-12-13T15:23:02Z',
              },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              {
                id: '3p-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0,
                reset_time: '2026-12-16T10:26:51Z',
              },
              {
                id: '3p-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                disabled: true,
                remaining_fraction: 1,
              },
            ],
          },
        ],
      },
    },
  }));

  assert.equal(report.supported, true);
  assert.equal(report.ok, true);
  assert.equal(report.windows?.length, 3);
  assert.deepEqual(report.windows?.[0], {
    name: 'Weekly Limit Remaining',
    scope: 'Gemini Models',
    usedPct: 2.3,
    remainingPct: 97.7,
    resetsAt: '2026-12-20T08:22:54Z',
  });
  assert.deepEqual(report.windows?.[2], {
    name: 'Weekly Limit Remaining',
    scope: 'Claude and GPT models',
    usedPct: 100,
    remainingPct: 0,
    resetsAt: '2026-12-16T10:26:51Z',
  });
  assert.match(report.formatted ?? '', /Weekly Limit Remaining \(Gemini Models\)/);
  assert.match(report.formatted ?? '', /剩余 97\.7%/);
  assert.match(report.formatted ?? '', /Claude and GPT models/);
  assert.doesNotMatch(report.formatted ?? '', /Five Hour Limit Remaining \(Claude and GPT models\)/);
});
