/**
 * Review runner — orchestrates the full guard pipeline:
 * build symbol diffs → enrich with call context → batch → call LLM → validate.
 *
 * Legacy Guard keeps its existing behavior. When the opt-in review profile is
 * active (`.skannr/review.json` or review flags/env), it adds validated config,
 * privacy enforcement, source filtering, credential redaction, budgets and
 * capability-checked restricted provider calls.
 */

import { loadRules, loadGuardConfig } from './rules-loader';
import { buildSymbolDiffs, buildSymbolDiffsFromDiff } from './symbol-diff';
import { enrichWithCallContext } from './call-context';
import { buildSystemPrompt, buildUserPrompt, runLlmReview, runLlmReviewWithDetails } from './provider';
import { verifyViolations } from './evidence-verifier';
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
import type {
  GuardResult,
  ReviewMetadata,
  ReviewResponse,
  SymbolDiffUnit,
  Violation,
} from './types';

/** Maximum symbols to include in a single LLM call (legacy behavior). */
const BATCH_SIZE = 15;
/** Legacy concurrency. */
const CONCURRENCY = 3;

export interface RunOptions {
  /** Project root directory. */
  root: string;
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
): SymbolDiffUnit[][] {
  const systemPrompt = buildSystemPrompt(rules);
  const batches: SymbolDiffUnit[][] = [];
  let current: SymbolDiffUnit[] = [];

  const fits = (list: SymbolDiffUnit[]): boolean =>
    estimateCallInputTokens(systemPrompt, buildUserPrompt(list)) <= maxInputTokensPerCall;

  for (const unit of units) {
    if (!fits([unit])) {
      const estimate = estimateCallInputTokens(systemPrompt, buildUserPrompt([unit]));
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

/**
 * Run the full guard review pipeline.
 * Returns a GuardResult with violations, or throws with exit code 2 errors.
 */
export async function runGuardReview(options: RunOptions): Promise<GuardResult> {
  const { root, diffContent, baseRef, diffOnly = false, noScanners = false, scannersOnly = false } = options;
  const started = Date.now();
  const env = options.env ?? process.env;
  const overrides = reviewOverridesFrom(options);
  const reviewMode = isReviewModeRequested(root, overrides, env);

  if (scannersOnly && noScanners) {
    throw new Error('--scanners-only and --no-scanners together: nothing would run.');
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
      mode: diffContent ? 'range' : 'staged',
      diffText: diffContent,
      baseRef,
      ...(scannersOffline ? { offline: true } : {}),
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

  // 3. Build symbol-level diffs
  let units: SymbolDiffUnit[];
  if (diffContent) {
    units = buildSymbolDiffsFromDiff(root, diffContent, symbolOptions);
  } else {
    units = buildSymbolDiffs(root, symbolOptions);
  }

  if (units.length === 0) {
    return {
      response: {
        violations: scannerViolations,
        status: scannerViolations.some(isBlocking) ? 'fail' : 'pass',
        summary: scannerViolations.length > 0
          ? `${scannerViolations.length} violation(s) found by scanners.`
          : 'No staged changes with identifiable symbols to review.',
      },
      rulesUsed: rules,
      symbolsReviewed: 0,
      durationMs: Date.now() - started,
      scanners: scan?.report,
      reviewMode: 'llm',
      ...(reviewCfg ? { review: makeReviewMetadata(reviewCfg, tracker, excludedFiles) } : {}),
    };
  }

  // 4. Enrich with call context (unless --diff-only)
  if (!diffOnly) {
    units = sourceFilter
      ? enrichWithCallContext(units, root, { includeFile: (rel) => !sourceFilter.isExcluded(rel) })
      : enrichWithCallContext(units, root);
  }

  // 5. Batch and review
  const allViolations: ReviewResponse['violations'] = [];
  const batches = reviewCfg
    ? batchUnitsByBudget(units, rules, reviewCfg.budgets.maxInputTokensPerCall)
    : batchUnits(units, BATCH_SIZE);

  try {
    if (reviewCfg) {
      await runProfileBatches({
        options,
        cfg: reviewCfg,
        tracker,
        rules,
        batches,
        allViolations,
      });
    } else {
      // Legacy behavior: up to 3 batches in parallel, unchanged call contract.
      for (let i = 0; i < batches.length; i += CONCURRENCY) {
        const chunk = batches.slice(i, i + CONCURRENCY);
        const results = await Promise.all(
          chunk.map((batch) => runLlmReview(config!, rules, batch)),
        );
        for (const result of results) {
          allViolations.push(...result.violations);
        }
      }
    }
  } catch (err) {
    // Exit code 2 (tool error) is non-blocking in the pre-commit hook, so an LLM
    // outage must not hide a blocking finding a scanner already made, such as a
    // leaked secret. Any other failure keeps its old behaviour and still throws.
    if (!scannerViolations.some(isBlocking)) throw err;
    const reason = err instanceof Error ? err.message.split('\n')[0] : String(err);
    return {
      response: {
        violations: scannerViolations,
        status: 'fail',
        summary: `${scannerViolations.length} violation(s) found by scanners. The LLM review did not complete: ${reason}`,
      },
      rulesUsed: rules,
      symbolsReviewed: units.length,
      durationMs: Date.now() - started,
      scanners: scan?.report,
      reviewMode: 'llm',
      ...(reviewCfg ? { review: makeReviewMetadata(reviewCfg, tracker, excludedFiles) } : {}),
    };
  }

  // 6. Verify each finding's quoted evidence against the file. Drop any whose
  //    quote is not in the code (hallucinated line, invented snippet).
  const verified = verifyViolations(root, allViolations)
    .map((v): Violation => ({ ...v, source: 'llm' }));

  // 7. Merge scanner findings and determine status.
  const all = [...verified, ...scannerViolations];
  const hasHighConfidenceFail = all.some(isBlocking);

  const response: ReviewResponse = {
    violations: all,
    status: hasHighConfidenceFail ? 'fail' : 'pass',
    summary: all.length === 0
      ? `All ${units.length} symbol(s) pass review.`
      : scannerViolations.length > 0
        ? `${all.length} violation(s) found (${scannerViolations.length} from scanners) across ${units.length} symbol(s).`
        : `${all.length} violation(s) found across ${units.length} symbol(s).`,
  };

  return {
    response,
    rulesUsed: rules,
    symbolsReviewed: units.length,
    durationMs: Date.now() - started,
    scanners: scan?.report,
    reviewMode: 'llm',
    ...(reviewCfg ? { review: makeReviewMetadata(reviewCfg, tracker, excludedFiles) } : {}),
  };
}

interface ProfileBatchContext {
  options: RunOptions;
  cfg: ResolvedReviewConfig;
  tracker: ReviewBudgetTracker;
  rules: Parameters<typeof buildSystemPrompt>[0];
  batches: SymbolDiffUnit[][];
  allViolations: ReviewResponse['violations'];
}

async function runProfileBatches(ctx: ProfileBatchContext): Promise<void> {
  const { options, cfg, tracker, rules, batches, allViolations } = ctx;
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
      const results = await Promise.all(
        chunk.map((batch) => runLlmReviewWithDetails(cfg.config, rules, batch, {
          restricted: true,
          validateCapability: true,
          root: options.root,
          signal: controller.signal,
          timeoutMs: cfg.budgets.timeoutMs,
          ...(options.adapter ? { adapter: options.adapter } : {}),
          ...(options.runner ? { runner: options.runner } : {}),
          sanitizePrompt: (text) => redactCredentials(text, secrets),
          beforeCall: (info) => tracker.beforeCall(info),
          onUsage: (usage) => tracker.recordUsage(usage),
        })),
      );
      for (const result of results) {
        allViolations.push(...result.response.violations);
      }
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

/** Split units into batches of the given size. */
function batchUnits(units: SymbolDiffUnit[], size: number): SymbolDiffUnit[][] {
  const batches: SymbolDiffUnit[][] = [];
  for (let i = 0; i < units.length; i += size) {
    batches.push(units.slice(i, i + size));
  }
  return batches;
}
