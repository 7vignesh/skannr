/**
 * Bounded request/token/time budgets for the opt-in review profile (#121).
 *
 * Token counts used for enforcement are deterministic estimates (chars / 4) and
 * are reported separately from provider-supplied usage, which may be absent.
 */

import * as fs from 'fs';
import * as path from 'path';
import { ProviderError, providerMetersCredits } from './providers';
import type { ProviderCreditStatus, ProviderName, ProviderPurpose, ProviderUsage } from './providers';
import type { ReviewBudgets, ReviewUsageSummary } from './types';

function roundCredits(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export type CreditAccountingErrorCode = 'unknown-credits' | 'credit-cap';

export class CreditAccountingError extends Error {
  readonly code: CreditAccountingErrorCode;

  constructor(code: CreditAccountingErrorCode, message: string) {
    super(message);
    this.name = 'CreditAccountingError';
    this.code = code;
  }
}

export interface UnknownCreditEvent {
  timestamp: string;
  caseId?: string;
  purpose?: ProviderPurpose;
  providerErrorCode?: string;
  reason: string;
}

export interface CreditAccountingSnapshot {
  schemaVersion: 1;
  provider: ProviderName;
  metered: boolean;
  strictMonitoring: boolean;
  status: ProviderCreditStatus;
  totalCreditsKnown: boolean;
  reportedCredits: number;
  reportedRequests: number;
  inFlightRequests: number;
  unknownRequests: number;
  unknownEvents: UnknownCreditEvent[];
  maxCredits?: number;
  remainingReportedCredits?: number;
  maxRequestCredits: number;
  maxCaseCredits: number;
  halted: boolean;
  haltReason?: string;
}

export interface CreditAccountingLedgerOptions {
  provider: ProviderName;
  /** True when the provider meters subscription credits per request. */
  metered?: boolean;
  /** Enforce sequential execution (concurrency = 1) and per-request checks. */
  strictMonitoring?: boolean;
  /** Optional cumulative credit stopping cap. */
  maxCredits?: number;
  /** Reserve at least maxRequestCredits of headroom before starting another request. */
  reserveRequestHeadroom?: boolean;
  /** Explicit minimum headroom required before starting another request. */
  minRequestHeadroomCredits?: number;
  /** Explicit minimum headroom required before starting another case. */
  minCaseHeadroomCredits?: number;
  /** Optional JSON file path to persist fail-closed credit state across invocations. */
  stateFile?: string;
}

/**
 * Persistent fail-closed credit ledger.
 *
 * Unknown credit consumption is tracked explicitly as a first-class state and
 * is never coerced to zero. Once any metered request finishes or fails without
 * numeric credit telemetry, the ledger latches halted and refuses every
 * subsequent request or case until an operator reconciles the account balance.
 */
export class CreditAccountingLedger {
  private readonly provider: ProviderName;
  private readonly metered: boolean;
  private readonly strictMonitoring: boolean;
  private readonly maxCredits?: number;
  private readonly reserveRequestHeadroom: boolean;
  private readonly minRequestHeadroomCredits: number;
  private readonly minCaseHeadroomCredits: number;
  private readonly stateFile?: string;

  private reportedCredits = 0;
  private reportedRequests = 0;
  private inFlightRequests = 0;
  private unknownRequests = 0;
  private unknownEvents: UnknownCreditEvent[] = [];
  private maxRequestCredits = 0;
  private maxCaseCredits = 0;
  private halted = false;
  private haltReasonText?: string;
  private activeCaseId?: string;

  constructor(options: CreditAccountingLedgerOptions) {
    if (options.maxCredits !== undefined && (!Number.isFinite(options.maxCredits) || options.maxCredits <= 0)) {
      throw new Error(`Invalid maxCredits (${options.maxCredits}): expected a positive finite number.`);
    }
    if (
      options.minRequestHeadroomCredits !== undefined
      && (!Number.isFinite(options.minRequestHeadroomCredits) || options.minRequestHeadroomCredits < 0)
    ) {
      throw new Error(`Invalid minRequestHeadroomCredits (${options.minRequestHeadroomCredits}): expected a non-negative finite number.`);
    }
    if (
      options.minCaseHeadroomCredits !== undefined
      && (!Number.isFinite(options.minCaseHeadroomCredits) || options.minCaseHeadroomCredits < 0)
    ) {
      throw new Error(`Invalid minCaseHeadroomCredits (${options.minCaseHeadroomCredits}): expected a non-negative finite number.`);
    }
    this.provider = options.provider;
    this.metered = options.metered ?? (providerMetersCredits(options.provider) || options.maxCredits !== undefined);
    this.strictMonitoring = options.strictMonitoring ?? (this.metered || options.maxCredits !== undefined);
    this.maxCredits = options.maxCredits;
    this.reserveRequestHeadroom = options.reserveRequestHeadroom ?? (options.maxCredits !== undefined);
    this.minRequestHeadroomCredits = options.minRequestHeadroomCredits ?? 0;
    this.minCaseHeadroomCredits = options.minCaseHeadroomCredits ?? 0;
    this.stateFile = options.stateFile;

    if (this.stateFile && fs.existsSync(this.stateFile)) {
      this.loadPersistedState(this.stateFile);
    }
  }

  private loadPersistedState(filePath: string): void {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('persisted state must be a JSON object');
      }
      const raw = parsed as Partial<CreditAccountingSnapshot>;
      if (raw.provider && raw.provider !== this.provider) {
        throw new CreditAccountingError(
          'unknown-credits',
          `Persisted credit ledger at ${filePath} belongs to provider "${raw.provider}", not "${this.provider}".`,
        );
      }
      if (typeof raw.reportedCredits === 'number' && Number.isFinite(raw.reportedCredits) && raw.reportedCredits >= 0) {
        this.reportedCredits = roundCredits(raw.reportedCredits);
      }
      if (typeof raw.reportedRequests === 'number' && Number.isInteger(raw.reportedRequests) && raw.reportedRequests >= 0) {
        this.reportedRequests = raw.reportedRequests;
      }
      if (typeof raw.unknownRequests === 'number' && Number.isInteger(raw.unknownRequests) && raw.unknownRequests >= 0) {
        this.unknownRequests = raw.unknownRequests;
      }
      if (Array.isArray(raw.unknownEvents)) {
        this.unknownEvents = raw.unknownEvents
          .filter((entry): entry is UnknownCreditEvent =>
            Boolean(entry && typeof entry === 'object' && typeof entry.reason === 'string' && typeof entry.timestamp === 'string'),
          )
          .map((entry) => ({ ...entry }));
      }
      if (typeof raw.maxRequestCredits === 'number' && Number.isFinite(raw.maxRequestCredits) && raw.maxRequestCredits >= 0) {
        this.maxRequestCredits = roundCredits(raw.maxRequestCredits);
      }
      if (typeof raw.maxCaseCredits === 'number' && Number.isFinite(raw.maxCaseCredits) && raw.maxCaseCredits >= 0) {
        this.maxCaseCredits = roundCredits(raw.maxCaseCredits);
      }
      let settledStaleInFlight = false;
      if (typeof raw.inFlightRequests === 'number' && Number.isInteger(raw.inFlightRequests) && raw.inFlightRequests > 0) {
        this.unknownRequests += raw.inFlightRequests;
        this.halted = true;
        const staleReason =
          `Prior process exited with ${raw.inFlightRequests} unsettled in-flight provider request(s); credit consumption is unknown.`;
        this.haltReasonText = this.haltReasonText ?? staleReason;
        this.unknownEvents.push({
          timestamp: new Date().toISOString(),
          reason: staleReason,
        });
        settledStaleInFlight = true;
      }
      if (raw.status === 'unknown' || raw.totalCreditsKnown === false) {
        this.unknownRequests = Math.max(1, this.unknownRequests);
        this.halted = true;
      }
      if (raw.halted === true || this.unknownRequests > 0) {
        this.halted = true;
        this.haltReasonText = this.haltReasonText
          ?? (typeof raw.haltReason === 'string' && raw.haltReason.trim()
            ? raw.haltReason
            : this.unknownRequests > 0
              ? `Persisted credit ledger records ${this.unknownRequests} request(s) with unknown credit consumption; reconcile balance before resuming.`
              : 'Persisted credit ledger is halted; reconcile balance before resuming.');
      }
      if (this.maxCredits !== undefined && this.reportedCredits >= this.maxCredits) {
        this.halted = true;
        this.haltReasonText = this.haltReasonText
          ?? `Persisted credit ledger already reached credit cap (${this.reportedCredits}/${this.maxCredits} reported credits); halting subsequent inference.`;
      }
      if (settledStaleInFlight) {
        this.persist();
      }
    } catch (err) {
      if (err instanceof CreditAccountingError) throw err;
      this.unknownRequests = Math.max(1, this.unknownRequests);
      this.halted = true;
      const detail = err instanceof Error ? err.message.split('\n')[0] : String(err);
      this.haltReasonText = `Persisted credit ledger at ${filePath} is unreadable (${detail}); halting fail-closed until reconciled.`;
      this.unknownEvents.push({
        timestamp: new Date().toISOString(),
        reason: this.haltReasonText,
      });
    }
  }

  private persist(): void {
    if (!this.stateFile) return;
    const dir = path.dirname(this.stateFile);
    fs.mkdirSync(dir, { recursive: true });
    const payload = `${JSON.stringify(this.snapshot(), null, 2)}\n`;
    const tmp = `${this.stateFile}.tmp-${process.pid}-${Date.now()}`;
    try {
      fs.writeFileSync(tmp, payload, 'utf-8');
      fs.renameSync(tmp, this.stateFile);
    } catch {
      fs.writeFileSync(this.stateFile, payload, 'utf-8');
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        /* ignore cleanup failure */
      }
    }
  }

  setActiveCase(caseId: string | undefined): void {
    this.activeCaseId = caseId;
  }

  isMetered(): boolean {
    return this.metered;
  }

  isStrictMonitoring(): boolean {
    return this.strictMonitoring;
  }

  hasUnknownCredits(): boolean {
    return this.unknownRequests > 0;
  }

  isHalted(): boolean {
    return this.halted || this.unknownRequests > 0;
  }

  haltReason(): string | undefined {
    return this.haltReasonText;
  }

  private recordReported(credits: number): void {
    const clean = roundCredits(credits);
    this.reportedCredits = roundCredits(this.reportedCredits + clean);
    this.reportedRequests += 1;
    if (clean > this.maxRequestCredits) {
      this.maxRequestCredits = clean;
    }
    if (this.maxCredits !== undefined && this.reportedCredits >= this.maxCredits) {
      this.halted = true;
      this.haltReasonText = this.haltReasonText
        ?? `Credit cap reached (${this.reportedCredits}/${this.maxCredits} reported credits); halting subsequent inference.`;
    }
    this.persist();
  }

  private recordUnknown(
    reason: string,
    context?: { caseId?: string; purpose?: ProviderPurpose; providerErrorCode?: string },
  ): void {
    const caseId = context?.caseId ?? this.activeCaseId;
    this.unknownRequests += 1;
    this.unknownEvents.push({
      timestamp: new Date().toISOString(),
      ...(caseId ? { caseId } : {}),
      ...(context?.purpose ? { purpose: context.purpose } : {}),
      ...(context?.providerErrorCode ? { providerErrorCode: context.providerErrorCode } : {}),
      reason,
    });
    this.halted = true;
    this.haltReasonText = this.haltReasonText
      ?? `Credit consumption is unknown (${reason}); halting subsequent inference until reconciled.`;
    this.persist();
  }

  assertCanStartRequest(context?: { caseId?: string; purpose?: ProviderPurpose }): void {
    if (!this.metered && this.maxCredits === undefined) return;
    if (this.unknownRequests > 0) {
      throw new CreditAccountingError(
        'unknown-credits',
        this.haltReasonText
          ?? `Refusing ${context?.purpose ?? 'provider'} request: ${this.unknownRequests} prior request(s) had unknown credit consumption.`,
      );
    }
    if (this.halted) {
      throw new CreditAccountingError(
        'credit-cap',
        this.haltReasonText ?? 'Refusing provider request: credit ledger is halted.',
      );
    }
    if (this.maxCredits !== undefined) {
      const headroom = Math.max(
        this.minRequestHeadroomCredits,
        this.reserveRequestHeadroom ? this.maxRequestCredits : 0,
      );
      if (this.reportedCredits >= this.maxCredits || (headroom > 0 && this.reportedCredits + headroom > this.maxCredits)) {
        const remaining = roundCredits(Math.max(0, this.maxCredits - this.reportedCredits));
        this.halted = true;
        this.haltReasonText =
          `Credit cap headroom insufficient before ${context?.purpose ?? 'provider'} request ` +
          `(reported=${this.reportedCredits}, cap=${this.maxCredits}, remaining=${remaining}, reservedHeadroom=${roundCredits(headroom)}).`;
        this.persist();
        throw new CreditAccountingError('credit-cap', this.haltReasonText);
      }
    }
  }

  canStartCase(caseId: string): { allowed: boolean; code?: CreditAccountingErrorCode; reason?: string } {
    if (!this.metered && this.maxCredits === undefined) return { allowed: true };
    if (this.unknownRequests > 0) {
      return {
        allowed: false,
        code: 'unknown-credits',
        reason: this.haltReasonText
          ?? `Skipping case ${caseId}: ${this.unknownRequests} prior request(s) had unknown credit consumption.`,
      };
    }
    if (this.halted) {
      return {
        allowed: false,
        code: 'credit-cap',
        reason: this.haltReasonText ?? `Skipping case ${caseId}: credit ledger is halted.`,
      };
    }
    if (this.maxCredits !== undefined) {
      const remaining = roundCredits(this.maxCredits - this.reportedCredits);
      const requiredHeadroom = Math.max(
        this.minCaseHeadroomCredits,
        this.maxCaseCredits,
        this.reserveRequestHeadroom ? this.maxRequestCredits : 0,
      );
      if (remaining <= 0 || (requiredHeadroom > 0 && remaining < requiredHeadroom)) {
        this.halted = true;
        this.haltReasonText =
          `Skipping case ${caseId}: insufficient credit headroom ` +
          `(reported=${this.reportedCredits}, cap=${this.maxCredits}, remaining=${Math.max(0, remaining)}, requiredHeadroom=${roundCredits(requiredHeadroom)}).`;
        this.persist();
        return {
          allowed: false,
          code: 'credit-cap',
          reason: this.haltReasonText,
        };
      }
    }
    return { allowed: true };
  }

  assertCanStartCase(caseId: string): void {
    const check = this.canStartCase(caseId);
    if (!check.allowed) {
      throw new CreditAccountingError(check.code ?? 'credit-cap', check.reason ?? `Cannot start case ${caseId}.`);
    }
  }

  /** Persist an in-flight marker right before launching a metered request so crashes fail closed. */
  markRequestStarted(): void {
    if (!this.metered && this.maxCredits === undefined) return;
    this.inFlightRequests += 1;
    this.persist();
  }

  recordCallResult(
    usage: ProviderUsage,
    context?: { caseId?: string; purpose?: ProviderPurpose },
  ): void {
    if (!this.metered) {
      if (this.inFlightRequests > 0) {
        this.inFlightRequests = Math.max(0, this.inFlightRequests - 1);
        this.persist();
      }
      return;
    }
    this.inFlightRequests = Math.max(0, this.inFlightRequests - 1);
    if (
      typeof usage.credits === 'number'
      && Number.isFinite(usage.credits)
      && usage.credits >= 0
      && usage.creditStatus !== 'unknown'
    ) {
      this.recordReported(usage.credits);
      return;
    }
    const reason = usage.creditUnknownReason
      ?? `provider "${this.provider}" completed a request without reporting numeric credits`;
    this.recordUnknown(reason, context);
  }

  recordCallFailure(
    error: unknown,
    context?: { caseId?: string; purpose?: ProviderPurpose },
  ): void {
    if (!this.metered) {
      if (this.inFlightRequests > 0) {
        this.inFlightRequests = Math.max(0, this.inFlightRequests - 1);
        this.persist();
      }
      return;
    }
    if (error instanceof CreditAccountingError || error instanceof ReviewBudgetError) {
      return;
    }
    this.inFlightRequests = Math.max(0, this.inFlightRequests - 1);
    if (error instanceof ProviderError) {
      if (error.code === 'missing-capability' || error.code === 'unavailable') {
        this.persist();
        return;
      }
      if (error.diagnostics?.creditStatus === 'not-applicable') {
        this.persist();
        return;
      }
      const diagCredits = error.diagnostics?.providerCredits;
      if (typeof diagCredits === 'number' && Number.isFinite(diagCredits) && diagCredits >= 0) {
        this.recordReported(diagCredits);
        return;
      }
      const reason = error.message.split('\n')[0] || `provider error (${error.code})`;
      this.recordUnknown(reason, { ...context, providerErrorCode: error.code });
      return;
    }
    const reason = error instanceof Error
      ? error.message.split('\n')[0] || error.name
      : String(error ?? 'provider call failed without credit telemetry');
    this.recordUnknown(reason, context);
  }

  recordCaseCompleted(_caseId: string, creditsBeforeCase: number): void {
    if (!this.metered && this.maxCredits === undefined) return;
    const delta = roundCredits(Math.max(0, this.reportedCredits - creditsBeforeCase));
    if (delta > this.maxCaseCredits) {
      this.maxCaseCredits = delta;
    }
    this.persist();
  }

  snapshot(): CreditAccountingSnapshot {
    const status: ProviderCreditStatus = !this.metered
      ? 'not-applicable'
      : this.unknownRequests > 0
        ? 'unknown'
        : 'reported';
    return {
      schemaVersion: 1,
      provider: this.provider,
      metered: this.metered,
      strictMonitoring: this.strictMonitoring,
      status,
      totalCreditsKnown: !this.metered || (this.unknownRequests === 0 && this.inFlightRequests === 0),
      reportedCredits: this.reportedCredits,
      reportedRequests: this.reportedRequests,
      inFlightRequests: this.inFlightRequests,
      unknownRequests: this.unknownRequests,
      unknownEvents: this.unknownEvents.map((event) => ({ ...event })),
      ...(this.maxCredits !== undefined
        ? {
            maxCredits: this.maxCredits,
            remainingReportedCredits: roundCredits(Math.max(0, this.maxCredits - this.reportedCredits)),
          }
        : {}),
      maxRequestCredits: this.maxRequestCredits,
      maxCaseCredits: this.maxCaseCredits,
      halted: this.isHalted(),
      ...(this.haltReasonText ? { haltReason: this.haltReasonText } : {}),
    };
  }
}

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

