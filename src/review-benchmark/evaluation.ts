/**
 * Mode-aware Gate 0 evaluation execution and deterministic replay helpers.
 *
 * Semantic modes require an explicitly supplied runner or adapter so a
 * benchmark invocation can never silently start live inference. Every case
 * reserves its protocol budget in an experiment ledger before execution and
 * settles the reservation against recorded usage afterwards.
 */

import * as fs from 'fs';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import {
  DEFAULT_REVIEW_ROOT,
  buildReviewerInput,
  loadBaseline,
  validateCorpus,
  type LoadedCase,
} from './corpus';
import {
  evaluationMetadataFor,
  loadEvaluationProtocol,
  protocolMode,
  type LoadedEvaluationProtocol,
} from './protocol';
import { validatePendingAdjudicationQueue } from './adjudication';
import {
  loadRawRecord,
  type Failure,
  type NormalizedFinding,
  type RawReviewRecord,
  type ReviewerDescriptor,
  type UsageRecord,
  type UsageValue,
} from './records';
import {
  materializeFixture,
  expectedSnapshotDescriptor,
  legacyGuardReviewerDescriptor,
  legacyScannersOnlyUsage,
  normalizeGuardViolations,
  readRepoPackageVersion,
} from './runner';
import type { EvaluationMode, EvaluationProtocol, Baseline } from './schema';
import type { GuardResult } from '../guard/types';
import type { CreditAccountingLedger } from '../guard/budgets';
import { runGuardReview, type RunOptions } from '../guard/review-runner';
import type { ProviderAdapter } from '../guard/providers';

export class ExperimentBudgetError extends Error {
  readonly limit: keyof ExperimentBudgetReservation;
  constructor(limit: keyof ExperimentBudgetReservation, message: string) {
    super(message);
    this.name = 'ExperimentBudgetError';
    this.limit = limit;
  }
}

