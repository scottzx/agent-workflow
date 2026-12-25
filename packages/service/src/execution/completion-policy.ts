/**
 * Layered turn-completion attribution and policy engine (PR 2 / P1).
 *
 * Separates two concerns cleanly:
 *   1. **Factual attribution** (`classifyTurnCompletionAttribution`) — what actually happened when
 *      a turn ended without advancing automatically (explicit submit, background work still running,
 *      provider error, empty/truncated turn, missing explicit submit, or normal turn end).
 *   2. **Layered policy resolution** (`resolveCompletionPolicy`) — merges defaults across:
 *      `DEFAULT_COMPLETION_POLICY` <- role `profile.json` <- dispatch / todo / workflow <- step.
 *   3. **Pure action selection** (`decideCompletionAction`) — picks `complete`, `keep_working`,
 *      `nudge`, `fallback_model`, `retry`, `block`, or `fail` without performing any I/O.
 */
import { z } from 'zod';
import type { ExplicitSubmitStatus } from './explicit-submit.js';

export const TURN_COMPLETION_ATTRIBUTIONS = [
  'explicit_completed',
  'explicit_waiting',
  'explicit_blocked',
  'background_pending',
  'provider_error',
  'empty_or_truncated',
  'missing_submit',
  'normal_turn_end',
] as const;

export type TurnCompletionAttribution = (typeof TURN_COMPLETION_ATTRIBUTIONS)[number];

export const ON_BACKGROUND_PENDING_MODES = ['keep_running', 'wait_then_nudge', 'fail'] as const;
export const ON_MISSING_SUBMIT_MODES = ['nudge_then_block', 'nudge_then_accept', 'nudge_then_fail', 'accept', 'fail'] as const;
export const ON_PROVIDER_ERROR_MODES = ['fallback_model', 'retry', 'fail', 'block'] as const;
export const ON_EMPTY_TURN_MODES = ['nudge_then_fail', 'retry', 'fail'] as const;

const completionPolicyFields = {
  onBackgroundPending: z.enum(ON_BACKGROUND_PENDING_MODES),
  backgroundIdleTimeoutMs: z.number().int().min(30_000).max(24 * 60 * 60 * 1000),
  onMissingSubmit: z.enum(ON_MISSING_SUBMIT_MODES),
  missingSubmitMaxNudges: z.number().int().min(0).max(5),
  onProviderError: z.enum(ON_PROVIDER_ERROR_MODES),
  providerErrorMaxRetries: z.number().int().min(0).max(3),
  onEmptyTurn: z.enum(ON_EMPTY_TURN_MODES),
  emptyTurnMaxNudges: z.number().int().min(0).max(3),
};

export const completionPolicyPatchSchema = z.object({
  onBackgroundPending: completionPolicyFields.onBackgroundPending.optional(),
  backgroundIdleTimeoutMs: completionPolicyFields.backgroundIdleTimeoutMs.optional(),
  onMissingSubmit: completionPolicyFields.onMissingSubmit.optional(),
  missingSubmitMaxNudges: completionPolicyFields.missingSubmitMaxNudges.optional(),
  onProviderError: completionPolicyFields.onProviderError.optional(),
  providerErrorMaxRetries: completionPolicyFields.providerErrorMaxRetries.optional(),
  onEmptyTurn: completionPolicyFields.onEmptyTurn.optional(),
  emptyTurnMaxNudges: completionPolicyFields.emptyTurnMaxNudges.optional(),
}).strict();

export type CompletionPolicyPatch = z.infer<typeof completionPolicyPatchSchema>;

export const completionPolicySchema = z.object({
  onBackgroundPending: completionPolicyFields.onBackgroundPending.default('keep_running'),
  backgroundIdleTimeoutMs: completionPolicyFields.backgroundIdleTimeoutMs.default(1_200_000),
  onMissingSubmit: completionPolicyFields.onMissingSubmit.default('nudge_then_block'),
  missingSubmitMaxNudges: completionPolicyFields.missingSubmitMaxNudges.default(1),
  onProviderError: completionPolicyFields.onProviderError.default('fallback_model'),
  providerErrorMaxRetries: completionPolicyFields.providerErrorMaxRetries.default(1),
  onEmptyTurn: completionPolicyFields.onEmptyTurn.default('nudge_then_fail'),
  emptyTurnMaxNudges: completionPolicyFields.emptyTurnMaxNudges.default(1),
}).strict();

export type CompletionPolicy = z.infer<typeof completionPolicySchema>;

export const DEFAULT_COMPLETION_POLICY: CompletionPolicy = Object.freeze({
  onBackgroundPending: 'keep_running',
  backgroundIdleTimeoutMs: 1_200_000,
  onMissingSubmit: 'nudge_then_block',
  missingSubmitMaxNudges: 1,
  onProviderError: 'fallback_model',
  providerErrorMaxRetries: 1,
  onEmptyTurn: 'nudge_then_fail',
  emptyTurnMaxNudges: 1,
});

