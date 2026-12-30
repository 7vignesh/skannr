/**
 * Markdown renderer for the R0 baseline review benchmark report.
 *
 * The rendered report mirrors the JSON report exactly: denominators, per-case
 * outcomes, paired per-case comparisons, usage status categories and
 * limitations are all shown without converting unavailable values to zero.
 */

import type {
  BaselineReport,
  CaseOutcome,
  PairedComparison,
  ProportionMetric,
  ReviewerReport,
  UsageFieldTotals,
  WilsonInterval,
} from './scoring';

function escapeCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function formatPercent(value: number | null, digits = 1): string {
  if (value === null) return 'n/a';
  return `${(value * 100).toFixed(digits)}%`;
}

function formatSignedPercent(value: number, digits = 1): string {
  const sign = value > 0 ? '+' : '';
  return `${sign}${(value * 100).toFixed(digits)}%`;
}

function formatMetric(metric: ProportionMetric): string {
  if (metric.value === null) return 'n/a';
  return `${formatPercent(metric.value)} (${metric.numerator}/${metric.denominator})`;
}

function formatWilson(interval: WilsonInterval | null): string {
  if (interval === null) return 'n/a';
  return `[${formatPercent(interval.low)}, ${formatPercent(interval.high)}]`;
}

function formatNumber(value: number | null): string {
  if (value === null) return 'n/a';
  return String(value);
}

function formatMs(value: number | null): string {
  if (value === null) return 'n/a';
  return `${value} ms`;
}

function formatList(values: string[]): string {
  return values.length > 0 ? values.map(escapeCell).join('; ') : '-';
}

function table(headers: string[], rows: string[][]): string[] {
  const lines: string[] = [];
  lines.push(`| ${headers.join(' | ')} |`);
  lines.push(`| ${headers.map(() => '---').join(' | ')} |`);
  for (const row of rows) {
    lines.push(`| ${row.join(' | ')} |`);
  }
  return lines;
}

function usageRow(totals: UsageFieldTotals): string[] {
  return [
    totals.field,
    totals.unit,
    String(totals.reportedCount),
    formatNumber(totals.reportedTotal),
    String(totals.estimatedCount),
    formatNumber(totals.estimatedTotal),
    String(totals.unavailableCount),
    formatList(totals.unavailableReasons),
  ];
}

function findingRows(outcomes: CaseOutcome[]): string[][] {
  const rows: string[][] = [];
  for (const outcome of outcomes) {
    for (const finding of outcome.findings) {
      rows.push([
        escapeCell(outcome.caseId),
        escapeCell(finding.findingId),
        escapeCell(`${finding.file}:${finding.lineStart ?? '?'}`),
        finding.resolution,
        finding.defectId === null ? '-' : escapeCell(finding.defectId),
        finding.adjudicated ? 'yes' : 'no',
        finding.attributed === null ? '-' : finding.attributed ? 'yes' : 'no',
      ]);
    }
  }
  return rows;
}