export interface ExperimentBudgetReservation {
  cases: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

export interface ExperimentBudgetSnapshot {
  limits: {
    maxCases: number;
    maxRequests: number;
    maxInputTokens: number;
    maxOutputTokens: number;
  };
  used: ExperimentBudgetReservation;
  reserved: ExperimentBudgetReservation;
}

function zeroReservation(): ExperimentBudgetReservation {
  return { cases: 0, requests: 0, inputTokens: 0, outputTokens: 0 };
}

function addReservation(a: ExperimentBudgetReservation, b: ExperimentBudgetReservation): ExperimentBudgetReservation {
  return {
    cases: a.cases + b.cases,
    requests: a.requests + b.requests,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
}

/** Enforce an experiment-wide cap over cases, requests, input tokens and output tokens. */
export class ExperimentBudgetLedger {
  private readonly limits: ExperimentBudgetSnapshot['limits'];
  private used = zeroReservation();
  private reserved = zeroReservation();

  constructor(limits: ExperimentBudgetSnapshot['limits']) {
    this.limits = { ...limits };
  }

  reserveCase(budgets: {
    maxRequests: number;
    maxTotalInputTokens: number;
    maxTotalOutputTokens: number;
  }): ExperimentBudgetReservation {
    const reservation: ExperimentBudgetReservation = {
      cases: 1,
      requests: budgets.maxRequests,
      inputTokens: budgets.maxTotalInputTokens,
      outputTokens: budgets.maxTotalOutputTokens,
    };
    const projected = addReservation(addReservation(this.used, this.reserved), reservation);
    if (projected.cases > this.limits.maxCases) {
      throw new ExperimentBudgetError(
        'cases',
        `Experiment budget exceeded: case count ${projected.cases} > maxCases ${this.limits.maxCases}.`,
      );
    }
    if (projected.requests > this.limits.maxRequests) {
      throw new ExperimentBudgetError(
        'requests',
        `Experiment budget exceeded: request count ${projected.requests} > maxRequests ${this.limits.maxRequests}.`,
      );
    }
    if (projected.inputTokens > this.limits.maxInputTokens) {
      throw new ExperimentBudgetError(
        'inputTokens',
        `Experiment budget exceeded: input token reservation ${projected.inputTokens} > maxInputTokens ${this.limits.maxInputTokens}.`,
      );
    }
    if (projected.outputTokens > this.limits.maxOutputTokens) {
      throw new ExperimentBudgetError(
        'outputTokens',
        `Experiment budget exceeded: output token reservation ${projected.outputTokens} > maxOutputTokens ${this.limits.maxOutputTokens}.`,
      );
    }
    this.reserved = addReservation(this.reserved, reservation);
    return reservation;
  }

  settle(reservation: ExperimentBudgetReservation, usage: UsageRecord): ExperimentBudgetReservation {
    this.reserved = {
      cases: Math.max(0, this.reserved.cases - reservation.cases),
      requests: Math.max(0, this.reserved.requests - reservation.requests),
      inputTokens: Math.max(0, this.reserved.inputTokens - reservation.inputTokens),
      outputTokens: Math.max(0, this.reserved.outputTokens - reservation.outputTokens),
    };
    const valueOf = (value: UsageValue, fallback: number): number => {
      if (value.status === 'reported' || value.status === 'estimated') {
        return value.value ?? fallback;
      }
      // Unavailable usage consumes the conservative reservation.
      return fallback;
    };
    const actual: ExperimentBudgetReservation = {
      cases: 1,
      requests: valueOf(usage.requests, reservation.requests),
      inputTokens: valueOf(usage.inputTokens, reservation.inputTokens),
      outputTokens: valueOf(usage.outputTokens, reservation.outputTokens),
    };
    this.used = addReservation(this.used, actual);
    for (const field of ['requests', 'inputTokens', 'outputTokens'] as const) {
      if (actual[field] > reservation[field]) {
        throw new ExperimentBudgetError(
          field,
          `Experiment budget exceeded: case ${field} ${actual[field]} exceeded its reserved per-case cap ${reservation[field]}.`,
        );
      }
    }
    if (this.used.cases > this.limits.maxCases) {
      throw new ExperimentBudgetError('cases', `Experiment budget exceeded: maxCases ${this.limits.maxCases}.`);
    }
    if (this.used.requests > this.limits.maxRequests) {
      throw new ExperimentBudgetError('requests', `Experiment budget exceeded: maxRequests ${this.limits.maxRequests}.`);
    }
    if (this.used.inputTokens > this.limits.maxInputTokens) {
      throw new ExperimentBudgetError('inputTokens', `Experiment budget exceeded: maxInputTokens ${this.limits.maxInputTokens}.`);
    }
    if (this.used.outputTokens > this.limits.maxOutputTokens) {
      throw new ExperimentBudgetError('outputTokens', `Experiment budget exceeded: maxOutputTokens ${this.limits.maxOutputTokens}.`);
    }
    return actual;
  }

  snapshot(): ExperimentBudgetSnapshot {
    return {
      limits: { ...this.limits },
      used: { ...this.used },
      reserved: { ...this.reserved },
    };
  }
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '');
}

function reindexFindings(findings: NormalizedFinding[]): NormalizedFinding[] {
  return findings.map((finding, index) => ({ ...finding, id: `finding-${index + 1}` }));
}

/** Normalize whichever findings contract the selected Guard mode returned. */
export function normalizeEvaluationFindings(result: GuardResult): NormalizedFinding[] {
  if (result.report) {
    const modelFindings: NormalizedFinding[] = result.report.findings.map((finding) => ({
      id: '',
      source: 'model',
      ruleId: null,
      file: normalizePath(finding.snapshot.path),
      lineStart: finding.snapshot.lineStart,
      lineEnd: finding.snapshot.lineEnd,
      severity: finding.severity,
      confidence: null,
      message: [
        finding.title,
        `Trigger: ${finding.trigger}`,
        `Expected: ${finding.expected}`,
        `Actual: ${finding.actual}`,
        `Impact: ${finding.impact}`,
      ].join('\n'),
      evidence: finding.snapshot.excerpt,
      symbol: null,
    }));
    const scannerFindings = normalizeGuardViolations(result.report.scannerResults.findings);
    return reindexFindings([...modelFindings, ...scannerFindings]);
  }
  return reindexFindings(normalizeGuardViolations(result.response.violations));
}

function unavailable(reason: string): UsageValue {
  return { status: 'unavailable', reason };
}

export function usageRecordFromGuardResult(result: GuardResult): UsageRecord {
  if (result.reviewMode === 'scanners-only' && !result.review && !result.report) {
    return legacyScannersOnlyUsage();
  }
  const summary = result.review?.usage ?? result.report?.usage;
  if (!summary) {
    const reason = 'review result did not expose usage metadata';
    return {
      inputTokens: unavailable(reason),
      outputTokens: unavailable(reason),
      totalTokens: unavailable(reason),
      requests: unavailable(reason),
      costUsd: unavailable(reason),
    };
  }
  const requests: UsageValue = {
    status: 'reported',
    value: summary.requests,
    unit: 'requests',
    source: 'run harness: request counter',
  };
  let inputTokens: UsageValue;
  if (summary.providerUsageComplete && summary.providerInputTokens !== undefined) {
    inputTokens = {
      status: 'reported',
      value: summary.providerInputTokens,
      unit: 'tokens',
      source: 'provider usage metadata',
    };
  } else if (summary.estimatedInputTokens > 0) {
    inputTokens = {
      status: 'estimated',
      value: summary.estimatedInputTokens,
      unit: 'tokens',
      method: 'chars/4 prompt estimate from the run harness',
    };
  } else if (summary.requests === 0) {
    inputTokens = {
      status: 'reported',
      value: 0,
      unit: 'tokens',
      source: 'run harness: no model request was made',
    };
  } else {
    inputTokens = unavailable('provider did not report complete input usage');
  }
  let outputTokens: UsageValue;
  const hasProviderOutput = summary.providerOutputTokens !== undefined;
  const hasEstimatedOutput = summary.estimatedOutputTokens !== undefined;
  if (summary.providerUsageComplete && hasProviderOutput && !hasEstimatedOutput) {
    outputTokens = {
      status: 'reported',
      value: summary.providerOutputTokens,
      unit: 'tokens',
      source: 'provider usage metadata',
    };
  } else if (hasProviderOutput || hasEstimatedOutput) {
    const providerPart = summary.providerOutputTokens ?? 0;
    const estimatedPart = summary.estimatedOutputTokens ?? 0;
    outputTokens = {
      status: 'estimated',
      value: providerPart + estimatedPart,
      unit: 'tokens',
      method: hasProviderOutput && hasEstimatedOutput
        ? 'sum of provider-reported output for calls with usage and chars/4 response-text estimate for calls without it'
        : hasProviderOutput
          ? 'sum of provider-reported output; some calls did not report usage or measurable response text'
          : 'chars/4 response-text estimate from the run harness',
    };
  } else if (summary.requests === 0) {
    outputTokens = {
      status: 'reported',
      value: 0,
      unit: 'tokens',
      source: 'run harness: no model request was made',
    };
  } else {
    outputTokens = unavailable('provider did not report complete output usage');
  }
  const totalTokens: UsageValue = inputTokens.status === 'reported' && outputTokens.status === 'reported'
    ? {
        status: 'reported',
        value: (inputTokens.value ?? 0) + (outputTokens.value ?? 0),
        unit: 'tokens',
        source: 'sum of provider-reported input and output tokens',
      }
    : inputTokens.status === 'estimated' || outputTokens.status === 'estimated'
      ? {
          status: 'estimated',
          value: (inputTokens.value ?? 0) + (outputTokens.value ?? 0),
          unit: 'tokens',
          method: 'sum of prompt/response token estimates; provider usage incomplete',
        }
      : unavailable('input/output usage unavailable');
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    requests,
    costUsd: unavailable('no confirmed price schedule is configured for this evaluation'),
  };
}

