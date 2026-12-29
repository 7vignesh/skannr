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
import { ReviewBudgetError, ReviewBudgetTracker, estimateCallInputTokens } from './budgets';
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
  selectContextForUnits,
  toRetrievalMetadata,
  type ContextPlanResult,
  type RetrievalPromptUsage,
} from './review/context-plan';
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
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, effectiveTimeoutMs);
  timer.unref?.();

  try {
    for (const batch of batches) {
      if (external?.aborted) {
        throw new ProviderError('cancelled', cfg.provider, `Provider call cancelled (${cfg.provider}).`);
      }
      if (timedOut) {
        error = error ?? `Verification timed out after ${cfg.budgets.timeoutMs}ms.`;
        break;
      }
      attempted = true;
      try {
        const response = await runVerificationReviewWithDetails(cfg.config, batch.findings, snapshot, {
          purpose: 'verification',
          restricted: true,
          validateCapability: true,
          requireReadOnlyFreshSession: true,
          root: options.root,
          signal: controller.signal,
          timeoutMs: effectiveTimeoutMs,
          ...(intent ? { intent } : {}),
          ...(options.adapter ? { adapter: options.adapter } : {}),
          ...(options.runner ? { runner: options.runner } : {}),
          sanitizePrompt: (text) => redactCredentials(text, secrets),
          beforeCall: (info) => tracker.beforeCall(info),
          onUsage: (usage) => tracker.recordUsage(usage),
        });
        items.push(...response.items);
        rejected.push(...response.rejected);
      } catch (err) {
        if (err instanceof ProviderError && err.code === 'cancelled' && external?.aborted) {
          throw err;
        }
        const reason = timedOut
          ? `Verification timed out after ${cfg.budgets.timeoutMs}ms.`
          : err instanceof Error
            ? err.message.split('\n')[0]
            : String(err);
        error = error ?? reason;
        if (timedOut || err instanceof ReviewBudgetError) break;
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
  /** Review mode: legacy rules (default) or advisory functional correctness. */
  mode?: 'rules' | 'correctness';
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
  maxRequests?: number;
  timeoutMs?: number;
  maxParallel?: number;
  exclude?: string[];
  /** Explicit local intent/acceptance file (relative to root). */
  intentFile?: string;
  /** Supplied issue/requirement text (untrusted evidence, never reviewer policy). */
  intentText?: string;
  signal?: AbortSignal;
  /** Injected environment for deterministic tests; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Injected adapter/process runner for deterministic tests (new profile). */
  adapter?: ProviderAdapter;
  runner?: ProcessRunner;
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
    maxRequests: options.maxRequests,
    timeoutMs: options.timeoutMs,
    maxParallel: options.maxParallel,
    exclude: options.exclude,
    intentFile: options.intentFile,
    intentText: options.intentText,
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
  if (options.mode !== undefined && options.mode !== 'rules' && options.mode !== 'correctness') {
    throw new Error(`Unsupported --mode "${options.mode}". Supported: rules, correctness.`);
  }
  if (correctnessMode && scannersOnly) {
    throw new Error('Incompatible flags: --mode correctness conflicts with --scanners-only (scanners-only never calls a model).');
  }
  if (options.staged && baseRef !== undefined) {
    throw new Error('Incompatible flags: --staged conflicts with --base/--pr-mode.');
  }
  const reviewMode = correctnessMode || isReviewModeRequested(root, overrides, env);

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
      if (!diffContent || correctnessMode) throw err;
    }
  } else if (!diffContent) {
    try {
      snapshot = captureStagedSnapshot(root);
    } catch (err) {
      if (correctnessMode) throw err;
      snapshot = undefined;
    }
  }
  if (correctnessMode && !snapshot) {
    throw new Error('Correctness mode requires an immutable git snapshot (staged index or committed range).');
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
      reviewCfg = resolveReviewConfig(root, overrides, env);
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

  const tracker = new ReviewBudgetTracker(reviewCfg?.budgets ?? DEFAULT_REVIEW_BUDGETS, options.signal);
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
    if (correctnessMode) {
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
    const correctnessBatches = batchCorrectnessUnitsByBudget(
      unitsToSend,
      snapshot!,
      reviewCfg!.budgets.maxInputTokensPerCall,
      contextPlan,
      intent,
    );
    const delivered = new Set<string>();
    const batchOutcome = await runCorrectnessBatches({
      options,
      cfg: reviewCfg!,
      tracker,
      batches: correctnessBatches,
      snapshot: snapshot!,
      delivered,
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
      if (modelError) {
        run = {
          attempted: false,
          completed: false,
          requests: 0,
          unavailableReason: `model review incomplete: ${modelError}`,
        };
      } else {
        run = await runSemanticVerificationBatches({
          options,
          cfg: reviewCfg!,
          tracker,
          findings: verifiedFindings,
          snapshot: snapshot!,
          timeoutMs: Math.max(1, started + reviewCfg!.budgets.timeoutMs - Date.now()),
          ...(intent ? { intent } : {}),
        });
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
    const concurrency = cfg.budgets.maxParallel;
    for (let i = 0; i < batches.length; i += concurrency) {
      if (timedOut) {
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
      const chunk = batches.slice(i, i + concurrency);
      const settled = await Promise.allSettled(
        chunk.map(async (batch) => {
          const result = await runLlmReviewWithDetails(cfg.config, rules, batch, {
            restricted: true,
            validateCapability: true,
            root: options.root,
            signal: controller.signal,
            timeoutMs: cfg.budgets.timeoutMs,
            ...(fullDiff ? { fullDiff: true } : {}),
            ...(options.adapter ? { adapter: options.adapter } : {}),
            ...(options.runner ? { runner: options.runner } : {}),
            sanitizePrompt: (text) => redactCredentials(text, secrets),
            beforeCall: (info) => tracker.beforeCall(info),
            onUsage: (usage) => tracker.recordUsage(usage),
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

interface CorrectnessBatchPlan {
  units: SymbolDiffUnit[];
  context?: CorrectnessContextPrompt;
  contextTokens: number;
  contextSpans: number;
}

function selectBatchContext(
  plan: ContextPlanResult,
  units: SymbolDiffUnit[],
  snapshot: ReviewSnapshot,
  maxInputTokensPerCall: number,
  intent?: IntentExtraction,
): { context?: CorrectnessContextPrompt; tokens: number; spans: number } {
  const systemPrompt = buildCorrectnessSystemPrompt();
  const basePrompt = buildCorrectnessUserPrompt(units, snapshot, undefined, intent);
  const baseEstimate = estimateCallInputTokens(systemPrompt, basePrompt);
  if (baseEstimate >= maxInputTokensPerCall) return { tokens: 0, spans: 0 };
  const selection = selectContextForUnits(plan, units, maxInputTokensPerCall - baseEstimate);
  if (selection.spans.length === 0 && selection.unresolved.length === 0) return { tokens: 0, spans: 0 };
  const unresolved = selection.unresolved;
  let spans = [...selection.spans];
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

function batchCorrectnessUnitsByBudget(
  units: SymbolDiffUnit[],
  snapshot: ReviewSnapshot,
  maxInputTokensPerCall: number,
  contextPlan?: ContextPlanResult,
  intent?: IntentExtraction,
): CorrectnessBatchPlan[] {
  const systemPrompt = buildCorrectnessSystemPrompt();
  const batches: SymbolDiffUnit[][] = [];
  let current: SymbolDiffUnit[] = [];
  const fits = (list: SymbolDiffUnit[]): boolean =>
    estimateCallInputTokens(systemPrompt, buildCorrectnessUserPrompt(list, snapshot, undefined, intent)) <= maxInputTokensPerCall;

  for (const unit of units) {
    if (!fits([unit])) {
      const estimate = estimateCallInputTokens(systemPrompt, buildCorrectnessUserPrompt([unit], snapshot, undefined, intent));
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
  return batches.map((batchUnits) => {
    if (!contextPlan) {
      return { units: batchUnits, contextTokens: 0, contextSpans: 0 };
    }
    const selected = selectBatchContext(contextPlan, batchUnits, snapshot, maxInputTokensPerCall, intent);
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
  intent?: IntentExtraction;
}

interface CorrectnessBatchOutcome {
  candidates: IndexedCorrectnessCandidate[];
  rejected: RejectedCorrectnessCandidate[];
  error?: string;
}

async function runCorrectnessBatches(ctx: CorrectnessBatchContext): Promise<CorrectnessBatchOutcome> {
  const { options, cfg, tracker, batches, snapshot, delivered, intent } = ctx;
  const external = options.signal;
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = (): void => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }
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

  const candidates: IndexedCorrectnessCandidate[] = [];
  const rejected: RejectedCorrectnessCandidate[] = [];
  let indexOffset = 0;
  let error: string | undefined;

  try {
    const concurrency = cfg.budgets.maxParallel;
    for (let i = 0; i < batches.length; i += concurrency) {
      if (external?.aborted) {
        throw new ProviderError('cancelled', cfg.provider, `Provider call cancelled (${cfg.provider}).`);
      }
      const chunk = batches.slice(i, i + concurrency);
      const settled = await Promise.allSettled(
        chunk.map(async (batch) => {
          const result = await runCorrectnessReviewWithDetails(cfg.config, batch.units, snapshot, {
            restricted: true,
            validateCapability: true,
            requireReadOnlyFreshSession: true,
            root: options.root,
            signal: controller.signal,
            timeoutMs: cfg.budgets.timeoutMs,
            ...(options.adapter ? { adapter: options.adapter } : {}),
            ...(options.runner ? { runner: options.runner } : {}),
            ...(batch.context ? { correctnessContext: batch.context } : {}),
            ...(intent ? { intent } : {}),
            sanitizePrompt: (text) => redactCredentials(text, secrets),
            beforeCall: (info) => tracker.beforeCall(info),
            onUsage: (usage) => tracker.recordUsage(usage),
          });
          return { batch, result };
        }),
      );

      let chunkFailed = false;
      for (const outcome of settled) {
        if (outcome.status === 'fulfilled') {
          const { batch, result } = outcome.value;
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
          if (!error) {
            const reason = outcome.reason instanceof Error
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
      : err instanceof Error
        ? err.message.split('\n')[0]
        : String(err);
  } finally {
    clearTimeout(timer);
    if (external) external.removeEventListener('abort', onExternalAbort);
  }

  return {
    candidates,
    rejected,
    ...(error ? { error } : {}),
  };
}

/** Split units into batches of the given size. */
function batchUnits(units: SymbolDiffUnit[], size: number): SymbolDiffUnit[][] {
  const batches: SymbolDiffUnit[][] = [];
  for (let i = 0; i < units.length; i += size) {
    batches.push(units.slice(i, i + size));
  }
  return batches;
}