function renderReviewer(report: ReviewerReport): string[] {
  const lines: string[] = [];
  const reviewer = report.reviewer;
  lines.push(`## Reviewer: \`${reviewer.id}\``);
  lines.push('');
  lines.push(`**${reviewer.name}** (kind: \`${reviewer.kind}\`)`);
  lines.push('');
  lines.push(...table(
    ['Field', 'Value'],
    [
      ['evaluationModes', formatList(report.evaluationModes)],
      ['toolVersion', escapeCell(reviewer.toolVersion)],
      ['model', reviewer.model === null ? 'none' : escapeCell(reviewer.model)],
      ['modelVersion', reviewer.modelVersion === null ? 'none' : escapeCell(reviewer.modelVersion)],
      ['effort', escapeCell(reviewer.effort)],
      [
        'allowances',
        escapeCell(
          `maxRequests=${reviewer.allowances.maxRequests ?? 'unbounded'}, ` +
          `maxTokens=${reviewer.allowances.maxTokens ?? 'unbounded'}, ` +
          `timeoutMs=${reviewer.allowances.timeoutMs ?? 'none'}` +
          (reviewer.allowances.notes.length > 0 ? `; ${reviewer.allowances.notes.join(' ')}` : ''),
        ),
      ],
      ['promptAccess', formatList(reviewer.promptAccess)],
      ['toolAccess', formatList(reviewer.toolAccess)],
    ],
  ));
  lines.push('');
  lines.push('### Denominators');
  lines.push('');
  lines.push(...table(
    ['Cases', 'Completed', 'Defect cases', 'Completed defect cases', 'Defects', 'Severe defects', 'Clean cases', 'Completed clean cases'],
    [[
      String(report.denominator.cases),
      String(report.denominator.completedCases),
      String(report.denominator.defectCases),
      String(report.denominator.defectCasesCompleted),
      String(report.denominator.defects),
      String(report.denominator.severeDefects),
      String(report.denominator.cleanCases),
      String(report.denominator.cleanCasesCompleted),
    ]],
  ));
  lines.push('');
  lines.push('### Metrics');
  lines.push('');
  const precision = report.metrics.findingPrecision;
  const cleanNoise = report.metrics.cleanNoise;
  const completeness = report.metrics.completeness;
  const attribution = report.metrics.attribution;
  lines.push(...table(
    ['Metric', 'Value', 'Wilson 95%'],
    [
      ['Coverage (completed cases)', formatMetric({
        numerator: report.coverage.completedCases,
        denominator: report.coverage.totalCases,
        value: report.coverage.value,
        wilson95: report.coverage.wilson95,
      }), formatWilson(report.coverage.wilson95)],
      ['Defect recall', formatMetric(report.metrics.defectRecall), formatWilson(report.metrics.defectRecall.wilson95)],
      ['Severe defect recall (high+critical)', formatMetric(report.metrics.severeDefectRecall), formatWilson(report.metrics.severeDefectRecall.wilson95)],
      [
        'Finding precision',
        formatPercent(precision.value) +
          ` (TP ${precision.truePositives}, confirmed FP ${precision.confirmedFalsePositives}, ` +
          `pending ${precision.pendingClaims}; evaluated ${precision.evaluatedFindings}; ` +
          `duplicates ${precision.duplicates}, out-of-scope ${precision.outOfScope}, new true defects ${precision.newTrueDefects})`,
        formatWilson(precision.wilson95),
      ],
      [
        'Attribution of matched findings',
        `${formatPercent(attribution.value)} (${attribution.attributedMatchedFindings}/${attribution.mappedMatchedFindings})`,
        formatWilson(attribution.wilson95),
      ],
      [
        'Clean noise (actionable findings per completed clean PR)',
        `${cleanNoise.actionableFindings} actionable across ${cleanNoise.cleanCasesCompleted}/${cleanNoise.cleanCasesExpected} clean cases ` +
          `(confirmed FP ${cleanNoise.confirmedFalsePositives}, pending ${cleanNoise.pendingClaims}); ` +
          `per clean PR ${formatNumber(cleanNoise.perCleanPr)}, per expected clean PR ${formatNumber(cleanNoise.perExpectedCleanPr)}`,
        'n/a',
      ],
      [
        'Completeness (resolved findings)',
        `${completeness.findingsResolved}/${completeness.findingsTotal} resolved; ` +
          `${completeness.findingsPending} pending; cases scored complete ${completeness.casesScoredComplete}/${report.denominator.cases} ` +
          `(${formatPercent(completeness.caseCompletenessRatio)})`,
        'n/a',
      ],
      [
        'Latency',
        `p50 ${formatMs(report.metrics.latencyMs.p50)}, p95 ${formatMs(report.metrics.latencyMs.p95)} across ${report.metrics.latencyMs.sampleCount} completed records`,
        'n/a',
      ],
    ],
  ));
  lines.push('');
  lines.push('### Usage');
  lines.push('');
  lines.push('Reported, estimated and unavailable values are kept separate; unavailable is never treated as zero.');
  lines.push('');
  const usage = report.metrics.usage;
  lines.push(...table(
    ['Field', 'Unit', 'Reported count', 'Reported total', 'Estimated count', 'Estimated total', 'Unavailable count', 'Unavailable reasons'],
    [
      usageRow(usage.inputTokens),
      usageRow(usage.outputTokens),
      usageRow(usage.totalTokens),
      usageRow(usage.requests),
      usageRow(usage.costUsd),
    ],
  ));
  lines.push('');
  lines.push('### Per-case outcomes');
  lines.push('');
  lines.push(...table(
    [
      'Case', 'Split', 'Verdict', 'Record', 'Scoring', 'Defects matched', 'Severe matched',
      'Findings', 'TP', 'Confirmed FP', 'Pending', 'Duplicate', 'Out of scope', 'New true defects',
      'Clean actionable', 'Duration',
    ],
    report.cases.map((outcome) => [
      escapeCell(outcome.caseId),
      outcome.split,
      outcome.verdict,
      outcome.recordStatus,
      outcome.scoringStatus,
      `${outcome.matchedDefects}/${outcome.defectCount}`,
      `${outcome.severeMatchedDefects}/${outcome.severeDefectCount}`,
      String(outcome.findingCount),
      String(outcome.truePositiveFindings),
      String(outcome.confirmedFalsePositives),
      String(outcome.pendingClaims),
      String(outcome.duplicates),
      String(outcome.outOfScope),
      String(outcome.newTrueDefects),
      String(outcome.cleanActionableFindings),
      formatMs(outcome.durationMs),
    ]),
  ));
  lines.push('');

  const failures = report.failures;
  if (failures.length === 0) {
    lines.push('No failed, incomplete or missing records.');
  } else {
    lines.push('### Failed, incomplete or missing records');
    lines.push('');
    lines.push(...table(
      ['Case', 'Status', 'Stage', 'Reason'],
      failures.map((failure) => [
        escapeCell(failure.caseId),
        failure.status,
        failure.stage === null ? '-' : escapeCell(failure.stage),
        escapeCell(failure.reason),
      ]),
    ));
  }
  lines.push('');

  const rows = findingRows(report.cases);
  if (rows.length > 0) {
    lines.push('### Finding resolutions');
    lines.push('');
    lines.push(...table(
      ['Case', 'Finding', 'File:line', 'Resolution', 'Defect', 'Adjudicated', 'Attributed'],
      rows,
    ));
    lines.push('');
  }
  return lines;
}

