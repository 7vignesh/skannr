/**
 * R0.b committed baseline report and raw record replay tests.
 *
 * These tests validate the checked-in offline legacy Guard scanners-only raw
 * records, recompute the report from them deterministically, and exercise the
 * baseline script in a temporary copy of the corpus. No model or network call
 * is made.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  DEFAULT_REVIEW_ROOT,
  listCaseIds,
  loadAllCases,
  loadBaseline,
} from '../src/review-benchmark/corpus';
import {
  LEGACY_GUARD_REVIEWER_ID,
  legacyGuardReviewerDescriptor,
} from '../src/review-benchmark/runner';
import {
  loadRawRecords,
  writeAdjudications,
  writeRawRecord,
} from '../src/review-benchmark/records';
import {
  buildReport,
  validateReviewRecords,
  type BaselineReport,
} from '../src/review-benchmark/scoring';
import { renderReportMarkdown } from '../src/review-benchmark/report';
import { loadEvaluationProtocol, evaluationMetadataFor } from '../src/review-benchmark/protocol';
import {
  loadReviewerDatasets,
  parseArgs,
  runBaseline,
} from '../benchmarks/review-baseline';
import type { GuardResult } from '../src/guard/types';

const root = DEFAULT_REVIEW_ROOT;
const baseline = loadBaseline(root);
const cases = loadAllCases(root);
const recordsDir = path.join(root, 'records', LEGACY_GUARD_REVIEWER_ID);
const records = loadRawRecords(recordsDir);
const committedReport = JSON.parse(
  fs.readFileSync(path.join(root, 'reports', 'baseline.json'), 'utf-8'),
) as BaselineReport;
const committedMarkdown = fs.readFileSync(path.join(root, 'reports', 'baseline.md'), 'utf-8');

function copyCorpus(): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-review-baseline-'));
  fs.cpSync(root, tmp, { recursive: true });
  return tmp;
}

describe('committed legacy Guard raw records', () => {
  it('cover every case with the pinned snapshot and scanners-only metadata', () => {
    expect(listCaseIds(root)).toHaveLength(11);
    expect(records).toHaveLength(11);
    expect(records.map((record) => record.caseId)).toEqual(listCaseIds(root));
    expect(validateReviewRecords(cases, baseline, records, root)).toEqual([]);

    const expectedReviewer = legacyGuardReviewerDescriptor(baseline.package.version);
    for (const record of records) {
      expect(record.status).toBe('completed');
      expect(record.failure).toBeNull();
      expect(record.reviewer).toEqual(expectedReviewer);
      expect(record.reviewer.model).toBeNull();
      expect(record.reviewer.kind).toBe('legacy-guard-scanners-only');
      expect(record.snapshot.baselineCommit).toBe(baseline.commit);
      expect(record.findings).toEqual([]);

      expect(record.usage.inputTokens.status).toBe('unavailable');
      expect(record.usage.outputTokens.status).toBe('unavailable');
      expect(record.usage.totalTokens.status).toBe('unavailable');
      expect(record.usage.requests).toMatchObject({ status: 'reported', value: 0, unit: 'requests' });
      expect(record.usage.costUsd).toMatchObject({ status: 'reported', value: 0, unit: 'USD' });

      const raw = record.rawOutput as GuardResult;
      expect(raw.reviewMode).toBe('scanners-only');
      expect(raw.response.summary).toContain('Scanners only, no AI review.');
      expect(raw.response.violations).toEqual([]);
      expect(raw.scanners).toBeDefined();
      expect(raw.scanners?.ran).toEqual([]);
      expect(raw.scanners?.skipped.length).toBeGreaterThan(0);

      expect(Date.parse(record.finishedAt)).toBeGreaterThanOrEqual(Date.parse(record.startedAt));
      expect(record.durationMs).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('committed baseline report', () => {
  it('recomputes exactly from the committed raw records', () => {
    const datasets = loadReviewerDatasets(root);
    expect(datasets).toHaveLength(1);
    expect(datasets[0].reviewer).toEqual(legacyGuardReviewerDescriptor(baseline.package.version));
    expect(datasets[0].records).toEqual(records);
    expect(datasets[0].adjudications).toBeUndefined();

    const recomputed = buildReport({
      cases,
      baseline,
      datasets,
      generatedAt: committedReport.generatedAt,
      root,
    });
    expect(recomputed).toEqual(committedReport);
    expect(renderReportMarkdown(committedReport)).toBe(committedMarkdown);
  });

  it('pins corpus composition, legacy metrics, usage categories and authorization', () => {
    expect(committedReport.schemaVersion).toBe(1);
    expect(committedReport.baseline).toEqual({
      commit: baseline.commit,
      packageVersion: baseline.package.version,
      license: baseline.license,
    });
    expect(committedReport.corpus).toEqual({
      caseCount: 11,
      defectCaseCount: 7,
      cleanCaseCount: 4,
      defectCount: 11,
      severeDefectCount: 6,
      severeDefinition: 'high+critical',
      splits: {
        development: { cases: 2, defectCases: 1, cleanCases: 1, defects: 4, severeDefects: 2 },
        calibration: { cases: 4, defectCases: 3, cleanCases: 1, defects: 3, severeDefects: 2 },
        holdout: { cases: 5, defectCases: 3, cleanCases: 2, defects: 4, severeDefects: 2 },
      },
    });
    expect(committedReport.authorization).toMatchObject({
      liveModelRunsAuthorized: false,
      liveModelRunsPerformed: false,
      paidInferencePerformed: false,
    });
    expect(committedReport.authorization.notes.join('\n')).toContain('no model or paid API call');
    expect(committedReport.scope).toMatchObject({
      includedReviewerKinds: ['legacy-guard-scanners-only'],
      semanticGuardReviewIncluded: false,
    });
    expect(committedReport.scope.note).toContain('not the semantic Guard LLM review baseline');

    expect(committedReport.reviewers).toHaveLength(1);
    const reviewer = committedReport.reviewers[0];
    expect(reviewer.reviewer.id).toBe(LEGACY_GUARD_REVIEWER_ID);
    expect(reviewer.reviewer.kind).toBe('legacy-guard-scanners-only');
    expect(reviewer.reviewer.model).toBeNull();
    expect(reviewer.coverage).toMatchObject({
      totalCases: 11,
      completedCases: 11,
      failedCases: 0,
      incompleteCases: 0,
      missingCases: 0,
      value: 1,
    });
    expect(reviewer.denominator).toEqual({
      cases: 11,
      completedCases: 11,
      defectCases: 7,
      defectCasesCompleted: 7,
      defects: 11,
      severeDefects: 6,
      cleanCases: 4,
      cleanCasesCompleted: 4,
    });
    expect(reviewer.metrics.defectRecall).toMatchObject({ numerator: 0, denominator: 11, value: 0 });
    expect(reviewer.metrics.defectRecall.wilson95).toMatchObject({
      method: 'wilson',
      confidence: '95%',
      z: 1.96,
    });
    expect(reviewer.metrics.severeDefectRecall).toMatchObject({ numerator: 0, denominator: 6, value: 0 });
    expect(reviewer.metrics.findingPrecision).toEqual({
      truePositives: 0,
      confirmedFalsePositives: 0,
      pendingClaims: 0,
      evaluatedFindings: 0,
      duplicates: 0,
      outOfScope: 0,
      newTrueDefects: 0,
      value: null,
      wilson95: null,
    });
    expect(reviewer.metrics.cleanNoise).toEqual({
      cleanCasesExpected: 4,
      cleanCasesCompleted: 4,
      actionableFindings: 0,
      confirmedFalsePositives: 0,
      pendingClaims: 0,
      perCleanPr: 0,
      perExpectedCleanPr: 0,
    });
    expect(reviewer.metrics.attribution).toEqual({
      mappedMatchedFindings: 0,
      attributedMatchedFindings: 0,
      value: null,
      wilson95: null,
    });
    expect(reviewer.metrics.completeness).toEqual({
      findingsTotal: 0,
      findingsResolved: 0,
      findingsPending: 0,
      findingResolutionRatio: null,
      casesScoredComplete: 11,
      casesScoredIncomplete: 0,
      caseCompletenessRatio: 1,
    });
    expect(reviewer.metrics.latencyMs.sampleCount).toBe(11);
    expect(reviewer.metrics.latencyMs.p50).not.toBeNull();
    expect(reviewer.metrics.latencyMs.p95).not.toBeNull();

    expect(reviewer.metrics.usage.inputTokens).toMatchObject({
      reportedCount: 0,
      reportedTotal: null,
      estimatedCount: 0,
      estimatedTotal: null,
      unavailableCount: 11,
    });
    expect(reviewer.metrics.usage.inputTokens.unavailableReasons).toEqual([
      'legacy Guard scanners-only path makes no model call and reports no token usage',
    ]);
    expect(reviewer.metrics.usage.totalTokens.unavailableCount).toBe(11);
    expect(reviewer.metrics.usage.requests).toMatchObject({
      reportedCount: 11,
      reportedTotal: 0,
      estimatedCount: 0,
      estimatedTotal: null,
      unavailableCount: 0,
    });
    expect(reviewer.metrics.usage.costUsd).toMatchObject({
      reportedCount: 11,
      reportedTotal: 0,
      estimatedCount: 0,
      estimatedTotal: null,
      unavailableCount: 0,
    });
    expect(reviewer.failures).toEqual([]);
    expect(reviewer.cases).toHaveLength(11);
    const guardCore = reviewer.cases.find((outcome) => outcome.caseId === 'guard-core-symbol-review');
    expect(guardCore).toMatchObject({
      split: 'development',
      verdict: 'defect',
      recordStatus: 'completed',
      matchedDefects: 0,
      defectCount: 4,
      severeMatchedDefects: 0,
      severeDefectCount: 2,
      scoringStatus: 'complete',
    });

    expect(committedReport.pairedComparisons).toEqual([
      expect.objectContaining({
        pair: [LEGACY_GUARD_REVIEWER_ID, null],
        status: 'not_computed_single_reviewer',
        pairedCaseIds: [],
        estimate: null,
        ci95: null,
      }),
    ]);
    expect(committedReport.limitations.join('\n')).toContain('Pilot corpus: 11 cases');
  });

  it('renders the same report as deterministic Markdown with honest usage and limitations', () => {
    expect(committedMarkdown).toContain('# Guard review-quality baseline report (R0)');
    expect(committedMarkdown).toContain(`Generated at \`${committedReport.generatedAt}\``);
    expect(committedMarkdown).toContain('live model runs authorized: `false`');
    expect(committedMarkdown).toContain('live model runs performed: `false`');
    expect(committedMarkdown).toContain('paid inference performed: `false`');
    expect(committedMarkdown).toContain('## Scope');
    expect(committedMarkdown).toContain('included reviewer kinds: `legacy-guard-scanners-only`');
    expect(committedMarkdown).toContain('semantic Guard LLM review included: `false`');
    expect(committedMarkdown).toContain('not the semantic Guard LLM review baseline');
    expect(committedMarkdown).toContain(
      '11 cases (7 defect cases, 4 clean cases) covering 11 defects, 6 severe (high+critical).',
    );
    expect(committedMarkdown).toContain('## Reviewer: `legacy-guard-scanners-only`');
    expect(committedMarkdown).toContain('| Defect recall | 0.0% (0/11) |');
    expect(committedMarkdown).toContain('| Severe defect recall (high+critical) | 0.0% (0/6) |');
    expect(committedMarkdown).toContain(
      'Reported, estimated and unavailable values are kept separate; unavailable is never treated as zero.',
    );
    expect(committedMarkdown).toContain(
      'legacy Guard scanners-only path makes no model call and reports no token usage',
    );
    expect(committedMarkdown).toContain('No failed, incomplete or missing records.');
    expect(committedMarkdown).toContain('status: `not_computed_single_reviewer`');
    expect(committedMarkdown).toContain('## Limitations');
    expect(committedMarkdown).toContain('humanConfirmed is false');
    expect(committedMarkdown).not.toContain('paid inference performed: `true`');
  });
});

describe('review baseline script', () => {
  it('parses CLI arguments', () => {
    expect(parseArgs([])).toEqual({ root: undefined, reportOnly: false, replay: false, help: false });
    expect(parseArgs(['--report-only'])).toEqual({ root: undefined, reportOnly: true, replay: false, help: false });
    expect(parseArgs(['--replay'])).toEqual({ root: undefined, reportOnly: false, replay: true, help: false });
    expect(parseArgs(['--root', '/tmp/review', '--help'])).toEqual({
      root: '/tmp/review',
      reportOnly: false,
      replay: false,
      help: true,
    });
    expect(() => parseArgs(['--replay', '--report-only'])).toThrow(/cannot be combined/);
    expect(() => parseArgs(['--root'])).toThrow(/--root requires a directory/);
    expect(() => parseArgs(['--root', '--report-only'])).toThrow(/--root requires a directory/);
    expect(() => parseArgs(['--unknown'])).toThrow(/Unknown argument/);
  });

  it('runs the legacy reviewer and reproduces the same report in report-only mode', async () => {
    const tmp = copyCorpus();
    try {
      let tick = Date.parse('2026-01-01T00:00:00.000Z');
      const now = (): number => {
        tick += 5;
        return tick;
      };
      const fakeReview = async (): Promise<GuardResult> => ({
        response: {
          violations: [],
          status: 'pass',
          summary: 'Scanners only, no AI review. No scanner findings. No scanner could run.',
        },
        rulesUsed: [],
        symbolsReviewed: 0,
        durationMs: 1,
        scanners: { ran: [], skipped: [{ name: 'gitleaks', reason: 'not installed' }] },
        reviewMode: 'scanners-only',
      });
      const messages: string[] = [];
      const first = await runBaseline({
        root: tmp,
        generatedAt: '2026-01-01T00:00:00.000Z',
        now,
        runReview: fakeReview,
        log: (message) => messages.push(message),
      });
      expect(first.recordsWritten).toHaveLength(11);
      for (const file of first.recordsWritten) {
        expect(fs.existsSync(file)).toBe(true);
      }
      expect(messages.some((message) => message.startsWith('agent-cli-forwarding: completed, 0 finding(s)')))
        .toBe(true);
      expect(messages.some((message) => message.includes('Wrote reports/baseline.json'))).toBe(true);
      expect(first.report.authorization).toMatchObject({
        liveModelRunsAuthorized: false,
        liveModelRunsPerformed: false,
        paidInferencePerformed: false,
      });
      expect(first.report.reviewers).toHaveLength(1);
      expect(first.report.reviewers[0].reviewer.id).toBe(LEGACY_GUARD_REVIEWER_ID);
      expect(first.report.reviewers[0].coverage.completedCases).toBe(11);
      expect(first.report.reviewers[0].metrics.defectRecall).toMatchObject({ numerator: 0, denominator: 11 });
      expect(first.report.reviewers[0].metrics.latencyMs).toEqual({
        sampleCount: 11,
        p50: 5,
        p95: 5,
      });
      expect(loadReviewerDatasets(tmp)).toHaveLength(1);

      const second = await runBaseline({
        root: tmp,
        reportOnly: true,
        generatedAt: '2026-01-01T00:00:00.000Z',
      });
      expect(second.recordsWritten).toEqual([]);
      expect(second.report).toEqual(first.report);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects unauthorized paid inference found in loaded records including estimates', async () => {
    const tmp = copyCorpus();
    try {
      const source = records[0];
      const reviewer = {
        ...source.reviewer,
        id: 'paid-fixture',
        name: 'Paid Fixture Reviewer',
        kind: 'fixture' as const,
        model: null,
        modelVersion: null,
      };
      writeRawRecord(path.join(tmp, 'records', 'paid-fixture', `${source.caseId}.json`), {
        ...source,
        reviewer,
        evaluation: evaluationMetadataFor(
          loadEvaluationProtocol(tmp),
          'rules',
          'deterministic-replay',
        ),
        usage: {
          ...source.usage,
          costUsd: { status: 'estimated', value: 0.01, unit: 'USD', method: 'list price' },
        },
      });
      await expect(runBaseline({ root: tmp, reportOnly: true }))
        .rejects.toThrow(/paid inference was performed without baseline authorization/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects inconsistent record directories and adjudication reviewer ids', () => {
    const record = records[0];
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-review-empty-'));
    try {
      expect(loadReviewerDatasets(empty)).toEqual([]);

      writeRawRecord(path.join(empty, 'records', 'nested', `${record.caseId}.json`), record);
      expect(() => loadReviewerDatasets(empty)).toThrow(/expected "nested"/);

      const siblingDir = path.join(empty, 'records', LEGACY_GUARD_REVIEWER_ID);
      writeRawRecord(path.join(siblingDir, 'a.json'), record);
      writeRawRecord(path.join(siblingDir, 'b.json'), {
        ...record,
        caseId: 'other-case',
        reviewer: { ...record.reviewer, name: 'Different Reviewer' },
      });
      expect(() => loadReviewerDatasets(empty)).toThrow(/reviewer descriptor/);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }

    const adjRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-review-adj-'));
    try {
      writeRawRecord(
        path.join(adjRoot, 'records', LEGACY_GUARD_REVIEWER_ID, `${record.caseId}.json`),
        record,
      );
      writeAdjudications(path.join(adjRoot, 'adjudications', `${LEGACY_GUARD_REVIEWER_ID}.json`), {
        schemaVersion: 1,
        reviewerId: 'wrong-reviewer',
        adjudications: [],
      });
      expect(() => loadReviewerDatasets(adjRoot)).toThrow(/declares reviewerId "wrong-reviewer"/);
    } finally {
      fs.rmSync(adjRoot, { recursive: true, force: true });
    }
  });
});