function failureUsage(
  mode: EvaluationMode,
  reservation: ExperimentBudgetReservation | undefined,
): UsageRecord {
  if (!reservation) {
    if (mode === 'scanners-only') return legacyScannersOnlyUsage();
    const reason = 'run failed before usage could be collected';
    return {
      inputTokens: unavailable(reason),
      outputTokens: unavailable(reason),
      totalTokens: unavailable(reason),
      requests: unavailable(reason),
      costUsd: unavailable('run failed before cost could be attributed'),
    };
  }
  if (reservation.requests === 0 &&
      reservation.inputTokens === 0 &&
      reservation.outputTokens === 0) {
    return legacyScannersOnlyUsage();
  }
  // Failed runs conservatively consume the reservation through the same
  // UsageRecord contract rather than pretending the requests never existed.
  return {
    inputTokens: reservation.inputTokens > 0
      ? { status: 'estimated', value: reservation.inputTokens, unit: 'tokens', method: 'reserved per-case cap after failed run' }
      : { status: 'reported', value: 0, unit: 'tokens', source: 'run harness: no model request budget' },
    outputTokens: reservation.outputTokens > 0
      ? { status: 'estimated', value: reservation.outputTokens, unit: 'tokens', method: 'reserved per-case cap after failed run' }
      : { status: 'reported', value: 0, unit: 'tokens', source: 'run harness: no model request budget' },
    totalTokens: unavailable('failed run usage is conservatively reserved per field'),
    requests: {
      status: 'reported',
      value: reservation.requests,
      unit: 'requests',
      source: 'run harness: reserved request cap after failed run',
    },
    costUsd: unavailable('failed run has no confirmed cost'),
  };
}

