/**
 * Skannr Guard — entry point.
 * Reviews staged changes against team-defined rules using symbol-level analysis.
 */

import * as path from 'path';
import { runGuardReview } from './review-runner';
import { previewFixes, applyFixes, formatFixResults } from './fix-applier';
import { installHook, uninstallHook } from './hook-installer';
import { loadRules, loadGuardConfig } from './rules-loader';
import { isReviewModeRequested } from './review-config';
import type { ReviewOverrides } from './review-config';
import type { GuardResult, Violation } from './types';

export interface GuardCliOptions {
  root: string;
  fix?: boolean;
  dryRun?: boolean;
  prMode?: boolean;
  /** Base ref for --pr-mode (e.g. origin/develop). Implies prMode. */
  base?: string;
  diffOnly?: boolean;
  /** Skip the deterministic scanners (gitleaks, semgrep, osv-scanner). */
  noScanners?: boolean;
  /** Run only the scanners: no model call, no API key. */
  scannersOnly?: boolean;
  json?: boolean;

  /** Opt-in review profile flags. */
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
  /** Injected environment for deterministic tests. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Run the guard review and return the result + exit code.
 * Exit codes: 0 = pass, 1 = fail (violations), 2 = tool error.
 */
export async function runGuard(options: GuardCliOptions): Promise<{ result: GuardResult; exitCode: number }> {
  const { root, fix = false, dryRun = false, prMode = false, base, diffOnly = false, noScanners = false, scannersOnly = false } = options;
  const absoluteRoot = path.resolve(root);

  const reviewOverrides: ReviewOverrides = {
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
  const reviewMode = isReviewModeRequested(absoluteRoot, reviewOverrides, options.env ?? process.env);
  if (reviewMode && (fix || dryRun)) {
    throw new Error(
      '--fix/--dry-run are not supported with the review profile or privacy mode: new modes are read-only and never modify files.',
    );
  }

  // Get PR diff if in --pr-mode
  let diffContent: string | undefined;
  let baseRef: string | undefined;
  if (base !== undefined) {
    if (base === '' || base.startsWith('-')) {
      throw new Error(`Invalid --base ref: "${base}"`);
    }
    const { execFileSync } = await import('child_process');
    diffContent = execFileSync('git', ['diff', `${base}...HEAD`], {
      cwd: absoluteRoot,
      encoding: 'utf-8',
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
    });
    baseRef = base;
  } else if (prMode) {
    const { execFileSync } = await import('child_process');
    const readDiff = (ref: string): string => execFileSync('git', ['diff', `${ref}...HEAD`], {
      cwd: absoluteRoot,
      encoding: 'utf-8',
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
    });
    try {
      diffContent = readDiff('origin/main');
      baseRef = 'origin/main';
    } catch {
      diffContent = readDiff('main');
      baseRef = 'main';
    }
  }

  const result = await runGuardReview({
    root: absoluteRoot,
    diffContent,
    baseRef,
    diffOnly,
    noScanners,
    scannersOnly,
    ...reviewOverrides,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.env ? { env: options.env } : {}),
  });

  // Handle --fix
  if (fix && result.response.violations.length > 0) {
    if (dryRun) {
      const previews = previewFixes(result.response.violations, absoluteRoot);
      const output = formatFixResults(previews, true);
      process.stdout.write(output + '\n');
    } else {
      const applied = applyFixes(result.response.violations, absoluteRoot);
      const output = formatFixResults(applied, false);
      process.stdout.write(output + '\n');
    }
  }

  const exitCode = result.response.status === 'fail' ? 1 : 0;
  return { result, exitCode };
}

/**
 * Format the guard result for terminal output.
 */
export function formatGuardText(result: GuardResult): string {
  const lines: string[] = [];
  const { response } = result;

  lines.push('');
  lines.push('  Skannr Guard');
  lines.push('  ' + '─'.repeat(50));
  lines.push('');
  lines.push(`  Status: ${response.status.toUpperCase()}`);
  lines.push(`  ${response.summary}`);
  if (result.reviewMode === 'scanners-only') {
    lines.push(`  Scanners only: no AI review ran (${result.durationMs}ms)`);
  } else {
    lines.push(`  Reviewed ${result.symbolsReviewed} symbol(s) against ${result.rulesUsed.length} rule(s) in ${result.durationMs}ms`);
  }
  if (result.scanners) {
    const { ran, skipped } = result.scanners;
    lines.push(`  Scanners run: ${ran.length > 0 ? ran.join(', ') : 'none'}`);
    for (const s of skipped) lines.push(`  Scanner skipped: ${s.name} (${s.reason})`);
  }
  if (result.review) {
    const meta = result.review;
    lines.push(`  Profile: ${meta.profile} | Privacy: ${meta.privacy} | Provider: ${meta.provider} (${meta.transport})`);
    lines.push(`  ${meta.privacyDisclosure}`);
    lines.push(
      `  Budgets: ${meta.usage.requests}/${meta.budgets.maxRequests} request(s), ` +
      `~${meta.usage.estimatedInputTokens}/${meta.budgets.maxTotalInputTokens} estimated input token(s), ` +
      `${meta.budgets.maxParallel} parallel, ${meta.budgets.timeoutMs}ms timeout`,
    );
    const providerUsage = meta.usage.providerUsageAvailable
      ? `, provider reported ${meta.usage.providerInputTokens ?? '?'} in / ${meta.usage.providerOutputTokens ?? '?'} out`
      : '';
    lines.push(`  Usage: ${meta.usage.source} (${meta.usage.note}${providerUsage})`);
    if (meta.excluded && meta.excluded.length > 0) {
      lines.push(`  Excluded from model input: ${meta.excluded.length} file(s)`);
      for (const item of meta.excluded.slice(0, 20)) {
        lines.push(`    ${item.file} (${item.reason})`);
      }
    }
  }
  if (result.coverage) {
    const { counts, excluded, incomplete, complete } = result.coverage;
    lines.push(
      `  Coverage: ${counts.reviewedHunks}/${counts.totalHunks} hunk(s) reviewed, ` +
      `${counts.excludedHunks} excluded, ${counts.incompleteHunks} incomplete (${complete ? 'complete' : 'incomplete'})`,
    );
    for (const e of excluded) {
      lines.push(`  Excluded: ${e.file} (${e.reason})`);
    }
    for (const i of incomplete) {
      const where = i.file ?? i.unitId ?? 'unknown';
      lines.push(`  Incomplete: ${where}${i.symbol ? ` :: ${i.symbol}` : ''} (${i.reason})`);
    }
  }
  lines.push('');

  if (response.violations.length > 0) {
    lines.push('  Violations:');
    lines.push('');

    for (const v of response.violations) {
      const fixTag = v.fixable ? ' [FIXABLE]' : '';
      const confTag = `(${Math.round(v.confidence * 100)}% confidence)`;
      lines.push(`    ${v.severity.toUpperCase()} ${v.file}:${v.line_start} ${confTag}${fixTag}`);
      lines.push(`      Rule: ${v.rule_id}`);
      if (v.symbol) lines.push(`      Symbol: ${v.symbol}`);
      lines.push(`      ${v.message}`);
      if (v.suggested_fix) {
        lines.push(`      Fix: ${v.suggested_fix}`);
      }
      lines.push('');
    }

    const fixableCount = response.violations.filter((v) => v.fixable).length;
    if (fixableCount > 0) {
      lines.push(`  ${fixableCount} violation(s) are auto-fixable. Run: skannr guard --fix`);
      lines.push('');
    }
  }

  return lines.join('\n');
}

/**
 * Format the guard result as JSON.
 */
export function formatGuardJson(result: GuardResult): string {
  return JSON.stringify({
    status: result.response.status,
    summary: result.response.summary,
    violations: result.response.violations,
    symbolsReviewed: result.symbolsReviewed,
    reviewMode: result.reviewMode,
    rulesUsed: result.rulesUsed.length,
    durationMs: result.durationMs,
    ...(result.scanners ? { scanners: result.scanners } : {}),
    ...(result.review ? { review: result.review } : {}),
    ...(result.coverage ? { coverage: result.coverage } : {}),
  }, null, 2);
}

// Re-export for CLI/MCP wiring
export { installHook, uninstallHook } from './hook-installer';
export { loadRules, loadGuardConfig } from './rules-loader';
export {
  resolveReviewConfig,
  readReviewConfigFile,
  resolveReviewPrivacy,
  isReviewModeRequested,
  DEFAULT_REVIEW_BUDGETS,
} from './review-config';
export type { GuardResult, Violation, ReviewMetadata } from './types';
