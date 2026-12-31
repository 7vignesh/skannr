/**
 * Review runner — orchestrates the full guard pipeline:
 * build symbol diffs → enrich with call context → batch → call LLM → validate.
 *
 * Legacy Guard keeps its existing behavior. When the opt-in review profile is
 * active (`.skannr/review.json` or review flags/env), it adds validated config,
 * privacy enforcement, source filtering, credential redaction, budgets and
 * capability-checked restricted provider calls. Snapshot-backed reviews report
 * complete diff coverage, including excluded and incomplete inputs (#117/#123).
 */

import { loadRules, loadGuardConfig } from './rules-loader';
import { buildSymbolDiffs, buildSymbolDiffsFromDiff } from './symbol-diff';
import { enrichWithCallContext, enrichWithCallContextFromSnapshot } from './call-context';
import {
  buildSystemPrompt,
  buildUserPrompt,
  runCorrectnessReviewWithDetails,
  runLlmReview,
  runLlmReviewWithDetails,
  runVerificationReviewWithDetails,
} from './provider';
import { verifyViolations, verifyViolationsFromSnapshot } from './evidence-verifier';
import { runScanners } from './scanners';
import {
  DEFAULT_REVIEW_BUDGETS,
  isReviewModeRequested,
  resolveReviewConfig,
  resolveReviewPrivacy,
} from './review-config';
import type { ReviewOverrides, ResolvedReviewConfig } from './review-config';
import { createSourceFilter } from './source-filter';
import {
  CreditAccountingError,
  CreditAccountingLedger,
  ReviewBudgetError,
  ReviewBudgetTracker,
  estimateCallInputTokens,
  estimateTokens,
  verificationBudgetReserve,
} from './budgets';
import { ProviderError, redactCredentials } from './providers';
import type { ProcessRunner, ProviderAdapter } from './providers';
import {
  captureStagedSnapshot,
  captureRangeSnapshot,
  type ReviewSnapshot,
} from './review/snapshot';
import {
  buildReviewInventory,
  finalizeReviewCoverage,
  type ReviewInventory,
} from './review/inventory';
import {
  buildCorrectnessSystemPrompt,
  buildCorrectnessUserPrompt,
  finalizeCorrectnessFindings,
  validateCorrectnessCandidates,
  type CorrectnessContextPrompt,
  type IndexedCorrectnessCandidate,
  type RejectedCorrectnessCandidate,
} from './review/correctness';
import {
  planReviewContext,
  selectUnitScopedContextForUnits,
  toRetrievalMetadata,
  type ContextPlanResult,
  type ContextSpan,
  type RetrievalPromptUsage,
} from './review/context-plan';
import { ContextBroker, type ContextBrokerInventory } from './review/context-broker';
import {
  DEEP_REVIEW_VERSION,
  buildDeepPassSystemPrompt,
  deepUnitKey,
  routeDeepPasses,
  type DeepPassKind,
  type DeepPassReport,
  type DeepPassStatus,
  type DeepReportMetadata,
  type DeepTerminationReason,
} from './review/deep';
import {
  extractIntentContracts,
  findDefaultIntentFile,
  type IntentExtraction,
} from './review/intent';
import {
  buildReviewReport,
  deriveCompleteness,
  deriveModelStatus,
  deriveVerdict,
  type PromptDiagnostic,
  type ReviewReportVerification,
} from './review/report';
import {
  applyVerificationResults,
  assignCausalClusters,
  buildVerificationSystemPrompt,
  buildVerificationUserPrompt,
  type CausalCluster,
  type VerifierRejectedResult,
  type VerificationItem,
} from './review/verification';
import type {
  GuardResult,
  ReviewCoverage,
  ReviewMetadata,
  ReviewResponse,
  SymbolDiffUnit,
  Violation,
} from './types';

interface SemanticVerificationRun {
  result?: { items: VerificationItem[]; rejected: VerifierRejectedResult[] };
  unavailableReason?: string;
  attempted: boolean;
  completed: boolean;
  requests: number;
  skippedForBudget?: number;
  error?: string;
}

interface SemanticVerificationBatch {
  findings: import('./review/correctness').CorrectnessFinding[];
}

/**
 * Run bounded independent verification calls. Verification failures are
 * reported as unverified/unavailable rather than failing the whole review or
 * reusing the correctness model's conclusions.
 */
async function runSemanticVerificationBatches(input: {
  options: RunOptions;
  cfg: ResolvedReviewConfig;
  tracker: ReviewBudgetTracker;
  findings: import('./review/correctness').CorrectnessFinding[];
  snapshot: ReviewSnapshot;
  intent?: IntentExtraction;
  /** Remaining time from the shared review timeout budget. */
  timeoutMs?: number;
  mode?: 'correctness' | 'deep';
  promptDiagnostics?: PromptDiagnostic[];
}): Promise<SemanticVerificationRun> {
  const { options, cfg, tracker, findings, snapshot, intent } = input;
  const beforeRequests = tracker.snapshot().requests;
  const systemPrompt = buildVerificationSystemPrompt();
  const batches: SemanticVerificationBatch[] = [];
  let current: SemanticVerificationBatch['findings'] = [];
  let skippedForBudget = 0;

  const fits = (list: SemanticVerificationBatch['findings']): boolean =>
    estimateCallInputTokens(systemPrompt, buildVerificationUserPrompt(list, snapshot, intent))
      <= cfg.budgets.maxInputTokensPerCall;

  for (const finding of findings) {
    if (!fits([finding])) {
      skippedForBudget += 1;
      continue;
    }
    if (current.length > 0 && !fits([...current, finding])) {
      batches.push({ findings: current });
      current = [finding];
    } else {
      current.push(finding);
    }
  }
  if (current.length > 0) batches.push({ findings: current });

  if (batches.length === 0) {
    return {
      unavailableReason:
        `Independent verifier skipped all ${findings.length} finding(s): each verification prompt exceeds ` +
        `maxInputTokensPerCall (${cfg.budgets.maxInputTokensPerCall}).`,
      attempted: false,
      completed: false,
      requests: 0,
      ...(skippedForBudget > 0 ? { skippedForBudget } : {}),
    };
  }

  const items: VerificationItem[] = [];
  const rejected: VerifierRejectedResult[] = [];
  let error: string | undefined;
  let attempted = false;
  const env = options.env ?? process.env;
  const secrets = [
    cfg.config.apiKey,
    env.SKANNR_REVIEW_API_KEY,
    env.SKANNR_GUARD_API_KEY,
    env.OPENAI_API_KEY,
    env.GEMINI_API_KEY,
  ];

  const external = options.signal;
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = (): void => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }
  const effectiveTimeoutMs = Math.max(1, input.timeoutMs ?? cfg.budgets.timeoutMs);
  const verifyStarted = Date.now();
  const verifyDeadline = verifyStarted + effectiveTimeoutMs;
  const formatVerificationTimeout = (): string =>
    `Verification timed out after ${effectiveTimeoutMs}ms (case timeout budget ${cfg.budgets.timeoutMs}ms).`;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, effectiveTimeoutMs);
  timer.unref?.();

  try {
    for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
      const batch = batches[batchIndex];
      if (external?.aborted) {
        throw new ProviderError('cancelled', cfg.provider, `Provider call cancelled (${cfg.provider}).`);
      }
      if (timedOut || Date.now() >= verifyDeadline) {
        timedOut = true;
        error = error ?? formatVerificationTimeout();
        break;
      }
      attempted = true;
      const callStarted = Date.now();
      const remainingBudgetMs = Math.max(0, verifyDeadline - callStarted);
      const batchTimeoutMs = Math.max(1, remainingBudgetMs);
      const verificationUserIdPrompt = buildVerificationUserPrompt(batch.findings, snapshot, intent);
      const diagnostic: PromptDiagnostic | undefined = input.promptDiagnostics
        ? {
            sequence: input.promptDiagnostics.length + 1,
            purpose: 'verification',
            mode: input.mode ?? 'correctness',
            batchIndex,
            findings: batch.findings.length,
            systemPromptTokens: estimateTokens(systemPrompt),
            userPromptTokens: estimateTokens(verificationUserIdPrompt),
            totalInputTokens: estimateCallInputTokens(systemPrompt, verificationUserIdPrompt),
            timeoutMs: batchTimeoutMs,
            remainingBudgetMs,
            status: 'completed',
          }
        : undefined;
      if (diagnostic) input.promptDiagnostics!.push(diagnostic);
      try {
        const response = await runVerificationReviewWithDetails(cfg.config, batch.findings, snapshot, {
          purpose: 'verification',
          restricted: true,
          validateCapability: true,
          requireReadOnlyFreshSession: true,
          root: options.root,
          signal: controller.signal,
          timeoutMs: batchTimeoutMs,
          ...(intent ? { intent } : {}),
          ...(options.adapter ? { adapter: options.adapter } : {}),
          ...(options.runner ? { runner: options.runner } : {}),
          sanitizePrompt: (text) => redactCredentials(text, secrets),
          beforeCall: (info) => tracker.beforeCall({ ...info, purpose: 'verification' }),
          onUsage: (usage, outputText, reserved) => tracker.recordUsage(usage, outputText, reserved, 'verification'),
          onCallFailed: (reserved, err) => tracker.releaseCall(reserved, err, 'verification'),
        });
        if (diagnostic) {
          diagnostic.durationMs = Math.max(0, Date.now() - callStarted);
        }
        items.push(...response.items);
        rejected.push(...response.rejected);
        if (tracker.isCreditHalted()) {
          error = error ?? tracker.creditHaltReason();
          break;
        }
      } catch (err) {
        if (diagnostic) {
          diagnostic.durationMs = Math.max(0, Date.now() - callStarted);
        }
        if (err instanceof ProviderError && err.code === 'cancelled' && external?.aborted) {
          throw err;
        }
        const isProviderTimeout = err instanceof ProviderError && err.code === 'timeout';
        const reason = timedOut
          ? formatVerificationTimeout()
          : err instanceof Error
            ? err.message.split('\n')[0]
            : String(err);
        if (diagnostic) {
          diagnostic.status = 'failed';
          diagnostic.failureReason = reason;
        }
        error = error ?? reason;
        if (
          timedOut
          || isProviderTimeout
          || err instanceof ReviewBudgetError
          || err instanceof CreditAccountingError
          || tracker.isCreditHalted()
        ) break;
      }
    }
  } finally {
    clearTimeout(timer);
    if (external) external.removeEventListener('abort', onExternalAbort);
  }

  const afterRequests = tracker.snapshot().requests;
  const requests = Math.max(0, afterRequests - beforeRequests);
  const hasResults = items.length > 0 || rejected.length > 0;
  const completed = !error && batches.length > 0;
  if (!hasResults && error) {
    return {
      unavailableReason: error,
      attempted,
      completed: false,
      requests,
      ...(skippedForBudget > 0 ? { skippedForBudget } : {}),
      error,
    };
  }
  return {
    ...(hasResults ? { result: { items, rejected } } : {}),
    ...(error ? { unavailableReason: error } : {}),
    attempted,
    completed,
    requests,
    ...(skippedForBudget > 0 ? { skippedForBudget } : {}),
    ...(error ? { error } : {}),
  };
}

/** Maximum symbols to include in a single LLM call (legacy behavior). */
const BATCH_SIZE = 15;
/** Legacy concurrency. */
const CONCURRENCY = 3;

export interface RunOptions {
  /** Project root directory. */
  root: string;
  /** Review mode: legacy rules (default), advisory correctness, or opt-in deep. */
  mode?: 'rules' | 'correctness' | 'deep';
  /** Explicitly request the staged-index snapshot (conflicts with base/pr-mode). */
  staged?: boolean;
  /** If provided, review this diff instead of staged files. */
  diffContent?: string;
  /** Skip cross-file caller/callee context (faster, cheaper). */
  diffOnly?: boolean;
  /** Base ref the `diffContent` was measured from (for example `origin/main`). */
  baseRef?: string;
  /** Skip the deterministic scanners (gitleaks, semgrep, osv-scanner). */
  noScanners?: boolean;
  /** Run only the scanners: no provider is resolved and no model is called. */
  scannersOnly?: boolean;
  /** Max rows in one rendered unit part before splitting a large hunk (default 80). */
  maxUnitDiffLines?: number;
  /** Overlap rows between split parts of a large hunk (default 6). */
  overlapLines?: number;
  /** Optional cap on units sent to the provider; unreviewed units are reported incomplete. */
  maxUnits?: number;

  /** Opt-in review profile options (flags; env/file/defaults fill the rest). */
  profile?: string;
  privacy?: string;
  offline?: boolean;
  provider?: string;
  model?: string;
  maxInputTokensPerCall?: number;
  maxTotalInputTokens?: number;
  maxOutputTokensPerCall?: number;
  maxTotalOutputTokens?: number;
  maxRequests?: number;
  timeoutMs?: number;
  maxParallel?: number;
  verificationTimeReserveMs?: number;
  correctnessPerBatchTimeoutMs?: number;
  deepPerBatchTimeoutMs?: number;
  exclude?: string[];
  /** Explicit local intent/acceptance file (relative to root). */
  intentFile?: string;
  /** Supplied issue/requirement text (untrusted evidence, never reviewer policy). */
  intentText?: string;
  /** Explicitly chosen second model for deep-mode verification (no fallback). */
  secondModel?: string;
  signal?: AbortSignal;
  /** Injected environment for deterministic tests; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Injected adapter/process runner for deterministic tests (new profile). */
  adapter?: ProviderAdapter;
  runner?: ProcessRunner;
  /** Shared fail-closed credit ledger across requests/cases (optional). */
  creditLedger?: CreditAccountingLedger;
}

