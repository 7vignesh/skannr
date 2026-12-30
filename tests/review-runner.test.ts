/**
 * R0.b offline fixture materialization, legacy Guard record normalization and
 * raw record / adjudication schema tests. No model or network call is made.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import {
  DEFAULT_REVIEW_ROOT as REVIEW_ROOT,
  loadAllCases,
  loadBaseline,
  type LoadedCase,
} from '../src/review-benchmark/corpus';
import { loadEvaluationProtocol, evaluationMetadataFor } from '../src/review-benchmark/protocol';
import {
  LEGACY_GUARD_REVIEWER_ID,
  expectedSnapshotDescriptor,
  legacyGuardReviewerDescriptor,
  legacyScannersOnlyUsage,
  materializeFixture,
  normalizeGuardViolations,
  readRepoPackageVersion,
  runLegacyGuardScannersOnly,
  treeDigest,
  writeCaseRecord,
} from '../src/review-benchmark/runner';
import {
  AdjudicationsFileSchema,
  RawReviewRecordSchema,
  loadAdjudications,
  loadRawRecord,
  loadRawRecords,
  writeAdjudications,
  type NormalizedFinding,
  type RawReviewRecord,
} from '../src/review-benchmark/records';
import type { GuardResult, Violation } from '../src/guard/types';
import type { RunOptions } from '../src/guard/review-runner';

const cases = loadAllCases();
const baseline = loadBaseline();
const protocol = loadEvaluationProtocol();
const scannersOnlyEvaluation = evaluationMetadataFor(protocol, 'scanners-only', 'deterministic-replay');
const byId = new Map(cases.map((loaded) => [loaded.manifest.id, loaded]));

function caseOf(id: string): LoadedCase {
  const loaded = byId.get(id);
  if (!loaded) throw new Error(`missing test case ${id}`);
  return loaded;
}

const reviewer = legacyGuardReviewerDescriptor('0.3.1');

function finding(overrides: Partial<NormalizedFinding> = {}): NormalizedFinding {
  return {
    id: 'finding-1',
    source: 'fixture',
    ruleId: 'rule-1',
    file: 'src/cli.ts',
    lineStart: 10,
    lineEnd: 12,
    severity: 'high',
    confidence: 1,
    message: 'finding message',
    evidence: 'quote',
    symbol: 'symbol',
    ...overrides,
  };
}

function baseRecord(overrides: Partial<RawReviewRecord> = {}): RawReviewRecord {
  const loaded = caseOf('agent-cli-forwarding');
  return {
    schemaVersion: 1,
    caseId: loaded.manifest.id,
    reviewer,
    evaluation: scannersOnlyEvaluation,
    snapshot: expectedSnapshotDescriptor(loaded, baseline),
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    durationMs: 1000,
    status: 'completed',
    failure: null,
    findings: [],
    usage: legacyScannersOnlyUsage(),
    rawOutput: { ok: true },
    ...overrides,
  };
}

describe('fixture materialization', () => {
  it('reconstructs a normal fixture and the additions-only fixture byte-for-byte', () => {
    for (const id of ['agent-cli-forwarding', 'clean-accuracy-harness']) {
      const loaded = caseOf(id);
      const materialized = materializeFixture(loaded, baseline);
      try {
        expect(materialized.snapshot).toEqual(expectedSnapshotDescriptor(loaded, baseline, REVIEW_ROOT));
        expect(treeDigest(materialized.dir)).toBe(materialized.snapshot.candidateTreeSha256);
        for (const rel of loaded.manifest.changedPaths) {
          expect(fs.existsSync(path.join(materialized.dir, ...rel.split('/')))).toBe(true);
        }
        const log = execFileSync('git', ['log', '--format=%s'], {
          cwd: materialized.dir,
          encoding: 'utf-8',
        }).trim().split('\n');
        expect(log).toEqual(['candidate', 'base']);
        const status = execFileSync('git', ['status', '--porcelain'], {
          cwd: materialized.dir,
          encoding: 'utf-8',
        });
        expect(status).toBe('');
      } finally {
        const dir = materialized.dir;
        materialized.cleanup();
        expect(fs.existsSync(dir)).toBe(false);
      }
    }
  });

  it('uses the pinned baseline and fixture files in the snapshot descriptor', () => {
    const loaded = caseOf('guard-kiro-provider');
    const snapshot = expectedSnapshotDescriptor(loaded, baseline);
    expect(snapshot.baselineCommit).toBe(baseline.commit);
    expect(snapshot.baseCommit).toBe(loaded.manifest.source.baseCommit);
    expect(snapshot.candidateCommit).toBe(loaded.manifest.source.candidateCommit);
    expect(snapshot.fixtureId).toBe(loaded.manifest.fixture.id);
    expect(snapshot.fixtureSha256).toBe(loaded.manifest.fixture.sha256);
    expect(snapshot.changedPaths).toEqual(loaded.manifest.changedPaths);
    expect(snapshot.requirements).toEqual(loaded.manifest.requirements);
  });
});

describe('legacy Guard normalization', () => {
  it('normalizes paths, line ranges, confidence and missing fields', () => {
    const violations: Violation[] = [
      {
        rule_id: '',
        file: './src\\nested\\file.ts',
        symbol: '',
        line_start: 5,
        line_end: 2,
        severity: 'high',
        confidence: 1.7,
        fixable: false,
        message: 'first',
        evidence: '',
        source: 'semgrep',
      },
      {
        rule_id: 'rule-2',
        file: 'src/b.ts',
        symbol: 'sym',
        line_start: 0,
        line_end: 4,
        severity: 'low',
        confidence: Number.NaN,
        fixable: true,
        message: 'second',
        evidence: 'ev',
      },
    ];
    expect(normalizeGuardViolations(violations)).toEqual([
      {
        id: 'finding-1',
        source: 'semgrep',
        ruleId: null,
        file: 'src/nested/file.ts',
        lineStart: 5,
        lineEnd: 5,
        severity: 'high',
        confidence: 1,
        message: 'first',
        evidence: null,
        symbol: null,
      },
      {
        id: 'finding-2',
        source: 'llm',
        ruleId: 'rule-2',
        file: 'src/b.ts',
        lineStart: null,
        lineEnd: null,
        severity: 'low',
        confidence: null,
        message: 'second',
        evidence: 'ev',
        symbol: 'sym',
      },
    ]);
  });

  it('describes the scanners-only reviewer as model-free and reports zero-cost usage', () => {
    const descriptor = legacyGuardReviewerDescriptor('0.3.1');
    expect(descriptor.id).toBe(LEGACY_GUARD_REVIEWER_ID);
    expect(descriptor.kind).toBe('legacy-guard-scanners-only');
    expect(descriptor.model).toBeNull();
    expect(descriptor.modelVersion).toBeNull();
    expect(descriptor.allowances.maxRequests).toBe(0);
    expect(descriptor.allowances.timeoutMs).toBeGreaterThan(0);
    const usage = legacyScannersOnlyUsage();
    expect(usage.inputTokens.status).toBe('unavailable');
    expect(usage.outputTokens.status).toBe('unavailable');
    expect(usage.totalTokens.status).toBe('unavailable');
    expect(usage.requests).toMatchObject({ status: 'reported', value: 0, unit: 'requests' });
    expect(usage.costUsd).toMatchObject({ status: 'reported', value: 0, unit: 'USD' });
    expect(readRepoPackageVersion()).toBe(baseline.package.version);
  });
});

describe('runLegacyGuardScannersOnly', () => {
  it('materializes a case, calls Guard scanners-only and records a completed record', async () => {
    const loaded = caseOf('agent-cli-forwarding');
    const calls: RunOptions[] = [];
    const tickStart = Date.parse('2026-01-02T03:04:05.000Z');
    let tick = tickStart;
    const now = (): number => {
      tick += 100;
      return tick;
    };
    const fakeResult: GuardResult = {
      response: {
        violations: [
          {
            rule_id: 'semgrep:rule',
            file: 'src/cli.ts',
            symbol: '',
            line_start: 12,
            line_end: 14,
            severity: 'high',
            confidence: 0.9,
            fixable: false,
            message: 'scanner message',
            evidence: 'const x = 1;',
            source: 'semgrep',
          },
        ],
        status: 'fail',
        summary: 'Scanners only, no AI review. 1 violation(s) found. Scanners run: semgrep.',
      },
      rulesUsed: [],
      symbolsReviewed: 0,
      durationMs: 5,
      scanners: { ran: ['semgrep'], skipped: [] },
      reviewMode: 'scanners-only',
    };

    const record = await runLegacyGuardScannersOnly(loaded, {
      baseline,
      now,
      runReview: async (options) => {
        calls.push(options);
        expect(fs.existsSync(path.join(options.root, 'src', 'cli.ts'))).toBe(true);
        expect(fs.readFileSync(path.join(options.root, 'src', 'cli.ts'), 'utf-8')).toContain('agent');
        return fakeResult;
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ baseRef: 'HEAD~1', scannersOnly: true });
    expect(calls[0].diffContent).toBe(
      fs.readFileSync(path.join(REVIEW_ROOT, loaded.manifest.fixture.candidatePatch), 'utf-8'),
    );
    expect(fs.existsSync(calls[0].root)).toBe(false);

    expect(record.status).toBe('completed');
    expect(record.failure).toBeNull();
    expect(record.caseId).toBe(loaded.manifest.id);
    expect(record.reviewer).toEqual(legacyGuardReviewerDescriptor(baseline.package.version));
    expect(record.snapshot).toEqual(expectedSnapshotDescriptor(loaded, baseline, REVIEW_ROOT));
    expect(record.startedAt).toBe(new Date(tickStart + 100).toISOString());
    expect(record.finishedAt).toBe(new Date(tickStart + 200).toISOString());
    expect(record.durationMs).toBe(100);
    expect(record.findings).toEqual(normalizeGuardViolations(fakeResult.response.violations));
    expect(record.usage).toEqual(legacyScannersOnlyUsage());
    expect(record.rawOutput).toEqual(fakeResult);
    expect(RawReviewRecordSchema.parse(record)).toEqual(record);
  });

  it('records reviewer failures as failed records and cleans up the fixture', async () => {
    const loaded = caseOf('clean-accuracy-harness');
    const tickStart = Date.parse('2026-02-03T04:05:06.000Z');
    let tick = tickStart;
    const now = (): number => {
      tick += 250;
      return tick;
    };
    let tempRoot = '';
    const record = await runLegacyGuardScannersOnly(loaded, {
      baseline,
      now,
      runReview: async (options) => {
        tempRoot = options.root;
        throw new Error('guard exploded\nsecond line of detail');
      },
    });

    expect(tempRoot).not.toBe('');
    expect(fs.existsSync(tempRoot)).toBe(false);
    expect(record.status).toBe('failed');
    expect(record.failure).toEqual({ stage: 'guard', reason: 'guard exploded' });
    expect(record.findings).toEqual([]);
    expect(record.rawOutput).toBeNull();
    expect(record.durationMs).toBe(250);
    expect(record.usage).toEqual(legacyScannersOnlyUsage());
    expect(RawReviewRecordSchema.parse(record)).toEqual(record);
  });
});

describe('raw record and adjudication I/O', () => {
  it('writes and loads records and adjudications with schema validation', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-review-record-'));
    try {
      const record = baseRecord({ findings: [finding()] });
      const file = writeCaseRecord(tmp, record);
      expect(file).toBe(path.join(tmp, 'agent-cli-forwarding.json'));
      expect(loadRawRecord(file)).toEqual(record);
      expect(loadRawRecords(tmp)).toEqual([record]);
      expect(loadRawRecords(path.join(tmp, 'missing'))).toEqual([]);

      const adjudications = {
        schemaVersion: 1 as const,
        reviewerId: LEGACY_GUARD_REVIEWER_ID,
        adjudications: [
          {
            caseId: 'agent-cli-forwarding',
            findingId: 'finding-1',
            decision: 'false_positive' as const,
            defectId: null,
            note: 'not a defect',
            adjudicatedBy: 'reviewer',
            adjudicatedAt: '2026-12-28',
          },
        ],
      };
      const adjFile = path.join(tmp, 'adjudications.json');
      writeAdjudications(adjFile, adjudications);
      expect(loadAdjudications(adjFile)).toEqual(adjudications);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects malformed usage statuses and record invariants', () => {
    const invalidUsage = [
      {
        status: 'reported',
        value: 1,
        unit: 'tokens',
      },
      {
        status: 'reported',
        value: 1,
        unit: 'tokens',
        source: 's',
        method: 'm',
      },
      {
        status: 'estimated',
        value: 1,
        unit: 'tokens',
        method: 'm',
        source: 's',
      },
      {
        status: 'estimated',
        value: 1,
        unit: 'tokens',
      },
      {
        status: 'unavailable',
        reason: 'missing',
        value: 0,
      },
      {
        status: 'unavailable',
      },
    ];
    for (const usage of invalidUsage) {
      const record = baseRecord({
        usage: { ...legacyScannersOnlyUsage(), inputTokens: usage as never },
      });
      expect(RawReviewRecordSchema.safeParse(record).success).toBe(false);
    }

    expect(RawReviewRecordSchema.safeParse(baseRecord({ status: 'completed', failure: { stage: 's', reason: 'r' } })).success).toBe(false);
    expect(RawReviewRecordSchema.safeParse(baseRecord({ status: 'failed', failure: null })).success).toBe(false);
    expect(RawReviewRecordSchema.safeParse(baseRecord({ durationMs: -1 })).success).toBe(false);
    expect(RawReviewRecordSchema.safeParse(baseRecord({
      startedAt: '2026-01-01T00:00:02.000Z',
      finishedAt: '2026-01-01T00:00:01.000Z',
    })).success).toBe(false);
    expect(RawReviewRecordSchema.safeParse(baseRecord({
      findings: [finding({ id: 'same' }), finding({ id: 'same', lineStart: 20, lineEnd: 20 })],
    })).success).toBe(false);
    expect(RawReviewRecordSchema.safeParse(baseRecord({
      findings: [finding({ lineStart: 5, lineEnd: 4 })],
    })).success).toBe(false);
    expect(RawReviewRecordSchema.safeParse(baseRecord({
      findings: [finding({ lineStart: null, lineEnd: 4 })],
    })).success).toBe(false);
    expect(RawReviewRecordSchema.safeParse(baseRecord({
      usage: {
        ...legacyScannersOnlyUsage(),
        inputTokens: { status: 'reported', value: 1, unit: 'requests', source: 's' },
      },
    })).success).toBe(false);
    expect(RawReviewRecordSchema.safeParse({
      ...baseRecord(),
      reviewer: { ...reviewer, kind: 'external-model', model: null },
    }).success).toBe(false);
    expect(RawReviewRecordSchema.safeParse({
      ...baseRecord(),
      reviewer: { ...reviewer, model: 'a-model' },
    }).success).toBe(false);
    expect(RawReviewRecordSchema.safeParse({ ...baseRecord(), extra: true }).success).toBe(false);
  });

  it('rejects malformed adjudication files', () => {
    const base = {
      schemaVersion: 1 as const,
      reviewerId: LEGACY_GUARD_REVIEWER_ID,
    };
    const adjudication = {
      caseId: 'agent-cli-forwarding',
      findingId: 'f1',
      decision: 'duplicate' as const,
      defectId: null,
      note: 'duplicate',
      adjudicatedBy: 'reviewer',
      adjudicatedAt: '2026-12-28',
    };
    expect(AdjudicationsFileSchema.safeParse({ ...base, adjudications: [adjudication] }).success).toBe(false);
    expect(AdjudicationsFileSchema.safeParse({
      ...base,
      adjudications: [{ ...adjudication, decision: 'false_positive', defectId: 'some-defect' }],
    }).success).toBe(false);
    expect(AdjudicationsFileSchema.safeParse({
      ...base,
      adjudications: [
        { ...adjudication, decision: 'false_positive' },
        { ...adjudication, decision: 'out_of_scope' },
      ],
    }).success).toBe(false);
    expect(AdjudicationsFileSchema.safeParse({
      ...base,
      adjudications: [{ ...adjudication, adjudicatedAt: '28-12-2026' }],
    }).success).toBe(false);
  });
});
