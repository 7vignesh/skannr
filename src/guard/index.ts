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
import { exitCodeForVerdict, type ReviewReportV1 } from './review/report';
import type { ProcessRunner, ProviderAdapter } from './providers';
import type { GuardResult, Violation } from './types';

export interface GuardCliOptions {
  root: string;
  /** Review mode: legacy rules (default), advisory correctness, or opt-in deep. */
  mode?: string;
  /** Explicitly review the staged index snapshot. */
  staged?: boolean;
  /** Emit the versioned correctness/deep report JSON (requires --mode correctness or --mode deep). */
  report?: boolean;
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
  maxOutputTokensPerCall?: number;
  maxTotalOutputTokens?: number;
  maxRequests?: number;
  timeoutMs?: number;
  maxParallel?: number;
  exclude?: string[];
  intentFile?: string;
  intentText?: string;
  secondModel?: string;
  signal?: AbortSignal;
  /** Injected environment for deterministic tests. */
  env?: NodeJS.ProcessEnv;
  /** Injected provider adapter/process runner for deterministic tests. */
  adapter?: ProviderAdapter;
  runner?: ProcessRunner;
}

/**
 * Run the guard review and return the result + exit code.
 * Exit codes: 0 = pass, 1 = fail (violations), 2 = tool error.
 */
export async function runGuard(options: GuardCliOptions): Promise<{ result: GuardResult; exitCode: number }> {
  const {
    root,
    fix = false,
    dryRun = false,
    prMode = false,
    base,
    diffOnly = false,
    noScanners = false,
    scannersOnly = false,
    mode,
    staged = false,
    report = false,
  } = options;
  const absoluteRoot = path.resolve(root);
  if (mode !== undefined && mode !== 'rules' && mode !== 'correctness' && mode !== 'deep') {
    throw new Error(`Unsupported --mode "${mode}". Supported: rules, correctness, deep.`);
  }
  const correctnessMode = mode === 'correctness';
  const deepMode = mode === 'deep';
  if (report && !correctnessMode && !deepMode) {
    throw new Error('--report requires --mode correctness or --mode deep.');
  }
  if (staged && (base !== undefined || prMode)) {
    throw new Error('Incompatible flags: --staged conflicts with --base/--pr-mode.');
  }

  const reviewOverrides: ReviewOverrides = {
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
    exclude: options.exclude,
    intentFile: options.intentFile,
    intentText: options.intentText,
    secondModel: options.secondModel,
  };
  const reviewMode = correctnessMode || deepMode || isReviewModeRequested(absoluteRoot, reviewOverrides, options.env ?? process.env);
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
    ...(mode ? { mode: mode as 'rules' | 'correctness' | 'deep' } : {}),
    ...(staged ? { staged: true } : {}),
    ...(options.adapter ? { adapter: options.adapter } : {}),
    ...(options.runner ? { runner: options.runner } : {}),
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

  const exitCode = result.report
    ? exitCodeForVerdict(result.report.verdict)
    : result.response.status === 'fail' ? 1 : 0;
  return { result, exitCode };
}

