/**
 * R0.b binary matching, adjudication, metric aggregation and paired bootstrap
 * tests. All inputs are synthetic in-memory records over the real pinned
 * corpus oracles and fixtures; no model or network call is made.
 */

import {
  DEFAULT_REVIEW_ROOT,
  loadAllCases,
  loadBaseline,
  type LoadedCase,
} from '../src/review-benchmark/corpus';
import { expectedSnapshotDescriptor } from '../src/review-benchmark/runner';
import { loadEvaluationProtocol, evaluationMetadataFor } from '../src/review-benchmark/protocol';
import type {
  Adjudication,
  NormalizedFinding,
  RawReviewRecord,
  ReviewerDescriptor,
  UsageRecord,
  UsageValue,
} from '../src/review-benchmark/records';
import {
  SEVERE_DEFECT_SEVERITIES,
  aggregateUsage,
  buildReport,
  percentileNearestRank,
  scoreReviewerDataset,
  validateAdjudications,
  validateReviewRecords,
  wilson95,
  type ReviewerDataset,
} from '../src/review-benchmark/scoring';
import { renderReportMarkdown } from '../src/review-benchmark/report';

const cases = loadAllCases();
const baseline = loadBaseline();
const rulesEvaluation = evaluationMetadataFor(
  loadEvaluationProtocol(),
  'rules',
  'deterministic-replay',
);
const byId = new Map(cases.map((loaded) => [loaded.manifest.id, loaded]));

function caseOf(id: string): LoadedCase {
  const loaded = byId.get(id);
  if (!loaded) throw new Error(`missing test case ${id}`);
  return loaded;
}

const kiro = caseOf('guard-kiro-provider');
const ranker = caseOf('ranker-regex-metachar');
const clean = caseOf('clean-update-cli');

const reviewer: ReviewerDescriptor = {
  id: 'fixture-reviewer',
  name: 'Fixture Reviewer',
  kind: 'fixture',
  toolVersion: '1.0.0',
  model: null,
  modelVersion: null,
  effort: 'scripted',
  allowances: {
    maxRequests: 10,
    maxTokens: null,
    timeoutMs: 60000,
    notes: ['test fixture'],
  },
  promptAccess: ['case requirements, base files and candidate.patch'],
  toolAccess: ['none'],
};

const reviewerA: ReviewerDescriptor = { ...reviewer, id: 'reviewer-a', name: 'Reviewer A' };
const reviewerB: ReviewerDescriptor = { ...reviewer, id: 'reviewer-b', name: 'Reviewer B' };

function usageReported(value: number, unit: string): UsageValue {
  return { status: 'reported', value, unit, source: 'test harness' };
}

function baseUsage(): UsageRecord {
  return {
    inputTokens: usageReported(0, 'tokens'),
    outputTokens: usageReported(0, 'tokens'),
    totalTokens: usageReported(0, 'tokens'),
    requests: usageReported(1, 'requests'),
    costUsd: usageReported(0, 'USD'),
  };
}

let findingCounter = 0;

function makeFinding(overrides: Partial<NormalizedFinding> = {}): NormalizedFinding {
  findingCounter += 1;
  return {
    id: `f-${findingCounter}`,
    source: 'fixture',
    ruleId: null,
    file: 'src/guard/provider.ts',
    lineStart: 123,
    lineEnd: 123,
    severity: 'high',
    confidence: 1,
    message: 'kiro-cli is invoked with tools enabled and returns its own status JSON',
    evidence: null,
    symbol: null,
    ...overrides,
  };
}

const KIRO_EVIDENCE = kiro.oracle.defects[0].evidence[0].quote;
const RANKER_EVIDENCE = ranker.oracle.defects[0].evidence[0].quote;

function kiroMatchFinding(overrides: Partial<NormalizedFinding> = {}): NormalizedFinding {
  return makeFinding({ evidence: KIRO_EVIDENCE, ...overrides });
}

function rankerMatchFinding(overrides: Partial<NormalizedFinding> = {}): NormalizedFinding {
  return makeFinding({
    file: 'src/ranker-enhanced.ts',
    lineStart: 151,
    lineEnd: 151,
    message: 'new RegExp from unescaped question term throws invalid regular expression',
    evidence: RANKER_EVIDENCE,
    ...overrides,
  });
}

function makeRecord(
  caseId: string,
  findings: NormalizedFinding[] = [],
  overrides: Partial<RawReviewRecord> = {},
): RawReviewRecord {
  const loaded = caseOf(caseId);
  return {
    schemaVersion: 1,
    caseId,
    reviewer,
    evaluation: rulesEvaluation,
    snapshot: expectedSnapshotDescriptor(loaded, baseline, DEFAULT_REVIEW_ROOT),
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    durationMs: 1000,
    status: 'completed',
    failure: null,
    findings,
    usage: baseUsage(),
    rawOutput: null,
    ...overrides,
  };
}

function dataset(
  records: RawReviewRecord[],
  who: ReviewerDescriptor = reviewer,
  adjudications?: Adjudication[],
): ReviewerDataset {
  return { reviewer: who, records, ...(adjudications ? { adjudications } : {}) };
}

