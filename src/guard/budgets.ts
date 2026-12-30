/**
 * Bounded request/token/time budgets for the opt-in review profile (#121).
 *
 * Token counts used for enforcement are deterministic estimates (chars / 4) and
 * are reported separately from provider-supplied usage, which may be absent.
 */

import { ProviderError } from './providers';
import type { ProviderName, ProviderPurpose, ProviderUsage } from './providers';
import type { ReviewBudgets, ReviewUsageSummary } from './types';

export interface VerificationBudgetReserve {
  inputTokens: number;
  outputTokens: number;
  requests: number;
}

/** Deterministic minimum budget held back for independent semantic verification. */
export function verificationBudgetReserve(budgets: ReviewBudgets): VerificationBudgetReserve {
  return {
    inputTokens: Math.min(budgets.maxInputTokensPerCall, Math.floor(budgets.maxTotalInputTokens * 0.15)),
    outputTokens: Math.min(budgets.maxOutputTokensPerCall, Math.floor(budgets.maxTotalOutputTokens * 0.15)),
    requests: budgets.maxRequests > 1 ? 1 : 0,
  };
}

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
  /** Present for verification calls so they may consume the reserved budget. */
  purpose?: ProviderPurpose;
}

export class ReviewBudgetTracker {
  private readonly budgets: ReviewBudgets;
  private readonly signal?: AbortSignal;
  private requestsUsed = 0;
  private estimatedInputTotal = 0;
  private reportingCalls = 0;
  private providerInputTotal = 0;
  private providerOutputTotal = 0;
  private providerCreditsTotal = 0;
  private hasProviderInput = false;
  private hasProviderOutput = false;
  private hasProviderCredits = false;
  private reservedOutputTokens = 0;
  private pendingOutputReservations: number[] = [];
  private countedOutputTokens = 0;
  private estimatedOutputTotal = 0;
  private hasEstimatedOutput = false;
  private verificationReserve: VerificationBudgetReserve | undefined;

  constructor(budgets: ReviewBudgets, signal?: AbortSignal) {
    this.budgets = budgets;
    this.signal = signal;
  }

  /** Hold back budget for independent verification so deep/correctness passes cannot starve it. */
  setVerificationReserve(reserve: VerificationBudgetReserve = verificationBudgetReserve(this.budgets)): void {
    this.verificationReserve = { ...reserve };
  }

  clearVerificationReserve(): void {
    this.verificationReserve = undefined;
  }

  getVerificationReserve(): VerificationBudgetReserve | undefined {
    return this.verificationReserve ? { ...this.verificationReserve } : undefined;
  }

  /**
   * Throws before a request (including retries) that would exceed a budget.
   * Reserves an enforceable per-call output ceiling against the total output
   * budget and returns the limit that must be passed to the provider.
   */
  beforeCall(info: BudgetCallInfo): { maxOutputTokens: number } {
    if (this.signal?.aborted) {
      throw new ProviderError('cancelled', info.provider, `Provider call cancelled (${info.provider}).`);
    }

    const input = estimateCallInputTokens(info.systemPrompt, info.userPrompt);
    const forVerification = info.purpose === 'verification';
    const reserve = this.verificationReserve;
    const reservedRequests = !forVerification && reserve ? reserve.requests : 0;
    const reservedInput = !forVerification && reserve ? reserve.inputTokens : 0;
    const reservedOutput = !forVerification && reserve ? reserve.outputTokens : 0;
    if (input > this.budgets.maxInputTokensPerCall) {
      throw new ReviewBudgetError(
        'maxInputTokensPerCall',
        `Review budget exceeded: estimated input for request ${this.requestsUsed + 1} is ${input} tokens, ` +
        `above maxInputTokensPerCall ${this.budgets.maxInputTokensPerCall}. ` +
        'Reduce the change or raise the budget explicitly.',
      );
    }
    if (this.requestsUsed + 1 > this.budgets.maxRequests - reservedRequests) {
      throw new ReviewBudgetError(
        'maxRequests',
        `Review budget exceeded: request ${this.requestsUsed + 1} would exceed maxRequests ${this.budgets.maxRequests}` +
          `${reservedRequests > 0 ? ` (${reservedRequests} reserved for verification)` : ''}.`,
      );
    }
    if (this.estimatedInputTotal + input > this.budgets.maxTotalInputTokens - reservedInput) {
      throw new ReviewBudgetError(
        'maxTotalInputTokens',
        `Review budget exceeded: estimated total input would be ${this.estimatedInputTotal + input} tokens ` +
        `(request ${this.requestsUsed + 1}), above maxTotalInputTokens ${this.budgets.maxTotalInputTokens}` +
        `${reservedInput > 0 ? ` (${reservedInput} reserved for verification)` : ''}.`,
      );
    }

    const remainingOutput = this.budgets.maxTotalOutputTokens -
      this.countedOutputTokens -
      this.reservedOutputTokens -
      reservedOutput;
    const maxOutputTokens = Math.min(this.budgets.maxOutputTokensPerCall, remainingOutput);
    if (maxOutputTokens <= 0) {
      throw new ReviewBudgetError(
        'maxTotalOutputTokens',
        `Review budget exceeded: no output token allowance remains ` +
          `(used ${this.countedOutputTokens}, reserved ${this.reservedOutputTokens}, ` +
          `verification reserve ${reservedOutput}, limit ${this.budgets.maxTotalOutputTokens}).`,
      );
    }

    this.requestsUsed += 1;
    this.estimatedInputTotal += input;
    this.reservedOutputTokens += maxOutputTokens;
    this.pendingOutputReservations.push(maxOutputTokens);
    return { maxOutputTokens };
  }