export interface ReviewBudgetTrackerOptions {
  provider?: ProviderName;
  creditLedger?: CreditAccountingLedger;
}

export class ReviewBudgetTracker {
  private readonly budgets: ReviewBudgets;
  private readonly signal?: AbortSignal;
  private readonly creditLedger?: CreditAccountingLedger;
  private requestsUsed = 0;
  private estimatedInputTotal = 0;
  private reportingCalls = 0;
  private providerInputTotal = 0;
  private providerOutputTotal = 0;
  private providerCreditsTotal = 0;
  private hasProviderInput = false;
  private hasProviderOutput = false;
  private hasProviderCredits = false;
  private unknownCreditRequests = 0;
  private firstUnknownCreditReason?: string;
  private reservedOutputTokens = 0;
  private pendingOutputReservations: number[] = [];
  private countedOutputTokens = 0;
  private estimatedOutputTotal = 0;
  private hasEstimatedOutput = false;
  private verificationReserve: VerificationBudgetReserve | undefined;

  constructor(
    budgets: ReviewBudgets,
    signal?: AbortSignal,
    options?: ReviewBudgetTrackerOptions,
  ) {
    this.budgets = budgets;
    this.signal = signal;
    if (options?.creditLedger) {
      this.creditLedger = options.creditLedger;
    } else if (options?.provider && providerMetersCredits(options.provider)) {
      this.creditLedger = new CreditAccountingLedger({
        provider: options.provider,
        metered: true,
        strictMonitoring: true,
      });
    }
  }