export interface EvaluationCaseOptions {
  root?: string;
  baseline: Baseline;
  protocol?: LoadedEvaluationProtocol;
  mode: EvaluationMode;
  execution: 'deterministic-replay' | 'live-provider';
  reviewer?: ReviewerDescriptor;
  runReview?: (options: RunOptions) => Promise<GuardResult>;
  adapter?: ProviderAdapter;
  provider?: string;
  model?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  ledger?: ExperimentBudgetLedger;
  creditLedger?: CreditAccountingLedger;
}

/**
 * Classify a resolved GuardResult truthfully as completed, incomplete or failed
 * while preserving partial findings and raw provider diagnostics.
 */
export function classifyEvaluationOutcome(
  result: GuardResult,
): { status: RawReviewRecord['status']; failure: Failure | null } {
  const usage = result.review?.usage ?? result.report?.usage;
  const creditUnknown = usage?.providerCreditsStatus === 'unknown';
  const creditReason = usage?.providerCreditsUnknownReason ?? 'Credit consumption is unknown.';
  const isCreditError = (reason: string): boolean => /credit\s+(?:cap|consumption|ledger)/i.test(reason);
  const annotateReason = (base: string): string =>
    creditUnknown && !/credit/i.test(base) ? `${base} (credit consumption unknown)` : base;

  if (result.report) {
    if (result.report.completeness === 'unavailable') {
      const baseReason = result.report.model.error ?? (creditUnknown ? creditReason : result.report.completenessReason);
      return {
        status: 'failed',
        failure: {
          stage: creditUnknown || isCreditError(baseReason) ? 'credit-accounting' : 'review',
          reason: annotateReason(baseReason),
        },
      };
    }
    if (result.report.completeness === 'partial' || creditUnknown) {
      const baseReason = result.report.model.error ?? (creditUnknown ? creditReason : result.report.completenessReason);
      return {
        status: 'incomplete',
        failure: {
          stage: creditUnknown || isCreditError(baseReason) ? 'credit-accounting' : 'review',
          reason: annotateReason(baseReason),
        },
      };
    }
    return { status: 'completed', failure: null };
  }

  if (creditUnknown) {
    const zeroUnits = result.coverage ? result.coverage.counts.reviewedUnits === 0 : false;
    return {
      status: zeroUnits ? 'failed' : 'incomplete',
      failure: { stage: 'credit-accounting', reason: creditReason },
    };
  }
  if (result.coverage && !result.coverage.complete && result.coverage.counts.incompleteHunks > 0) {
    const zeroUnits = result.coverage.counts.reviewedUnits === 0;
    return {
      status: zeroUnits ? 'failed' : 'incomplete',
      failure: { stage: 'review', reason: result.response.summary || 'Model review did not complete all hunks.' },
    };
  }
  return { status: 'completed', failure: null };
}