function renderPairedComparison(comparison: PairedComparison): string[] {
  const lines: string[] = [];
  const a = comparison.pair[0] ?? 'none';
  const b = comparison.pair[1] ?? 'none';
  lines.push(`### \`${a}\` vs \`${b}\``);
  lines.push('');
  lines.push(`- status: \`${comparison.status}\``);
  lines.push(`- method: \`${comparison.method}\``);
  lines.push(`- metric: \`${comparison.metric}\``);
  lines.push(`- paired defect cases: ${comparison.pairedCaseIds.length}`);
  if (comparison.status === 'computed') {
    lines.push(`- estimate: ${formatSignedPercent(comparison.estimate ?? 0, 2)}`);
    lines.push(
      `- 95% bootstrap CI (${comparison.iterations} iterations, seed ${comparison.seed}): ` +
      `[${formatSignedPercent(comparison.ci95?.low ?? 0, 2)}, ${formatSignedPercent(comparison.ci95?.high ?? 0, 2)}]`,
    );
  }
  lines.push('');
  if (comparison.perCase.length > 0) {
    lines.push(...table(
      ['Case', 'Reviewer A recall', 'Reviewer B recall', 'B - A'],
      comparison.perCase.map((entry) => [
        escapeCell(entry.caseId),
        formatPercent(entry.reviewerA),
        formatPercent(entry.reviewerB),
        formatSignedPercent(entry.difference),
      ]),
    ));
    lines.push('');
  }
  return lines;
}

/** Render the full baseline report as deterministic Markdown. */
export function renderReportMarkdown(report: BaselineReport): string {
  const lines: string[] = [];
  lines.push('# Guard review-quality baseline report (R0)');
  lines.push('');
  lines.push(`Generated at \`${report.generatedAt}\` from baseline commit \`${report.baseline.commit}\` ` +
    `(skannr ${report.baseline.packageVersion}, ${report.baseline.license}) using raw records checked into this directory.`);
  lines.push('');
  lines.push('## Authorization');
  lines.push('');
  lines.push(`- live model runs authorized: \`${report.authorization.liveModelRunsAuthorized}\``);
  lines.push(`- live model runs performed: \`${report.authorization.liveModelRunsPerformed}\``);
  lines.push(`- paid inference performed: \`${report.authorization.paidInferencePerformed}\``);
  for (const note of report.authorization.notes) lines.push(`- ${note}`);
  lines.push('');

  lines.push('## Evaluation protocol');
  lines.push('');
  lines.push(`- protocolId: \`${report.protocol.protocolId}\``);
  lines.push(`- protocol sha256: \`${report.protocol.sha256}\``);
  lines.push(`- frozenAt: \`${report.protocol.frozenAt}\``);
  lines.push(`- protocol live model runs authorized: \`${report.protocol.liveModelRunsAuthorized}\``);
  lines.push('');

  lines.push('## Scope');
  lines.push('');
  lines.push(
    `- included reviewer kinds: ${
      report.scope.includedReviewerKinds.length > 0
        ? report.scope.includedReviewerKinds.map((kind) => `\`${kind}\``).join(', ')
        : 'none'
    }`,
  );
  lines.push(
    `- included evaluation modes: ${
      report.scope.includedEvaluationModes.length > 0
        ? report.scope.includedEvaluationModes.map((mode) => `\`${mode}\``).join(', ')
        : 'none'
    }`,
  );
  lines.push(`- semantic Guard LLM review included: \`${report.scope.semanticGuardReviewIncluded}\``);
  lines.push(`- ${report.scope.note}`);
  lines.push('');

  lines.push('## Corpus');
  lines.push('');
  lines.push(
    `${report.corpus.caseCount} cases (${report.corpus.defectCaseCount} defect cases, ` +
    `${report.corpus.cleanCaseCount} clean cases) covering ${report.corpus.defectCount} defects, ` +
    `${report.corpus.severeDefectCount} severe (${report.corpus.severeDefinition}).`,
  );
  lines.push('');
  lines.push(...table(
    ['Split', 'Cases', 'Defect cases', 'Clean cases', 'Defects', 'Severe defects'],
    Object.entries(report.corpus.splits).map(([split, summary]) => [
      split,
      String(summary.cases),
      String(summary.defectCases),
      String(summary.cleanCases),
      String(summary.defects),
      String(summary.severeDefects),
    ]),
  ));
  lines.push('');

  for (const reviewer of report.reviewers) {
    lines.push(...renderReviewer(reviewer));
  }

  lines.push('## Paired comparisons');
  lines.push('');
  if (report.pairedComparisons.length === 0) {
    lines.push('No paired comparisons were computed.');
    lines.push('');
  } else {
    for (const comparison of report.pairedComparisons) {
      lines.push(...renderPairedComparison(comparison));
    }
  }

  lines.push('## Limitations');
  lines.push('');
  for (const limitation of report.limitations) lines.push(`- ${limitation}`);
  lines.push('');
  return lines.join('\n');
}