  getCreditLedger(): CreditAccountingLedger | undefined {
    return this.creditLedger;
  }

  requiresSequentialExecution(): boolean {
    return Boolean(this.creditLedger?.isStrictMonitoring());
  }

  hasUnknownCredits(): boolean {
    return this.unknownCreditRequests > 0 || Boolean(this.creditLedger?.hasUnknownCredits());
  }

  isCreditHalted(): boolean {
    return this.unknownCreditRequests > 0 || Boolean(this.creditLedger?.isHalted());
  }

  creditHaltReason(): string | undefined {
    return this.creditLedger?.haltReason() ?? this.firstUnknownCreditReason;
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
    this.creditLedger?.assertCanStartRequest({ purpose: info.purpose });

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
    this.creditLedger?.markRequestStarted();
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
  releaseCall(reservedOutputTokens?: number, error?: unknown, purpose?: ProviderPurpose): void {
    const reserved = this.releaseReservation(reservedOutputTokens);
    this.reservedOutputTokens = Math.max(0, this.reservedOutputTokens - reserved);
    if (this.creditLedger?.isMetered()) {
      const beforeUnknown = this.creditLedger.snapshot().unknownRequests;
      this.creditLedger.recordCallFailure(error, { purpose });
      const afterSnap = this.creditLedger.snapshot();
      if (afterSnap.unknownRequests > beforeUnknown) {
        this.unknownCreditRequests += afterSnap.unknownRequests - beforeUnknown;
        this.firstUnknownCreditReason = this.firstUnknownCreditReason ?? afterSnap.haltReason;
      } else if (
        error instanceof ProviderError
        && typeof error.diagnostics?.providerCredits === 'number'
        && Number.isFinite(error.diagnostics.providerCredits)
        && error.diagnostics.providerCredits >= 0
      ) {
        this.hasProviderCredits = true;
        this.providerCreditsTotal += error.diagnostics.providerCredits;
      }
    }
  }

  recordUsage(
    usage: ProviderUsage,
    outputText?: string,
    reservedOutputTokens?: number,
    purpose?: ProviderPurpose,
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
    if (
      typeof usage.credits === 'number'
      && Number.isFinite(usage.credits)
      && usage.credits >= 0
      && usage.creditStatus !== 'unknown'
    ) {
      this.hasProviderCredits = true;
      this.providerCreditsTotal += usage.credits;
    } else if (this.creditLedger?.isMetered() || usage.creditStatus === 'unknown') {
      this.unknownCreditRequests += 1;
      this.firstUnknownCreditReason = this.firstUnknownCreditReason
        ?? usage.creditUnknownReason
        ?? 'provider response did not report numeric credits';
    }
    this.creditLedger?.recordCallResult(usage, { purpose });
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

    const creditStatus: ProviderCreditStatus | undefined = this.unknownCreditRequests > 0
      ? 'unknown'
      : this.hasProviderCredits
        ? 'reported'
        : undefined;
    if (creditStatus === 'unknown') {
      note = `${note} Credit consumption is incomplete: ${this.unknownCreditRequests} request(s) had unknown credits (${this.firstUnknownCreditReason ?? 'missing credit telemetry'}).`;
    }

    return {
      requests,
      estimatedInputTokens: this.estimatedInputTotal,
      providerUsageAvailable,
      providerUsageComplete,
      ...(this.hasProviderInput ? { providerInputTokens: this.providerInputTotal } : {}),
      ...(this.hasProviderOutput ? { providerOutputTokens: this.providerOutputTotal } : {}),
      ...(this.hasProviderCredits
        ? { providerCredits: roundCredits(this.providerCreditsTotal) }
        : {}),
      ...(creditStatus ? { providerCreditsStatus: creditStatus } : {}),
      ...(this.unknownCreditRequests > 0
        ? {
            providerCreditsUnknownRequests: this.unknownCreditRequests,
            ...(this.firstUnknownCreditReason
              ? { providerCreditsUnknownReason: this.firstUnknownCreditReason }
              : {}),
          }
        : {}),
      ...(this.hasEstimatedOutput ? { estimatedOutputTokens: this.estimatedOutputTotal } : {}),
      source,
      note,
    };
  }
}