/** Same threshold the LLM findings have always used: a confident high/critical finding fails the review. */
function isBlocking(v: Violation): boolean {
  return v.confidence >= 0.7 && (v.severity === 'high' || v.severity === 'critical');
}

function reviewOverridesFrom(options: RunOptions): ReviewOverrides {
  return {
    profile: options.profile,
    privacy: options.privacy,
    offline: options.offline,
    provider: options.provider,
    model: options.model,
    maxInputTokensPerCall: options.maxInputTokensPerCall,
    maxTotalInputTokens: options.maxTotalInputTokens,
    maxOutputTokensPerCall: options.maxOutputTokensPerCall,
    maxTotalOutputTokens: options.maxTotalOutputTokens,
    maxRequests: options.maxRequests,
    timeoutMs: options.timeoutMs,
    maxParallel: options.maxParallel,
    verificationTimeReserveMs: options.verificationTimeReserveMs,
    correctnessPerBatchTimeoutMs: options.correctnessPerBatchTimeoutMs,
    deepPerBatchTimeoutMs: options.deepPerBatchTimeoutMs,
    exclude: options.exclude,
    intentFile: options.intentFile,
    intentText: options.intentText,
    secondModel: options.secondModel,
  };
}

function makeReviewMetadata(
  cfg: ResolvedReviewConfig,
  tracker: ReviewBudgetTracker,
  excluded: Array<{ file: string; reason: string }>,
): ReviewMetadata {
  return {
    profile: cfg.profile,
    privacy: cfg.privacy,
    provider: cfg.provider,
    transport: cfg.transport,
    remoteSourceTransfer: cfg.remoteSourceTransfer,
    privacyDisclosure: cfg.privacyDisclosure,
    budgets: { ...cfg.budgets },
    usage: tracker.snapshot(),
    ...(excluded.length > 0 ? { excluded: [...excluded] } : {}),
  };
}