/** Run one corpus case in a selected protocol mode and return a mode-aware record. */
export async function runEvaluationCase(
  loaded: LoadedCase,
  options: EvaluationCaseOptions,
): Promise<RawReviewRecord> {
  const root = options.root ?? DEFAULT_REVIEW_ROOT;
  const protocolLoaded = options.protocol ?? loadEvaluationProtocol(root);
  const modeConfig = protocolMode(protocolLoaded.protocol, options.mode);
  if (options.execution === 'live-provider' && !protocolLoaded.protocol.liveModelRunsAuthorized) {
    throw new Error('live-provider evaluation is not authorized by the frozen protocol');
  }
  const semantic = options.mode !== 'scanners-only';
  if (semantic && !options.runReview && !options.adapter) {
    throw new Error(`${options.mode} evaluation requires an explicit deterministic runner or adapter`);
  }
  const reviewer = semantic
    ? options.reviewer
    : legacyGuardReviewerDescriptor(readRepoPackageVersion());
  if (!reviewer) {
    throw new Error(`${options.mode} evaluation requires an explicit reviewer descriptor`);
  }
  if (semantic && reviewer.kind === 'legacy-guard-scanners-only') {
    throw new Error(`${options.mode} evaluation cannot use the scanners-only reviewer`);
  }
  const now = options.now ?? (() => Date.now());
  const startedMs = now();
  const snapshot = expectedSnapshotDescriptor(loaded, options.baseline, root);
  const evaluation = evaluationMetadataFor(protocolLoaded, options.mode, options.execution);
  const baseRecord = {
    schemaVersion: 1 as const,
    caseId: loaded.manifest.id,
    reviewer,
    evaluation,
    snapshot,
  };
  const reservation = options.ledger?.reserveCase({
    maxRequests: modeConfig.budgets.maxRequests,
    maxTotalInputTokens: modeConfig.budgets.maxTotalInputTokens,
    maxTotalOutputTokens: modeConfig.budgets.maxTotalOutputTokens,
  });

  let materialized: ReturnType<typeof materializeFixture> | undefined;
  let stage = 'materialize';
  let settled = false;
  try {
    materialized = materializeFixture(loaded, options.baseline, root);
    stage = 'review';
    const candidatePatch = fs.readFileSync(
      path.resolve(root, loaded.manifest.fixture.candidatePatch),
      'utf-8',
    );
    const runReview = options.runReview ?? runGuardReview;
    const env = options.env ?? {};
    const budgetOptions = {
      maxInputTokensPerCall: modeConfig.budgets.maxInputTokensPerCall,
      maxTotalInputTokens: modeConfig.budgets.maxTotalInputTokens,
      maxOutputTokensPerCall: modeConfig.budgets.maxOutputTokensPerCall,
      maxTotalOutputTokens: modeConfig.budgets.maxTotalOutputTokens,
      maxRequests: modeConfig.budgets.maxRequests,
      timeoutMs: modeConfig.budgets.timeoutMs,
      maxParallel: modeConfig.budgets.maxParallel,
    };
    const provider = options.provider ?? (options.adapter ? options.adapter.name : undefined);
    const runOptions: RunOptions = options.mode === 'scanners-only'
      ? {
          root: materialized.dir,
          diffContent: candidatePatch,
          baseRef: 'HEAD~1',
          scannersOnly: true,
          env,
        }
      : {
          root: materialized.dir,
          diffContent: candidatePatch,
          baseRef: 'HEAD~1',
          profile: 'standard',
          mode: options.mode,
          env,
          ...budgetOptions,
          ...(options.adapter ? { adapter: options.adapter } : {}),
          ...(options.creditLedger ? { creditLedger: options.creditLedger } : {}),
          ...(provider ? { provider } : {}),
          ...(options.model ? { model: options.model } : {}),
          ...(modeConfig.settings.scannerPolicy === 'disabled' ? { noScanners: true } : {}),
        };
    const result = await runReview(runOptions);
    const finishedMs = now();
    const outcome = classifyEvaluationOutcome(result);
    const record: RawReviewRecord = {
      ...baseRecord,
      startedAt: new Date(startedMs).toISOString(),
      finishedAt: new Date(Math.max(startedMs, finishedMs)).toISOString(),
      durationMs: Math.max(0, finishedMs - startedMs),
      status: outcome.status,
      failure: outcome.failure,
      findings: normalizeEvaluationFindings(result),
      usage: usageRecordFromGuardResult(result),
      rawOutput: result,
    };
    if (reservation) {
      options.ledger?.settle(reservation, record.usage);
      settled = true;
    }
    return record;
  } catch (err) {
    if (err instanceof ExperimentBudgetError) throw err;
    const finishedMs = now();
    const reason = err instanceof Error ? err.message.split('\n')[0] || err.name : String(err);
    const usage = failureUsage(options.mode, reservation);
    if (reservation && !settled) {
      options.ledger?.settle(reservation, usage);
      settled = true;
    }
    return {
      ...baseRecord,
      startedAt: new Date(startedMs).toISOString(),
      finishedAt: new Date(Math.max(startedMs, finishedMs)).toISOString(),
      durationMs: Math.max(0, finishedMs - startedMs),
      status: 'failed',
      failure: { stage, reason },
      findings: [],
      usage,
      rawOutput: null,
    };
  } finally {
    materialized?.cleanup();
  }
}

