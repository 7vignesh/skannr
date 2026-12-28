/**
 * R3.b-1 (#119): deterministic ReviewReportV1 completeness/verdict derivation
 * and schema contract tests. No CLI or model call is involved here.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import {
  ReviewReportV1Schema,
  buildReviewReport,
  buildReportRefs,
  deriveCompleteness,
  deriveModelStatus,
  deriveVerdict,
  exitCodeForVerdict,
  isBlockingViolation,
  VERIFICATION_NOTE,
} from '../src/guard/review/report';
import { captureStagedSnapshot, captureRangeSnapshot } from '../src/guard/review/snapshot';
import type { ReviewCoverage, Violation } from '../src/guard/types';

function git(repo: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd: repo,
    stdio: 'ignore',
    windowsHide: true,
  });
}

function coverage(partial: Partial<Omit<ReviewCoverage, 'counts'>> & { counts?: Partial<ReviewCoverage['counts']> } = {}): ReviewCoverage {
  const base: ReviewCoverage = {
    complete: true,
    counts: {
      totalHunks: 1,
      reviewedHunks: 1,
      excludedHunks: 0,
      incompleteHunks: 0,
      totalUnits: 1,
      reviewedUnits: 1,
      excludedFiles: 0,
    },
    hunks: [{
      id: 'src/a.ts#hunk-1',
      file: 'src/a.ts',
      status: 'reviewed',
      unitIds: ['src/a.ts::symbol:f#part-1'],
    }],
    excluded: [],
    reviewed: [],
    incomplete: [],
  };
  return {
    ...base,
    ...partial,
    counts: { ...base.counts, ...(partial.counts ?? {}) },
  };
}

function violation(overrides: Partial<Violation> = {}): Violation {
  return {
    rule_id: 'gitleaks:secret',
    file: 'src/a.ts',
    symbol: '',
    line_start: 1,
    line_end: 1,
    severity: 'critical',
    confidence: 0.9,
    fixable: false,
    message: 'secret',
    source: 'gitleaks',
    ...overrides,
  };
}

describe('ReviewReportV1 completeness and verdict derivation (R3.b-1)', () => {
  const repos: string[] = [];
  afterEach(() => {
    for (const repo of repos.splice(0)) fs.rmSync(repo, { recursive: true, force: true });
  });

  it('derives complete/partial/unavailable conservatively, excluding excluded hunks', () => {
    expect(deriveCompleteness({
      coverage: coverage({ counts: { excludedHunks: 2 } }),
      hadReviewableUnits: true,
      reviewedUnits: 1,
    }).completeness).toBe('complete');

    expect(deriveCompleteness({
      coverage: coverage({
        complete: false,
        counts: { totalHunks: 2, reviewedHunks: 1, incompleteHunks: 1, totalUnits: 2, reviewedUnits: 1 },
      }),
      hadReviewableUnits: true,
      reviewedUnits: 1,
    }).completeness).toBe('partial');

    expect(deriveCompleteness({
      coverage: coverage({
        complete: false,
        counts: { totalHunks: 1, reviewedHunks: 0, incompleteHunks: 1, totalUnits: 1, reviewedUnits: 0 },
      }),
      hadReviewableUnits: true,
      reviewedUnits: 0,
    }).completeness).toBe('unavailable');

    expect(deriveCompleteness({
      coverage: coverage({
        counts: { totalHunks: 0, reviewedHunks: 0, totalUnits: 0, reviewedUnits: 0 },
      }),
      hadReviewableUnits: false,
      reviewedUnits: 0,
    }).completeness).toBe('complete');

    expect(deriveCompleteness({
      coverage: coverage({
        complete: false,
        counts: { totalHunks: 1, reviewedHunks: 0, incompleteHunks: 1, totalUnits: 0, reviewedUnits: 0 },
      }),
      hadReviewableUnits: false,
      reviewedUnits: 0,
    }).completeness).toBe('unavailable');

    expect(deriveCompleteness({
      coverage: coverage({}),
      hadReviewableUnits: true,
      reviewedUnits: 0,
      modelError: 'provider down',
    }).completeness).toBe('unavailable');
  });

  it('maps verdicts: scanner blockers win, uncertainty needs review, complete clean passes', () => {
    expect(deriveVerdict({
      scannerFindings: [violation()],
      findingsCount: 0,
      rejectedCandidates: 0,
      completeness: 'unavailable',
      modelError: 'down',
    }).verdict).toBe('changes_required');

    expect(deriveVerdict({
      scannerFindings: [violation({ severity: 'medium', confidence: 0.9 })],
      findingsCount: 0,
      rejectedCandidates: 0,
      completeness: 'complete',
    }).verdict).toBe('pass');

    expect(deriveVerdict({
      scannerFindings: [],
      findingsCount: 1,
      rejectedCandidates: 0,
      completeness: 'complete',
    }).verdict).toBe('needs_review');

    expect(deriveVerdict({
      scannerFindings: [],
      findingsCount: 0,
      rejectedCandidates: 1,
      completeness: 'complete',
    }).verdict).toBe('needs_review');

    expect(deriveVerdict({
      scannerFindings: [],
      findingsCount: 0,
      rejectedCandidates: 0,
      completeness: 'partial',
    }).verdict).toBe('needs_review');

    const pass = deriveVerdict({
      scannerFindings: [],
      findingsCount: 0,
      rejectedCandidates: 0,
      completeness: 'complete',
    });
    expect(pass.verdict).toBe('pass');
    expect(pass.reason).toMatch(/no blocker detected/i);
    expect(pass.reason).toMatch(/does not claim semantic confirmation/i);
  });

  it('maps exit codes and model status deterministically', () => {
    expect(exitCodeForVerdict('pass')).toBe(0);
    expect(exitCodeForVerdict('changes_required')).toBe(1);
    expect(exitCodeForVerdict('needs_review')).toBe(2);

    expect(deriveModelStatus({ hadReviewableUnits: false, reviewedUnits: 0 }).status).toBe('not_called');
    expect(deriveModelStatus({ hadReviewableUnits: true, reviewedUnits: 0 }).status).toBe('not_called');
    expect(deriveModelStatus({ hadReviewableUnits: true, reviewedUnits: 1 }).status).toBe('completed');
    expect(deriveModelStatus({ hadReviewableUnits: true, reviewedUnits: 1, modelError: 'x' }).status).toBe('partial');
    expect(deriveModelStatus({ hadReviewableUnits: true, reviewedUnits: 0, modelError: 'x' }).status).toBe('unavailable');

    expect(isBlockingViolation(violation())).toBe(true);
    expect(isBlockingViolation(violation({ confidence: 0.69 }))).toBe(false);
  });

  it('builds immutable staged/range refs and validates the strict report schema', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-report-'));
    repos.push(repo);
    git(repo, 'init');
    git(repo, 'config', 'user.email', 't@t.local');
    git(repo, 'config', 'user.name', 't');
    fs.mkdirSync(path.join(repo, 'src'));
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export function f() {\n  return 1;\n}\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'base');
    const baseHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf-8' }).trim();
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export function f() {\n  return 2;\n}\n');
    git(repo, 'add', '-A');
    const staged = captureStagedSnapshot(repo);
    const stagedRefs = buildReportRefs(staged);
    expect(stagedRefs.base).toMatchObject({ kind: 'commit', sha: baseHead, treeSha: staged.identity.oldTreeSha });
    expect(stagedRefs.head).toMatchObject({ kind: 'index', treeSha: staged.identity.newTreeSha });

    git(repo, 'commit', '-m', 'change');
    git(repo, 'branch', 'base-from', baseHead);
    const range = captureRangeSnapshot(repo, 'base-from');
    const refs = buildReportRefs(range);
    expect(refs.base).toMatchObject({ kind: 'commit', ref: 'base-from', sha: baseHead, treeSha: range.identity.oldTreeSha });
    expect(refs.head).toMatchObject({ kind: 'commit', sha: range.identity.headSha, treeSha: range.identity.newTreeSha });

    const report = buildReviewReport({
      snapshot: staged,
      hunkDispositions: [],
      excludedFiles: [],
      completeness: 'complete',
      completenessReason: 'all reviewed',
      verdict: 'pass',
      verdictReason: 'no blocker detected',
      findings: [],
      rejectedCandidates: [],
      deduplicatedCandidates: 0,
      scannerFindings: [],
      usage: {
        requests: 1,
        estimatedInputTokens: 100,
        providerUsageAvailable: false,
        providerUsageComplete: false,
        source: 'estimated',
        note: 'estimated',
      },
      durationMs: 12,
      model: { status: 'completed' },
    });
    expect(report.schemaVersion).toBe(1);
    expect(report.verification).toEqual({
      evidence: 'snapshot_validated',
      semantic: 'not_performed',
      note: VERIFICATION_NOTE,
    });
    const parsed = ReviewReportV1Schema.safeParse(report);
    expect(parsed.success).toBe(true);
  });
});
