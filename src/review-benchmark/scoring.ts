/**
 * Normalized matching, adjudication and metric scoring for the R0 review
 * benchmark.
 *
 * Findings are matched to oracle defects by file plus causal-flaw and
 * consequence terms. Unique one-to-one matches are automatic; ambiguous or new
 * claims stay pending unless an explicit adjudication resolves them. Metrics
 * use the full corpus denominator conservatively, so failed or missing records
 * count as missed defects, and unreported usage is never mixed into reported
 * totals.
 */

import { isDeepStrictEqual } from 'util';
import { DEFAULT_REVIEW_ROOT, type LoadedCase } from './corpus';
import type { Adjudication, NormalizedFinding, RawReviewRecord, ReviewerDescriptor, UsageRecord, UsageValue } from './records';
import { expectedSnapshotDescriptor } from './runner';
import { validateEvaluationRecord } from './evaluation';
import { loadEvaluationProtocol, type LoadedEvaluationProtocol } from './protocol';
import type { Baseline, EvaluationMode, OracleDefect, Severity, Split } from './schema';

const Z_95 = 1.96;
export const SEVERE_DEFECT_SEVERITIES: ReadonlySet<Severity> = new Set<Severity>(['high', 'critical']);

export function isSevereSeverity(severity: Severity): boolean {
  return SEVERE_DEFECT_SEVERITIES.has(severity);
}

export interface WilsonInterval {
  method: 'wilson';
  confidence: '95%';
  z: number;
  low: number;
  high: number;
}