/**
 * Merge policy layers from lowest to highest precedence (typically: role default -> dispatch/todo/
 * workflow -> step). Only explicitly defined keys override lower layers.
 */
export function resolveCompletionPolicy(...layers: Array<CompletionPolicyPatch | undefined>): CompletionPolicy {
  const merged: CompletionPolicy = { ...DEFAULT_COMPLETION_POLICY };
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.onBackgroundPending !== undefined) merged.onBackgroundPending = layer.onBackgroundPending;
    if (layer.backgroundIdleTimeoutMs !== undefined) merged.backgroundIdleTimeoutMs = layer.backgroundIdleTimeoutMs;
    if (layer.onMissingSubmit !== undefined) merged.onMissingSubmit = layer.onMissingSubmit;
    if (layer.missingSubmitMaxNudges !== undefined) merged.missingSubmitMaxNudges = layer.missingSubmitMaxNudges;
    if (layer.onProviderError !== undefined) merged.onProviderError = layer.onProviderError;
    if (layer.providerErrorMaxRetries !== undefined) merged.providerErrorMaxRetries = layer.providerErrorMaxRetries;
    if (layer.onEmptyTurn !== undefined) merged.onEmptyTurn = layer.onEmptyTurn;
    if (layer.emptyTurnMaxNudges !== undefined) merged.emptyTurnMaxNudges = layer.emptyTurnMaxNudges;
  }
  return merged;
}

export interface TurnCompletionAttributionInput {
  submitMode?: 'turn_end' | 'explicit_submit' | 'ticket_submit';
  explicitStatus?: ExplicitSubmitStatus;
  ticketReady?: boolean;
  hasProviderError?: boolean;
  backgroundTasksPending?: boolean;
  hasActiveChildJobs?: boolean;
  emptyTurn?: boolean;
  truncated?: boolean;
}

/**
 * Strictly factual attribution of why a turn ended.
 * Precedence: explicit submission -> provider error -> active background work -> empty/truncated
 * -> missing required submit -> normal turn end.
 */
export function classifyTurnCompletionAttribution(input: TurnCompletionAttributionInput): TurnCompletionAttribution {
  if (input.explicitStatus === 'completed') return 'explicit_completed';
  if (input.explicitStatus === 'blocked') return 'explicit_blocked';
  if (input.explicitStatus === 'waiting') return 'explicit_waiting';
  if (input.hasProviderError) return 'provider_error';
  if (input.backgroundTasksPending || input.hasActiveChildJobs) return 'background_pending';
  if (input.emptyTurn || input.truncated) return 'empty_or_truncated';
  if (input.submitMode === 'explicit_submit') return 'missing_submit';
  if (input.submitMode === 'ticket_submit' && input.ticketReady === false) return 'missing_submit';
  return 'normal_turn_end';
}

export type CompletionDecision =
  | { kind: 'complete'; source: 'explicit_submit' | 'turn_end' | 'accepted_fallback'; summary?: string }
  | { kind: 'keep_working'; reason: 'background_pending' | 'explicit_waiting'; nudgeAfterMs?: number }
  | { kind: 'nudge'; reason: 'missing_submit' | 'empty_or_truncated' | 'background_idle_timeout'; prompt: string; nextNudgeCount: number }
  | { kind: 'fallback_model'; reason: 'provider_error' }
  | { kind: 'retry'; reason: 'provider_error' | 'empty_or_truncated'; nextRetryCount: number }
  | { kind: 'block'; reason: 'missing_submit' | 'explicit_blocked' | 'provider_error'; detail: string }
  | { kind: 'fail'; reason: 'missing_submit' | 'provider_error' | 'empty_or_truncated' | 'background_pending'; detail: string };

export interface CompletionDecisionInput {
  attribution: TurnCompletionAttribution;
  policy: CompletionPolicy;
  nudgesUsed?: number;
  retriesUsed?: number;
  hasFallbackRoute?: boolean;
  elapsedSinceBackgroundWaitMs?: number;
  explicitSummary?: string;
  errorDetail?: string;
  submitMode?: 'turn_end' | 'explicit_submit' | 'ticket_submit';
}

const MISSING_SUBMIT_NUDGE_PROMPT = '本轮结束前尚未调用显式交卷工具。如果任务已完成，请调用 `task_submit`（填写 summary 摘要并保持 status="completed"）；若仍在等待后台任务或子任务，请调用 `task_submit` 并设置 status="waiting"；若受阻需人工介入，请设置 status="blocked"。';
const MISSING_TICKET_NUDGE_PROMPT = '本步要求先完成任务单并调用 `ticket_submit` 交卷，再用同一会话结束本轮。';
const EMPTY_TURN_NUDGE_PROMPT = '上一轮结束时未检测到任何输出或工具活动，请确认任务状态：继续完成工作，或在完成后输出明确结论（如启用显式交卷请调用 `task_submit`）。';
const BACKGROUND_IDLE_NUDGE_PROMPT = '后台任务或子任务等待时间已超过配置阈值，请核查其最新状态；若已完成请收尾交卷（`task_submit`），若卡住请说明阻因并标记 status="blocked"。';