export interface EvaluationRecordProblemContext {
  loaded: LoadedCase;
  baseline: Baseline;
  protocol: LoadedEvaluationProtocol;
  root?: string;
  /** Callers that already compare every snapshot field can skip the coarse check. */
  checkSnapshot?: boolean;
}

/** Validate mode/protocol consistency and reviewer-input identity for replay. */
export function validateEvaluationRecord(
  record: RawReviewRecord,
  context: EvaluationRecordProblemContext,
): string[] {
  const problems: string[] = [];
  const evaluation = record.evaluation;
  const root = context.root ?? DEFAULT_REVIEW_ROOT;
  if (evaluation.protocolId !== context.protocol.protocol.protocolId) {
    problems.push(`${record.caseId}: protocolId ${evaluation.protocolId} does not match frozen protocol`);
  }
  if (evaluation.protocolSha256 !== context.protocol.sha256) {
    problems.push(`${record.caseId}: protocolSha256 does not match frozen protocol`);
  }
  let expectedMode: EvaluationProtocol['modes'][number] | undefined;
  try {
    expectedMode = protocolMode(context.protocol.protocol, evaluation.mode);
  } catch {
    problems.push(`${record.caseId}: protocol does not define evaluation mode ${evaluation.mode}`);
  }
  if (expectedMode) {
    if (!isDeepStrictEqual(evaluation.budgets, expectedMode.budgets)) {
      problems.push(`${record.caseId}: evaluation budgets do not match the frozen protocol`);
    }
    if (!isDeepStrictEqual(evaluation.settings, expectedMode.settings)) {
      problems.push(`${record.caseId}: evaluation settings do not match the frozen protocol`);
    }
  }
  if (evaluation.liveInference && !context.protocol.protocol.liveModelRunsAuthorized) {
    problems.push(`${record.caseId}: live inference is recorded without protocol authorization`);
  }
  if (evaluation.mode === 'scanners-only') {
    if (record.reviewer.kind !== 'legacy-guard-scanners-only' || record.reviewer.model !== null) {
      problems.push(`${record.caseId}: scanners-only evaluation must use the scanners-only reviewer`);
    }
  } else if (record.reviewer.kind === 'legacy-guard-scanners-only') {
    problems.push(`${record.caseId}: semantic evaluation cannot use the scanners-only reviewer`);
  }
  if (context.checkSnapshot !== false) {
    const snapshot = record.snapshot;
    const expected = expectedSnapshotDescriptor(context.loaded, context.baseline, root);
    if (!isDeepStrictEqual(snapshot, expected)) {
      problems.push(`${record.caseId}: snapshot does not match the replay fixture`);
    }
  }
  const input = buildReviewerInput(context.loaded, root);
  if (input.reviewerId !== context.loaded.manifest.reviewerId) {
    problems.push(`${record.caseId}: reviewer input opaque id does not match the manifest`);
  }
  if ('caseId' in (input as unknown as Record<string, unknown>)) {
    problems.push(`${record.caseId}: reviewer input must not expose the internal case id`);
  }
  return problems;
}