  /** Release the reservation belonging to one failed/completed provider call. */
  private releaseReservation(reservedOutputTokens?: number): number {
    if (reservedOutputTokens === undefined) {
      return this.pendingOutputReservations.shift() ?? 0;
    }
    const index = this.pendingOutputReservations.indexOf(reservedOutputTokens);
    if (index === -1) {
      return 0;
    }
    this.pendingOutputReservations.splice(index, 1);
    return reservedOutputTokens;
  }

  /** Release a reservation when the provider call fails without returning usage. */
  releaseCall(reservedOutputTokens?: number): void {
    const reserved = this.releaseReservation(reservedOutputTokens);
    this.reservedOutputTokens = Math.max(0, this.reservedOutputTokens - reserved);
  }

  recordUsage(
    usage: ProviderUsage,
    outputText?: string,
    reservedOutputTokens?: number,
  ): void {
    const reserved = this.releaseReservation(reservedOutputTokens);
    this.reservedOutputTokens = Math.max(0, this.reservedOutputTokens - reserved);
    let countedOutput: number | undefined;
    if (usage.available) {
      this.reportingCalls += 1;
      if (typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens)) {
        this.hasProviderInput = true;
        this.providerInputTotal += usage.inputTokens;
      }
      if (typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens)) {
        this.hasProviderOutput = true;
        this.providerOutputTotal += usage.outputTokens;
        countedOutput = usage.outputTokens;
      }
    }
    if (typeof usage.credits === 'number' && Number.isFinite(usage.credits) && usage.credits >= 0) {
      this.hasProviderCredits = true;
      this.providerCreditsTotal += usage.credits;
    }
    if (countedOutput === undefined && outputText !== undefined) {
      countedOutput = estimateTokens(outputText);
      if (countedOutput > 0) {
        this.estimatedOutputTotal += countedOutput;
        this.hasEstimatedOutput = true;
      }
    }
    if (countedOutput !== undefined) {
      if (countedOutput > this.budgets.maxOutputTokensPerCall) {
        throw new ReviewBudgetError(
          'maxOutputTokensPerCall',
          `Review budget exceeded: provider returned ${countedOutput} output tokens, ` +
            `above maxOutputTokensPerCall ${this.budgets.maxOutputTokensPerCall}.`,
        );
      }
      if (reserved > 0 && countedOutput > reserved) {
        throw new ReviewBudgetError(
          'maxTotalOutputTokens',
          `Review budget exceeded: provider returned ${countedOutput} output tokens, ` +
            `above maxTotalOutputTokens review allowance ${reserved} (reserved review allowance; verification reserve protected).`,
        );
      }
      this.countedOutputTokens += countedOutput;
      if (this.countedOutputTokens > this.budgets.maxTotalOutputTokens) {
        throw new ReviewBudgetError(
          'maxTotalOutputTokens',
          `Review budget exceeded: output tokens ${this.countedOutputTokens} ` +
            `above maxTotalOutputTokens ${this.budgets.maxTotalOutputTokens}.`,
        );
      }
    }
  }

  /** Output tokens counted so far (provider-reported when available, otherwise estimated). */
  outputTokensUsed(): number {
    return this.countedOutputTokens;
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
      ...(this.hasProviderCredits
        ? { providerCredits: Math.round(this.providerCreditsTotal * 1_000_000) / 1_000_000 }
        : {}),
      ...(this.hasEstimatedOutput ? { estimatedOutputTokens: this.estimatedOutputTotal } : {}),
      source,
      note,
    };
  }
}
