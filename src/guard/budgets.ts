/**
 * Bounded request/token/time budgets for the opt-in review profile (#121).
 *
 * Token counts used for enforcement are deterministic estimates (chars / 4) and
 * are reported separately from provider-supplied usage, which may be absent.
 */

import { ProviderError } from './providers';
import type { ProviderName, ProviderUsage } from './providers';
import type { ReviewBudgets, ReviewUsageSummary } from './types';

export class ReviewBudgetError extends Error {
  readonly code = 'budget-exceeded';
  readonly limit: keyof ReviewBudgets;

  constructor(limit: keyof ReviewBudgets, message: string) {
    super(message);
    this.name = 'ReviewBudgetError';
    this.limit = limit;
  }
}

/** Deterministic estimate used for budget enforcement, never presented as provider usage. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export function estimateCallInputTokens(systemPrompt: string, userPrompt: string): number {
  return estimateTokens(systemPrompt) + estimateTokens(userPrompt);
}

export interface BudgetCallInfo {
  provider: ProviderName;
  attempt: number;
  systemPrompt: string;
  userPrompt: string;
}

export class ReviewBudgetTracker {
  private readonly budgets: ReviewBudgets;
  private readonly signal?: AbortSignal;
  private requestsUsed = 0;
  private estimatedInputTotal = 0;
  private reportingCalls = 0;
  private providerInputTotal = 0;
  private providerOutputTotal = 0;
  private hasProviderInput = false;
  private hasProviderOutput = false;

  constructor(budgets: ReviewBudgets, signal?: AbortSignal) {
    this.budgets = budgets;
    this.signal = signal;
  }

  /** Throws before a request (including retries) that would exceed a budget. */
  beforeCall(info: BudgetCallInfo): void {
    if (this.signal?.aborted) {
      throw new ProviderError('cancelled', info.provider, `Provider call cancelled (${info.provider}).`);
    }

    const input = estimateCallInputTokens(info.systemPrompt, info.userPrompt);
    if (input > this.budgets.maxInputTokensPerCall) {
      throw new ReviewBudgetError(
        'maxInputTokensPerCall',
        `Review budget exceeded: estimated input for request ${this.requestsUsed + 1} is ${input} tokens, ` +
        `above maxInputTokensPerCall ${this.budgets.maxInputTokensPerCall}. ` +
        'Reduce the change or raise the budget explicitly.',
      );
    }
    if (this.requestsUsed + 1 > this.budgets.maxRequests) {
      throw new ReviewBudgetError(
        'maxRequests',
        `Review budget exceeded: request ${this.requestsUsed + 1} would exceed maxRequests ${this.budgets.maxRequests}.`,
      );
    }
    if (this.estimatedInputTotal + input > this.budgets.maxTotalInputTokens) {
      throw new ReviewBudgetError(
        'maxTotalInputTokens',
        `Review budget exceeded: estimated total input would be ${this.estimatedInputTotal + input} tokens ` +
        `(request ${this.requestsUsed + 1}), above maxTotalInputTokens ${this.budgets.maxTotalInputTokens}.`,
      );
    }

    this.requestsUsed += 1;
    this.estimatedInputTotal += input;
  }

  recordUsage(usage: ProviderUsage): void {
    if (usage.available) {
      this.reportingCalls += 1;
      if (typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens)) {
        this.hasProviderInput = true;
        this.providerInputTotal += usage.inputTokens;
      }
      if (typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens)) {
        this.hasProviderOutput = true;
        this.providerOutputTotal += usage.outputTokens;
      }
    }
  }

  snapshot(): ReviewUsageSummary {
    const requests = this.requestsUsed;
    const providerUsageAvailable = this.reportingCalls > 0;
    const providerUsageComplete = requests > 0 && this.reportingCalls === requests;
    let source: ReviewUsageSummary['source'];
    let note: string;
    if (requests === 0) {
      source = 'none';
      note = 'No provider requests were made.';
    } else if (this.reportingCalls === 0) {
      source = 'estimated';
      note = 'Input tokens estimated from prompt size (chars/4); provider did not report usage.';
    } else if (providerUsageComplete) {
      source = 'provider';
      note = 'Input tokens estimated for budget enforcement; provider reported usage for every request.';
    } else {
      source = 'mixed';
      note = 'Input tokens estimated for budget enforcement; provider reported usage for some requests.';
    }

    return {
      requests,
      estimatedInputTokens: this.estimatedInputTotal,
      providerUsageAvailable,
      providerUsageComplete,
      ...(this.hasProviderInput ? { providerInputTokens: this.providerInputTotal } : {}),
      ...(this.hasProviderOutput ? { providerOutputTokens: this.providerOutputTotal } : {}),
      source,
      note,
    };
  }
}