/** Pack units into batches that fit the per-call input estimate budget. */
function batchUnitsByBudget(
  units: SymbolDiffUnit[],
  rules: Parameters<typeof buildSystemPrompt>[0],
  maxInputTokensPerCall: number,
  fullDiff: boolean,
): SymbolDiffUnit[][] {
  const systemPrompt = buildSystemPrompt(rules);
  const batches: SymbolDiffUnit[][] = [];
  let current: SymbolDiffUnit[] = [];
  const promptOptions = fullDiff ? { fullDiff: true } : {};

  const fits = (list: SymbolDiffUnit[]): boolean =>
    estimateCallInputTokens(systemPrompt, buildUserPrompt(list, promptOptions)) <= maxInputTokensPerCall;

  for (const unit of units) {
    if (!fits([unit])) {
      const estimate = estimateCallInputTokens(systemPrompt, buildUserPrompt([unit], promptOptions));
      throw new ReviewBudgetError(
        'maxInputTokensPerCall',
        `Review budget exceeded: symbol ${unit.file}:${unit.symbol} needs an estimated ${estimate} input tokens, ` +
        `above maxInputTokensPerCall ${maxInputTokensPerCall}. Reduce the change or raise the budget explicitly.`,
      );
    }
    if (current.length > 0 && !fits([...current, unit])) {
      batches.push(current);
      current = [unit];
    } else {
      current.push(unit);
    }
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

interface ExtractConfiguredIntentInput {
  root: string;
  cfg: ResolvedReviewConfig;
  snapshot: ReviewSnapshot;
  units: SymbolDiffUnit[];
  contextSpans?: Parameters<typeof extractIntentContracts>[0]['contextSpans'];
  includeFile?: (rel: string) => boolean;
}

/**
 * Extract intent contracts only when an explicit local intent file or supplied
 * issue text is configured/available. Without an explicit source, R3/R4 prompt
 * and budget behavior remains unchanged.
 */
function extractConfiguredIntent(input: ExtractConfiguredIntentInput): IntentExtraction | undefined {
  const configuredFile = input.cfg.intentFile ?? findDefaultIntentFile(input.root);
  if (!configuredFile && !input.cfg.intentText) return undefined;
  return extractIntentContracts({
    root: input.root,
    snapshot: input.snapshot,
    ...(configuredFile ? { intentFile: configuredFile } : {}),
    ...(input.cfg.intentText ? { intentText: input.cfg.intentText } : {}),
    units: input.units,
    ...(input.contextSpans ? { contextSpans: input.contextSpans } : {}),
    ...(input.includeFile ? { includeFile: input.includeFile } : {}),
  });
}

/**
 * Run the full guard review pipeline.
 * Returns a GuardResult with violations, or throws with exit code 2 errors.
 */
export async function runGuardReview(options: RunOptions): Promise<GuardResult> {
  const {
    root,
    diffContent,
    baseRef,
    diffOnly = false,
    noScanners = false,
    scannersOnly = false,
    maxUnitDiffLines,
    overlapLines,
    maxUnits,
  } = options;
  const started = Date.now();
  const env = options.env ?? process.env;
  const overrides = reviewOverridesFrom(options);
  const correctnessMode = options.mode === 'correctness';
  const deepMode = options.mode === 'deep';
  if (options.mode !== undefined && options.mode !== 'rules' && options.mode !== 'correctness' && options.mode !== 'deep') {
    throw new Error(`Unsupported --mode "${options.mode}". Supported: rules, correctness, deep.`);
  }
  if (correctnessMode && scannersOnly) {
    throw new Error('Incompatible flags: --mode correctness conflicts with --scanners-only (scanners-only never calls a model).');
  }
  if (deepMode && scannersOnly) {
    throw new Error('Incompatible flags: --mode deep conflicts with --scanners-only (scanners-only never calls a model).');
  }
  if (options.staged && baseRef !== undefined) {
    throw new Error('Incompatible flags: --staged conflicts with --base/--pr-mode.');
  }
  const reviewMode = correctnessMode || deepMode || isReviewModeRequested(root, overrides, env);
  const snapshotRequired = correctnessMode || deepMode;

  if (scannersOnly && noScanners) {
    throw new Error('--scanners-only and --no-scanners together: nothing would run.');
  }

  // Capture the snapshot once, before rules, scanners, context or evidence read anything.
  let snapshot: ReviewSnapshot | undefined;
  if (baseRef) {
    try {
      snapshot = captureRangeSnapshot(root, baseRef);
    } catch (err) {
      // Preserve the legacy path for explicit diff strings whose base ref is not local.
      if (!diffContent || snapshotRequired) throw err;
    }
  } else if (!diffContent) {
    try {
      snapshot = captureStagedSnapshot(root);
    } catch (err) {
      if (snapshotRequired) throw err;
      snapshot = undefined;
    }
  }
  if (snapshotRequired && !snapshot) {
    throw new Error(correctnessMode
      ? 'Correctness mode requires an immutable git snapshot (staged index or committed range).'
      : 'Deep mode requires an immutable git snapshot (staged index or committed range).');
  }

  // 1. Load rules
  const rules = loadRules(root);

  // Resolve review profile config once when active. Legacy Guard does not read
  // `.skannr/review.json` and keeps `loadGuardConfig` precedence.
  let reviewCfg: ResolvedReviewConfig | undefined;
  let scannersOffline = false;
  if (reviewMode) {
    if (scannersOnly) {
      scannersOffline = resolveReviewPrivacy(root, overrides, env) === 'offline';
    } else {
      reviewCfg = resolveReviewConfig(root, overrides, env, deepMode ? { preset: 'deep' } : undefined);
      scannersOffline = reviewCfg.privacy === 'offline';
    }
  }

  // 2. Load provider config. Scanners-only never needs a provider or a key.
  const config = scannersOnly ? undefined : (reviewCfg ? reviewCfg.config : loadGuardConfig(root));

  // 2b. Deterministic scanners. They run before the symbol check so a secret in a
  //     file with no parsed symbols (.env, a lockfile) is still scanned, and they
  //     skip the evidence check below because they have no quoted evidence.
  const scan = noScanners
    ? undefined
    : runScanners({
        root,
        mode: snapshot ? snapshot.mode : diffContent ? 'range' : 'staged',
        diffText: snapshot ? snapshot.diffText : diffContent,
        baseRef,
        ...(scannersOffline ? { offline: true } : {}),
        ...(snapshot
          ? {
              snapshot: {
                diffText: snapshot.diffText,
                baseRev: snapshot.mode === 'range'
                  ? snapshot.identity.mergeBaseSha
                  : snapshot.identity.headSha || undefined,
                readChanged: (file: string) => snapshot!.readFile(file, 'new'),
                readBase: (file: string) => snapshot!.readFile(file, 'old'),
              },
            }
          : {}),
      });
  const scannerViolations = scan?.violations ?? [];

  if (scannersOnly) {
    const ran = scan?.report.ran ?? [];
    const ranText = ran.length > 0 ? `Scanners run: ${ran.join(', ')}.` : 'No scanner could run.';
    return {
      response: {
        violations: scannerViolations,
        status: scannerViolations.some(isBlocking) ? 'fail' : 'pass',
        summary: scannerViolations.length > 0
          ? `Scanners only, no AI review. ${scannerViolations.length} violation(s) found. ${ranText}`
          : `Scanners only, no AI review. No scanner findings. ${ranText}`,
      },
      rulesUsed: rules,
      symbolsReviewed: 0,
      durationMs: Date.now() - started,
      scanners: scan?.report,
      reviewMode: 'scanners-only',
    };
  }

  if (reviewCfg && options.signal?.aborted) {
    throw new ProviderError(
      'cancelled',
      reviewCfg.provider,
      `Provider call cancelled (${reviewCfg.provider}).`,
    );
  }

  const tracker = new ReviewBudgetTracker(
    reviewCfg?.budgets ?? DEFAULT_REVIEW_BUDGETS,
    options.signal,
    {
      ...(reviewCfg?.provider ? { provider: reviewCfg.provider } : {}),
      ...(options.creditLedger ? { creditLedger: options.creditLedger } : {}),
    },
  );
  const excludedFiles: Array<{ file: string; reason: string }> = [];
  const sourceFilter = reviewCfg ? createSourceFilter(root, { exclude: reviewCfg.exclude }) : undefined;
  const symbolOptions = sourceFilter
    ? {
        filter: (relFile: string) => sourceFilter.check(relFile),
        onExcluded: (file: string, reason: string) => excludedFiles.push({ file, reason }),
      }
    : undefined;
  if (snapshot && sourceFilter) {
    const seen = new Set<string>();
    for (const entry of snapshot.files) {
      const paths = [entry.path, ...(entry.oldPath ? [entry.oldPath] : [])];
      for (const relPath of paths) {
        if (seen.has(relPath)) continue;
        const decision = sourceFilter.check(relPath);
        if (decision.excluded) {
          seen.add(relPath);
          excludedFiles.push({ file: relPath, reason: decision.reason ?? 'excluded' });
        }
      }
    }
  }

  // 3. Build covered review units from the captured snapshot (or the legacy path)
  let inventory: ReviewInventory | undefined;
  let units: SymbolDiffUnit[];
  if (snapshot) {
    inventory = buildReviewInventory(snapshot, {
      maxDiffLines: maxUnitDiffLines,
      overlapLines,
      ...(sourceFilter ? { sourceFilter } : {}),
    });
    units = inventory.units;
  } else if (diffContent) {
    units = buildSymbolDiffsFromDiff(root, diffContent, symbolOptions);
  } else {
    units = buildSymbolDiffs(root, symbolOptions);
  }

  const coverageFor = (delivered: Set<string>, reasons?: Map<string, string>): ReviewCoverage | undefined =>
    inventory
      ? finalizeReviewCoverage(inventory, {
          delivered,
          ...(reasons ? { incompleteReasons: reasons } : {}),
        })
      : undefined;

  if (units.length === 0) {
    const coverage = coverageFor(new Set());
    if (correctnessMode || deepMode) {
      const hadReviewableUnits = false;
      const reviewedUnits = 0;
      const completeness = deriveCompleteness({ coverage, hadReviewableUnits, reviewedUnits });
      const verdict = deriveVerdict({
        scannerFindings: scannerViolations,
        findingsCount: 0,
        rejectedCandidates: 0,
        completeness: completeness.completeness,
      });
      const usage = tracker.snapshot();
      const model = deriveModelStatus({ hadReviewableUnits, reviewedUnits });
      const emptyIntent = extractConfiguredIntent({
        root,
        cfg: reviewCfg!,
        snapshot: snapshot!,
        units: [],
        ...(sourceFilter ? { includeFile: (rel: string) => !sourceFilter.isExcluded(rel) } : {}),
      });
      let emptyDeep: DeepReportMetadata | undefined;
      if (deepMode) {
        const routing = routeDeepPasses({
          units: [],
          snapshot: snapshot!,
          ...(sourceFilter ? { includeFile: (rel: string) => !sourceFilter.isExcluded(rel) } : {}),
        });
        const passReports: DeepPassReport[] = routing.passes.map((entry) => ({
          kind: entry.kind,
          status: entry.active ? 'not_run' : 'skipped',
          reason: entry.active ? 'no reviewable units' : entry.reason,
          batchesPlanned: 0,
          batchesCompleted: 0,
          requests: 0,
          estimatedInputTokens: 0,
          unitsPlanned: 0,
          unitsReviewed: 0,
          candidates: 0,
          rejected: 0,
        }));
        emptyDeep = {
          version: DEEP_REVIEW_VERSION,
          mode: 'deep',
          changeKind: routing.changeKind,
          routing: {
            active: routing.active,
            skipped: routing.skipped,
            passes: routing.passes,
          },
          passes: passReports,
          coverage: {
            unitsPlanned: 0,
            unitsReviewed: 0,
            passesPlanned: routing.passes.length,
            passesActive: routing.active.length,
            passesCompleted: 0,
            passesSkipped: passReports.filter((p) => p.status === 'skipped').length,
            batchesPlanned: 0,
            batchesCompleted: 0,
          },
          termination: {
            reason: routing.changeKind === 'documentation_only' ? 'documentation_only' : 'no_active_passes',
            detail: routing.changeKind === 'documentation_only'
              ? 'Documentation-only change: all model review passes were skipped.'
              : 'No reviewable model units were present; no deep passes were run.',
          },
          ...(reviewCfg!.secondModel
            ? {
                secondModel: {
                  model: reviewCfg!.secondModel,
                  purpose: 'semantic_verification' as const,
                  used: false,
                  fallback: 'none' as const,
                },
              }
            : {}),
          limitations: [
            'Deep mode runs bounded heuristic-routed passes; deterministic tests demonstrate pipeline behavior, not model-quality improvement.',
            ...(routing.changeKind === 'documentation_only'
              ? ['Documentation-only change: model review passes were skipped by risk-based routing.']
              : []),
          ],
        };
      }
      const report = buildReviewReport({
        snapshot: snapshot!,
        coverage,
        hunkDispositions: coverage?.hunks ?? [],
        excludedFiles: coverage?.excluded ?? [],
        completeness: completeness.completeness,
        completenessReason: completeness.reason,
        verdict: verdict.verdict,
        verdictReason: verdict.reason,
        findings: [],
        rejectedCandidates: [],
        deduplicatedCandidates: 0,
        ...(scan?.report ? { scannerReport: scan.report } : {}),
        scannerFindings: scannerViolations,
        usage,
        durationMs: Date.now() - started,
        model,
        review: makeReviewMetadata(reviewCfg!, tracker, excludedFiles),
        ...(emptyIntent ? { intent: emptyIntent } : {}),
        ...(emptyDeep ? { deep: emptyDeep } : {}),
      });
      return {
        response: {
          violations: scannerViolations,
          status: verdict.verdict === 'changes_required' ? 'fail' : 'pass',
          summary: verdict.reason,
        },
        rulesUsed: rules,
        symbolsReviewed: 0,
        durationMs: Date.now() - started,
        scanners: scan?.report,
        reviewMode: 'llm',
        review: makeReviewMetadata(reviewCfg!, tracker, excludedFiles),
        ...(coverage ? { coverage } : {}),
        report,
      };
    }
    let summary = scannerViolations.length > 0
      ? `${scannerViolations.length} violation(s) found by scanners.`
      : 'No staged changes with identifiable symbols to review.';
    if (coverage && !coverage.complete) {
      summary += ` Review incomplete: ${coverage.counts.incompleteHunks} hunk(s) not reviewed.`;
    }
    return {
      response: {
        violations: scannerViolations,
        status: scannerViolations.some(isBlocking) ? 'fail' : 'pass',
        summary,
      },
      rulesUsed: rules,
      symbolsReviewed: 0,
      durationMs: Date.now() - started,
      scanners: scan?.report,
      reviewMode: 'llm',
      ...(reviewCfg ? { review: makeReviewMetadata(reviewCfg, tracker, excludedFiles) } : {}),
      ...(coverage ? { coverage } : {}),
    };
  }

  const reviewUnits = maxUnits !== undefined && maxUnits < units.length
    ? units.slice(0, Math.max(0, maxUnits))
    : units;
  const incompleteReasons = new Map<string, string>();
  if (reviewUnits.length < units.length) {
    for (const unit of units.slice(reviewUnits.length)) {
      if (unit.coverageId) {
        incompleteReasons.set(unit.coverageId, `unit budget exceeded (maxUnits=${maxUnits})`);
      }
    }
  }

  // 4. Enrich with call context (unless --diff-only)
  const contextOptions = sourceFilter
    ? { includeFile: (rel: string) => !sourceFilter.isExcluded(rel) }
    : undefined;
  const unitsToSend = diffOnly
    ? reviewUnits
    : snapshot
      ? enrichWithCallContextFromSnapshot(reviewUnits, snapshot, contextOptions)
      : enrichWithCallContext(reviewUnits, root, contextOptions);

  if (deepMode) {
    let contextPlan: ContextPlanResult | undefined;
    if (!diffOnly) {
      contextPlan = planReviewContext(snapshot!, unitsToSend, {
        ...(contextOptions?.includeFile ? { includeFile: contextOptions.includeFile } : {}),
      });
    }
    const intent = extractConfiguredIntent({
      root,
      cfg: reviewCfg!,
      snapshot: snapshot!,
      units: unitsToSend,
      ...(contextPlan ? { contextSpans: contextPlan.spans } : {}),
      ...(contextOptions?.includeFile ? { includeFile: contextOptions.includeFile } : {}),
    });
    const routing = routeDeepPasses({
      units: unitsToSend,
      snapshot: snapshot!,
      ...(contextOptions?.includeFile ? { includeFile: contextOptions.includeFile } : {}),
    });

    const external = options.signal;
    const controller = new AbortController();
    const reviewController = new AbortController();
    let timedOut = false;
    let reviewTimedOut = false;
    const onExternalAbort = (): void => {
      controller.abort();
      reviewController.abort();
    };
    if (external) {
      if (external.aborted) {
        controller.abort();
        reviewController.abort();
      } else {
        external.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const reviewStarted = Date.now();
    const deadline = reviewStarted + reviewCfg!.budgets.timeoutMs;
    const verificationTimeReserve = reviewCfg!.verificationTimeReserveMs;
    const reviewDeadline = Math.max(reviewStarted, deadline - verificationTimeReserve);
    const remainingMs = (): number => deadline - Date.now();
    const timer = setTimeout(() => {
      timedOut = true;
      reviewTimedOut = true;
      controller.abort();
      reviewController.abort();
    }, Math.max(1, deadline - Date.now()));
    timer.unref?.();
    const reviewTimer = setTimeout(() => {
      reviewTimedOut = true;
      reviewController.abort();
    }, Math.max(1, reviewDeadline - Date.now()));
    reviewTimer.unref?.();

    let brokerInventory: ContextBrokerInventory | undefined;
    let brokerSpans: ContextSpan[] = [];
    const deepPassReports: DeepPassReport[] = [];
    const allCandidates: IndexedCorrectnessCandidate[] = [];
    const allRejected: RejectedCorrectnessCandidate[] = [];
    const promptDiagnostics: PromptDiagnostic[] = [];
    const delivered = new Set<string>();
    let globalIndexOffset = 0;
    let stopReason: DeepTerminationReason | undefined;
    let modelError: string | undefined;
    let terminationDetail: string | undefined;
    let secondModelUsed = false;
    let deepSpansDelivered = 0;
    let deepTokensDelivered = 0;
    let deepMaxTokensPerBatch = 0;

    const emptyPassReport = (
      kind: DeepPassKind,
      status: DeepPassStatus,
      reason: string,
      error?: string,
    ): DeepPassReport => ({
      kind,
      status,
      reason,
      batchesPlanned: 0,
      batchesCompleted: 0,
      requests: 0,
      estimatedInputTokens: 0,
      unitsPlanned: 0,
      unitsReviewed: 0,
      candidates: 0,
      rejected: 0,
      ...(error ? { error } : {}),
    });

    try {
      const initialVerificationReserve = verificationBudgetReserve(reviewCfg!.budgets);
      if (initialVerificationReserve.requests > 0) {
        tracker.setVerificationReserve(initialVerificationReserve);
      }
      if (routing.changeKind !== 'documentation_only' && !diffOnly && unitsToSend.length > 0) {
        brokerInventory = runDeepContextBroker({
          snapshot: snapshot!,
          units: unitsToSend,
          cfg: reviewCfg!,
          ...(contextOptions?.includeFile ? { includeFile: contextOptions.includeFile } : {}),
          signal: external,
        });
        brokerSpans = brokerInventoryToContextSpans(brokerInventory, unitsToSend);
      }

      for (const entry of routing.passes) {
        if (!entry.active) {
          deepPassReports.push(emptyPassReport(entry.kind, 'skipped', entry.reason));
          continue;
        }
        if (stopReason) {
          deepPassReports.push(emptyPassReport(entry.kind, 'not_run', `not run after ${stopReason}`));
          continue;
        }
        if (tracker.isCreditHalted()) {
          stopReason = 'model_error';
          const detail = tracker.creditHaltReason() ?? 'Credit monitoring halted review.';
          terminationDetail = terminationDetail ?? detail;
          modelError = modelError ?? detail;
          deepPassReports.push(emptyPassReport(entry.kind, 'not_run', 'not run: credit monitoring halted'));
          continue;
        }
        if (unitsToSend.length === 0) {
          deepPassReports.push(emptyPassReport(entry.kind, 'skipped', 'no reviewable units'));
          continue;
        }
        if (external?.aborted || timedOut || Date.now() >= deadline) {
          stopReason = external?.aborted ? 'aborted' : 'time_budget';
          const detail = stopReason === 'time_budget'
            ? `Review timed out after ${reviewCfg!.budgets.timeoutMs}ms (provider ${reviewCfg!.provider}).`
            : `Provider call cancelled (${reviewCfg!.provider}).`;
          terminationDetail = terminationDetail ?? detail;
          modelError = modelError ?? detail;
          deepPassReports.push(emptyPassReport(entry.kind, 'not_run', `not run: ${stopReason}`));
          continue;
        }
        if (reviewTimedOut || Date.now() >= reviewDeadline) {
          stopReason = 'time_budget';
          const detail = `Stopped deep passes early to reserve time for verification (${verificationTimeReserve}ms reserved).`;
          terminationDetail = terminationDetail ?? detail;
          modelError = modelError ?? detail;
          deepPassReports.push(emptyPassReport(entry.kind, 'not_run', 'not run: time reserved for verification'));
          continue;
        }
        const systemPrompt = buildDeepPassSystemPrompt(entry.kind);
        const scopedKeys = new Set(routing.unitKeysByPass[entry.kind] ?? unitsToSend.map(deepUnitKey));
        const passUnits = unitsToSend.filter((unit) => scopedKeys.has(deepUnitKey(unit)));
        if (passUnits.length === 0) {
          deepPassReports.push(emptyPassReport(entry.kind, 'skipped', 'no units matched this pass signal'));
          continue;
        }
        let batches: CorrectnessBatchPlan[];
        try {
          batches = batchCorrectnessUnitsByBudget(
            passUnits,
            snapshot!,
            reviewCfg!.budgets.maxInputTokensPerCall,
            contextPlan,
            intent,
            {
              systemPrompt,
              extraSpans: brokerSpans,
              maxUnitsPerBatch: reviewCfg!.deepBatching.maxUnitsPerBatch,
              targetInputTokensPerBatch: reviewCfg!.deepBatching.targetInputTokensPerBatch,
              contextTokensPerBatch: reviewCfg!.deepBatching.contextTokensPerBatch,
            },
          );
        } catch (err) {
          const message = err instanceof Error ? err.message.split('\n')[0] : String(err);
          const status: DeepPassStatus = err instanceof ReviewBudgetError ? 'budget_exhausted' : 'failed';
          stopReason = err instanceof ReviewBudgetError ? 'token_budget' : 'model_error';
          modelError = modelError ?? message;
          terminationDetail = terminationDetail ?? message;
          deepPassReports.push({
            kind: entry.kind,
            status,
            reason: message,
            error: message,
            batchesPlanned: 0,
            batchesCompleted: 0,
            requests: 0,
            estimatedInputTokens: 0,
            unitsPlanned: passUnits.length,
            unitsReviewed: 0,
            candidates: 0,
            rejected: 0,
          });
          continue;
        }
        for (const batch of batches) {
          deepSpansDelivered += batch.contextSpans;
          deepTokensDelivered += batch.contextTokens;
          deepMaxTokensPerBatch = Math.max(deepMaxTokensPerBatch, batch.contextTokens);
        }
        const passDeadline = reviewDeadline;
        const outcome = await runDeepPassBatches({
          options,
          cfg: reviewCfg!,
          tracker,
          systemPrompt,
          batches,
          snapshot: snapshot!,
          ...(intent ? { intent } : {}),
          controller: reviewController,
          deadline: passDeadline,
          isTimedOut: () => timedOut,
          isReviewTimedOut: () => reviewTimedOut,
          mode: 'deep',
          passKind: entry.kind,
          promptDiagnostics,
        });
        for (const id of outcome.delivered) delivered.add(id);
        const outcomeMax = Math.max(
          -1,
          ...outcome.candidates.map((c) => c.index),
          ...outcome.rejected.map((r) => r.index),
        );
        allCandidates.push(...outcome.candidates.map((c) => ({ ...c, index: c.index + globalIndexOffset })));
        allRejected.push(...outcome.rejected.map((r) => ({ ...r, index: r.index + globalIndexOffset })));
        globalIndexOffset += outcomeMax + 1;
        deepPassReports.push({
          kind: entry.kind,
          status: outcome.status,
          ...(outcome.reason ? { reason: outcome.reason } : {}),
          batchesPlanned: outcome.batchesPlanned,
          batchesCompleted: outcome.batchesCompleted,
          requests: outcome.requests,
          estimatedInputTokens: outcome.estimatedInputTokens,
          unitsPlanned: outcome.unitsPlanned,
          unitsReviewed: outcome.unitsReviewed,
          candidates: outcome.candidates.length,
          rejected: outcome.rejected.length,
          ...(outcome.error ? { error: outcome.error } : {}),
        });
        if (outcome.status !== 'completed') {
          stopReason = stopReason ?? outcome.terminationReason ?? 'model_error';
          modelError = modelError ?? outcome.error ?? outcome.reason ?? `Deep pass ${entry.kind} ${outcome.status}`;
          terminationDetail = terminationDetail ?? modelError;
        }
      }

      if (modelError) {
        for (const unit of reviewUnits) {
          if (unit.coverageId && !delivered.has(unit.coverageId)) {
            incompleteReasons.set(unit.coverageId, `deep review did not complete: ${modelError}`);
          }
        }
        for (const unit of units.slice(reviewUnits.length)) {
          if (unit.coverageId && !incompleteReasons.has(unit.coverageId)) {
            incompleteReasons.set(unit.coverageId, 'review did not complete');
          }
        }
      } else if (routing.changeKind === 'documentation_only') {
        for (const unit of reviewUnits) {
          if (unit.coverageId) {
            incompleteReasons.set(unit.coverageId, 'documentation-only change: model passes skipped');
          }
        }
        for (const unit of units.slice(reviewUnits.length)) {
          if (unit.coverageId && !incompleteReasons.has(unit.coverageId)) {
            incompleteReasons.set(unit.coverageId, 'review did not complete');
          }
        }
      } else if (stopReason) {
        for (const unit of reviewUnits) {
          if (unit.coverageId && !delivered.has(unit.coverageId)) {
            incompleteReasons.set(unit.coverageId, `deep review did not complete: ${stopReason}`);
          }
        }
        for (const unit of units.slice(reviewUnits.length)) {
          if (unit.coverageId && !incompleteReasons.has(unit.coverageId)) {
            incompleteReasons.set(unit.coverageId, 'review did not complete');
          }
        }
      }

      const reviewablePaths = new Set<string>();
      for (const unit of reviewUnits) {
        reviewablePaths.add(unit.file);
        if (unit.oldPath) reviewablePaths.add(unit.oldPath);
        if (unit.newPath) reviewablePaths.add(unit.newPath);
      }
      const validation = validateCorrectnessCandidates(snapshot!, allCandidates, { reviewablePaths });
      const rejectedCandidates = [...allRejected, ...validation.rejected]
        .sort((a, b) => a.index - b.index || a.stage.localeCompare(b.stage) || a.code.localeCompare(b.code));
      const finalized = finalizeCorrectnessFindings(validation.accepted);
      let verifiedFindings = finalized.findings;
      let clusters: CausalCluster[] | undefined;
      let verificationReport: ReviewReportVerification = {
        evidence: 'snapshot_validated',
        semantic: 'not_performed',
        note: 'No correctness findings required independent semantic verification.',
      };
      if (verifiedFindings.length > 0) {
        let run: SemanticVerificationRun;
        const budgetStopWithoutReserve = stopReason === 'time_budget'
          || stopReason === 'request_budget'
          || stopReason === 'token_budget';
        const verificationReserve = tracker.getVerificationReserve();
        const hasUsableVerificationReserve = Boolean(verificationReserve && verificationReserve.requests > 0);
        if (
          stopReason === 'aborted'
          || external?.aborted
          || tracker.isCreditHalted()
          || (budgetStopWithoutReserve && !hasUsableVerificationReserve)
        ) {
          const reason = tracker.isCreditHalted()
            ? tracker.creditHaltReason() ?? 'Verification halted: unknown credit consumption or credit cap reached.'
            : stopReason === 'time_budget'
              ? `Review timed out after ${reviewCfg!.budgets.timeoutMs}ms (provider ${reviewCfg!.provider}).`
              : stopReason === 'aborted'
                ? `Provider call cancelled (${reviewCfg!.provider}).`
                : terminationDetail ?? `Deep review stopped before verification (${stopReason}).`;
          run = {
            attempted: false,
            completed: false,
            requests: 0,
            unavailableReason: reason,
          };
        } else {
          const verifyRemainingMs = remainingMs();
          if (verifyRemainingMs <= 0 || verifyRemainingMs < reviewCfg!.minVerificationTimeMs) {
            run = {
              attempted: false,
              completed: false,
              requests: 0,
              unavailableReason:
                `Verification not attempted: insufficient remaining time budget ` +
                `(${Math.max(0, verifyRemainingMs)}ms remaining, minimum ${reviewCfg!.minVerificationTimeMs}ms required ` +
                `of ${reviewCfg!.budgets.timeoutMs}ms case budget).`,
            };
          } else {
            const verificationCfg = reviewCfg!.secondModel
              ? { ...reviewCfg!, config: { ...reviewCfg!.config, model: reviewCfg!.secondModel } }
              : reviewCfg!;
            run = await runSemanticVerificationBatches({
              options,
              cfg: verificationCfg,
              tracker,
              findings: verifiedFindings,
              snapshot: snapshot!,
              timeoutMs: verifyRemainingMs,
              ...(intent ? { intent } : {}),
              mode: 'deep',
              promptDiagnostics,
            });
          }
        }
        secondModelUsed = Boolean(reviewCfg!.secondModel && run.attempted);
        const applied = applyVerificationResults({
          findings: verifiedFindings,
          snapshot: snapshot!,
          ...(intent ? { intent } : {}),
          ...(run.result ? { result: run.result } : {}),
          ...(run.unavailableReason && !run.result ? { unavailableReason: run.unavailableReason } : {}),
        });
        const clustered = assignCausalClusters(applied.findings);
        verifiedFindings = clustered.findings;
        clusters = clustered.clusters;
        const summary = applied.summary;
        if (run.unavailableReason && run.result) {
          summary.limitations.push(`Some verification batches were unavailable: ${run.unavailableReason}`);
        }
        if (run.skippedForBudget) {
          summary.limitations.push(
            `${run.skippedForBudget} finding(s) were not sent to verification because a single-finding verification prompt exceeds maxInputTokensPerCall.`,
          );
        }
        const semanticState: ReviewReportVerification['semantic'] = run.unavailableReason
          ? (run.result ? 'partial' : 'unavailable')
          : run.completed
            ? 'performed'
            : 'unavailable';
        const countText = Object.entries(summary.counts)
          .map(([status, count]) => `${status}=${count}`)
          .join(', ');
        verificationReport = {
          evidence: 'snapshot_validated',
          semantic: semanticState,
          note: `Exact snapshot evidence validated; independent semantic verification ${semanticState} (${countText}). Reviewer agreement/confidence is not proof; only confirmed consequential introduced/worsened high/critical regressions block.`,
          verifier: {
            attempted: run.attempted,
            completed: run.completed,
            ...(run.unavailableReason ? { unavailableReason: run.unavailableReason } : {}),
            requests: run.requests,
            counts: summary.counts,
            rejectedResults: summary.rejectedResults,
            limitations: summary.limitations,
          },
        };
      }

      const activeCount = routing.active.length;
      const completedPasses = deepPassReports.filter((p) => p.status === 'completed').length;
      const skippedPasses = deepPassReports.filter((p) => p.status === 'skipped').length;
      const termination = routing.changeKind === 'documentation_only'
        ? {
            reason: 'documentation_only' as const,
            detail: 'Documentation-only change: all model review passes were skipped.',
          }
        : activeCount === 0
          ? {
              reason: 'no_active_passes' as const,
              detail: 'No active deep passes matched this change.',
            }
          : stopReason
            ? {
                reason: stopReason,
                detail: terminationDetail ?? `Deep review stopped: ${stopReason}.`,
              }
            : {
                reason: 'complete' as const,
                detail: `Completed ${completedPasses}/${activeCount} active pass(es).`,
              };
      const limitations: string[] = [
        'Deep mode runs bounded heuristic-routed passes; deterministic tests demonstrate pipeline behavior, not model-quality improvement.',
      ];
      if (routing.changeKind === 'documentation_only') {
        limitations.push('Documentation-only change: model review passes were skipped by risk-based routing.');
      }
      if (activeCount > 0 && completedPasses < activeCount) {
        limitations.push(
          `Pass coverage is partial (${completedPasses}/${activeCount} active passes completed); completed findings are preserved and unverified work is reported conservatively.`,
        );
      }
      if (reviewCfg!.secondModel) {
        limitations.push(
          `Independent semantic verification uses explicitly configured second model "${reviewCfg!.secondModel}" with no fallback model substitution.`,
        );
      }
      const deepMetadata: DeepReportMetadata = {
        version: DEEP_REVIEW_VERSION,
        mode: 'deep',
        changeKind: routing.changeKind,
        routing: {
          active: routing.active,
          skipped: routing.skipped,
          passes: routing.passes,
        },
        passes: deepPassReports,
        coverage: {
          unitsPlanned: unitsToSend.length,
          unitsReviewed: delivered.size,
          passesPlanned: routing.passes.length,
          passesActive: activeCount,
          passesCompleted: completedPasses,
          passesSkipped: skippedPasses,
          batchesPlanned: deepPassReports.reduce((sum, p) => sum + p.batchesPlanned, 0),
          batchesCompleted: deepPassReports.reduce((sum, p) => sum + p.batchesCompleted, 0),
        },
        termination,
        ...(reviewCfg!.secondModel
          ? {
              secondModel: {
                model: reviewCfg!.secondModel,
                purpose: 'semantic_verification' as const,
                used: secondModelUsed,
                fallback: 'none' as const,
              },
            }
          : {}),
        limitations,
      };

      const coverage = coverageFor(delivered, incompleteReasons);
      const reviewedUnits = coverage?.counts.reviewedUnits ?? delivered.size;
      const hadReviewableUnits = units.length > 0;
      const completeness = deriveCompleteness({
        coverage,
        hadReviewableUnits,
        reviewedUnits,
        ...(modelError ? { modelError } : {}),
      });
      const verdict = deriveVerdict({
        scannerFindings: scannerViolations,
        findingsCount: verifiedFindings.length,
        rejectedCandidates: rejectedCandidates.length,
        completeness: completeness.completeness,
        ...(modelError ? { modelError } : {}),
        verifiedFindings,
      });
      const usage = tracker.snapshot();
      const model = deriveModelStatus({
        hadReviewableUnits,
        reviewedUnits,
        ...(modelError ? { modelError } : {}),
      });
      const promptUsage: RetrievalPromptUsage | undefined = contextPlan
        ? {
            batches: deepPassReports.reduce((sum, p) => sum + p.batchesPlanned, 0),
            spansDelivered: deepSpansDelivered,
            tokensDelivered: deepTokensDelivered,
            maxTokensPerBatch: deepMaxTokensPerBatch,
          }
        : undefined;
      const report = buildReviewReport({
        snapshot: snapshot!,
        coverage,
        hunkDispositions: coverage?.hunks ?? [],
        excludedFiles: coverage?.excluded ?? [],
        completeness: completeness.completeness,
        completenessReason: completeness.reason,
        verdict: verdict.verdict,
        verdictReason: verdict.reason,
        findings: verifiedFindings,
        rejectedCandidates,
        deduplicatedCandidates: finalized.deduplicated,
        ...(scan?.report ? { scannerReport: scan.report } : {}),
        scannerFindings: scannerViolations,
        usage,
        durationMs: Date.now() - started,
        model,
        review: makeReviewMetadata(reviewCfg!, tracker, excludedFiles),
        ...(contextPlan ? { retrieval: toRetrievalMetadata(contextPlan, promptUsage) } : {}),
        ...(intent ? { intent } : {}),
        verification: verificationReport,
        ...(clusters ? { clusters } : {}),
        deep: deepMetadata,
        ...(brokerInventory ? { contextBroker: brokerInventory } : {}),
        promptDiagnostics,
      });

      return {
        response: {
          violations: scannerViolations,
          status: verdict.verdict === 'changes_required' ? 'fail' : 'pass',
          summary: verdict.reason,
        },
        rulesUsed: rules,
        symbolsReviewed: coverage && !coverage.complete ? coverage.counts.reviewedUnits : units.length,
        durationMs: Date.now() - started,
        scanners: scan?.report,
        reviewMode: 'llm',
        review: makeReviewMetadata(reviewCfg!, tracker, excludedFiles),
        ...(coverage ? { coverage } : {}),
        report,
      };
    } finally {
      clearTimeout(timer);
      clearTimeout(reviewTimer);
      if (external) external.removeEventListener('abort', onExternalAbort);
    }
  }

  if (correctnessMode) {
    let contextPlan: ContextPlanResult | undefined;
    if (!diffOnly) {
      contextPlan = planReviewContext(snapshot!, unitsToSend, {
        ...(contextOptions?.includeFile ? { includeFile: contextOptions.includeFile } : {}),
      });
    }
    const intent = extractConfiguredIntent({
      root,
      cfg: reviewCfg!,
      snapshot: snapshot!,
      units: unitsToSend,
      ...(contextPlan ? { contextSpans: contextPlan.spans } : {}),
      ...(contextOptions?.includeFile ? { includeFile: contextOptions.includeFile } : {}),
    });
    const initialVerificationReserve = verificationBudgetReserve(reviewCfg!.budgets);
    if (initialVerificationReserve.requests > 0) {
      tracker.setVerificationReserve(initialVerificationReserve);
    }
    const availableReviewRequests = Math.max(
      1,
      reviewCfg!.budgets.maxRequests - initialVerificationReserve.requests,
    );
    const correctnessBatchOptions = {
      maxUnitsPerBatch: reviewCfg!.correctnessBatching.maxUnitsPerBatch,
      targetInputTokensPerBatch: reviewCfg!.correctnessBatching.targetInputTokensPerBatch,
      contextTokensPerBatch: reviewCfg!.correctnessBatching.contextTokensPerBatch,
      availableReviewRequests,
    };
    const correctnessBatches = batchCorrectnessUnitsByBudget(
      unitsToSend,
      snapshot!,
      reviewCfg!.budgets.maxInputTokensPerCall,
      contextPlan,
      intent,
      correctnessBatchOptions,
    );
    const delivered = new Set<string>();
    const promptDiagnostics: PromptDiagnostic[] = [];
    const reviewStarted = Date.now();
    const batchOutcome = await runCorrectnessBatches({
      options,
      cfg: reviewCfg!,
      tracker,
      batches: correctnessBatches,
      snapshot: snapshot!,
      delivered,
      started: reviewStarted,
      promptDiagnostics,
      rebatch: (units) => batchCorrectnessUnitsByBudget(
        units,
        snapshot!,
        reviewCfg!.budgets.maxInputTokensPerCall,
        contextPlan,
        intent,
        correctnessBatchOptions,
      ),
      ...(intent ? { intent } : {}),
    });
    const modelError = batchOutcome.error;
    if (modelError) {
      for (const unit of reviewUnits) {
        if (unit.coverageId && !delivered.has(unit.coverageId)) {
          incompleteReasons.set(unit.coverageId, `model review did not complete: ${modelError}`);
        }
      }
      for (const unit of units.slice(reviewUnits.length)) {
        if (unit.coverageId && !incompleteReasons.has(unit.coverageId)) {
          incompleteReasons.set(unit.coverageId, 'review did not complete');
        }
      }
    }

    const reviewablePaths = new Set<string>();
    for (const unit of reviewUnits) {
      reviewablePaths.add(unit.file);
      if (unit.oldPath) reviewablePaths.add(unit.oldPath);
      if (unit.newPath) reviewablePaths.add(unit.newPath);
    }
    const validation = validateCorrectnessCandidates(snapshot!, batchOutcome.candidates, { reviewablePaths });
    const rejectedCandidates = [...batchOutcome.rejected, ...validation.rejected]
      .sort((a, b) => a.index - b.index || a.stage.localeCompare(b.stage) || a.code.localeCompare(b.code));
    const finalized = finalizeCorrectnessFindings(validation.accepted);
    let verifiedFindings = finalized.findings;
    let clusters: CausalCluster[] | undefined;
    let verificationReport: ReviewReportVerification = {
      evidence: 'snapshot_validated',
      semantic: 'not_performed',
      note: 'No correctness findings required independent semantic verification.',
    };
    if (verifiedFindings.length > 0) {
      let run: SemanticVerificationRun;
      const correctnessReserve = tracker.getVerificationReserve();
      if (tracker.isCreditHalted()) {
        run = {
          attempted: false,
          completed: false,
          requests: 0,
          unavailableReason: tracker.creditHaltReason() ?? 'Verification halted: unknown credit consumption or credit cap reached.',
        };
      } else if (modelError && !(correctnessReserve && correctnessReserve.requests > 0)) {
        run = {
          attempted: false,
          completed: false,
          requests: 0,
          unavailableReason: `model review incomplete: ${modelError}`,
        };
      } else {
        const verifyRemainingMs = reviewStarted + reviewCfg!.budgets.timeoutMs - Date.now();
        if (verifyRemainingMs <= 0 || verifyRemainingMs < reviewCfg!.minVerificationTimeMs) {
          run = {
            attempted: false,
            completed: false,
            requests: 0,
            unavailableReason:
              `Verification not attempted: insufficient remaining time budget ` +
              `(${Math.max(0, verifyRemainingMs)}ms remaining, minimum ${reviewCfg!.minVerificationTimeMs}ms required ` +
              `of ${reviewCfg!.budgets.timeoutMs}ms case budget).`,
          };
        } else {
          run = await runSemanticVerificationBatches({
            options,
            cfg: reviewCfg!,
            tracker,
            findings: verifiedFindings,
            snapshot: snapshot!,
            timeoutMs: verifyRemainingMs,
            ...(intent ? { intent } : {}),
            mode: 'correctness',
            promptDiagnostics,
          });
        }
      }
      const applied = applyVerificationResults({
        findings: verifiedFindings,
        snapshot: snapshot!,
        ...(intent ? { intent } : {}),
        ...(run.result ? { result: run.result } : {}),
        ...(run.unavailableReason && !run.result ? { unavailableReason: run.unavailableReason } : {}),
      });
      const clustered = assignCausalClusters(applied.findings);
      verifiedFindings = clustered.findings;
      clusters = clustered.clusters;
      const summary = applied.summary;
      if (run.unavailableReason && run.result) {
        summary.limitations.push(`Some verification batches were unavailable: ${run.unavailableReason}`);
      }
      if (run.skippedForBudget) {
        summary.limitations.push(
          `${run.skippedForBudget} finding(s) were not sent to verification because a single-finding verification prompt exceeds maxInputTokensPerCall.`,
        );
      }
      const semanticState: ReviewReportVerification['semantic'] = run.unavailableReason
        ? (run.result ? 'partial' : 'unavailable')
        : run.completed
          ? 'performed'
          : 'unavailable';
      const countText = Object.entries(summary.counts)
        .map(([status, count]) => `${status}=${count}`)
        .join(', ');
      verificationReport = {
        evidence: 'snapshot_validated',
        semantic: semanticState,
        note: `Exact snapshot evidence validated; independent semantic verification ${semanticState} (${countText}). Reviewer agreement/confidence is not proof; only confirmed consequential introduced/worsened high/critical regressions block.`,
        verifier: {
          attempted: run.attempted,
          completed: run.completed,
          ...(run.unavailableReason ? { unavailableReason: run.unavailableReason } : {}),
          requests: run.requests,
          counts: summary.counts,
          rejectedResults: summary.rejectedResults,
          limitations: summary.limitations,
        },
      };
    }
    const coverage = coverageFor(delivered, incompleteReasons);
    const reviewedUnits = coverage?.counts.reviewedUnits ?? delivered.size;
    const hadReviewableUnits = units.length > 0;
    const completeness = deriveCompleteness({
      coverage,
      hadReviewableUnits,
      reviewedUnits,
      ...(modelError ? { modelError } : {}),
    });
    const verdict = deriveVerdict({
      scannerFindings: scannerViolations,
      findingsCount: verifiedFindings.length,
      rejectedCandidates: rejectedCandidates.length,
      completeness: completeness.completeness,
      ...(modelError ? { modelError } : {}),
      verifiedFindings,
    });
    const usage = tracker.snapshot();
    const model = deriveModelStatus({
      hadReviewableUnits,
      reviewedUnits,
      ...(modelError ? { modelError } : {}),
    });
    const promptUsage: RetrievalPromptUsage | undefined = contextPlan
      ? {
          batches: correctnessBatches.length,
          spansDelivered: correctnessBatches.reduce((sum, batch) => sum + batch.contextSpans, 0),
          tokensDelivered: correctnessBatches.reduce((sum, batch) => sum + batch.contextTokens, 0),
          maxTokensPerBatch: correctnessBatches.reduce((max, batch) => Math.max(max, batch.contextTokens), 0),
        }
      : undefined;
    const report = buildReviewReport({
      snapshot: snapshot!,
      coverage,
      hunkDispositions: coverage?.hunks ?? [],
      excludedFiles: coverage?.excluded ?? [],
      completeness: completeness.completeness,
      completenessReason: completeness.reason,
      verdict: verdict.verdict,
      verdictReason: verdict.reason,
      findings: verifiedFindings,
      rejectedCandidates,
      deduplicatedCandidates: finalized.deduplicated,
      ...(scan?.report ? { scannerReport: scan.report } : {}),
      scannerFindings: scannerViolations,
      usage,
      durationMs: Date.now() - started,
      model,
      review: makeReviewMetadata(reviewCfg!, tracker, excludedFiles),
      ...(contextPlan ? { retrieval: toRetrievalMetadata(contextPlan, promptUsage) } : {}),
      ...(intent ? { intent } : {}),
      verification: verificationReport,
      ...(clusters ? { clusters } : {}),
      promptDiagnostics,
    });

    return {
      response: {
        violations: scannerViolations,
        status: verdict.verdict === 'changes_required' ? 'fail' : 'pass',
        summary: verdict.reason,
      },
      rulesUsed: rules,
      symbolsReviewed: coverage && !coverage.complete ? coverage.counts.reviewedUnits : units.length,
      durationMs: Date.now() - started,
      scanners: scan?.report,
      reviewMode: 'llm',
      review: makeReviewMetadata(reviewCfg!, tracker, excludedFiles),
      ...(coverage ? { coverage } : {}),
      report,
    };
  }

  // 5. Batch and review
  const allViolations: ReviewResponse['violations'] = [];
  const fullDiff = Boolean(snapshot);
  const batches = reviewCfg
    ? batchUnitsByBudget(unitsToSend, rules, reviewCfg.budgets.maxInputTokensPerCall, fullDiff)
    : batchUnits(unitsToSend, BATCH_SIZE);
  const delivered = new Set<string>();

  try {
    if (reviewCfg) {
      await runProfileBatches({
        options,
        cfg: reviewCfg,
        tracker,
        rules,
        batches,
        allViolations,
        fullDiff,
        delivered,
      });
    } else {
      // Legacy behavior: up to 3 batches in parallel, unchanged call contract.
      for (let i = 0; i < batches.length; i += CONCURRENCY) {
        const chunk = batches.slice(i, i + CONCURRENCY);
        const settled = await Promise.allSettled(
          chunk.map(async (batch) => {
            const result = snapshot
              ? await runLlmReview(config!, rules, batch, { fullDiff: true })
              : await runLlmReview(config!, rules, batch);
            for (const unit of batch) {
              if (unit.coverageId) delivered.add(unit.coverageId);
            }
            return result;
          }),
        );
        let firstError: unknown;
        for (const outcome of settled) {
          if (outcome.status === 'fulfilled') {
            allViolations.push(...outcome.value.violations);
          } else if (firstError === undefined) {
            firstError = outcome.reason;
          }
        }
        if (firstError !== undefined) throw firstError;
      }
    }
  } catch (err) {
    // Exit code 2 (tool error) is non-blocking in the pre-commit hook, so an LLM
    // outage must not hide a blocking finding a scanner already made, such as a
    // leaked secret. Any other failure keeps its old behaviour and still throws.
    if (!scannerViolations.some(isBlocking)) throw err;
    const reason = err instanceof Error ? err.message.split('\n')[0] : String(err);
    for (const unit of reviewUnits) {
      if (unit.coverageId && !delivered.has(unit.coverageId)) {
        incompleteReasons.set(unit.coverageId, `LLM review did not complete: ${reason}`);
      }
    }
    for (const unit of units.slice(reviewUnits.length)) {
      if (unit.coverageId && !incompleteReasons.has(unit.coverageId)) {
        incompleteReasons.set(unit.coverageId, 'review did not complete');
      }
    }
    const coverage = coverageFor(delivered, incompleteReasons);
    return {
      response: {
        violations: scannerViolations,
        status: 'fail',
        summary: `${scannerViolations.length} violation(s) found by scanners. The LLM review did not complete: ${reason}`,
      },
      rulesUsed: rules,
      symbolsReviewed: coverage && !coverage.complete ? coverage.counts.reviewedUnits : units.length,
      durationMs: Date.now() - started,
      scanners: scan?.report,
      reviewMode: 'llm',
      ...(reviewCfg ? { review: makeReviewMetadata(reviewCfg, tracker, excludedFiles) } : {}),
      ...(coverage ? { coverage } : {}),
    };
  }

  // 6. Verify each finding's quoted evidence against the file. Drop any whose
  //    quote is not in the code (hallucinated line, invented snippet).
  const verified = (snapshot
    ? verifyViolationsFromSnapshot(snapshot, allViolations)
    : verifyViolations(root, allViolations)
  ).map((v): Violation => ({ ...v, source: 'llm' }));

  // 7. Merge scanner findings and determine status.
  const all = [...verified, ...scannerViolations];
  const hasHighConfidenceFail = all.some(isBlocking);
  const coverage = coverageFor(delivered, incompleteReasons);

  let summary: string;
  if (coverage && !coverage.complete) {
    const incomplete = `Review incomplete: ${coverage.counts.incompleteHunks} hunk(s) not reviewed (${coverage.counts.reviewedUnits}/${coverage.counts.totalUnits} unit(s) reviewed).`;
    summary = all.length === 0
      ? incomplete
      : scannerViolations.length > 0
        ? `${all.length} violation(s) found (${scannerViolations.length} from scanners) across ${units.length} symbol(s). ${incomplete}`
        : `${all.length} violation(s) found across ${units.length} symbol(s). ${incomplete}`;
  } else {
    summary = all.length === 0
      ? `All ${units.length} symbol(s) pass review.`
      : scannerViolations.length > 0
        ? `${all.length} violation(s) found (${scannerViolations.length} from scanners) across ${units.length} symbol(s).`
        : `${all.length} violation(s) found across ${units.length} symbol(s).`;
  }

  const response: ReviewResponse = {
    violations: all,
    status: hasHighConfidenceFail ? 'fail' : 'pass',
    summary,
  };

  return {
    response,
    rulesUsed: rules,
    symbolsReviewed: coverage && !coverage.complete ? coverage.counts.reviewedUnits : units.length,
    durationMs: Date.now() - started,
    scanners: scan?.report,
    reviewMode: 'llm',
    ...(reviewCfg ? { review: makeReviewMetadata(reviewCfg, tracker, excludedFiles) } : {}),
    ...(coverage ? { coverage } : {}),
  };
}

interface ProfileBatchContext {
  options: RunOptions;
  cfg: ResolvedReviewConfig;
  tracker: ReviewBudgetTracker;
  rules: Parameters<typeof buildSystemPrompt>[0];
  batches: SymbolDiffUnit[][];
  allViolations: ReviewResponse['violations'];
  fullDiff: boolean;
  delivered: Set<string>;
}

async function runProfileBatches(ctx: ProfileBatchContext): Promise<void> {
  const { options, cfg, tracker, rules, batches, allViolations, fullDiff, delivered } = ctx;
  const external = options.signal;
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = (): void => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }
  const reviewStarted = Date.now();
  const deadline = reviewStarted + cfg.budgets.timeoutMs;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, cfg.budgets.timeoutMs);
  timer.unref?.();

  const env = options.env ?? process.env;
  const secrets = [
    cfg.config.apiKey,
    env.SKANNR_REVIEW_API_KEY,
    env.SKANNR_GUARD_API_KEY,
    env.OPENAI_API_KEY,
    env.GEMINI_API_KEY,
  ];

  try {
    const concurrency = tracker.requiresSequentialExecution() ? 1 : Math.max(1, cfg.budgets.maxParallel);
    for (let i = 0; i < batches.length; i += concurrency) {
      if (timedOut || Date.now() >= deadline) {
        throw new ProviderError(
          'timeout',
          cfg.provider,
          `Review timed out after ${cfg.budgets.timeoutMs}ms (provider ${cfg.provider}).`,
        );
      }
      if (external?.aborted) {
        throw new ProviderError(
          'cancelled',
          cfg.provider,
          `Provider call cancelled (${cfg.provider}).`,
        );
      }
      if (tracker.isCreditHalted()) {
        break;
      }
      const chunk = batches.slice(i, i + concurrency);
      const settled = await Promise.allSettled(
        chunk.map(async (batch) => {
          const remaining = Math.max(1, deadline - Date.now());
          const batchTimeoutMs = Math.min(remaining, cfg.correctnessBatching.perBatchTimeoutMs);
          const result = await runLlmReviewWithDetails(cfg.config, rules, batch, {
            restricted: true,
            validateCapability: true,
            root: options.root,
            signal: controller.signal,
            timeoutMs: batchTimeoutMs,
            ...(fullDiff ? { fullDiff: true } : {}),
            ...(options.adapter ? { adapter: options.adapter } : {}),
            ...(options.runner ? { runner: options.runner } : {}),
            sanitizePrompt: (text) => redactCredentials(text, secrets),
            beforeCall: (info) => tracker.beforeCall(info),
            onUsage: (usage, outputText, reserved) => tracker.recordUsage(usage, outputText, reserved, 'review'),
            onCallFailed: (reserved, err) => tracker.releaseCall(reserved, err, 'review'),
          });
          for (const unit of batch) {
            if (unit.coverageId) delivered.add(unit.coverageId);
          }
          return result;
        }),
      );
      let firstError: unknown;
      for (const outcome of settled) {
        if (outcome.status === 'fulfilled') {
          allViolations.push(...outcome.value.response.violations);
        } else if (firstError === undefined) {
          firstError = outcome.reason;
        }
      }
      if (firstError !== undefined) throw firstError;
      if (tracker.isCreditHalted()) break;
    }
  } catch (err) {
    if (!controller.signal.aborted) controller.abort();
    if (timedOut && !external?.aborted) {
      throw new ProviderError(
        'timeout',
        cfg.provider,
        `Review timed out after ${cfg.budgets.timeoutMs}ms (provider ${cfg.provider}).`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (external) external.removeEventListener('abort', onExternalAbort);
  }
}

export interface CorrectnessBatchPlan {
  units: SymbolDiffUnit[];
  context?: CorrectnessContextPrompt;
  contextTokens: number;
  contextSpans: number;
}

export interface CorrectnessBatchOptions {
  systemPrompt?: string;
  extraSpans?: ContextSpan[];
  maxUnitsPerBatch?: number;
  targetInputTokensPerBatch?: number;
  contextTokensPerBatch?: number;
  availableReviewRequests?: number;
}

function selectBatchContext(
  plan: ContextPlanResult,
  units: SymbolDiffUnit[],
  snapshot: ReviewSnapshot,
  maxInputTokensPerCall: number,
  intent?: IntentExtraction,
  options: CorrectnessBatchOptions = {},
): { context?: CorrectnessContextPrompt; tokens: number; spans: number } {
  const systemPrompt = options.systemPrompt ?? buildCorrectnessSystemPrompt();
  const basePrompt = buildCorrectnessUserPrompt(units, snapshot, undefined, intent);
  const baseEstimate = estimateCallInputTokens(systemPrompt, basePrompt);
  if (baseEstimate >= maxInputTokensPerCall) return { tokens: 0, spans: 0 };
  const contextLimit = Math.min(
    maxInputTokensPerCall - baseEstimate,
    options.contextTokensPerBatch ?? maxInputTokensPerCall,
  );
  const selection = selectUnitScopedContextForUnits(plan, units, contextLimit);
  const batchUnitKeys = new Set(units.map(deepUnitKey));
  const batchPaths = new Set<string>();
  for (const unit of units) {
    for (const value of [unit.file, unit.oldPath, unit.newPath]) {
      if (typeof value === 'string' && value.trim() !== '') {
        batchPaths.add(value.replace(/\\/g, '/').replace(/^\.\//, ''));
      }
    }
  }
  const extraSpans = (options.extraSpans ?? []).filter((span) => {
    if (span.unitKeys.length > 0) return span.unitKeys.some((key) => batchUnitKeys.has(key));
    return batchPaths.has(span.path.replace(/\\/g, '/').replace(/^\.\//, ''));
  });
  if (selection.spans.length === 0 && selection.unresolved.length === 0 && extraSpans.length === 0) {
    return { tokens: 0, spans: 0 };
  }
  const unresolved = selection.unresolved;
  const batchDiff = units
    .map((unit) => unit.diffText)
    .join('\n')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ');
  const seenSpans = new Set<string>();
  let spans: ContextSpan[] = [];
  for (const span of [...extraSpans, ...selection.spans]) {
    if (
      span.kind === 'changed_implementation'
      && span.excerpt.trim() !== ''
      && batchDiff.includes(span.excerpt.replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim())
    ) {
      continue;
    }
    const key = `${span.kind}|${span.side}|${span.path}|${span.lineStart}|${span.lineEnd}|${span.provenance}`;
    if (seenSpans.has(key)) continue;
    seenSpans.add(key);
    spans.push(span);
  }
  const buildPrompt = (): string =>
    buildCorrectnessUserPrompt(units, snapshot, {
      spans,
      ...(unresolved.length > 0 ? { unresolved } : {}),
    }, intent);
  let prompt = buildPrompt();
  let estimate = estimateCallInputTokens(systemPrompt, prompt);
  while (estimate > maxInputTokensPerCall && spans.length > 0) {
    spans = spans.slice(0, -1);
    prompt = buildPrompt();
    estimate = estimateCallInputTokens(systemPrompt, prompt);
  }
  if (estimate > maxInputTokensPerCall) {
    // Context/unresolved metadata alone does not fit; changed code stays mandatory.
    return { tokens: 0, spans: 0 };
  }
  const tokens = spans.reduce((sum, span) => sum + span.estimatedTokens, 0);
  const context: CorrectnessContextPrompt = {
    spans,
    ...(unresolved.length > 0 ? { unresolved } : {}),
  };
  return { context, tokens, spans: spans.length };
}

export function batchCorrectnessUnitsByBudget(
  units: SymbolDiffUnit[],
  snapshot: ReviewSnapshot,
  maxInputTokensPerCall: number,
  contextPlan?: ContextPlanResult,
  intent?: IntentExtraction,
  options: CorrectnessBatchOptions = {},
): CorrectnessBatchPlan[] {
  const systemPrompt = options.systemPrompt ?? buildCorrectnessSystemPrompt();
  const targetInputTokens = Math.min(maxInputTokensPerCall, options.targetInputTokensPerBatch ?? maxInputTokensPerCall);
  const fits = (list: SymbolDiffUnit[], limit = maxInputTokensPerCall): boolean =>
    estimateCallInputTokens(systemPrompt, buildCorrectnessUserPrompt(list, snapshot, undefined, intent)) <= limit;
  const buildBatches = (maxUnitsPerBatch: number): SymbolDiffUnit[][] => {
    const built: SymbolDiffUnit[][] = [];
    let current: SymbolDiffUnit[] = [];
    for (const unit of units) {
      if (!fits([unit])) {
        const estimate = estimateCallInputTokens(systemPrompt, buildCorrectnessUserPrompt([unit], snapshot, undefined, intent));
        throw new ReviewBudgetError(
          'maxInputTokensPerCall',
          `Review budget exceeded: symbol ${unit.file}:${unit.symbol} needs an estimated ${estimate} input tokens, ` +
          `above maxInputTokensPerCall ${maxInputTokensPerCall}. Reduce the change or raise the budget explicitly.`,
        );
      }
      if (current.length > 0 && (current.length >= maxUnitsPerBatch || !fits([...current, unit], targetInputTokens))) {
        built.push(current);
        current = [unit];
      } else {
        current.push(unit);
      }
    }
    if (current.length > 0) built.push(current);
    return built;
  };

  const configuredMaxUnits = Math.max(1, options.maxUnitsPerBatch ?? 32);
  let batches = buildBatches(configuredMaxUnits);
  const availableReviewRequests = options.availableReviewRequests;
  if (
    availableReviewRequests !== undefined
    && availableReviewRequests > 0
    && units.length > 0
    && batches.length > availableReviewRequests
  ) {
    const adaptiveMaxUnits = Math.max(
      configuredMaxUnits,
      Math.ceil(units.length / availableReviewRequests),
    );
    const adapted = buildBatches(adaptiveMaxUnits);
    if (adapted.length < batches.length) batches = adapted;
  }
  return batches.map((batchUnits) => {
    if (!contextPlan) {
      return { units: batchUnits, contextTokens: 0, contextSpans: 0 };
    }
    const selected = selectBatchContext(contextPlan, batchUnits, snapshot, maxInputTokensPerCall, intent, options);
    return {
      units: batchUnits,
      ...(selected.context ? { context: selected.context } : {}),
      contextTokens: selected.tokens,
      contextSpans: selected.spans,
    };
  });
}

interface CorrectnessBatchContext {
  options: RunOptions;
  cfg: ResolvedReviewConfig;
  tracker: ReviewBudgetTracker;
  batches: CorrectnessBatchPlan[];
  snapshot: ReviewSnapshot;
  delivered: Set<string>;
  started?: number;
  intent?: IntentExtraction;
  rebatch?: (units: SymbolDiffUnit[]) => CorrectnessBatchPlan[];
  promptDiagnostics?: PromptDiagnostic[];
}

interface CorrectnessBatchOutcome {
  candidates: IndexedCorrectnessCandidate[];
  rejected: RejectedCorrectnessCandidate[];
  error?: string;
}

async function runCorrectnessBatches(ctx: CorrectnessBatchContext): Promise<CorrectnessBatchOutcome> {
  const { options, cfg, tracker, batches, snapshot, delivered, intent } = ctx;
  const started = ctx.started ?? Date.now();
  const deadline = started + cfg.budgets.timeoutMs;
  const verificationTimeReserve = cfg.verificationTimeReserveMs;
  const reviewDeadline = Math.max(started, deadline - verificationTimeReserve);

  const external = options.signal;
  const controller = new AbortController();
  let timedOut = false;
  let reviewTimedOut = false;
  const onExternalAbort = (): void => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    reviewTimedOut = true;
    controller.abort();
  }, Math.max(1, deadline - Date.now()));
  timer.unref?.();
  const reviewTimer = setTimeout(() => {
    reviewTimedOut = true;
    controller.abort();
  }, Math.max(1, reviewDeadline - Date.now()));
  reviewTimer.unref?.();

  const env = options.env ?? process.env;
  const secrets = [
    cfg.config.apiKey,
    env.SKANNR_REVIEW_API_KEY,
    env.SKANNR_GUARD_API_KEY,
    env.OPENAI_API_KEY,
    env.GEMINI_API_KEY,
  ];

  const candidates: IndexedCorrectnessCandidate[] = [];
  const rejected: RejectedCorrectnessCandidate[] = [];
  let indexOffset = 0;
  let error: string | undefined;

  try {
    const concurrency = tracker.requiresSequentialExecution() ? 1 : Math.max(1, cfg.budgets.maxParallel);
    const pending = [...batches];
    while (pending.length > 0) {
      if (external?.aborted) {
        throw new ProviderError('cancelled', cfg.provider, `Provider call cancelled (${cfg.provider}).`);
      }
      if (tracker.isCreditHalted()) {
        error = error ?? tracker.creditHaltReason() ?? 'Credit monitoring halted review.';
        break;
      }
      if (timedOut || Date.now() >= deadline) {
        error = `Review timed out after ${cfg.budgets.timeoutMs}ms (provider ${cfg.provider}).`;
        break;
      }
      if (reviewTimedOut || Date.now() >= reviewDeadline) {
        error = error ?? `Review stopped early to reserve time for verification (${verificationTimeReserve}ms reserved).`;
        break;
      }
      const chunk = pending.splice(0, concurrency);
      const settled = await Promise.allSettled(
        chunk.map(async (batch, batchIndex) => {
          const callStarted = Date.now();
          const remainingBudgetMs = Math.max(0, reviewDeadline - callStarted);
          const remaining = Math.max(1, remainingBudgetMs);
          const timeoutMs = Math.min(remaining, cfg.correctnessBatching.perBatchTimeoutMs);
          const systemPrompt = buildCorrectnessSystemPrompt();
          const basePrompt = buildCorrectnessUserPrompt(batch.units, snapshot, undefined, intent);
          const fullPrompt = buildCorrectnessUserPrompt(batch.units, snapshot, batch.context, intent);
          const diagnostic: PromptDiagnostic | undefined = ctx.promptDiagnostics
            ? {
                sequence: ctx.promptDiagnostics.length + 1,
                purpose: 'review',
                mode: 'correctness',
                batchIndex,
                units: batch.units.length,
                unitKeys: batch.units.map(deepUnitKey),
                systemPromptTokens: estimateTokens(systemPrompt),
                basePromptTokens: estimateCallInputTokens(systemPrompt, basePrompt),
                userPromptTokens: estimateTokens(fullPrompt),
                contextTokens: batch.contextTokens,
                contextSpans: batch.contextSpans,
                contextSpanKeys: (batch.context?.spans ?? []).map((span) =>
                  `${span.kind}|${span.side}|${span.path}:${span.lineStart}-${span.lineEnd}`,
                ),
                totalInputTokens: estimateCallInputTokens(systemPrompt, fullPrompt),
                timeoutMs,
                remainingBudgetMs,
                status: 'completed',
              }
            : undefined;
          if (diagnostic) ctx.promptDiagnostics!.push(diagnostic);
          try {
            const result = await runCorrectnessReviewWithDetails(cfg.config, batch.units, snapshot, {
              restricted: true,
              validateCapability: true,
              requireReadOnlyFreshSession: true,
              root: options.root,
              signal: controller.signal,
              timeoutMs,
              ...(options.adapter ? { adapter: options.adapter } : {}),
              ...(options.runner ? { runner: options.runner } : {}),
              ...(batch.context ? { correctnessContext: batch.context } : {}),
              ...(intent ? { intent } : {}),
              sanitizePrompt: (text) => redactCredentials(text, secrets),
              beforeCall: (info) => tracker.beforeCall(info),
              onUsage: (usage, outputText, reserved) => tracker.recordUsage(usage, outputText, reserved, 'review'),
              onCallFailed: (reserved, err) => tracker.releaseCall(reserved, err, 'review'),
            });
            if (diagnostic) {
              diagnostic.durationMs = Math.max(0, Date.now() - callStarted);
            }
            return { batch, result };
          } catch (err) {
            if (diagnostic) {
              diagnostic.durationMs = Math.max(0, Date.now() - callStarted);
              diagnostic.status = 'failed';
              diagnostic.failureReason = err instanceof Error ? err.message.split('\n')[0] : String(err);
            }
            throw err;
          }
        }),
      );

      let chunkFailed = false;
      for (let index = 0; index < settled.length; index += 1) {
        const outcome = settled[index];
        const batch = chunk[index];
        if (outcome.status === 'fulfilled') {
          const { result } = outcome.value;
          for (const unit of batch.units) {
            if (unit.coverageId) delivered.add(unit.coverageId);
          }
          const maxIndex = Math.max(
            -1,
            ...result.candidates.map((c) => c.index),
            ...result.rejected.map((r) => r.index),
          );
          candidates.push(...result.candidates.map((c) => ({ ...c, index: c.index + indexOffset })));
          rejected.push(...result.rejected.map((r) => ({ ...r, index: r.index + indexOffset })));
          indexOffset += maxIndex + 1;
        } else {
          if (external?.aborted && outcome.reason instanceof ProviderError && outcome.reason.code === 'cancelled') {
            throw outcome.reason;
          }
          const retryableTimeout = outcome.reason instanceof ProviderError
            && outcome.reason.code === 'timeout'
            && outcome.reason.diagnostics?.creditStatus !== 'unknown'
            && !tracker.hasUnknownCredits()
            && !tracker.isCreditHalted()
            && !timedOut
            && !reviewTimedOut
            && !external?.aborted
            && Date.now() < reviewDeadline
            && batch.units.length > 1;
          if (retryableTimeout) {
            const half = Math.ceil(batch.units.length / 2);
            const splitUnits: SymbolDiffUnit[][] = [
              batch.units.slice(0, half),
              batch.units.slice(half),
            ];
            const replacements = splitUnits.flatMap((units) =>
              ctx.rebatch
                ? ctx.rebatch(units)
                : [{ units, contextTokens: 0, contextSpans: 0 }],
            );
            pending.push(...replacements);
            continue;
          }
          if (!error) {
            const reason = timedOut
              ? `Review timed out after ${cfg.budgets.timeoutMs}ms (provider ${cfg.provider}).`
              : reviewTimedOut && outcome.reason instanceof ProviderError && outcome.reason.code === 'cancelled'
                ? `Review timed out before verification reserve (${verificationTimeReserve}ms reserved of ${cfg.budgets.timeoutMs}ms case budget, provider ${cfg.provider}).`
                : outcome.reason instanceof Error
                  ? outcome.reason.message.split('\n')[0]
                  : String(outcome.reason);
            error = reason;
            chunkFailed = true;
          }
        }
      }
      if (chunkFailed) {
        if (timedOut) {
          error = `Review timed out after ${cfg.budgets.timeoutMs}ms (provider ${cfg.provider}).`;
        }
        break;
      }
      if (tracker.isCreditHalted()) {
        error = error ?? tracker.creditHaltReason() ?? 'Credit monitoring halted review.';
        break;
      }
      if (timedOut) {
        error = `Review timed out after ${cfg.budgets.timeoutMs}ms (provider ${cfg.provider}).`;
        break;
      }
    }
  } catch (err) {
    if (!controller.signal.aborted) controller.abort();
    if (err instanceof ProviderError && err.code === 'cancelled' && external?.aborted) {
      throw err;
    }
    error = timedOut
      ? `Review timed out after ${cfg.budgets.timeoutMs}ms (provider ${cfg.provider}).`
      : reviewTimedOut
        ? `Review timed out before verification reserve (${verificationTimeReserve}ms reserved of ${cfg.budgets.timeoutMs}ms case budget, provider ${cfg.provider}).`
        : err instanceof Error
          ? err.message.split('\n')[0]
          : String(err);
  } finally {
    clearTimeout(timer);
    clearTimeout(reviewTimer);
    if (external) external.removeEventListener('abort', onExternalAbort);
  }

  return {
    candidates,
    rejected,
    ...(error ? { error } : {}),
  };
}

interface DeepPassRunOutcome {
  status: DeepPassStatus;
  reason?: string;
  error?: string;
  batchesPlanned: number;
  batchesCompleted: number;
  requests: number;
  estimatedInputTokens: number;
  unitsPlanned: number;
  unitsReviewed: number;
  candidates: IndexedCorrectnessCandidate[];
  rejected: RejectedCorrectnessCandidate[];
  delivered: Set<string>;
  terminationReason?: DeepTerminationReason;
}

async function runDeepPassBatches(input: {
  options: RunOptions;
  cfg: ResolvedReviewConfig;
  tracker: ReviewBudgetTracker;
  systemPrompt: string;
  batches: CorrectnessBatchPlan[];
  snapshot: ReviewSnapshot;
  intent?: IntentExtraction;
  controller: AbortController;
  deadline: number;
  isTimedOut: () => boolean;
  isReviewTimedOut?: () => boolean;
  mode?: 'deep';
  passKind?: DeepPassKind;
  promptDiagnostics?: PromptDiagnostic[];
}): Promise<DeepPassRunOutcome> {
  const { options, cfg, tracker, systemPrompt, batches, snapshot, intent, controller, deadline, isTimedOut } = input;
  const isReviewTimedOut = input.isReviewTimedOut ?? (() => false);
  const external = options.signal;
  const before = tracker.snapshot();
  const candidates: IndexedCorrectnessCandidate[] = [];
  const rejected: RejectedCorrectnessCandidate[] = [];
  const delivered = new Set<string>();
  const unitsPlanned = new Set<string>();
  for (const batch of batches) {
    for (const unit of batch.units) {
      if (unit.coverageId) unitsPlanned.add(unit.coverageId);
    }
  }
  let indexOffset = 0;
  let batchesCompleted = 0;
  let error: string | undefined;
  let reason: string | undefined;
  let terminationReason: DeepTerminationReason | undefined;
  const env = options.env ?? process.env;
  const secrets = [
    cfg.config.apiKey,
    env.SKANNR_REVIEW_API_KEY,
    env.SKANNR_GUARD_API_KEY,
    env.OPENAI_API_KEY,
    env.GEMINI_API_KEY,
  ];

  try {
    if (external?.aborted) {
      error = `Provider call cancelled (${cfg.provider}).`;
      reason = error;
      terminationReason = 'aborted';
    } else {
      const concurrency = tracker.requiresSequentialExecution() ? 1 : Math.max(1, cfg.budgets.maxParallel);
      for (let i = 0; i < batches.length; i += concurrency) {
        if (external?.aborted) {
          error = `Provider call cancelled (${cfg.provider}).`;
          reason = error;
          terminationReason = 'aborted';
          break;
        }
        if (tracker.isCreditHalted()) {
          error = error ?? tracker.creditHaltReason() ?? 'Credit monitoring halted review.';
          reason = reason ?? error;
          terminationReason = terminationReason ?? 'model_error';
          break;
        }
        if (isTimedOut() || isReviewTimedOut() || Date.now() >= deadline) {
          error = isTimedOut()
            ? `Review timed out after ${cfg.budgets.timeoutMs}ms (provider ${cfg.provider}).`
            : `Review timed out before verification reserve (${cfg.verificationTimeReserveMs}ms reserved of ${cfg.budgets.timeoutMs}ms case budget, provider ${cfg.provider}).`;
          reason = error;
          terminationReason = 'time_budget';
          break;
        }
        const chunk = batches.slice(i, i + concurrency);
        const settled = await Promise.allSettled(
          chunk.map(async (batch, chunkIndex) => {
            const callStarted = Date.now();
            const remainingBudgetMs = Math.max(0, deadline - callStarted);
            const timeoutMs = Math.min(Math.max(1, remainingBudgetMs), cfg.deepBatching.perBatchTimeoutMs);
            const basePrompt = buildCorrectnessUserPrompt(batch.units, snapshot, undefined, intent);
            const fullPrompt = buildCorrectnessUserPrompt(batch.units, snapshot, batch.context, intent);
            const diagnostic: PromptDiagnostic | undefined = input.promptDiagnostics
              ? {
                  sequence: input.promptDiagnostics.length + 1,
                  purpose: 'review',
                  mode: input.mode ?? 'deep',
                  ...(input.passKind ? { passKind: input.passKind } : {}),
                  batchIndex: i + chunkIndex,
                  units: batch.units.length,
                  unitKeys: batch.units.map(deepUnitKey),
                  systemPromptTokens: estimateTokens(systemPrompt),
                  basePromptTokens: estimateCallInputTokens(systemPrompt, basePrompt),
                  userPromptTokens: estimateTokens(fullPrompt),
                  contextTokens: batch.contextTokens,
                  contextSpans: batch.contextSpans,
                  contextSpanKeys: (batch.context?.spans ?? []).map((span) =>
                    `${span.kind}|${span.side}|${span.path}:${span.lineStart}-${span.lineEnd}`,
                  ),
                  totalInputTokens: estimateCallInputTokens(systemPrompt, fullPrompt),
                  timeoutMs,
                  remainingBudgetMs,
                  status: 'completed',
                }
              : undefined;
            if (diagnostic) input.promptDiagnostics!.push(diagnostic);
            try {
              const result = await runCorrectnessReviewWithDetails(cfg.config, batch.units, snapshot, {
                restricted: true,
                validateCapability: true,
                requireReadOnlyFreshSession: true,
                root: options.root,
                signal: controller.signal,
                timeoutMs,
                systemPrompt,
                ...(options.adapter ? { adapter: options.adapter } : {}),
                ...(options.runner ? { runner: options.runner } : {}),
                ...(batch.context ? { correctnessContext: batch.context } : {}),
                ...(intent ? { intent } : {}),
                sanitizePrompt: (text) => redactCredentials(text, secrets),
                beforeCall: (info) => tracker.beforeCall(info),
                onUsage: (usage, outputText, reserved) => tracker.recordUsage(usage, outputText, reserved, 'review'),
                onCallFailed: (reserved, err) => tracker.releaseCall(reserved, err, 'review'),
              });
              if (diagnostic) {
                diagnostic.durationMs = Math.max(0, Date.now() - callStarted);
              }
              return { batch, result };
            } catch (err) {
              if (diagnostic) {
                diagnostic.durationMs = Math.max(0, Date.now() - callStarted);
                diagnostic.status = 'failed';
                diagnostic.failureReason = err instanceof Error ? err.message.split('\n')[0] : String(err);
              }
              throw err;
            }
          }),
        );
        let chunkFailed = false;
        for (const outcome of settled) {
          if (outcome.status === 'fulfilled') {
            const { batch, result } = outcome.value;
            for (const unit of batch.units) {
              if (unit.coverageId) delivered.add(unit.coverageId);
            }
            batchesCompleted += 1;
            const maxIndex = Math.max(
              -1,
              ...result.candidates.map((c) => c.index),
              ...result.rejected.map((r) => r.index),
            );
            candidates.push(...result.candidates.map((c) => ({ ...c, index: c.index + indexOffset })));
            rejected.push(...result.rejected.map((r) => ({ ...r, index: r.index + indexOffset })));
            indexOffset += maxIndex + 1;
          } else {
            chunkFailed = true;
            if (!error) {
              const err = outcome.reason;
              const message = err instanceof Error ? err.message.split('\n')[0] : String(err);
              if (err instanceof ReviewBudgetError) {
                error = message;
                reason = message;
                terminationReason = err.limit === 'maxRequests' ? 'request_budget' : 'token_budget';
              } else if (external?.aborted) {
                error = `Provider call cancelled (${cfg.provider}).`;
                reason = error;
                terminationReason = 'aborted';
              } else if (err instanceof ProviderError && err.code === 'timeout') {
                // Preserve exact per-batch timeout diagnostic while classifying the pass as timed_out.
                error = message;
                reason = message;
                terminationReason = 'time_budget';
              } else if (
                isTimedOut()
                || isReviewTimedOut()
                || Date.now() >= deadline
                || (err instanceof ProviderError && err.code === 'cancelled' && controller.signal.aborted)
              ) {
                error = isTimedOut()
                  ? `Review timed out after ${cfg.budgets.timeoutMs}ms (provider ${cfg.provider}).`
                  : `Review timed out before verification reserve (${cfg.verificationTimeReserveMs}ms reserved of ${cfg.budgets.timeoutMs}ms case budget, provider ${cfg.provider}).`;
                reason = error;
                terminationReason = 'time_budget';
              } else {
                error = message;
                reason = message;
                terminationReason = 'model_error';
              }
            }
          }
        }
        if (chunkFailed) break;
        if (tracker.isCreditHalted()) {
          error = error ?? tracker.creditHaltReason() ?? 'Credit monitoring halted review.';
          reason = reason ?? error;
          terminationReason = terminationReason ?? 'model_error';
          break;
        }
        if (isTimedOut() || isReviewTimedOut() || Date.now() >= deadline) {
          error = error ?? (isTimedOut()
            ? `Review timed out after ${cfg.budgets.timeoutMs}ms (provider ${cfg.provider}).`
            : `Review timed out before verification reserve (${cfg.verificationTimeReserveMs}ms reserved of ${cfg.budgets.timeoutMs}ms case budget, provider ${cfg.provider}).`);
          reason = reason ?? error;
          terminationReason = terminationReason ?? 'time_budget';
          break;
        }
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message.split('\n')[0] : String(err);
    error = error ?? message;
    reason = reason ?? error;
    if (!terminationReason) {
      if (err instanceof ReviewBudgetError) {
        terminationReason = err.limit === 'maxRequests' ? 'request_budget' : 'token_budget';
      } else if (isTimedOut() || Date.now() >= deadline) {
        terminationReason = 'time_budget';
      } else if (external?.aborted) {
        terminationReason = 'aborted';
      } else {
        terminationReason = 'model_error';
      }
    }
  }

  const after = tracker.snapshot();
  let status: DeepPassStatus;
  if (batches.length === 0) {
    status = 'skipped';
    reason = reason ?? 'no batches';
  } else if (terminationReason === 'time_budget') {
    status = 'timed_out';
  } else if (terminationReason === 'request_budget' || terminationReason === 'token_budget') {
    status = 'budget_exhausted';
  } else if (error) {
    status = batchesCompleted > 0 && terminationReason !== 'aborted' ? 'partial' : 'failed';
  } else {
    status = 'completed';
  }
  return {
    status,
    ...(reason ? { reason } : {}),
    ...(error ? { error } : {}),
    batchesPlanned: batches.length,
    batchesCompleted,
    requests: Math.max(0, after.requests - before.requests),
    estimatedInputTokens: Math.max(0, after.estimatedInputTokens - before.estimatedInputTokens),
    unitsPlanned: unitsPlanned.size,
    unitsReviewed: delivered.size,
    candidates,
    rejected,
    delivered,
    ...(terminationReason ? { terminationReason } : {}),
  };
}

function runDeepContextBroker(input: {
  snapshot: ReviewSnapshot;
  units: SymbolDiffUnit[];
  cfg: ResolvedReviewConfig;
  includeFile?: (relFile: string) => boolean;
  signal?: AbortSignal;
}): ContextBrokerInventory {
  const maxRequests = Math.max(1, Math.min(24, input.cfg.budgets.maxRequests));
  const broker = new ContextBroker(input.snapshot, {
    maxRequests,
    maxHops: 2,
    maxBytes: 256 * 1024,
    timeoutMs: 2000,
    ...(input.includeFile ? { includeFile: input.includeFile } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const calls: Array<{ request: unknown; hop: number }> = [];
  for (const unit of input.units.slice(0, 4)) {
    const deleted = unit.changeType === 'deleted' && !input.snapshot.hasFile(unit.newPath ?? unit.file, 'new');
    const side: 'old' | 'new' = deleted ? 'old' : 'new';
    const filePath = side === 'old' ? (unit.oldPath ?? unit.file) : (unit.newPath ?? unit.file);
    const hasSymbol = Boolean(unit.symbol && unit.symbol !== '<file>');
    if (hasSymbol) {
      calls.push({ request: { kind: 'symbol', path: filePath, symbol: unit.symbol, side }, hop: 0 });
      calls.push({ request: { kind: 'references', path: filePath, symbol: unit.symbol, side }, hop: 1 });
    }
    calls.push({ request: { kind: 'counterpart', path: filePath, side }, hop: 0 });
    calls.push({
      request: {
        kind: 'related_tests',
        path: filePath,
        side,
        ...(hasSymbol ? { symbol: unit.symbol } : {}),
      },
      hop: 1,
    });
  }
  broker.requestBatch(calls);
  return broker.inventory();
}

function brokerInventoryToContextSpans(
  inventory: ContextBrokerInventory,
  units: SymbolDiffUnit[] = [],
): ContextSpan[] {
  const spans: ContextSpan[] = [];
  const seen = new Set<string>();
  let totalTokens = 0;
  const unitKeysByPath = new Map<string, string[]>();
  for (const unit of units) {
    const key = deepUnitKey(unit);
    for (const value of [unit.file, unit.oldPath, unit.newPath]) {
      if (typeof value !== 'string' || value.trim() === '') continue;
      const normalized = value.replace(/\\/g, '/').replace(/^\.\//, '');
      const list = unitKeysByPath.get(normalized) ?? [];
      if (!list.includes(key)) list.push(key);
      unitKeysByPath.set(normalized, list);
    }
  }
  const add = (params: {
    kind: ContextSpan['kind'];
    side: 'old' | 'new';
    path: string;
    digest: string;
    lineStart: number;
    lineEnd: number;
    excerpt: string;
    symbol?: string;
    provenance: ContextSpan['provenance'];
    priority: number;
    reason: string;
    unitKeys?: string[];
  }): void => {
    if (spans.length >= 16 || totalTokens >= 6000) return;
    const excerpt = params.excerpt.split('\n').slice(0, 60).join('\n');
    if (!excerpt.trim()) return;
    const key = `${params.kind}|${params.side}|${params.path}|${params.lineStart}|${params.lineEnd}|${params.provenance}`;
    if (seen.has(key)) return;
    const estimatedTokens = estimateTokens(
      `${params.kind} ${params.side} ${params.path}:${params.lineStart}-${params.lineEnd} ${params.provenance}\n${excerpt}`,
    );
    if (totalTokens + estimatedTokens > 6000) return;
    seen.add(key);
    totalTokens += estimatedTokens;
    spans.push({
      id: `broker:${params.kind}:${params.side}:${params.path}:${params.lineStart}-${params.lineEnd}:${params.provenance}`,
      groupId: 'context-broker',
      unitKeys: params.unitKeys ?? [],
      kind: params.kind,
      side: params.side,
      path: params.path,
      digest: params.digest,
      lineStart: params.lineStart,
      lineEnd: params.lineEnd,
      excerpt,
      ...(params.symbol ? { symbol: params.symbol } : {}),
      provenance: params.provenance,
      priority: params.priority,
      reason: params.reason,
      estimatedTokens,
    });
  };
  const isTestPath = (relPath: string): boolean =>
    /(^|\/)(__tests__|tests?|spec)\//i.test(relPath) || /\.(test|spec)\.[cm]?[jt]sx?$/i.test(relPath);
  for (const result of inventory.results) {
    if (result.status !== 'resolved') continue;
    const rawRequest = result.request as unknown as Record<string, unknown>;
    const requestPath = typeof rawRequest?.path === 'string'
      ? rawRequest.path.replace(/\\/g, '/').replace(/^\.\//, '')
      : undefined;
    const unitKeys = requestPath ? (unitKeysByPath.get(requestPath) ?? []) : [];
    if (result.span) {
      add({
        kind: 'changed_implementation',
        side: result.span.side,
        path: result.span.path,
        digest: result.span.digest,
        lineStart: result.span.lineStart,
        lineEnd: result.span.lineEnd,
        excerpt: result.span.excerpt,
        ...(result.span.symbol ? { symbol: result.span.symbol } : {}),
        provenance: 'snapshot',
        priority: 0,
        reason: 'context broker range result',
        unitKeys,
      });
    }
    for (const def of result.definitions ?? []) {
      for (const decl of def.declarations) {
        add({
          kind: 'definition',
          side: decl.side,
          path: decl.path,
          digest: decl.digest,
          lineStart: decl.lineStart,
          lineEnd: decl.lineEnd,
          excerpt: decl.excerpt,
          symbol: def.symbol,
          provenance: 'resolved',
          priority: 2,
          reason: `context broker symbol definition for ${def.qualifiedName}`,
          unitKeys,
        });
      }
    }
    for (const ref of result.references ?? []) {
      add({
        kind: isTestPath(ref.path) ? 'test' : 'call_site',
        side: ref.side,
        path: ref.path,
        digest: ref.digest,
        lineStart: ref.lineStart,
        lineEnd: ref.lineEnd,
        excerpt: ref.excerpt,
        ...(ref.symbol ? { symbol: ref.symbol } : {}),
        provenance: ref.provenance,
        priority: isTestPath(ref.path) ? 4 : 3,
        reason: `context broker reference to ${ref.targetId}`,
        unitKeys,
      });
    }
    if (result.counterpart && result.counterpart.exists && result.counterpart.digest) {
      add({
        kind: 'changed_implementation',
        side: result.counterpart.side,
        path: result.counterpart.path,
        digest: result.counterpart.digest,
        lineStart: result.counterpart.lineStart,
        lineEnd: result.counterpart.lineEnd,
        excerpt: result.counterpart.excerpt,
        provenance: 'snapshot',
        priority: 0,
        reason: `context broker ${result.counterpart.fromSide}->${result.counterpart.side} counterpart`,
        unitKeys,
      });
    }
    for (const test of result.tests ?? []) {
      add({
        kind: 'test',
        side: test.side,
        path: test.path,
        digest: test.digest,
        lineStart: test.lineStart,
        lineEnd: test.lineEnd,
        excerpt: test.excerpt,
        ...(test.symbol ? { symbol: test.symbol } : {}),
        provenance: test.provenance,
        priority: 4,
        reason: `context broker related test: ${test.reason}`,
        unitKeys,
      });
    }
  }
  return spans;
}

/** Split units into batches of the given size. */
function batchUnits(units: SymbolDiffUnit[], size: number): SymbolDiffUnit[][] {
  const batches: SymbolDiffUnit[][] = [];
  for (let i = 0; i < units.length; i += size) {
    batches.push(units.slice(i, i + size));
  }
  return batches;
}