function adjudication(
  findingId: string,
  decision: Adjudication['decision'],
  defectId: string | null,
  caseId = 'guard-kiro-provider',
): Adjudication {
  return {
    caseId,
    findingId,
    decision,
    defectId,
    note: `adjudicated ${decision}`,
    adjudicatedBy: 'test reviewer',
    adjudicatedAt: '2026-12-28',
  };
}

describe('matching, recall, precision and attribution', () => {
  it('auto-matches a unique finding on the right file with flaw and consequence terms', () => {
    const finding = kiroMatchFinding();
    const report = scoreReviewerDataset([kiro], baseline, dataset([makeRecord('guard-kiro-provider', [finding])]));

    expect(report.cases).toHaveLength(1);
    const outcome = report.cases[0];
    expect(outcome.recordStatus).toBe('completed');
    expect(outcome.scoringStatus).toBe('complete');
    expect(outcome.findings).toEqual([{
      findingId: finding.id,
      file: 'src/guard/provider.ts',
      lineStart: 123,
      resolution: 'matched',
      defectId: 'kiro-tools-enabled-status-json',
      adjudicated: false,
      attributed: true,
    }]);
    expect(outcome.matchedDefects).toBe(1);
    expect(outcome.severeMatchedDefects).toBe(1);
    expect(outcome.truePositiveFindings).toBe(1);

    expect(report.metrics.defectRecall).toMatchObject({ numerator: 1, denominator: 1, value: 1 });
    expect(report.metrics.severeDefectRecall).toMatchObject({ numerator: 1, denominator: 1, value: 1 });
    expect(report.metrics.findingPrecision).toMatchObject({
      truePositives: 1,
      confirmedFalsePositives: 0,
      pendingClaims: 0,
      evaluatedFindings: 1,
      value: 1,
    });
    expect(report.metrics.attribution).toMatchObject({
      mappedMatchedFindings: 1,
      attributedMatchedFindings: 1,
      value: 1,
    });
    expect(report.metrics.completeness).toMatchObject({
      findingsTotal: 1,
      findingsResolved: 1,
      findingsPending: 0,
      findingResolutionRatio: 1,
      casesScoredComplete: 1,
      casesScoredIncomplete: 0,
    });
  });

  it('leaves a text-matching claim outside the defect location pending for adjudication', () => {
    const finding = kiroMatchFinding({ lineStart: 200, lineEnd: 200 });
    const report = scoreReviewerDataset([kiro], baseline, dataset([makeRecord('guard-kiro-provider', [finding])]));
    const outcome = report.cases[0];
    expect(outcome.findings[0]).toMatchObject({
      resolution: 'new_claim',
      defectId: null,
      attributed: null,
    });
    expect(outcome.matchedDefects).toBe(0);
    expect(outcome.pendingClaims).toBe(1);
    expect(report.metrics.defectRecall.value).toBe(0);
  });

  it('does not auto-match generic term overlap without matching location and causal evidence', () => {
    const rankerFalseMatch = rankerMatchFinding({
      lineStart: 62,
      lineEnd: 64,
      message: 'Query expansion throws for the term constructor',
      evidence: 'const aliases = expansions[term];',
    });
    const report = scoreReviewerDataset([ranker], baseline, dataset([makeRecord('ranker-regex-metachar', [rankerFalseMatch])]));
    const outcome = report.cases[0];
    expect(outcome.findings[0]).toMatchObject({ resolution: 'new_claim', defectId: null });
    expect(outcome.matchedDefects).toBe(0);
    expect(outcome.pendingClaims).toBe(1);
  });

  it('attributes a finding when its full line range overlaps the defect even if lineStart is before it', () => {
    const finding = rankerMatchFinding({ lineStart: 140, lineEnd: 150 });
    const report = scoreReviewerDataset([ranker], baseline, dataset([makeRecord('ranker-regex-metachar', [finding])]));
    const outcome = report.cases[0];
    expect(outcome.findings[0]).toMatchObject({
      resolution: 'matched',
      defectId: 'unescaped-question-term-regex',
      attributed: true,
    });
    expect(outcome.attributedMatchedFindings).toBe(1);
  });

  it('requires causal evidence at the overlapping defect location for automatic matching', () => {
    const missingEvidence = rankerMatchFinding({ evidence: null });
    const unrelatedEvidence = rankerMatchFinding({ evidence: 'const other = compute();' });
    const report = scoreReviewerDataset(
      [ranker],
      baseline,
      dataset([makeRecord('ranker-regex-metachar', [missingEvidence, unrelatedEvidence])]),
    );
    const outcome = report.cases[0];
    expect(outcome.findings.map((item) => item.resolution)).toEqual(['new_claim', 'new_claim']);
    expect(outcome.matchedDefects).toBe(0);
  });

  it('auto-matches a finding with overlapping location and oracle causal evidence', () => {
    const finding = rankerMatchFinding();
    const report = scoreReviewerDataset([ranker], baseline, dataset([makeRecord('ranker-regex-metachar', [finding])]));
    const outcome = report.cases[0];
    expect(outcome.findings[0]).toMatchObject({
      resolution: 'matched',
      defectId: 'unescaped-question-term-regex',
      attributed: true,
    });
    expect(outcome.matchedDefects).toBe(1);
  });

  it('leaves wrong-file, flaw-only and consequence-only claims pending as new claims', () => {
    const wrongFile = kiroMatchFinding({ file: 'src/guard/types.ts' });
    const flawOnly = kiroMatchFinding({ message: 'kiro-cli runs with workspace tools enabled', evidence: null });
    const consequenceOnly = kiroMatchFinding({ message: 'schema validation fails', evidence: null });
    const report = scoreReviewerDataset(
      [kiro],
      baseline,
      dataset([makeRecord('guard-kiro-provider', [wrongFile, flawOnly, consequenceOnly])]),
    );
    const outcome = report.cases[0];
    expect(outcome.findings.map((item) => item.resolution)).toEqual(['new_claim', 'new_claim', 'new_claim']);
    expect(outcome.pendingClaims).toBe(3);
    expect(outcome.scoringStatus).toBe('incomplete');
    expect(outcome.matchedDefects).toBe(0);
    expect(report.metrics.defectRecall).toMatchObject({ numerator: 0, denominator: 1, value: 0 });
    expect(report.metrics.severeDefectRecall).toMatchObject({ numerator: 0, denominator: 1, value: 0 });
    expect(report.metrics.findingPrecision).toMatchObject({
      truePositives: 0,
      confirmedFalsePositives: 0,
      pendingClaims: 3,
      evaluatedFindings: 3,
      value: 0,
    });
    expect(report.metrics.completeness).toMatchObject({
      findingsTotal: 3,
      findingsResolved: 0,
      findingsPending: 3,
      casesScoredComplete: 0,
      casesScoredIncomplete: 1,
    });
  });

  it('treats competing claims for the same defect as ambiguous pending claims', () => {
    const first = kiroMatchFinding();
    const second = kiroMatchFinding();
    const report = scoreReviewerDataset(
      [kiro],
      baseline,
      dataset([makeRecord('guard-kiro-provider', [first, second])]),
    );
    const outcome = report.cases[0];
    expect(outcome.findings.map((item) => item.resolution)).toEqual(['ambiguous', 'ambiguous']);
    expect(outcome.pendingClaims).toBe(2);
    expect(outcome.matchedDefects).toBe(0);
    expect(report.metrics.defectRecall.value).toBe(0);
    expect(report.metrics.findingPrecision.value).toBe(0);
  });
});