/** Format the versioned correctness report for terminal output. */
export function formatReviewReportText(report: ReviewReportV1): string {
  const lines: string[] = [];
  lines.push('');
  lines.push('  Skannr Guard — Correctness Review');
  lines.push('  ' + '─'.repeat(50));
  lines.push('');
  lines.push(`  Verdict: ${report.verdict.toUpperCase()}`);
  lines.push(`  ${report.verdictReason}`);
  lines.push(`  Kind: ${report.kind} | Snapshot: ${report.manifestDigest}`);
  lines.push(`  Base tree: ${report.base.treeSha}${report.base.sha ? ` (${report.base.sha})` : ''}`);
  lines.push(`  Head tree: ${report.head.treeSha}${report.head.sha ? ` (${report.head.sha})` : ''}`);
  lines.push(`  Completeness: ${report.completeness} — ${report.completenessReason}`);
  lines.push(`  Model: ${report.model.status}${report.model.error ? ` (${report.model.error})` : ''}`);
  lines.push(`  Duration: ${report.durationMs}ms | Requests: ${report.requests} | Token source: ${report.usage.source}`);
  lines.push(`  Verification: evidence=${report.verification.evidence}; semantic=${report.verification.semantic}`);
  if (report.deep) {
    const d = report.deep;
    lines.push(
      `  Deep: change=${d.changeKind} passes=${d.coverage.passesCompleted}/${d.coverage.passesActive} active ` +
      `(${d.coverage.passesSkipped} skipped), batches=${d.coverage.batchesCompleted}/${d.coverage.batchesPlanned}, ` +
      `units=${d.coverage.unitsReviewed}/${d.coverage.unitsPlanned}, termination=${d.termination.reason}`,
    );
    lines.push(`  Deep detail: ${d.termination.detail}`);
    for (const pass of d.passes) {
      lines.push(
        `    pass ${pass.kind}: ${pass.status} (requests=${pass.requests}, batches=${pass.batchesCompleted}/${pass.batchesPlanned}, ` +
        `units=${pass.unitsReviewed}/${pass.unitsPlanned}, candidates=${pass.candidates}, rejected=${pass.rejected})` +
        `${pass.reason ? ` — ${pass.reason}` : ''}`,
      );
    }
    if (d.secondModel) {
      lines.push(
        `  Second model: ${d.secondModel.model} for ${d.secondModel.purpose} (used=${d.secondModel.used}, fallback=${d.secondModel.fallback})`,
      );
    }
  }
  if (report.contextBroker) {
    const b = report.contextBroker;
    lines.push(
      `  Context broker: ${b.usage.requests} request(s), ${b.usage.bytes} byte(s), ` +
      `${b.unresolved.length} unresolved, ${b.repeatedRequests.length} repeated, termination=${b.termination.reason}`,
    );
  }
  if (report.verification.verifier) {
    const v = report.verification.verifier;
    lines.push(
      `  Verifier: attempted=${v.attempted} completed=${v.completed} requests=${v.requests}` +
      `${v.unavailableReason ? ` unavailable=${v.unavailableReason}` : ''} rejected=${v.rejectedResults.length}`,
    );
  }
  lines.push(`  ${report.verification.note}`);
  if (report.review) {
    lines.push(`  Profile: ${report.review.profile} | Privacy: ${report.review.privacy} | Provider: ${report.review.provider} (${report.review.transport})`);
  }
  lines.push(`  Scanners: ${report.scannerResults.report.ran.length > 0 ? report.scannerResults.report.ran.join(', ') : 'none'}; ${report.scannerResults.findings.length} finding(s)`);
  lines.push(`  Hunk dispositions: ${report.hunkDispositions.filter((h) => h.status === 'reviewed').length} reviewed, ` +
    `${report.hunkDispositions.filter((h) => h.status === 'excluded').length} excluded, ` +
    `${report.hunkDispositions.filter((h) => h.status === 'incomplete').length} incomplete`);
  lines.push('');

  if (report.findings.length > 0) {
    lines.push('  Correctness findings:');
    for (const f of report.findings) {
      const status = f.verificationStatus ?? f.semanticConfirmation;
      const attribution = f.attribution ? ` | attribution=${f.attribution}` : '';
      const tier = f.evidenceTier ? ` | tier=${f.evidenceTier}` : '';
      lines.push(`    ${f.severity.toUpperCase()} ${f.snapshot.path}:${f.snapshot.lineStart}-${f.snapshot.lineEnd} [${f.category}] ${f.id} — semantic=${status}${attribution}${tier}`);
      lines.push(`      ${f.title}`);
      lines.push(`      Trigger: ${f.trigger}`);
      lines.push(`      Expected: ${f.expected}`);
      lines.push(`      Actual: ${f.actual}`);
      lines.push(`      Impact: ${f.impact}`);
      if (f.verification?.rationale) {
        lines.push(`      Verification: ${f.verification.rationale}`);
      }
      lines.push('');
    }
  }
  if (report.clusters && report.clusters.length > 0) {
    lines.push('  Causal clusters:');
    for (const cluster of report.clusters) {
      lines.push(`    ${cluster.id}: findings [${cluster.findingIds.join(', ')}] (${cluster.trigger})`);
    }
    lines.push('');
  }
  if (report.rejectedCandidates.length > 0) {
    lines.push('  Rejected candidates:');
    for (const r of report.rejectedCandidates) {
      lines.push(`    #${r.index} ${r.stage}/${r.code}: ${r.reason}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * Format the guard result for terminal output.
 */
export function formatGuardText(result: GuardResult): string {
  if (result.report) return formatReviewReportText(result.report);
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
      `output cap ${meta.budgets.maxOutputTokensPerCall}/call ${meta.budgets.maxTotalOutputTokens} total, ` +
      `${meta.budgets.maxParallel} parallel, ${meta.budgets.timeoutMs}ms timeout`,
    );
    const providerUsage = meta.usage.providerUsageAvailable
      ? `, provider reported ${meta.usage.providerInputTokens ?? '?'} in / ${meta.usage.providerOutputTokens ?? '?'} out`
      : meta.usage.estimatedOutputTokens !== undefined
        ? `, estimated ${meta.usage.estimatedOutputTokens} output token(s)`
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
  if (result.report) return JSON.stringify(result.report, null, 2);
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
  DEEP_REVIEW_BUDGETS,
} from './review-config';
export type { GuardResult, Violation, ReviewMetadata, ReviewReportV1 } from './types';
