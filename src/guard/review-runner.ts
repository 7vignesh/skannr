/**
 * Review runner — orchestrates the full guard pipeline:
 * build symbol diffs → enrich with call context → batch → call LLM → validate.
 */

import { loadRules, loadGuardConfig } from './rules-loader';
import { buildSymbolDiffs, buildSymbolDiffsFromDiff } from './symbol-diff';
import { enrichWithCallContext, enrichWithCallContextFromSnapshot } from './call-context';
import { runLlmReview } from './provider';
import { verifyViolations, verifyViolationsFromSnapshot } from './evidence-verifier';
import { runScanners } from './scanners';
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
import type { GuardResult, ReviewCoverage, ReviewResponse, SymbolDiffUnit, Violation } from './types';

/** Maximum symbols to include in a single LLM call. */
const BATCH_SIZE = 15;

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
  /** Max rows in one rendered unit part before splitting a large hunk (default 80). */
  maxUnitDiffLines?: number;
  /** Overlap rows between split parts of a large hunk (default 6). */
  overlapLines?: number;
  /** Optional cap on units sent to the provider; unreviewed units are reported incomplete. */
  maxUnits?: number;
}

/** Same threshold the LLM findings have always used: a confident high/critical finding fails the review. */
function isBlocking(v: Violation): boolean {
  return v.confidence >= 0.7 && (v.severity === 'high' || v.severity === 'critical');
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
      if (!diffContent) throw err;
    }
  } else if (!diffContent) {
    try {
      snapshot = captureStagedSnapshot(root);
    } catch {
      snapshot = undefined;
    }
  }

  // 1. Load rules
  const rules = loadRules(root);

  // 2. Load provider config. Scanners-only never needs a provider or a key.
  const config = scannersOnly ? undefined : loadGuardConfig(root);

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

  // 3. Build covered review units from the captured snapshot (or the legacy path)
  let inventory: ReviewInventory | undefined;
  let units: SymbolDiffUnit[];
  if (snapshot) {
    inventory = buildReviewInventory(snapshot, {
      maxDiffLines: maxUnitDiffLines,
      overlapLines,
    });
    units = inventory.units;
  } else if (diffContent) {
    units = buildSymbolDiffsFromDiff(root, diffContent);
  } else {
    units = buildSymbolDiffs(root);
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
  const unitsToSend = diffOnly
    ? reviewUnits
    : snapshot
      ? enrichWithCallContextFromSnapshot(reviewUnits, snapshot)
      : enrichWithCallContext(reviewUnits, root);

  // 5. Batch and review
  const allViolations: ReviewResponse['violations'] = [];
  const batches = batchUnits(unitsToSend, BATCH_SIZE);
  const delivered = new Set<string>();

  // Run batches concurrently (up to 3 in parallel)
  const CONCURRENCY = 3;
  try {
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
    ...(coverage ? { coverage } : {}),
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