describe('adjudications', () => {
  it('applies explicit true_defect and duplicate adjudications', () => {
    const first = kiroMatchFinding();
    const second = kiroMatchFinding();
    const report = scoreReviewerDataset(
      [kiro],
      baseline,
      dataset(
        [makeRecord('guard-kiro-provider', [first, second])],
        reviewer,
        [
          adjudication(first.id, 'true_defect', 'kiro-tools-enabled-status-json'),
          adjudication(second.id, 'duplicate', 'kiro-tools-enabled-status-json'),
        ],
      ),
    );
    const outcome = report.cases[0];
    expect(outcome.findings).toEqual([
      {
        findingId: first.id,
        file: 'src/guard/provider.ts',
        lineStart: 123,
        resolution: 'adjudicated_true_defect',
        defectId: 'kiro-tools-enabled-status-json',
        adjudicated: true,
        attributed: true,
      },
      {
        findingId: second.id,
        file: 'src/guard/provider.ts',
        lineStart: 123,
        resolution: 'duplicate',
        defectId: 'kiro-tools-enabled-status-json',
        adjudicated: true,
        attributed: null,
      },
    ]);
    expect(outcome.truePositiveFindings).toBe(1);
    expect(outcome.duplicates).toBe(1);
    expect(outcome.matchedDefects).toBe(1);
    expect(outcome.scoringStatus).toBe('complete');
    expect(report.metrics.findingPrecision).toMatchObject({
      truePositives: 1,
      confirmedFalsePositives: 0,
      pendingClaims: 0,
      evaluatedFindings: 1,
      duplicates: 1,
      value: 1,
    });
  });

  it('does not let a duplicate adjudication claim an oracle defect by itself', () => {
    const finding = kiroMatchFinding();
    const report = scoreReviewerDataset(
      [kiro],
      baseline,
      dataset(
        [makeRecord('guard-kiro-provider', [finding])],
        reviewer,
        [adjudication(finding.id, 'duplicate', 'kiro-tools-enabled-status-json')],
      ),
    );
    const outcome = report.cases[0];
    expect(outcome.findings[0]).toMatchObject({
      resolution: 'duplicate',
      defectId: 'kiro-tools-enabled-status-json',
      adjudicated: true,
    });
    expect(outcome.duplicates).toBe(1);
    expect(outcome.matchedDefects).toBe(0);
    expect(outcome.severeMatchedDefects).toBe(0);
    expect(outcome.truePositiveFindings).toBe(0);
    expect(outcome.scoringStatus).toBe('complete');
    expect(report.metrics.defectRecall).toMatchObject({ numerator: 0, denominator: 1, value: 0 });
    expect(report.metrics.severeDefectRecall).toMatchObject({ numerator: 0, denominator: 1, value: 0 });
    expect(report.metrics.findingPrecision).toMatchObject({
      truePositives: 0,
      confirmedFalsePositives: 0,
      pendingClaims: 0,
      evaluatedFindings: 0,
      duplicates: 1,
      value: null,
      wilson95: null,
    });
  });

  it('records adjudicated new true defects separately from oracle-mapped defects', () => {
    const finding = kiroMatchFinding({ file: 'src/guard/types.ts' });
    const report = scoreReviewerDataset(
      [kiro],
      baseline,
      dataset(
        [makeRecord('guard-kiro-provider', [finding])],
        reviewer,
        [adjudication(finding.id, 'true_defect', null)],
      ),
    );
    const outcome = report.cases[0];
    expect(outcome.findings[0]).toMatchObject({
      resolution: 'new_true_defect',
      defectId: null,
      adjudicated: true,
      attributed: null,
    });
    expect(outcome.newTrueDefects).toBe(1);
    expect(outcome.truePositiveFindings).toBe(1);
    expect(outcome.matchedDefects).toBe(0);
    expect(report.metrics.defectRecall.value).toBe(0);
    expect(report.metrics.findingPrecision).toMatchObject({
      truePositives: 1,
      newTrueDefects: 1,
      evaluatedFindings: 1,
      value: 1,
    });
    expect(report.metrics.completeness.casesScoredComplete).toBe(1);
  });

  it('excludes confirmed false positives, duplicates and out-of-scope claims correctly', () => {
    const fp = kiroMatchFinding({ file: 'src/guard/types.ts' });
    const outOfScope = kiroMatchFinding({ file: 'src/guard/schema.ts' });
    const report = scoreReviewerDataset(
      [kiro],
      baseline,
      dataset(
        [makeRecord('guard-kiro-provider', [fp, outOfScope])],
        reviewer,
        [
          adjudication(fp.id, 'false_positive', null),
          adjudication(outOfScope.id, 'out_of_scope', null),
        ],
      ),
    );
    const outcome = report.cases[0];
    expect(outcome.findings.map((item) => item.resolution)).toEqual(['false_positive', 'out_of_scope']);
    expect(outcome.confirmedFalsePositives).toBe(1);
    expect(outcome.outOfScope).toBe(1);
    expect(outcome.pendingClaims).toBe(0);
    expect(report.metrics.findingPrecision).toMatchObject({
      truePositives: 0,
      confirmedFalsePositives: 1,
      pendingClaims: 0,
      evaluatedFindings: 1,
      outOfScope: 1,
      value: 0,
    });
    expect(report.metrics.completeness.casesScoredComplete).toBe(1);
  });

  it('counts confirmed and pending claims on clean cases as clean noise, not out-of-scope ones', () => {
    const pending = makeFinding({ file: 'src/update.ts', message: 'possible stale version cache' });
    const fp = makeFinding({ file: 'src/update.ts', message: 'false alarm' });
    const outOfScope = makeFinding({ file: 'tests/update.test.ts', message: 'style suggestion' });
    const report = scoreReviewerDataset(
      [clean],
      baseline,
      dataset(
        [makeRecord('clean-update-cli', [pending, fp, outOfScope])],
        reviewer,
        [
          adjudication(fp.id, 'false_positive', null, 'clean-update-cli'),
          adjudication(outOfScope.id, 'out_of_scope', null, 'clean-update-cli'),
        ],
      ),
    );
    const outcome = report.cases[0];
    expect(outcome.cleanActionableFindings).toBe(2);
    expect(outcome.scoringStatus).toBe('incomplete');
    expect(report.metrics.cleanNoise).toEqual({
      cleanCasesExpected: 1,
      cleanCasesCompleted: 1,
      actionableFindings: 2,
      confirmedFalsePositives: 1,
      pendingClaims: 1,
      perCleanPr: 2,
      perExpectedCleanPr: 2,
    });
    expect(report.metrics.findingPrecision).toMatchObject({
      truePositives: 0,
      confirmedFalsePositives: 1,
      pendingClaims: 1,
      evaluatedFindings: 2,
      outOfScope: 1,
      value: 0,
    });
    expect(report.metrics.completeness.findingsPending).toBe(1);
  });

  it('rejects invalid adjudications against cases, findings and defects', () => {
    const finding = kiroMatchFinding();
    const record = makeRecord('guard-kiro-provider', [finding]);

    expect(validateAdjudications([kiro], [record], [
      adjudication('missing-finding', 'false_positive', null, 'not-a-case'),
    ])).toEqual(['adjudication references unknown case not-a-case']);

    expect(validateAdjudications([kiro, clean], [record], [
      adjudication('missing-finding', 'false_positive', null, 'clean-update-cli'),
    ])).toEqual(['adjudication for clean-update-cli/missing-finding has no raw record']);

    expect(validateAdjudications([kiro], [record], [
      adjudication('missing-finding', 'false_positive', null),
    ])).toEqual(['adjudication references unknown finding guard-kiro-provider/missing-finding']);

    expect(validateAdjudications([kiro], [record], [
      adjudication(finding.id, 'true_defect', 'not-a-defect'),
    ])).toEqual([`adjudication for guard-kiro-provider/${finding.id} references unknown defect not-a-defect`]);

    expect(validateAdjudications([kiro], [record], [
      adjudication(finding.id, 'false_positive', null),
      adjudication(finding.id, 'out_of_scope', null),
    ])).toEqual([`duplicate adjudication for guard-kiro-provider/${finding.id}`]);

    const second = kiroMatchFinding();
    const twoRecords = makeRecord('guard-kiro-provider', [finding, second]);
    const problems = validateAdjudications([kiro], [twoRecords], [
      adjudication(finding.id, 'true_defect', 'kiro-tools-enabled-status-json'),
      adjudication(second.id, 'true_defect', 'kiro-tools-enabled-status-json'),
    ]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('maps both');
    expect(() => scoreReviewerDataset(
      [kiro],
      baseline,
      dataset([twoRecords], reviewer, [
        adjudication(finding.id, 'true_defect', 'kiro-tools-enabled-status-json'),
        adjudication(second.id, 'true_defect', 'kiro-tools-enabled-status-json'),
      ]),
    )).toThrow(/maps both/);
  });
});

describe('coverage, failures and incomplete records', () => {
  it('scores failed and missing records conservatively against the full denominator', () => {
    const finding = kiroMatchFinding();
    const records = [
      makeRecord('guard-kiro-provider', [finding], { durationMs: 1200 }),
      makeRecord('ranker-regex-metachar', [], {
        status: 'failed',
        failure: { stage: 'guard', reason: 'boom' },
        findings: [],
        durationMs: 50,
      }),
    ];
    const report = scoreReviewerDataset([kiro, ranker, clean], baseline, dataset(records));

    expect(report.coverage).toMatchObject({
      totalCases: 3,
      completedCases: 1,
      failedCases: 1,
      incompleteCases: 0,
      missingCases: 1,
    });
    expect(report.coverage.value).toBeCloseTo(1 / 3, 10);
    expect(report.coverage.wilson95?.low).toBeGreaterThan(0);
    expect(report.coverage.bySplit.calibration).toEqual({
      totalCases: 3,
      completedCases: 1,
      failedCases: 1,
      incompleteCases: 0,
      missingCases: 1,
    });
    expect(report.denominator).toEqual({
      cases: 3,
      completedCases: 1,
      defectCases: 2,
      defectCasesCompleted: 1,
      defects: 2,
      severeDefects: 2,
      cleanCases: 1,
      cleanCasesCompleted: 0,
    });
    expect(report.metrics.defectRecall).toMatchObject({ numerator: 1, denominator: 2, value: 0.5 });
    expect(report.metrics.severeDefectRecall).toMatchObject({ numerator: 1, denominator: 2, value: 0.5 });
    expect(report.metrics.cleanNoise).toEqual({
      cleanCasesExpected: 1,
      cleanCasesCompleted: 0,
      actionableFindings: 0,
      confirmedFalsePositives: 0,
      pendingClaims: 0,
      perCleanPr: null,
      perExpectedCleanPr: 0,
    });
    expect(report.metrics.latencyMs).toEqual({ sampleCount: 1, p50: 1200, p95: 1200 });
    expect(report.failures).toEqual([
      { caseId: 'clean-update-cli', status: 'missing', stage: null, reason: 'no raw record for this case' },
      { caseId: 'ranker-regex-metachar', status: 'failed', stage: 'guard', reason: 'boom' },
    ]);
    expect(report.cases.map((outcome) => outcome.recordStatus)).toEqual([
      'missing',
      'completed',
      'failed',
    ]);
  });

  it('scores an incomplete record as unreported coverage with no latency sample', () => {
    const record = makeRecord('clean-update-cli', [], {
      status: 'incomplete',
      failure: { stage: 'timeout', reason: 'cut off' },
      durationMs: 500,
    });
    const report = scoreReviewerDataset([clean], baseline, dataset([record]));
    expect(report.coverage).toMatchObject({
      totalCases: 1,
      completedCases: 0,
      failedCases: 0,
      incompleteCases: 1,
      missingCases: 0,
      value: 0,
    });
    expect(report.metrics.latencyMs).toEqual({ sampleCount: 0, p50: null, p95: null });
    expect(report.metrics.cleanNoise.cleanCasesCompleted).toBe(0);
    expect(report.metrics.completeness.casesScoredIncomplete).toBe(1);
    expect(report.failures).toEqual([
      { caseId: 'clean-update-cli', status: 'incomplete', stage: 'timeout', reason: 'cut off' },
    ]);
  });
});

describe('statistics and usage aggregation', () => {
  it('computes Wilson 95% intervals and validates inputs', () => {
    expect(wilson95(0, 0)).toBeNull();
    expect(wilson95(0, 11)).toMatchObject({ method: 'wilson', confidence: '95%', z: 1.96, low: 0 });
    expect(wilson95(0, 11)?.high).toBeCloseTo(0.2588, 4);
    const half = wilson95(5, 10);
    expect(half?.low).toBeCloseTo(0.2366, 4);
    expect(half?.high).toBeCloseTo(0.7634, 4);
    const all = wilson95(10, 10);
    expect(all?.low).toBeCloseTo(0.7225, 4);
    expect(all?.high).toBe(1);
    expect(SEVERE_DEFECT_SEVERITIES.has('high')).toBe(true);
    expect(SEVERE_DEFECT_SEVERITIES.has('critical')).toBe(true);
    expect(SEVERE_DEFECT_SEVERITIES.has('medium')).toBe(false);
    expect(() => wilson95(-1, 5)).toThrow(/invalid Wilson/);
    expect(() => wilson95(6, 5)).toThrow(/invalid Wilson/);
    expect(() => wilson95(0.5, 5)).toThrow(/invalid Wilson/);
    expect(() => wilson95(0, -1)).toThrow(/invalid Wilson/);
  });

  it('computes nearest-rank percentiles', () => {
    expect(percentileNearestRank([], 50)).toBeNull();
    expect(percentileNearestRank([10, 20, 30, 40], 50)).toBe(20);
    expect(percentileNearestRank([10, 20, 30, 40], 95)).toBe(40);
    expect(percentileNearestRank([10, 20, 30, 40], 25)).toBe(10);
    expect(percentileNearestRank([5], 50)).toBe(5);
    expect(percentileNearestRank([5], 100)).toBe(5);
    expect(() => percentileNearestRank([1], 0)).toThrow(/invalid percentile/);
    expect(() => percentileNearestRank([1], 101)).toThrow(/invalid percentile/);
  });

  it('keeps reported, estimated and unavailable usage separate', () => {
    const reportedUsage: UsageRecord = {
      inputTokens: usageReported(100, 'tokens'),
      outputTokens: usageReported(20, 'tokens'),
      totalTokens: usageReported(120, 'tokens'),
      requests: usageReported(2, 'requests'),
      costUsd: usageReported(0.01, 'USD'),
    };
    const estimatedUsage: UsageRecord = {
      inputTokens: { status: 'estimated', value: 50, unit: 'tokens', method: 'chars/4' },
      outputTokens: { status: 'estimated', value: 10, unit: 'tokens', method: 'chars/4' },
      totalTokens: { status: 'estimated', value: 60, unit: 'tokens', method: 'chars/4' },
      requests: { status: 'estimated', value: 1, unit: 'requests', method: 'requests logged by proxy' },
      costUsd: { status: 'estimated', value: 0.005, unit: 'USD', method: 'list price' },
    };
    const unavailableUsage: UsageRecord = {
      inputTokens: { status: 'unavailable', reason: 'provider omitted usage' },
      outputTokens: { status: 'unavailable', reason: 'provider omitted usage' },
      totalTokens: { status: 'unavailable', reason: 'provider omitted usage' },
      requests: { status: 'unavailable', reason: 'request count not logged' },
      costUsd: { status: 'unavailable', reason: 'pricing unavailable' },
    };
    const aggregate = aggregateUsage([
      makeRecord('guard-kiro-provider', [], { usage: reportedUsage }),
      makeRecord('ranker-regex-metachar', [], { usage: estimatedUsage }),
      makeRecord('clean-update-cli', [], { usage: unavailableUsage }),
    ]);

    expect(aggregate.inputTokens).toEqual({
      field: 'inputTokens',
      unit: 'tokens',
      reportedCount: 1,
      reportedTotal: 100,
      estimatedCount: 1,
      estimatedTotal: 50,
      unavailableCount: 1,
      unavailableReasons: ['provider omitted usage'],
    });
    expect(aggregate.requests).toEqual({
      field: 'requests',
      unit: 'requests',
      reportedCount: 1,
      reportedTotal: 2,
      estimatedCount: 1,
      estimatedTotal: 1,
      unavailableCount: 1,
      unavailableReasons: ['request count not logged'],
    });
    expect(aggregate.costUsd.reportedTotal).toBeCloseTo(0.01, 12);
    expect(aggregate.costUsd.estimatedTotal).toBeCloseTo(0.005, 12);
    expect(aggregate.costUsd.unavailableReasons).toEqual(['pricing unavailable']);
  });
});

describe('paired comparisons and report', () => {
  it('computes a deterministic paired bootstrap over completed defect cases', () => {
    const aKiro = kiroMatchFinding();
    const bKiro = kiroMatchFinding();
    const bRanker = rankerMatchFinding();
    const datasets = [
      dataset([
        makeRecord('guard-kiro-provider', [aKiro], { reviewer: reviewerA }),
        makeRecord('ranker-regex-metachar', [], { reviewer: reviewerA }),
      ], reviewerA),
      dataset([
        makeRecord('guard-kiro-provider', [bKiro], { reviewer: reviewerB }),
        makeRecord('ranker-regex-metachar', [bRanker], { reviewer: reviewerB }),
      ], reviewerB),
    ];
    const options = {
      cases: [kiro, ranker],
      baseline,
      datasets,
      generatedAt: '2026-01-01T00:00:00.000Z',
      bootstrapSeed: 42,
      bootstrapIterations: 200,
    };
    const report = buildReport(options);
    expect(report.reviewers.map((item) => item.reviewer.id)).toEqual(['reviewer-a', 'reviewer-b']);
    const comparison = report.pairedComparisons[0];
    expect(comparison.pair).toEqual(['reviewer-a', 'reviewer-b']);
    expect(comparison.status).toBe('computed');
    expect(comparison.pairedCaseIds).toEqual(['guard-kiro-provider', 'ranker-regex-metachar']);
    expect(comparison.perCase).toEqual([
      { caseId: 'guard-kiro-provider', reviewerA: 1, reviewerB: 1, difference: 0 },
      { caseId: 'ranker-regex-metachar', reviewerA: 0, reviewerB: 1, difference: 1 },
    ]);
    expect(comparison.iterations).toBe(200);
    expect(comparison.seed).toBe(42);
    expect(comparison.estimate).toBe(0.5);
    expect(comparison.ci95).not.toBeNull();
    expect(comparison.ci95!.low).toBeGreaterThanOrEqual(0);
    expect(comparison.ci95!.high).toBeLessThanOrEqual(1);
    expect(comparison.ci95!.low).toBeLessThanOrEqual(0.5);
    expect(comparison.ci95!.high).toBeGreaterThanOrEqual(0.5);

    const again = buildReport({ ...options, datasets: [...datasets].reverse() });
    expect(again.pairedComparisons).toEqual(report.pairedComparisons);

    const markdown = renderReportMarkdown(report);
    expect(markdown).toContain('## Paired comparisons');
    expect(markdown).toContain('estimate: +50.00%');
    expect(markdown).toContain('### Finding resolutions');
    expect(markdown).toContain('ranker-regex-metachar');
  });

  it('reports explicit statuses when paired comparison is not possible', () => {
    const noReviewers = buildReport({ cases: [kiro], baseline, datasets: [] });
    expect(noReviewers.pairedComparisons).toEqual([
      expect.objectContaining({ pair: [null, null], status: 'not_computed_no_reviewers', estimate: null }),
    ]);

    const single = buildReport({
      cases: [kiro],
      baseline,
      datasets: [dataset([makeRecord('guard-kiro-provider', [kiroMatchFinding()], { reviewer: reviewerA })], reviewerA)],
    });
    expect(single.pairedComparisons).toEqual([
      expect.objectContaining({ pair: ['reviewer-a', null], status: 'not_computed_single_reviewer' }),
    ]);

    const insufficient = buildReport({
      cases: [kiro, clean],
      baseline,
      datasets: [
        dataset([makeRecord('guard-kiro-provider', [kiroMatchFinding()], { reviewer: reviewerA })], reviewerA),
        dataset([makeRecord('clean-update-cli', [], { reviewer: reviewerB })], reviewerB),
      ],
    });
    expect(insufficient.pairedComparisons).toEqual([
      expect.objectContaining({
        pair: ['reviewer-a', 'reviewer-b'],
        status: 'not_computed_insufficient_pairs',
        pairedCaseIds: [],
        estimate: null,
      }),
    ]);
  });
});

describe('validation and authorization guards', () => {
  it('rejects snapshot mismatches, duplicate records and reviewer mismatches', () => {
    const badSnapshot = makeRecord('guard-kiro-provider');
    badSnapshot.snapshot.baseTreeSha256 = '0'.repeat(64);
    expect(validateReviewRecords([kiro], baseline, [badSnapshot])).toEqual([
      'fixture-reviewer/guard-kiro-provider: snapshot baseTreeSha256 does not match the pinned fixture',
    ]);
    expect(() => scoreReviewerDataset([kiro], baseline, dataset([badSnapshot]))).toThrow(/snapshot baseTreeSha256/);

    const unknownCase = { ...makeRecord('guard-kiro-provider'), caseId: 'not-a-case' };
    expect(() => scoreReviewerDataset([kiro], baseline, dataset([unknownCase]))).toThrow(/unknown case not-a-case/);

    expect(() => scoreReviewerDataset([kiro], baseline, dataset([
      makeRecord('guard-kiro-provider'),
      makeRecord('guard-kiro-provider'),
    ]))).toThrow(/duplicate raw record/);

    const wrongId = makeRecord('guard-kiro-provider', [], { reviewer: { ...reviewer, id: 'other' } });
    expect(() => scoreReviewerDataset([kiro], baseline, dataset([wrongId]))).toThrow(/reviewer\.id other/);

    const differentDescriptor = makeRecord('clean-update-cli', [], {
      reviewer: { ...reviewer, name: 'Different Name' },
    });
    expect(() => scoreReviewerDataset([kiro, clean], baseline, dataset([
      makeRecord('guard-kiro-provider'),
      differentDescriptor,
    ]))).toThrow(/different reviewer descriptor/);
  });

  it('rejects duplicate reviewer datasets and duplicate cases', () => {
    expect(() => buildReport({
      cases: [kiro],
      baseline,
      datasets: [dataset([]), dataset([])],
    })).toThrow(/duplicate reviewer dataset/);
    expect(() => buildReport({
      cases: [kiro, kiro],
      baseline,
      datasets: [],
    })).toThrow(/duplicate case id guard-kiro-provider/);
  });

  it('refuses live or paid inference without baseline authorization', () => {
    expect(() => buildReport({
      cases: [kiro],
      baseline,
      datasets: [],
      liveModelRunsPerformed: true,
    })).toThrow(/live model runs were performed without baseline authorization/);
    expect(() => buildReport({
      cases: [kiro],
      baseline,
      datasets: [],
      paidInferencePerformed: true,
    })).toThrow(/paid inference was performed without baseline authorization/);

    const authorized = {
      ...baseline,
      environment: { ...baseline.environment, liveModelRunsAuthorized: true },
    };
    const report = buildReport({
      cases: [kiro],
      baseline: authorized,
      datasets: [],
      liveModelRunsPerformed: true,
      paidInferencePerformed: true,
    });
    expect(report.authorization).toMatchObject({
      liveModelRunsAuthorized: true,
      liveModelRunsPerformed: true,
      paidInferencePerformed: true,
    });
  });

  it('derives live model and paid inference flags from datasets when omitted', () => {
    const externalReviewer: ReviewerDescriptor = {
      ...reviewer,
      id: 'external-model',
      name: 'External Model Reviewer',
      kind: 'external-model',
      model: 'example-model',
      modelVersion: '1.0',
      effort: 'default',
    };
    const paidRecord = makeRecord('guard-kiro-provider', [], {
      reviewer: externalReviewer,
      usage: {
        ...baseUsage(),
        costUsd: usageReported(0.02, 'USD'),
      },
    });
    expect(() => buildReport({
      cases: [kiro],
      baseline,
      datasets: [dataset([paidRecord], externalReviewer)],
    })).toThrow(/live model runs were performed without baseline authorization/);

    const authorized = {
      ...baseline,
      environment: { ...baseline.environment, liveModelRunsAuthorized: true },
    };
    const derived = buildReport({
      cases: [kiro],
      baseline: authorized,
      datasets: [dataset([paidRecord], externalReviewer)],
    });
    expect(derived.authorization).toMatchObject({
      liveModelRunsAuthorized: true,
      liveModelRunsPerformed: true,
      paidInferencePerformed: true,
    });

    const estimatedPaid = makeRecord('guard-kiro-provider', [], {
      usage: {
        ...baseUsage(),
        costUsd: { status: 'estimated', value: 0.01, unit: 'USD', method: 'list price' },
      },
    });
    expect(() => buildReport({
      cases: [kiro],
      baseline,
      datasets: [dataset([estimatedPaid])],
      paidInferencePerformed: false,
    })).toThrow(/paid inference was performed without baseline authorization/);
  });

  it('reports corpus-specific limitations for subset reports', () => {
    const subsetReport = buildReport({ cases: [kiro], baseline, datasets: [] });
    expect(subsetReport.limitations[0]).toContain(
      'Pilot corpus: 1 case covering 1 defect and 0 clean changes',
    );
  });

  it('marks whether a semantic Guard LLM reviewer is included in report scope', () => {
    const fixtureReport = buildReport({
      cases: [kiro],
      baseline,
      datasets: [dataset([makeRecord('guard-kiro-provider', [])])],
    });
    expect(fixtureReport.scope).toMatchObject({
      includedReviewerKinds: ['fixture'],
      semanticGuardReviewIncluded: false,
    });
    expect(fixtureReport.scope.note).toContain('not the semantic Guard LLM review baseline');
    expect(fixtureReport.limitations.join('\n')).toContain('No semantic Guard LLM baseline is included');

    const externalReviewer: ReviewerDescriptor = {
      ...reviewer,
      id: 'external-model',
      name: 'External Model Reviewer',
      kind: 'external-model',
      model: 'example-model',
      modelVersion: '1.0',
      effort: 'default',
    };
    const externalReport = buildReport({
      cases: [kiro],
      baseline: {
        ...baseline,
        environment: { ...baseline.environment, liveModelRunsAuthorized: true },
      },
      datasets: [dataset([makeRecord('guard-kiro-provider', [], { reviewer: externalReviewer })], externalReviewer)],
      liveModelRunsPerformed: true,
    });
    expect(externalReport.scope).toMatchObject({
      includedReviewerKinds: ['external-model'],
      semanticGuardReviewIncluded: true,
    });
    expect(externalReport.scope.note).toContain('includes at least one external-model reviewer');
    expect(externalReport.limitations.join('\n')).toContain('Semantic Guard LLM results are limited');
  });
});
