/**
 * RSI 连续无收益指数休眠 + 日/月预算熔断护栏。
 *
 * These cases are written to fail on a broken guard, not to describe the happy path: a missed sleep,
 * a wrong backoff rung, a budget that never trips, a period that does not reset, a corrupted state
 * silently reset, or an unsafe roleId slipping through all have to turn red here.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import {
  EVOLUTION_STATUS_LABELS,
  EvolutionGuardError,
  evaluateEvolutionGuard,
  evolutionGuardPolicySchema,
  evolutionGuardStatePath,
  loadEvolutionGuardState,
  recordEvolutionAttempt,
  wakeEvolutionGuard,
} from '../src/rsi/evolution-guard.js';

const exec = promisify(execFile);
const repoRoot = resolve(import.meta.dirname, '../../..');
const cli = join(repoRoot, 'packages/service/bin/acp-service.ts');
const DAY = 86_400_000;

async function runCli(args: string[]): Promise<{ stdout: string; stderr: string }> {
  const result = await exec(process.execPath, ['--import', 'tsx', cli, ...args], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  return { stdout: String(result.stdout), stderr: String(result.stderr) };
}

async function tempDir(t: TestContext, prefix = 'rsi-evolution-guard-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const base = (): Date => new Date('2026-12-01T00:00:00.000Z');

test('status labels follow the glossary and the policy fills its defaults', () => {
  assert.deepEqual(EVOLUTION_STATUS_LABELS, { monitor: '监测中', optimize: '优化中', gray: '灰度中', sleeping: '休眠中' });

  const policy = evolutionGuardPolicySchema.parse({});
  assert.equal(policy.maxNoGainStreak, 3);
  assert.deepEqual(policy.backoffDays, [1, 3, 7, 14]);
  assert.equal(policy.dailyTokenLimit, undefined);
  assert.equal(policy.monthlyRunLimit, undefined);

  assert.equal(evolutionGuardPolicySchema.safeParse({ maxNoGainStreak: 0 }).success, false, 'a zero threshold is refused');
  assert.equal(evolutionGuardPolicySchema.safeParse({ backoffDays: [] }).success, false, 'an empty ladder is refused');
  assert.equal(evolutionGuardPolicySchema.safeParse({ dailyTokenLimit: -5 }).success, false, 'a negative budget is refused');
  assert.equal(evolutionGuardPolicySchema.safeParse({ unknownKnob: true }).success, false, 'an unknown knob is refused');
});

test('a role with no state file starts in monitor with empty usage', async t => {
  const dir = await tempDir(t);
  const state = await loadEvolutionGuardState(dir, 'fresh-role');
  assert.equal(state.roleId, 'fresh-role');
  assert.equal(state.status, 'monitor');
  assert.equal(state.noGainStreak, 0);
  assert.equal(state.sleepLevel, 0);
  assert.deepEqual(state.usage, { daily: {}, monthly: {} });
  assert.deepEqual(state.history, []);
});

test('three consecutive no-gain attempts put the guard to sleep on the first rung', async t => {
  const dir = await tempDir(t);
  const clock = base();
  const now = (): Date => clock;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const state = await recordEvolutionAttempt({ stateDir: dir, roleId: 'pr-delivery', gained: false, tokensUsed: 10, now });
    assert.equal(state.status, 'monitor', `attempt ${attempt} is below the threshold`);
    assert.equal(state.noGainStreak, attempt);
    assert.equal(state.sleepUntil, undefined);
  }

  const third = await recordEvolutionAttempt({ stateDir: dir, roleId: 'pr-delivery', gained: false, tokensUsed: 10, now });
  assert.equal(third.status, 'sleeping');
  assert.equal(third.noGainStreak, 3);
  assert.equal(third.sleepLevel, 1, 'the ladder advanced to the next rung after the first sleep');
  assert.equal(third.sleepUntil, new Date(clock.getTime() + 1 * DAY).toISOString(), 'the first trip backs off one day');

  const reloaded = await loadEvolutionGuardState(dir, 'pr-delivery');
  assert.equal(reloaded.status, 'sleeping', 'the sleep reached disk');
  assert.equal(reloaded.sleepUntil, third.sleepUntil);
  assert.equal(reloaded.history.length, 3, 'each attempt is kept for audit');
});

test('repeated failures climb the 1→3→7→14 day ladder and then repeat the last rung', async t => {
  const dir = await tempDir(t);
  let clock = base();
  const now = (): Date => clock;

  for (let i = 0; i < 3; i += 1) await recordEvolutionAttempt({ stateDir: dir, roleId: 'r', gained: false, tokensUsed: 0, now });
  let state = await loadEvolutionGuardState(dir, 'r');
  const observed = [Math.round((Date.parse(state.sleepUntil!) - clock.getTime()) / DAY)];

  for (let rung = 1; rung < 5; rung += 1) {
    clock = new Date(Date.parse(state.sleepUntil!) + 1000); // let the current backoff elapse
    state = await recordEvolutionAttempt({ stateDir: dir, roleId: 'r', gained: false, tokensUsed: 0, now });
    assert.equal(state.status, 'sleeping');
    observed.push(Math.round((Date.parse(state.sleepUntil!) - clock.getTime()) / DAY));
  }

  assert.deepEqual(observed, [1, 3, 7, 14, 14], 'the ladder caps at its last rung instead of growing forever');
  assert.equal(state.sleepLevel, 3, 'the sleep level stops at the last index');
});

test('a sleeping guard blocks until its backoff ends, then wakes naturally', async t => {
  const dir = await tempDir(t);
  const clock = base();
  const now = (): Date => clock;
  for (let i = 0; i < 3; i += 1) await recordEvolutionAttempt({ stateDir: dir, roleId: 'r', gained: false, tokensUsed: 0, now });
  const state = await loadEvolutionGuardState(dir, 'r');

  const before = evaluateEvolutionGuard(state, {}, new Date(Date.parse(state.sleepUntil!) - 1000));
  assert.equal(before.allowed, false);
  assert.equal(before.status, 'sleeping');
  assert.equal(before.statusLabel, '休眠中');
  assert.equal(before.reason, 'sleeping');
  assert.equal(before.retryAfterAt, state.sleepUntil);

  const after = evaluateEvolutionGuard(state, {}, new Date(Date.parse(state.sleepUntil!) + 1000));
  assert.equal(after.allowed, true, 'the guard is not allowed to stay asleep forever');
  assert.equal(after.status, 'monitor');
  assert.equal(after.statusLabel, '监测中');
  assert.equal(after.reason, undefined);
});

test('a manual wake returns to monitor, clears the streak, and keeps the budget ledger', async t => {
  const dir = await tempDir(t);
  const clock = base();
  const now = (): Date => clock;

  await recordEvolutionAttempt({ stateDir: dir, roleId: 'r', gained: true, tokensUsed: 40, runCount: 2, now });
  for (let i = 0; i < 3; i += 1) await recordEvolutionAttempt({ stateDir: dir, roleId: 'r', gained: false, tokensUsed: 5, now });

  const sleeping = await loadEvolutionGuardState(dir, 'r');
  assert.equal(sleeping.status, 'sleeping');
  assert.deepEqual(sleeping.usage.daily['2026-12-01'], { tokens: 55, runs: 5 });

  const woke = await wakeEvolutionGuard({ stateDir: dir, roleId: 'r', reason: '人工放行', now });
  assert.equal(woke.status, 'monitor');
  assert.equal(woke.noGainStreak, 0);
  assert.equal(woke.sleepLevel, 0);
  assert.equal(woke.sleepUntil, undefined);
  assert.deepEqual(woke.usage.daily['2026-12-01'], { tokens: 55, runs: 5 }, 'waking must not rewrite the usage ledger');
  assert.deepEqual(woke.usage.monthly['2026-12'], { tokens: 55, runs: 5 });
  assert.equal(woke.history.at(-1)?.event, 'wake', 'the wake is recorded for audit');
});

test('each daily/monthly token and run budget trips the matching reason', async t => {
  const tripping = async (
    policy: Record<string, number>,
    tokensUsed: number,
    runCount: number,
    reason: string,
  ): Promise<ReturnType<typeof evaluateEvolutionGuard>> => {
    const dir = await tempDir(t);
    const clock = base();
    const now = (): Date => clock;
    const state = await recordEvolutionAttempt({ stateDir: dir, roleId: 'r', gained: true, tokensUsed, runCount, now, policy });
    const evaluation = evaluateEvolutionGuard(state, policy, clock);
    assert.equal(evaluation.allowed, false, `${reason} must block`);
    assert.equal(evaluation.reason, reason);
    return evaluation;
  };

  const dailyToken = await tripping({ dailyTokenLimit: 10 }, 10, 1, 'daily_token_budget_exceeded');
  assert.equal(dailyToken.remaining.dailyTokens, 0);
  const monthlyToken = await tripping({ monthlyTokenLimit: 10 }, 10, 1, 'monthly_token_budget_exceeded');
  assert.equal(monthlyToken.remaining.monthlyTokens, 0);
  const dailyRun = await tripping({ dailyRunLimit: 1 }, 0, 1, 'daily_run_budget_exceeded');
  assert.equal(dailyRun.remaining.dailyRuns, 0);
  const monthlyRun = await tripping({ monthlyRunLimit: 1 }, 0, 1, 'monthly_run_budget_exceeded');
  assert.equal(monthlyRun.remaining.monthlyRuns, 0);
});

test('daily and monthly buckets reset on a new UTC day / month', async t => {
  const dir = await tempDir(t);
  let clock = base(); // 2026-12-01
  const now = (): Date => clock;
  const policy = { dailyTokenLimit: 10, monthlyTokenLimit: 15 };

  await recordEvolutionAttempt({ stateDir: dir, roleId: 'r', gained: true, tokensUsed: 10, now, policy });
  let state = await loadEvolutionGuardState(dir, 'r');
  let evaluation = evaluateEvolutionGuard(state, policy, clock);
  assert.equal(evaluation.allowed, false);
  assert.equal(evaluation.reason, 'daily_token_budget_exceeded');
  assert.equal(evaluation.remaining.dailyTokens, 0);
  assert.equal(evaluation.remaining.monthlyTokens, 5);

  // The next UTC day resets only the daily bucket; the month keeps accumulating.
  clock = new Date('2026-12-02T00:00:00.000Z');
  evaluation = evaluateEvolutionGuard(state, policy, clock);
  assert.equal(evaluation.allowed, true, 'a fresh day restores the daily budget');
  assert.equal(evaluation.remaining.dailyTokens, 10);

  await recordEvolutionAttempt({ stateDir: dir, roleId: 'r', gained: true, tokensUsed: 5, now, policy });
  state = await loadEvolutionGuardState(dir, 'r');
  evaluation = evaluateEvolutionGuard(state, policy, clock);
  assert.equal(evaluation.allowed, false, 'the month is now exhausted');
  assert.equal(evaluation.reason, 'monthly_token_budget_exceeded');

  // A new UTC month resets the monthly bucket as well.
  clock = new Date('2027-01-01T00:00:00.000Z');
  evaluation = evaluateEvolutionGuard(state, policy, clock);
  assert.equal(evaluation.allowed, true);
  assert.equal(evaluation.remaining.monthlyTokens, 15);
  assert.equal(evaluation.remaining.dailyTokens, 10);
});

test('an unsafe roleId is rejected before any file is written', async t => {
  const dir = await tempDir(t);
  for (const bad of ['../evil', 'a/b', 'a\\b', '.hidden', '..', '', '   ']) {
    await assert.rejects(
      recordEvolutionAttempt({ stateDir: dir, roleId: bad, gained: true, tokensUsed: 0, now: () => base() }),
      EvolutionGuardError,
      `roleId ${JSON.stringify(bad)} must be refused`,
    );
  }
  assert.equal(evolutionGuardStatePath(dir, 'pr-delivery'), join(dir, 'pr-delivery.json'));
  assert.deepEqual(await readdir(dir), [], 'no file is written for a rejected roleId');
  await assert.rejects(loadEvolutionGuardState(dir, '../evil'), EvolutionGuardError);
});

test('a symlinked state file is refused rather than read or overwritten', async t => {
  const dir = await tempDir(t);
  const real = join(dir, 'real.json');
  await writeFile(real, '{"roleId":"r"}\n');
  await symlink(real, evolutionGuardStatePath(dir, 'r'));

  await assert.rejects(loadEvolutionGuardState(dir, 'r'), /symlink/);
  await assert.rejects(wakeEvolutionGuard({ stateDir: dir, roleId: 'r', now: () => base() }), /symlink/);
});

test('a corrupted state file fails closed instead of being reset', async t => {
  const dir = await tempDir(t);
  const file = evolutionGuardStatePath(dir, 'r');

  await writeFile(file, 'not json\n');
  await assert.rejects(loadEvolutionGuardState(dir, 'r'), /not valid JSON/);
  await assert.rejects(recordEvolutionAttempt({ stateDir: dir, roleId: 'r', gained: true, tokensUsed: 0, now: () => base() }), /not valid JSON/);
  assert.equal(await readFile(file, 'utf8'), 'not json\n', 'the damaged bytes are left exactly as they were');

  // Valid JSON that violates the schema is corruption too, not a blank slate.
  await writeFile(file, JSON.stringify({
    roleId: 'r', status: 'sleeping', noGainStreak: 0, sleepLevel: 0, history: [], usage: { daily: {}, monthly: {} }, surprise: 1,
  }));
  await assert.rejects(loadEvolutionGuardState(dir, 'r'), /corrupted/);
});

test('history keeps only the latest 50 entries and an atomic write leaves no temp file', async t => {
  const dir = await tempDir(t);
  const clock = base();
  const now = (): Date => clock;
  for (let i = 0; i < 60; i += 1) await recordEvolutionAttempt({ stateDir: dir, roleId: 'r', gained: true, tokensUsed: 0, now });

  const state = await loadEvolutionGuardState(dir, 'r');
  assert.equal(state.history.length, 50, 'history is truncated to the last 50 entries');
  assert.equal(state.status, 'monitor');
  assert.deepEqual((await readdir(dir)).filter(name => name.includes('.tmp')), [], 'the atomic write leaves no temporary file behind');
});

test('acp-service rsi guard status|record|wake works end to end with --json', async t => {
  const dir = await tempDir(t, 'rsi-evolution-guard-cli-');

  const recorded = JSON.parse((await runCli(['rsi', 'guard', 'record', '--role-id', 'pr-delivery', '--state-dir', dir,
    '--gained', 'false', '--tokens-used', '30', '--json'])).stdout) as {
    state: { roleId: string; status: string; noGainStreak: number; usage: { daily: Record<string, { tokens: number }> } };
    evaluation: { allowed: boolean; status: string; statusLabel: string };
  };
  assert.equal(recorded.state.roleId, 'pr-delivery');
  assert.equal(recorded.state.status, 'monitor');
  assert.equal(recorded.state.noGainStreak, 1);
  assert.equal(recorded.evaluation.allowed, true);
  assert.equal(recorded.evaluation.statusLabel, '监测中');

  const status = JSON.parse((await runCli(['rsi', 'guard', 'status', '--role-id', 'pr-delivery', '--state-dir', dir, '--json'])).stdout) as {
    evaluation: { status: string; statusLabel: string };
  };
  assert.equal(status.evaluation.status, 'monitor');
  assert.equal(status.evaluation.statusLabel, '监测中');

  const woken = JSON.parse((await runCli(['rsi', 'guard', 'wake', '--role-id', 'pr-delivery', '--state-dir', dir, '--reason', '人工复核', '--json'])).stdout) as {
    state: { status: string; noGainStreak: number };
  };
  assert.equal(woken.state.status, 'monitor');
  assert.equal(woken.state.noGainStreak, 0);

  // A run budget of one trips on the very attempt that consumes it.
  const budgetDir = await tempDir(t, 'rsi-evolution-guard-cli-budget-');
  const tripped = JSON.parse((await runCli(['rsi', 'guard', 'record', '--role-id', 'r', '--state-dir', budgetDir,
    '--gained', 'true', '--daily-run-limit', '1', '--json'])).stdout) as { evaluation: { allowed: boolean; reason?: string } };
  assert.equal(tripped.evaluation.allowed, false);
  assert.equal(tripped.evaluation.reason, 'daily_run_budget_exceeded');

  const human = await runCli(['rsi', 'guard', 'status', '--role-id', 'pr-delivery', '--state-dir', dir]);
  assert.match(human.stdout, /监测中/);

  await assert.rejects(runCli(['rsi', 'guard', 'status', '--role-id', '../evil', '--state-dir', dir, '--json']),
    (error: NodeJS.ErrnoException & { stderr?: string }) => {
      assert.notEqual(error.code, 0, 'an unsafe roleId must not exit 0');
      assert.match(String(error.stderr), /invalid roleId/);
      return true;
    });
  await assert.rejects(runCli(['rsi', 'guard', 'record', '--role-id', 'r', '--state-dir', dir]),
    (error: NodeJS.ErrnoException & { stderr?: string }) => {
      assert.notEqual(error.code, 0, 'a missing --gained must not exit 0');
      assert.match(String(error.stderr), /--gained <true\|false> is required/);
      return true;
    });
});