export function decideCompletionAction(input: CompletionDecisionInput): CompletionDecision {
  const { attribution, policy } = input;
  const nudgesUsed = Math.max(0, input.nudgesUsed ?? 0);
  const retriesUsed = Math.max(0, input.retriesUsed ?? 0);
  const summary = input.explicitSummary?.trim() || undefined;

  switch (attribution) {
    case 'explicit_completed':
      return { kind: 'complete', source: 'explicit_submit', ...(summary ? { summary } : {}) };
    case 'normal_turn_end':
      return { kind: 'complete', source: 'turn_end' };
    case 'explicit_waiting':
      return {
        kind: 'keep_working',
        reason: 'explicit_waiting',
        ...(policy.onBackgroundPending === 'wait_then_nudge' ? { nudgeAfterMs: policy.backgroundIdleTimeoutMs } : {}),
      };
    case 'explicit_blocked':
      return {
        kind: 'block',
        reason: 'explicit_blocked',
        detail: summary ?? '执行者已通过显式交卷报告受阻，等待处理。',
      };
    case 'background_pending': {
      if (policy.onBackgroundPending === 'fail') {
        return { kind: 'fail', reason: 'background_pending', detail: '后台任务仍在运行，策略禁止未收尾挂起。' };
      }
      if (policy.onBackgroundPending === 'wait_then_nudge') {
        const elapsed = input.elapsedSinceBackgroundWaitMs ?? 0;
        if (elapsed >= policy.backgroundIdleTimeoutMs && nudgesUsed < 1) {
          return {
            kind: 'nudge',
            reason: 'background_idle_timeout',
            prompt: BACKGROUND_IDLE_NUDGE_PROMPT,
            nextNudgeCount: nudgesUsed + 1,
          };
        }
        return { kind: 'keep_working', reason: 'background_pending', nudgeAfterMs: policy.backgroundIdleTimeoutMs };
      }
      return { kind: 'keep_working', reason: 'background_pending' };
    }
    case 'provider_error': {
      const detail = input.errorDetail?.trim() || 'Provider execution failed.';
      if (policy.onProviderError === 'fallback_model') {
        if (input.hasFallbackRoute) return { kind: 'fallback_model', reason: 'provider_error' };
        return { kind: 'fail', reason: 'provider_error', detail };
      }
      if (policy.onProviderError === 'retry') {
        if (retriesUsed < policy.providerErrorMaxRetries) {
          return { kind: 'retry', reason: 'provider_error', nextRetryCount: retriesUsed + 1 };
        }
        return { kind: 'fail', reason: 'provider_error', detail };
      }
      if (policy.onProviderError === 'block') {
        return { kind: 'block', reason: 'provider_error', detail };
      }
      return { kind: 'fail', reason: 'provider_error', detail };
    }
    case 'empty_or_truncated': {
      const detail = input.errorDetail?.trim() || '轮次结束时输出为空或被截断。';
      if (policy.onEmptyTurn === 'nudge_then_fail') {
        if (nudgesUsed < policy.emptyTurnMaxNudges) {
          return {
            kind: 'nudge',
            reason: 'empty_or_truncated',
            prompt: EMPTY_TURN_NUDGE_PROMPT,
            nextNudgeCount: nudgesUsed + 1,
          };
        }
        return { kind: 'fail', reason: 'empty_or_truncated', detail };
      }
      if (policy.onEmptyTurn === 'retry') {
        if (retriesUsed < Math.max(1, policy.emptyTurnMaxNudges)) {
          return { kind: 'retry', reason: 'empty_or_truncated', nextRetryCount: retriesUsed + 1 };
        }
        return { kind: 'fail', reason: 'empty_or_truncated', detail };
      }
      return { kind: 'fail', reason: 'empty_or_truncated', detail };
    }
    case 'missing_submit': {
      const prompt = input.submitMode === 'ticket_submit' ? MISSING_TICKET_NUDGE_PROMPT : MISSING_SUBMIT_NUDGE_PROMPT;
      const detail = input.submitMode === 'ticket_submit'
        ? '执行者未在限次内完成 ticket_submit 交卷。'
        : '执行者未在限次内调用显式交卷工具 task_submit。';
      if (policy.onMissingSubmit === 'accept') {
        return { kind: 'complete', source: 'accepted_fallback' };
      }
      if (policy.onMissingSubmit === 'fail') {
        return { kind: 'fail', reason: 'missing_submit', detail };
      }
      if (nudgesUsed < policy.missingSubmitMaxNudges) {
        return {
          kind: 'nudge',
          reason: 'missing_submit',
          prompt,
          nextNudgeCount: nudgesUsed + 1,
        };
      }
      if (policy.onMissingSubmit === 'nudge_then_accept') {
        return { kind: 'complete', source: 'accepted_fallback' };
      }
      if (policy.onMissingSubmit === 'nudge_then_fail') {
        return { kind: 'fail', reason: 'missing_submit', detail };
      }
      return { kind: 'block', reason: 'missing_submit', detail };
    }
  }
}