export interface DeterministicReplayResult {
  root: string;
  protocol: LoadedEvaluationProtocol | null;
  records: RawReviewRecord[];
  problems: string[];
}

/** Validate every committed raw record against the frozen protocol and fixtures. */
export function verifyDeterministicReplay(
  root: string = DEFAULT_REVIEW_ROOT,
): DeterministicReplayResult {
  const resolvedRoot = path.resolve(root);
  const problems: string[] = [];
  const records: RawReviewRecord[] = [];
  let protocol: LoadedEvaluationProtocol | null = null;

  try {
    protocol = loadEvaluationProtocol(resolvedRoot);
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
  }

  let validation: ReturnType<typeof validateCorpus>;
  try {
    validation = validateCorpus(resolvedRoot, { verifyPatches: true });
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
    return { root: resolvedRoot, protocol, records, problems };
  }
  problems.push(...validation.problems);

  let baseline: Baseline;
  try {
    baseline = loadBaseline(resolvedRoot);
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
    return { root: resolvedRoot, protocol, records, problems };
  }
  if (!protocol) return { root: resolvedRoot, protocol, records, problems };

  try {
    problems.push(...validatePendingAdjudicationQueue(resolvedRoot, { protocol }));
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
  }

  const caseById = new Map(validation.cases.map((loaded) => [loaded.manifest.id, loaded]));
  const recordsRoot = path.join(resolvedRoot, 'records');
  if (!fs.existsSync(recordsRoot)) {
    problems.push('no raw records found for deterministic replay');
    return { root: resolvedRoot, protocol, records, problems };
  }
  const dirs = fs
    .readdirSync(recordsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const dir of dirs) {
    const dirPath = path.join(recordsRoot, dir);
    const files = fs
      .readdirSync(dirPath)
      .filter((name) => name.endsWith('.json'))
      .sort();
    const seenCases = new Set<string>();
    let directoryReviewer: RawReviewRecord['reviewer'] | undefined;
    for (const name of files) {
      const file = path.join(dirPath, name);
      let record: RawReviewRecord;
      try {
        record = loadRawRecord(file);
      } catch (err) {
        problems.push(`${path.relative(resolvedRoot, file).split(path.sep).join('/')}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      records.push(record);
      if (`${record.caseId}.json` !== name) {
        problems.push(`${record.caseId}: record file ${dir}/${name} must be named ${record.caseId}.json`);
      }
      if (seenCases.has(record.caseId)) {
        problems.push(`${record.caseId}: duplicate raw record in ${dir}`);
      }
      seenCases.add(record.caseId);
      if (record.reviewer.id !== dir) {
        problems.push(`${record.caseId}: record directory ${dir} does not match reviewer id ${record.reviewer.id}`);
      }
      if (!directoryReviewer) {
        directoryReviewer = record.reviewer;
      } else if (!isDeepStrictEqual(record.reviewer, directoryReviewer)) {
        problems.push(`${record.caseId}: reviewer descriptor differs from other records in ${dir}`);
      }
      const loaded = caseById.get(record.caseId);
      if (!loaded) {
        problems.push(`${record.caseId}: record references an unknown case`);
        continue;
      }
      problems.push(...validateEvaluationRecord(record, {
        loaded,
        baseline,
        protocol,
        root: resolvedRoot,
      }));
      if (record.evaluation.execution !== 'deterministic-replay' || record.evaluation.liveInference) {
        problems.push(`${record.caseId}: record is not a deterministic-replay record`);
      }
    }
    for (const caseId of caseById.keys()) {
      if (!seenCases.has(caseId)) {
        problems.push(`${dir}: no raw record for case ${caseId}`);
      }
    }
  }
  if (records.length === 0) {
    problems.push('no raw records found for deterministic replay');
  }
  return { root: resolvedRoot, protocol, records, problems };
}