/** Wilson score interval for a binomial proportion; null when total is 0. */
export function wilson95(successes: number, total: number): WilsonInterval | null {
  if (!Number.isInteger(total) || total < 0) throw new Error(`invalid Wilson total: ${total}`);
  if (!Number.isInteger(successes) || successes < 0 || successes > total) {
    throw new Error(`invalid Wilson successes ${successes} for total ${total}`);
  }
  if (total === 0) return null;
  const p = successes / total;
  const z2 = Z_95 * Z_95;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const half = (Z_95 * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;
  const snap = (value: number): number => {
    if (value < 1e-12) return 0;
    if (value > 1 - 1e-12) return 1;
    return value;
  };
  return {
    method: 'wilson',
    confidence: '95%',
    z: Z_95,
    low: snap(Math.max(0, Math.min(1, center - half))),
    high: snap(Math.max(0, Math.min(1, center + half))),
  };
}

/** Nearest-rank percentile; returns null for an empty sample. */
export function percentileNearestRank(values: number[], percentile: number): number | null {
  if (values.length === 0) return null;
  if (!(percentile > 0 && percentile <= 100)) throw new Error(`invalid percentile: ${percentile}`);
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((percentile / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index];
}

export interface ProportionMetric {
  numerator: number;
  denominator: number;
  value: number | null;
  wilson95: WilsonInterval | null;
}

function proportion(numerator: number, denominator: number): ProportionMetric {
  return {
    numerator,
    denominator,
    value: denominator > 0 ? numerator / denominator : null,
    wilson95: wilson95(numerator, denominator),
  };
}

export interface UsageFieldTotals {
  field: 'inputTokens' | 'outputTokens' | 'totalTokens' | 'requests' | 'costUsd';
  unit: string;
  reportedCount: number;
  reportedTotal: number | null;
  estimatedCount: number;
  estimatedTotal: number | null;
  unavailableCount: number;
  unavailableReasons: string[];
}

export interface UsageAggregate {
  inputTokens: UsageFieldTotals;
  outputTokens: UsageFieldTotals;
  totalTokens: UsageFieldTotals;
  requests: UsageFieldTotals;
  costUsd: UsageFieldTotals;
}

const USAGE_FIELDS: Array<{ field: keyof UsageRecord; unit: string }> = [
  { field: 'inputTokens', unit: 'tokens' },
  { field: 'outputTokens', unit: 'tokens' },
  { field: 'totalTokens', unit: 'tokens' },
  { field: 'requests', unit: 'requests' },
  { field: 'costUsd', unit: 'USD' },
];

function aggregateUsageField(records: RawReviewRecord[], field: keyof UsageRecord, unit: string): UsageFieldTotals {
  let reportedCount = 0;
  let reportedTotal = 0;
  let estimatedCount = 0;
  let estimatedTotal = 0;
  let unavailableCount = 0;
  const reasons = new Set<string>();
  for (const record of records) {
    const usage: UsageValue = record.usage[field];
    if (usage.status === 'reported') {
      reportedCount += 1;
      reportedTotal += usage.value ?? 0;
    } else if (usage.status === 'estimated') {
      estimatedCount += 1;
      estimatedTotal += usage.value ?? 0;
    } else {
      unavailableCount += 1;
      if (usage.reason) reasons.add(usage.reason);
    }
  }
  return {
    field,
    unit,
    reportedCount,
    reportedTotal: reportedCount > 0 ? reportedTotal : null,
    estimatedCount,
    estimatedTotal: estimatedCount > 0 ? estimatedTotal : null,
    unavailableCount,
    unavailableReasons: [...reasons].sort(),
  };
}

export function aggregateUsage(records: RawReviewRecord[]): UsageAggregate {
  const totals = {} as UsageAggregate;
  for (const { field, unit } of USAGE_FIELDS) {
    totals[field] = aggregateUsageField(records, field, unit);
  }
  return totals;
}

export interface FindingResolutionSummary {
  findingId: string;
  file: string;
  lineStart: number | null;
  resolution:
    | 'matched'
    | 'adjudicated_true_defect'
    | 'new_true_defect'
    | 'false_positive'
    | 'duplicate'
    | 'out_of_scope'
    | 'new_claim'
    | 'ambiguous';
  defectId: string | null;
  adjudicated: boolean;
  attributed: boolean | null;
}

export interface CaseOutcome {
  caseId: string;
  split: Split;
  series: string;
  verdict: 'defect' | 'clean';
  recordStatus: 'completed' | 'failed' | 'incomplete' | 'missing';
  scoringStatus: 'complete' | 'incomplete';
  failure: { stage: string; reason: string } | null;
  defectCount: number;
  severeDefectCount: number;
  matchedDefects: number;
  severeMatchedDefects: number;
  findingCount: number;
  findingsResolved: number;
  truePositiveFindings: number;
  confirmedFalsePositives: number;
  pendingClaims: number;
  duplicates: number;
  outOfScope: number;
  newTrueDefects: number;
  cleanActionableFindings: number;
  mappedMatchedFindings: number;
  attributedMatchedFindings: number;
  durationMs: number | null;
  findings: FindingResolutionSummary[];
}

export interface ReviewerReport {
  reviewer: ReviewerDescriptor;
  evaluationModes: EvaluationMode[];
  coverage: {
    totalCases: number;
    completedCases: number;
    failedCases: number;
    incompleteCases: number;
    missingCases: number;
    value: number | null;
    wilson95: WilsonInterval | null;
    bySplit: Record<string, {
      totalCases: number;
      completedCases: number;
      failedCases: number;
      incompleteCases: number;
      missingCases: number;
    }>;
  };
  denominator: {
    cases: number;
    completedCases: number;
    defectCases: number;
    defectCasesCompleted: number;
    defects: number;
    severeDefects: number;
    cleanCases: number;
    cleanCasesCompleted: number;
  };
  metrics: {
    defectRecall: ProportionMetric;
    severeDefectRecall: ProportionMetric;
    findingPrecision: {
      truePositives: number;
      confirmedFalsePositives: number;
      pendingClaims: number;
      evaluatedFindings: number;
      duplicates: number;
      outOfScope: number;
      newTrueDefects: number;
      value: number | null;
      wilson95: WilsonInterval | null;
    };
    cleanNoise: {
      cleanCasesExpected: number;
      cleanCasesCompleted: number;
      actionableFindings: number;
      confirmedFalsePositives: number;
      pendingClaims: number;
      perCleanPr: number | null;
      perExpectedCleanPr: number | null;
    };
    attribution: {
      mappedMatchedFindings: number;
      attributedMatchedFindings: number;
      value: number | null;
      wilson95: WilsonInterval | null;
    };
    completeness: {
      findingsTotal: number;
      findingsResolved: number;
      findingsPending: number;
      findingResolutionRatio: number | null;
      casesScoredComplete: number;
      casesScoredIncomplete: number;
      caseCompletenessRatio: number | null;
    };
    latencyMs: {
      sampleCount: number;
      p50: number | null;
      p95: number | null;
    };
    usage: UsageAggregate;
  };
  cases: CaseOutcome[];
  failures: Array<{
    caseId: string;
    status: 'failed' | 'incomplete' | 'missing';
    stage: string | null;
    reason: string;
  }>;
}

export interface PairedComparison {
  pair: [string | null, string | null];
  status: 'computed' | 'not_computed_no_reviewers' | 'not_computed_single_reviewer' | 'not_computed_insufficient_pairs';
  method: 'paired_case_bootstrap';
  metric: 'mean_case_defect_recall_difference (B - A)';
  pairedCaseIds: string[];
  perCase: Array<{
    caseId: string;
    reviewerA: number;
    reviewerB: number;
    difference: number;
  }>;
  iterations: number;
  seed: number;
  estimate: number | null;
  ci95: { low: number; high: number } | null;
}

export interface CorpusSplitSummary {
  cases: number;
  defectCases: number;
  cleanCases: number;
  defects: number;
  severeDefects: number;
}

export interface BaselineReport {
  schemaVersion: 1;
  generatedAt: string;
  baseline: {
    commit: string;
    packageVersion: string;
    license: string;
  };
  corpus: {
    caseCount: number;
    defectCaseCount: number;
    cleanCaseCount: number;
    defectCount: number;
    severeDefectCount: number;
    severeDefinition: 'high+critical';
    splits: Record<string, CorpusSplitSummary>;
  };
  authorization: {
    liveModelRunsAuthorized: boolean;
    liveModelRunsPerformed: boolean;
    paidInferencePerformed: boolean;
    notes: string[];
  };
  protocol: {
    protocolId: string;
    sha256: string;
    frozenAt: string;
    liveModelRunsAuthorized: boolean;
  };
  scope: {
    includedReviewerKinds: string[];
    includedEvaluationModes: EvaluationMode[];
    semanticGuardReviewIncluded: boolean;
    note: string;
  };
  reviewers: ReviewerReport[];
  pairedComparisons: PairedComparison[];
  limitations: string[];
}

export interface ReviewerDataset {
  reviewer: ReviewerDescriptor;
  records: RawReviewRecord[];
  adjudications?: Adjudication[];
}

/** Positive reported or estimated cost indicates paid inference occurred. */
export function recordsIndicatePaidInference(records: RawReviewRecord[]): boolean {
  return records.some((record) => {
    const cost = record.usage.costUsd;
    return (cost.status === 'reported' || cost.status === 'estimated') && (cost.value ?? 0) > 0;
  });
}

export function datasetsIndicateLiveModelRuns(datasets: ReviewerDataset[]): boolean {
  return datasets.some(
    (dataset) =>
      dataset.reviewer.kind === 'external-model' ||
      dataset.records.some((record) => record.evaluation.liveInference),
  );
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '');
}

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

function normalizeEvidence(value: string): string {
  return value.replace(/\r\n/g, '\n').toLowerCase().replace(/\s+/g, ' ').trim();
}

function findingSearchText(finding: NormalizedFinding): string {
  return normalizeText([
    finding.ruleId ?? '',
    finding.symbol ?? '',
    finding.message,
    finding.evidence ?? '',
  ].join('\n'));
}

function lineRangeOverlapsDefect(defect: OracleDefect, finding: NormalizedFinding, file: string): boolean {
  if (finding.lineStart === null) return false;
  const findingStart = finding.lineStart;
  const findingEnd = finding.lineEnd ?? finding.lineStart;
  return defect.locations.some((loc) =>
    normalizePath(loc.file) === file &&
    findingStart <= loc.lineEnd &&
    loc.lineStart <= findingEnd,
  );
}

function hasCausalEvidence(defect: OracleDefect, finding: NormalizedFinding, file: string): boolean {
  const findingEvidence = finding.evidence ? normalizeEvidence(finding.evidence) : '';
  if (!findingEvidence) return false;
  return defect.evidence.some((item) => {
    if (normalizePath(item.file) !== file) return false;
    const quote = normalizeEvidence(item.quote);
    if (!quote) return false;
    if (findingEvidence.includes(quote)) return true;
    return quote.includes(findingEvidence) && findingEvidence.length >= Math.min(16, quote.length);
  });
}

export function defectMatchesFinding(defect: OracleDefect, finding: NormalizedFinding): boolean {
  const file = normalizePath(finding.file);
  const files = defect.match.files.map(normalizePath);
  if (!files.includes(file)) return false;
  if (!lineRangeOverlapsDefect(defect, finding, file)) return false;
  const text = findingSearchText(finding);
  const flawHit = defect.match.flawTerms.some((term) => text.includes(normalizeText(term)));
  if (!flawHit) return false;
  const consequenceHit = defect.match.consequenceTerms.some((term) => text.includes(normalizeText(term)));
  if (!consequenceHit) return false;
  return hasCausalEvidence(defect, finding, file);
}

function findingAttributedToDefect(finding: NormalizedFinding, defect: OracleDefect): boolean {
  if (finding.lineStart === null) return false;
  const file = normalizePath(finding.file);
  return defect.locations.some((loc) =>
    normalizePath(loc.file) === file &&
    finding.lineStart !== null &&
    finding.lineStart >= loc.lineStart &&
    finding.lineStart <= loc.lineEnd,
  );
}

/** Validate that a raw record's recorded snapshot matches the corpus fixture. */
export function validateReviewRecords(
  cases: LoadedCase[],
  baseline: Baseline,
  records: RawReviewRecord[],
  root: string = DEFAULT_REVIEW_ROOT,
  protocol?: LoadedEvaluationProtocol,
): string[] {
  const problems: string[] = [];
  const caseById = new Map(cases.map((loaded) => [loaded.manifest.id, loaded]));
  const expectedCache = new Map<string, ReturnType<typeof expectedSnapshotDescriptor>>();
  const seenKeys = new Set<string>();
  let resolvedProtocol = protocol;
  if (!resolvedProtocol) {
    try {
      resolvedProtocol = loadEvaluationProtocol(root);
    } catch (err) {
      problems.push(err instanceof Error ? err.message : String(err));
    }
  }

  for (const record of records) {
    const loaded = caseById.get(record.caseId);
    if (!loaded) {
      problems.push(`${record.reviewer.id}: record for unknown case ${record.caseId}`);
      continue;
    }
    const key = `${record.reviewer.id}|${record.caseId}`;
    if (seenKeys.has(key)) {
      problems.push(`${record.reviewer.id}: duplicate raw record for case ${record.caseId}`);
    }
    seenKeys.add(key);
    if (resolvedProtocol) {
      problems.push(...validateEvaluationRecord(record, {
        loaded,
        baseline,
        protocol: resolvedProtocol,
        root,
        checkSnapshot: false,
      }));
    }

    let expected = expectedCache.get(record.caseId);
    if (!expected) {
      expected = expectedSnapshotDescriptor(loaded, baseline, root);
      expectedCache.set(record.caseId, expected);
    }
    const snapshot = record.snapshot;
    const fields: Array<[string, unknown, unknown]> = [
      ['baselineCommit', snapshot.baselineCommit, expected.baselineCommit],
      ['baseCommit', snapshot.baseCommit, expected.baseCommit],
      ['candidateCommit', snapshot.candidateCommit, expected.candidateCommit],
      ['fixtureId', snapshot.fixtureId, expected.fixtureId],
      ['fixtureSha256', snapshot.fixtureSha256, expected.fixtureSha256],
      ['baseTreeSha256', snapshot.baseTreeSha256, expected.baseTreeSha256],
      ['candidateTreeSha256', snapshot.candidateTreeSha256, expected.candidateTreeSha256],
      ['candidatePatchSha256', snapshot.candidatePatchSha256, expected.candidatePatchSha256],
      ['changedPaths', snapshot.changedPaths, expected.changedPaths],
      ['requirements', snapshot.requirements, expected.requirements],
    ];
    for (const [field, actual, wanted] of fields) {
      if (!isDeepStrictEqual(actual, wanted)) {
        problems.push(`${record.reviewer.id}/${record.caseId}: snapshot ${field} does not match the pinned fixture`);
      }
    }
  }
  return problems;
}

/** Validate adjudications against the corpus and the reviewer's raw records. */
export function validateAdjudications(
  cases: LoadedCase[],
  records: RawReviewRecord[],
  adjudications: Adjudication[],
): string[] {
  const problems: string[] = [];
  const caseById = new Map(cases.map((loaded) => [loaded.manifest.id, loaded]));
  const recordsByCase = new Map<string, RawReviewRecord[]>();
  for (const record of records) {
    const existing = recordsByCase.get(record.caseId) ?? [];
    existing.push(record);
    recordsByCase.set(record.caseId, existing);
  }
  const claims = new Map<string, string>();
  const seenAdjudications = new Set<string>();

  for (const adjudication of adjudications) {
    const loaded = caseById.get(adjudication.caseId);
    if (!loaded) {
      problems.push(`adjudication references unknown case ${adjudication.caseId}`);
      continue;
    }
    const adjudicationKey = `${adjudication.caseId}\0${adjudication.findingId}`;
    if (seenAdjudications.has(adjudicationKey)) {
      problems.push(`duplicate adjudication for ${adjudication.caseId}/${adjudication.findingId}`);
    }
    seenAdjudications.add(adjudicationKey);
    const caseRecords = recordsByCase.get(adjudication.caseId) ?? [];
    if (caseRecords.length === 0) {
      problems.push(`adjudication for ${adjudication.caseId}/${adjudication.findingId} has no raw record`);
      continue;
    }
    const findingExists = caseRecords.some((record) =>
      record.findings.some((finding) => finding.id === adjudication.findingId),
    );
    if (!findingExists) {
      problems.push(`adjudication references unknown finding ${adjudication.caseId}/${adjudication.findingId}`);
      continue;
    }
    if (adjudication.defectId !== null) {
      const defectExists = loaded.oracle.defects.some((defect) => defect.id === adjudication.defectId);
      if (!defectExists) {
        problems.push(`adjudication for ${adjudication.caseId}/${adjudication.findingId} references unknown defect ${adjudication.defectId}`);
        continue;
      }
      if (adjudication.decision === 'true_defect') {
        const key = `${adjudication.caseId}|${adjudication.defectId}`;
        const prior = claims.get(key);
        if (prior && prior !== adjudication.findingId) {
          problems.push(
            `adjudication maps both ${prior} and ${adjudication.findingId} to ${adjudication.caseId}/${adjudication.defectId}`,
          );
        }
        claims.set(key, adjudication.findingId);
      }
    }
  }
  return problems;
}

function emptyOutcome(loaded: LoadedCase, record: RawReviewRecord | undefined, recordStatus: CaseOutcome['recordStatus']): CaseOutcome {
  const defects = loaded.oracle.defects;
  const failure = record?.failure ?? null;
  return {
    caseId: loaded.manifest.id,
    split: loaded.manifest.split,
    series: loaded.manifest.series,
    verdict: loaded.oracle.verdict,
    recordStatus,
    scoringStatus: 'incomplete',
    failure,
    defectCount: defects.length,
    severeDefectCount: defects.filter((defect) => isSevereSeverity(defect.severity)).length,
    matchedDefects: 0,
    severeMatchedDefects: 0,
    findingCount: 0,
    findingsResolved: 0,
    truePositiveFindings: 0,
    confirmedFalsePositives: 0,
    pendingClaims: 0,
    duplicates: 0,
    outOfScope: 0,
    newTrueDefects: 0,
    cleanActionableFindings: 0,
    mappedMatchedFindings: 0,
    attributedMatchedFindings: 0,
    durationMs: record ? record.durationMs : null,
    findings: [],
  };
}

function scoreCase(loaded: LoadedCase, record: RawReviewRecord | undefined, adjudications: Adjudication[]): CaseOutcome {
  if (!record) return emptyOutcome(loaded, undefined, 'missing');
  if (record.status !== 'completed') return emptyOutcome(loaded, record, record.status);

  const defects = loaded.oracle.defects;
  const defectById = new Map(defects.map((defect) => [defect.id, defect]));
  const adjudicationByFinding = new Map(
    adjudications
      .filter((adjudication) => adjudication.caseId === loaded.manifest.id)
      .map((adjudication) => [adjudication.findingId, adjudication]),
  );
  const claimedDefects = new Set<string>();
  const chosen = new Map<string, {
    resolution: FindingResolutionSummary['resolution'];
    defectId: string | null;
    adjudicated: boolean;
  }>();

  // 1. Apply explicit adjudications first.
  for (const finding of record.findings) {
    const adjudication = adjudicationByFinding.get(finding.id);
    if (!adjudication) continue;
    if (adjudication.decision === 'true_defect') {
      if (adjudication.defectId !== null) {
        claimedDefects.add(adjudication.defectId);
        chosen.set(finding.id, {
          resolution: 'adjudicated_true_defect',
          defectId: adjudication.defectId,
          adjudicated: true,
        });
      } else {
        chosen.set(finding.id, { resolution: 'new_true_defect', defectId: null, adjudicated: true });
      }
    } else if (adjudication.decision === 'duplicate') {
      // A duplicate is a secondary claim: only its canonical matched or
      // true_defect finding may claim the oracle defect for recall.
      chosen.set(finding.id, { resolution: 'duplicate', defectId: adjudication.defectId, adjudicated: true });
    } else {
      chosen.set(finding.id, { resolution: adjudication.decision, defectId: null, adjudicated: true });
    }
  }

  // 2. Match unadjudicated findings to oracle defects by causal flaw + consequence.
  const candidateDefects = new Map<string, OracleDefect[]>();
  const candidatesByDefect = new Map<string, string[]>();
  for (const finding of record.findings) {
    if (chosen.has(finding.id)) continue;
    const matches = defects.filter((defect) => defectMatchesFinding(defect, finding));
    candidateDefects.set(finding.id, matches);
    for (const defect of matches) {
      const list = candidatesByDefect.get(defect.id) ?? [];
      list.push(finding.id);
      candidatesByDefect.set(defect.id, list);
    }
  }
  for (const finding of record.findings) {
    if (chosen.has(finding.id)) continue;
    const matches = candidateDefects.get(finding.id) ?? [];
    if (matches.length === 0) {
      chosen.set(finding.id, { resolution: 'new_claim', defectId: null, adjudicated: false });
    } else if (matches.length > 1) {
      chosen.set(finding.id, { resolution: 'ambiguous', defectId: null, adjudicated: false });
    } else {
      const defect = matches[0];
      const competing = candidatesByDefect.get(defect.id) ?? [];
      if (claimedDefects.has(defect.id) || competing.length > 1) {
        chosen.set(finding.id, { resolution: 'ambiguous', defectId: null, adjudicated: false });
      } else {
        claimedDefects.add(defect.id);
        chosen.set(finding.id, { resolution: 'matched', defectId: defect.id, adjudicated: false });
      }
    }
  }

  const findings: FindingResolutionSummary[] = [];
  let truePositiveFindings = 0;
  let confirmedFalsePositives = 0;
  let pendingClaims = 0;
  let duplicates = 0;
  let outOfScope = 0;
  let newTrueDefects = 0;
  let mappedMatchedFindings = 0;
  let attributedMatchedFindings = 0;

  for (const finding of record.findings) {
    const choice = chosen.get(finding.id);
    if (!choice) throw new Error(`internal error: finding ${finding.id} was not resolved`);
    let attributed: boolean | null = null;
    if (choice.resolution === 'matched' || choice.resolution === 'adjudicated_true_defect') {
      truePositiveFindings += 1;
      const defect = choice.defectId ? defectById.get(choice.defectId) : undefined;
      if (defect) {
        mappedMatchedFindings += 1;
        attributed = findingAttributedToDefect(finding, defect);
        if (attributed) attributedMatchedFindings += 1;
      }
    } else if (choice.resolution === 'new_true_defect') {
      truePositiveFindings += 1;
      newTrueDefects += 1;
    } else if (choice.resolution === 'false_positive') {
      confirmedFalsePositives += 1;
    } else if (choice.resolution === 'duplicate') {
      duplicates += 1;
    } else if (choice.resolution === 'out_of_scope') {
      outOfScope += 1;
    } else {
      pendingClaims += 1;
    }
    findings.push({
      findingId: finding.id,
      file: finding.file,
      lineStart: finding.lineStart,
      resolution: choice.resolution,
      defectId: choice.defectId,
      adjudicated: choice.adjudicated,
      attributed,
    });
  }

  const matchedDefectList = defects.filter((defect) => claimedDefects.has(defect.id));
  const matchedDefects = matchedDefectList.length;
  const severeMatchedDefects = matchedDefectList.filter((defect) => isSevereSeverity(defect.severity)).length;
  const cleanActionableFindings = loaded.oracle.verdict === 'clean'
    ? confirmedFalsePositives + pendingClaims
    : 0;

  return {
    caseId: loaded.manifest.id,
    split: loaded.manifest.split,
    series: loaded.manifest.series,
    verdict: loaded.oracle.verdict,
    recordStatus: 'completed',
    scoringStatus: pendingClaims > 0 ? 'incomplete' : 'complete',
    failure: null,
    defectCount: defects.length,
    severeDefectCount: defects.filter((defect) => isSevereSeverity(defect.severity)).length,
    matchedDefects,
    severeMatchedDefects,
    findingCount: record.findings.length,
    findingsResolved: record.findings.length - pendingClaims,
    truePositiveFindings,
    confirmedFalsePositives,
    pendingClaims,
    duplicates,
    outOfScope,
    newTrueDefects,
    cleanActionableFindings,
    mappedMatchedFindings,
    attributedMatchedFindings,
    durationMs: record.durationMs,
    findings,
  };
}

function ensureReviewerConsistency(dataset: ReviewerDataset, cases: LoadedCase[], baseline: Baseline, root: string): string[] {
  const problems: string[] = [];
  for (const record of dataset.records) {
    if (record.reviewer.id !== dataset.reviewer.id) {
      problems.push(`record ${record.caseId} has reviewer.id ${record.reviewer.id}, expected ${dataset.reviewer.id}`);
    } else if (!isDeepStrictEqual(record.reviewer, dataset.reviewer)) {
      problems.push(`record ${record.caseId} has a different reviewer descriptor for ${dataset.reviewer.id}`);
    }
  }
  problems.push(...validateReviewRecords(cases, baseline, dataset.records, root));
  problems.push(...validateAdjudications(cases, dataset.records, dataset.adjudications ?? []));
  return problems;
}

export function scoreReviewerDataset(
  cases: LoadedCase[],
  baseline: Baseline,
  dataset: ReviewerDataset,
  root: string = DEFAULT_REVIEW_ROOT,
): ReviewerReport {
  const problems = ensureReviewerConsistency(dataset, cases, baseline, root);
  if (problems.length > 0) throw new Error(problems.join('\n'));

  const sortedCases = [...cases].sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
  const recordByCase = new Map(dataset.records.map((record) => [record.caseId, record]));
  const adjudications = dataset.adjudications ?? [];
  const outcomes = sortedCases.map((loaded) =>
    scoreCase(loaded, recordByCase.get(loaded.manifest.id), adjudications),
  );

  const totalCases = outcomes.length;
  const completedCases = outcomes.filter((outcome) => outcome.recordStatus === 'completed').length;
  const failedCases = outcomes.filter((outcome) => outcome.recordStatus === 'failed').length;
  const incompleteCases = outcomes.filter((outcome) => outcome.recordStatus === 'incomplete').length;
  const missingCases = outcomes.filter((outcome) => outcome.recordStatus === 'missing').length;

  const bySplit: ReviewerReport['coverage']['bySplit'] = {};
  for (const outcome of outcomes) {
    const entry = bySplit[outcome.split] ?? {
      totalCases: 0,
      completedCases: 0,
      failedCases: 0,
      incompleteCases: 0,
      missingCases: 0,
    };
    entry.totalCases += 1;
    if (outcome.recordStatus === 'completed') entry.completedCases += 1;
    else entry[`${outcome.recordStatus}Cases`] += 1;
    bySplit[outcome.split] = entry;
  }

  const defectCases = outcomes.filter((outcome) => outcome.verdict === 'defect');
  const cleanCases = outcomes.filter((outcome) => outcome.verdict === 'clean');
  const completedDefectCases = defectCases.filter((outcome) => outcome.recordStatus === 'completed');
  const completedCleanCases = cleanCases.filter((outcome) => outcome.recordStatus === 'completed');

  const totalDefects = defectCases.reduce((sum, outcome) => sum + outcome.defectCount, 0);
  const totalSevereDefects = defectCases.reduce((sum, outcome) => sum + outcome.severeDefectCount, 0);
  const matchedDefects = outcomes.reduce((sum, outcome) => sum + outcome.matchedDefects, 0);
  const matchedSevereDefects = outcomes.reduce((sum, outcome) => sum + outcome.severeMatchedDefects, 0);

  const truePositives = outcomes.reduce((sum, outcome) => sum + outcome.truePositiveFindings, 0);
  const confirmedFalsePositives = outcomes.reduce((sum, outcome) => sum + outcome.confirmedFalsePositives, 0);
  const pendingClaims = outcomes.reduce((sum, outcome) => sum + outcome.pendingClaims, 0);
  const duplicates = outcomes.reduce((sum, outcome) => sum + outcome.duplicates, 0);
  const outOfScope = outcomes.reduce((sum, outcome) => sum + outcome.outOfScope, 0);
  const newTrueDefects = outcomes.reduce((sum, outcome) => sum + outcome.newTrueDefects, 0);
  const evaluatedFindings = truePositives + confirmedFalsePositives + pendingClaims;

  const completedCleanActionable = completedCleanCases.reduce((sum, outcome) => sum + outcome.cleanActionableFindings, 0);
  const completedCleanFalsePositives = completedCleanCases.reduce((sum, outcome) => sum + outcome.confirmedFalsePositives, 0);
  const completedCleanPending = completedCleanCases.reduce((sum, outcome) => sum + outcome.pendingClaims, 0);

  const mappedMatchedFindings = outcomes.reduce((sum, outcome) => sum + outcome.mappedMatchedFindings, 0);
  const attributedMatchedFindings = outcomes.reduce((sum, outcome) => sum + outcome.attributedMatchedFindings, 0);

  const findingsTotal = outcomes.reduce((sum, outcome) => sum + outcome.findingCount, 0);
  const findingsPending = pendingClaims;
  const findingsResolved = findingsTotal - findingsPending;
  const casesScoredComplete = outcomes.filter((outcome) => outcome.scoringStatus === 'complete').length;
  const casesScoredIncomplete = totalCases - casesScoredComplete;

  const completedDurations = outcomes
    .filter((outcome) => outcome.recordStatus === 'completed' && outcome.durationMs !== null)
    .map((outcome) => outcome.durationMs as number);

  const failures: ReviewerReport['failures'] = [];
  for (const outcome of outcomes) {
    if (outcome.recordStatus === 'missing') {
      failures.push({
        caseId: outcome.caseId,
        status: 'missing',
        stage: null,
        reason: 'no raw record for this case',
      });
    } else if (outcome.recordStatus === 'failed' || outcome.recordStatus === 'incomplete') {
      failures.push({
        caseId: outcome.caseId,
        status: outcome.recordStatus,
        stage: outcome.failure?.stage ?? null,
        reason: outcome.failure?.reason ?? `record status ${outcome.recordStatus}`,
      });
    }
  }

  const evaluationModes = [...new Set(dataset.records.map((record) => record.evaluation.mode))].sort() as EvaluationMode[];

  return {
    reviewer: dataset.reviewer,
    evaluationModes,
    coverage: {
      totalCases,
      completedCases,
      failedCases,
      incompleteCases,
      missingCases,
      value: totalCases > 0 ? completedCases / totalCases : null,
      wilson95: wilson95(completedCases, totalCases),
      bySplit,
    },
    denominator: {
      cases: totalCases,
      completedCases,
      defectCases: defectCases.length,
      defectCasesCompleted: completedDefectCases.length,
      defects: totalDefects,
      severeDefects: totalSevereDefects,
      cleanCases: cleanCases.length,
      cleanCasesCompleted: completedCleanCases.length,
    },
    metrics: {
      defectRecall: proportion(matchedDefects, totalDefects),
      severeDefectRecall: proportion(matchedSevereDefects, totalSevereDefects),
      findingPrecision: {
        truePositives,
        confirmedFalsePositives,
        pendingClaims,
        evaluatedFindings,
        duplicates,
        outOfScope,
        newTrueDefects,
        value: evaluatedFindings > 0 ? truePositives / evaluatedFindings : null,
        wilson95: wilson95(truePositives, evaluatedFindings),
      },
      cleanNoise: {
        cleanCasesExpected: cleanCases.length,
        cleanCasesCompleted: completedCleanCases.length,
        actionableFindings: completedCleanActionable,
        confirmedFalsePositives: completedCleanFalsePositives,
        pendingClaims: completedCleanPending,
        perCleanPr: completedCleanCases.length > 0 ? completedCleanActionable / completedCleanCases.length : null,
        perExpectedCleanPr: cleanCases.length > 0 ? completedCleanActionable / cleanCases.length : null,
      },
      attribution: {
        mappedMatchedFindings,
        attributedMatchedFindings,
        value: mappedMatchedFindings > 0 ? attributedMatchedFindings / mappedMatchedFindings : null,
        wilson95: wilson95(attributedMatchedFindings, mappedMatchedFindings),
      },
      completeness: {
        findingsTotal,
        findingsResolved,
        findingsPending,
        findingResolutionRatio: findingsTotal > 0 ? findingsResolved / findingsTotal : null,
        casesScoredComplete,
        casesScoredIncomplete,
        caseCompletenessRatio: totalCases > 0 ? casesScoredComplete / totalCases : null,
      },
      latencyMs: {
        sampleCount: completedDurations.length,
        p50: percentileNearestRank(completedDurations, 50),
        p95: percentileNearestRank(completedDurations, 95),
      },
      usage: aggregateUsage(dataset.records),
    },
    cases: outcomes,
    failures,
  };
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function bootstrapPercentile(sorted: number[], fraction: number): number {
  const index = (sorted.length - 1) * fraction;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (index - lower);
}

function computePairedComparisons(
  reviewers: ReviewerReport[],
  iterations: number,
  seed: number,
): PairedComparison[] {
  const method = 'paired_case_bootstrap' as const;
  const metric = 'mean_case_defect_recall_difference (B - A)' as const;
  if (reviewers.length === 0) {
    return [{
      pair: [null, null],
      status: 'not_computed_no_reviewers',
      method,
      metric,
      pairedCaseIds: [],
      perCase: [],
      iterations: 0,
      seed,
      estimate: null,
      ci95: null,
    }];
  }
  if (reviewers.length === 1) {
    return [{
      pair: [reviewers[0].reviewer.id, null],
      status: 'not_computed_single_reviewer',
      method,
      metric,
      pairedCaseIds: [],
      perCase: [],
      iterations: 0,
      seed,
      estimate: null,
      ci95: null,
    }];
  }

  const reference = reviewers[0];
  const comparisons: PairedComparison[] = [];
  for (const other of reviewers.slice(1)) {
    const referenceCases = new Map(reference.cases.map((outcome) => [outcome.caseId, outcome]));
    const perCase: PairedComparison['perCase'] = [];
    for (const otherCase of other.cases) {
      const referenceCase = referenceCases.get(otherCase.caseId);
      if (!referenceCase) continue;
      if (referenceCase.recordStatus !== 'completed' || otherCase.recordStatus !== 'completed') continue;
      if (referenceCase.verdict !== 'defect' || otherCase.verdict !== 'defect') continue;
      if (referenceCase.defectCount === 0 || otherCase.defectCount === 0) continue;
      const reviewerA = referenceCase.matchedDefects / referenceCase.defectCount;
      const reviewerB = otherCase.matchedDefects / otherCase.defectCount;
      perCase.push({ caseId: otherCase.caseId, reviewerA, reviewerB, difference: reviewerB - reviewerA });
    }
    perCase.sort((a, b) => a.caseId.localeCompare(b.caseId));
    const pairedCaseIds = perCase.map((entry) => entry.caseId);
    if (perCase.length === 0) {
      comparisons.push({
        pair: [reference.reviewer.id, other.reviewer.id],
        status: 'not_computed_insufficient_pairs',
        method,
        metric,
        pairedCaseIds,
        perCase,
        iterations: 0,
        seed,
        estimate: null,
        ci95: null,
      });
      continue;
    }

    const observed = perCase.reduce((sum, entry) => sum + entry.difference, 0) / perCase.length;
    const rng = mulberry32(seed);
    const bootstrap: number[] = [];
    for (let iteration = 0; iteration < iterations; iteration += 1) {
      let sum = 0;
      for (let sample = 0; sample < perCase.length; sample += 1) {
        const index = Math.floor(rng() * perCase.length);
        sum += perCase[index].difference;
      }
      bootstrap.push(sum / perCase.length);
    }
    bootstrap.sort((a, b) => a - b);
    comparisons.push({
      pair: [reference.reviewer.id, other.reviewer.id],
      status: 'computed',
      method,
      metric,
      pairedCaseIds,
      perCase,
      iterations,
      seed,
      estimate: observed,
      ci95: {
        low: bootstrapPercentile(bootstrap, 0.025),
        high: bootstrapPercentile(bootstrap, 0.975),
      },
    });
  }
  return comparisons;
}

export interface BuildReportOptions {
  cases: LoadedCase[];
  baseline: Baseline;
  datasets: ReviewerDataset[];
  protocol?: LoadedEvaluationProtocol;
  generatedAt?: string;
  root?: string;
  bootstrapSeed?: number;
  bootstrapIterations?: number;
  liveModelRunsPerformed?: boolean;
  paidInferencePerformed?: boolean;
}

export function buildReport(options: BuildReportOptions): BaselineReport {
  const root = options.root ?? DEFAULT_REVIEW_ROOT;
  const protocol = options.protocol ?? loadEvaluationProtocol(root);
  const liveModelRunsPerformed =
    datasetsIndicateLiveModelRuns(options.datasets) || (options.liveModelRunsPerformed ?? false);
  const paidInferencePerformed =
    options.datasets.some((dataset) => recordsIndicatePaidInference(dataset.records)) ||
    (options.paidInferencePerformed ?? false);
  if (liveModelRunsPerformed && !options.baseline.environment.liveModelRunsAuthorized) {
    throw new Error('live model runs were performed without baseline authorization');
  }
  if (paidInferencePerformed && !options.baseline.environment.liveModelRunsAuthorized) {
    throw new Error('paid inference was performed without baseline authorization');
  }

  const reviewerIds = new Set<string>();
  for (const dataset of options.datasets) {
    if (reviewerIds.has(dataset.reviewer.id)) {
      throw new Error(`duplicate reviewer dataset for ${dataset.reviewer.id}`);
    }
    reviewerIds.add(dataset.reviewer.id);
  }
  const sortedDatasets = [...options.datasets].sort((a, b) => a.reviewer.id.localeCompare(b.reviewer.id));
  const reviewers = sortedDatasets.map((dataset) => scoreReviewerDataset(options.cases, options.baseline, dataset, root));
  const includedReviewerKinds = [...new Set(reviewers.map((reviewer) => reviewer.reviewer.kind))].sort();
  const includedEvaluationModes = [...new Set(reviewers.flatMap((reviewer) => reviewer.evaluationModes))].sort() as EvaluationMode[];
  const semanticGuardReviewIncluded = includedReviewerKinds.includes('external-model');

  const caseIds = new Set<string>();
  for (const loaded of options.cases) {
    if (caseIds.has(loaded.manifest.id)) throw new Error(`duplicate case id ${loaded.manifest.id}`);
    caseIds.add(loaded.manifest.id);
  }

  const splits: Record<string, CorpusSplitSummary> = {};
  const splitNames = ['development', 'calibration', 'holdout'];
  const allSplits = new Set(options.cases.map((loaded) => loaded.manifest.split));
  const orderedSplits = [
    ...splitNames.filter((split) => allSplits.has(split as Split)),
    ...[...allSplits].filter((split) => !splitNames.includes(split)).sort(),
  ];
  for (const split of orderedSplits) {
    const casesInSplit = options.cases.filter((loaded) => loaded.manifest.split === split);
    const defects = casesInSplit.flatMap((loaded) => loaded.oracle.defects);
    splits[split] = {
      cases: casesInSplit.length,
      defectCases: casesInSplit.filter((loaded) => loaded.oracle.verdict === 'defect').length,
      cleanCases: casesInSplit.filter((loaded) => loaded.oracle.verdict === 'clean').length,
      defects: defects.length,
      severeDefects: defects.filter((defect) => isSevereSeverity(defect.severity)).length,
    };
  }
  const allDefects = options.cases.flatMap((loaded) => loaded.oracle.defects);
  const caseCount = options.cases.length;
  const defectCount = allDefects.length;
  const cleanCaseCount = options.cases.filter((loaded) => loaded.oracle.verdict === 'clean').length;
  const caseWord = caseCount === 1 ? 'case' : 'cases';
  const defectWord = defectCount === 1 ? 'defect' : 'defects';
  const cleanWord = cleanCaseCount === 1 ? 'clean change' : 'clean changes';

  const seed = options.bootstrapSeed ?? 20261228;
  const iterations = options.bootstrapIterations ?? 1000;

  return {
    schemaVersion: 1,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    baseline: {
      commit: options.baseline.commit,
      packageVersion: options.baseline.package.version,
      license: options.baseline.license,
    },
    corpus: {
      caseCount,
      defectCaseCount: options.cases.filter((loaded) => loaded.oracle.verdict === 'defect').length,
      cleanCaseCount,
      defectCount,
      severeDefectCount: allDefects.filter((defect) => isSevereSeverity(defect.severity)).length,
      severeDefinition: 'high+critical',
      splits,
    },
    protocol: {
      protocolId: protocol.protocol.protocolId,
      sha256: protocol.sha256,
      frozenAt: protocol.protocol.frozenAt,
      liveModelRunsAuthorized: protocol.protocol.liveModelRunsAuthorized,
    },
    authorization: {
      liveModelRunsAuthorized: options.baseline.environment.liveModelRunsAuthorized,
      liveModelRunsPerformed,
      paidInferencePerformed,
      notes: [
        'This report only includes raw records supplied to the scorer.',
        'The legacy Guard scanners-only reviewer performs deterministic scanners with no model or paid API call.',
        'Live model or frontier comparisons require explicit authorization and separately recorded raw records.',
      ],
    },
    scope: {
      includedReviewerKinds,
      includedEvaluationModes,
      semanticGuardReviewIncluded,
      note: semanticGuardReviewIncluded
        ? 'This report includes at least one external-model reviewer. Semantic Guard LLM claims are limited to the separately recorded and authorized raw records supplied to the scorer.'
        : 'This report contains no external-model reviewer. It is only a deterministic/scanners-only baseline, not the semantic Guard LLM review baseline, which has not been run and remains pending explicit authorization and separately recorded raw records.',
    },
    reviewers,
    pairedComparisons: computePairedComparisons(reviewers, iterations, seed),
    limitations: [
      `Pilot corpus: ${caseCount} ${caseWord} covering ${defectCount} ${defectWord} and ${cleanCaseCount} ${cleanWord}; below the R0 exit targets of 40 defects, 10 clean changes and at least 20 held-out PRs.`,
      'Cases are retrospective commits from one repository selected because defects were later fixed and tested; they are not a random sample of live PRs.',
      'Oracle labels are agent-adjudicated; humanConfirmed is false and independent human confirmation is pending.',
      'Matching uses file plus curated causal-flaw and consequence terms; ambiguous or new claims remain pending until adjudicated and are counted conservatively in precision and clean noise.',
      'Recall uses the full corpus defect denominator, so failed, missing or incomplete records count as unreported coverage rather than being silently dropped.',
      'Adjudicated new_true_defect findings count as true positives in precision but do not enter oracle recall; a new true defect on a clean case should trigger re-curation.',
      semanticGuardReviewIncluded
        ? 'Semantic Guard LLM results are limited to separately authorized raw records supplied to this report; the deterministic scanners-only baseline does not measure semantic review quality.'
        : 'No semantic Guard LLM baseline is included; the included reviewer(s) are deterministic/scanners-only or fixture reviewers and their recall/latency must not be read as semantic Guard review quality.',
      'Latency is wall-clock time for the offline fixture run and depends on host performance and which optional scanner binaries are installed.',
    ],
  };
}
