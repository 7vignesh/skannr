/**
 * Calibration archive preservation and unmatched-finding adjudication queue tests.
 * Deterministic only: no model/provider calls or network access.
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  auditCalibrationText,
  buildUnmatchedAdjudicationQueue,
  sha256File,
  validateUnmatchedAdjudicationQueue,
  verifyCalibrationArchive,
  type CalibrationArchiveManifest,
} from '../src/review-benchmark/calibration-adjudication';

const REPO_ROOT = path.resolve(__dirname, '..');
const ARCHIVE = path.join(REPO_ROOT, 'benchmarks', 'review', 'calibration', 'qoder-sonus-2026-12-30');
const QUEUE_PATH = path.join(ARCHIVE, 'adjudication', 'pending-unmatched.json');
const STAGED_ARCHIVE = path.join(REPO_ROOT, 'benchmarks', 'review', 'calibration', 'qoder-sonus-2026-12-31-staged');
const STAGED_QUEUE_PATH = path.join(STAGED_ARCHIVE, 'adjudication', 'pending-unmatched.json');

describe('Qoder Sonus calibration archive preservation', () => {
  it('verifies 11 byte-identical non-holdout records and a clean sensitivity audit', () => {
    const result = verifyCalibrationArchive(ARCHIVE, REPO_ROOT);
    expect(result.problems).toEqual([]);
    expect(result.audit.passed).toBe(true);
    expect(result.audit.filesScanned).toBe(11);
    expect(result.manifest.records).toHaveLength(11);
    expect(result.manifest.holdoutCases).toEqual([]);
    expect(result.manifest.labelsProvisional).toBe(true);
    expect(result.manifest.liveInferenceThisCommit).toBe(false);

    const manifest = JSON.parse(fs.readFileSync(path.join(ARCHIVE, 'manifest.json'), 'utf-8')) as CalibrationArchiveManifest & {
      frozenInputs: { protocolSha256: string; baselineSha256: string; adjudicationPendingSha256: string };
    };
    expect(sha256File(path.join(REPO_ROOT, 'benchmarks', 'review', 'protocol.json')))
      .toBe(manifest.frozenInputs.protocolSha256);
    expect(sha256File(path.join(REPO_ROOT, 'benchmarks', 'review', 'baseline.json')))
      .toBe(manifest.frozenInputs.baselineSha256);
    expect(sha256File(path.join(REPO_ROOT, 'benchmarks', 'review', 'adjudication', 'pending.json')))
      .toBe(manifest.frozenInputs.adjudicationPendingSha256);
    const protocol = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'benchmarks', 'review', 'protocol.json'), 'utf-8')) as { liveModelRunsAuthorized: boolean };
    expect(protocol.liveModelRunsAuthorized).toBe(false);
  });

  it('audits credential, PII and absolute path patterns before commit', () => {
    expect(auditCalibrationText('normal calibration record text')).toEqual([]);
    expect(auditCalibrationText('Authorization: Bearer abcdefghijklmnop')).toContain('bearer-token');
    expect(auditCalibrationText('user@example.com')).toContain('email-address');
    expect(auditCalibrationText('C:\\Users\\someone\\project')).toContain('windows-absolute-user-path');
    expect(auditCalibrationText('/home/alice/project')).toContain('posix-absolute-user-path');
    expect(auditCalibrationText('QODER_PERSONAL_ACCESS_TOKEN=abcdefghijklmnop')).toContain('secret-env-assignment');
  });
});

describe('unmatched calibration adjudication queue', () => {
  it('covers every unmatched finding observation exactly once, stays pending, and excludes holdout cases', () => {
    const committed = JSON.parse(fs.readFileSync(QUEUE_PATH, 'utf-8'));
    const generated = buildUnmatchedAdjudicationQueue(ARCHIVE, REPO_ROOT);
    expect(committed).toEqual(generated);
    expect(generated.status).toBe('pending-human-adjudication');
    expect(generated.humanConfirmationRequired).toBe(true);
    expect(generated.agentLabelsProvisional).toBe(true);
    expect(generated.items).toHaveLength(70);
    const observations = generated.items.flatMap((item) => item.observations);
    expect(observations).toHaveLength(83);
    expect(generated.items.filter((item) => item.observations.length > 1)).toHaveLength(8);
    expect(observations.some((obs) => obs.sourceRecord.includes('/correctness/') && obs.findingId === 'finding-2' && obs.file === 'src/ranker-enhanced.ts' && obs.lineStart === 62)).toBe(true);
    for (const item of generated.items) {
      expect(item.status).toBe('pending-human-adjudication');
      expect(item.humanConfirmed).toBe(false);
      expect(item.independentReview).toEqual({ reviewer: null, reviewedAt: null, decision: null, notes: null });
      expect(item.split).not.toBe('holdout');
    }
    expect(validateUnmatchedAdjudicationQueue(generated, ARCHIVE, REPO_ROOT)).toEqual([]);

    const missing = JSON.parse(JSON.stringify(generated));
    missing.items[0].observations.pop();
    expect(validateUnmatchedAdjudicationQueue(missing, ARCHIVE, REPO_ROOT).join('\n'))
      .toMatch(/missing unmatched observation/);

    const extra = JSON.parse(JSON.stringify(generated));
    extra.items[0].observations.push({
      ...extra.items[0].observations[0],
      observationId: 'obs-unexpected',
    });
    expect(validateUnmatchedAdjudicationQueue(extra, ARCHIVE, REPO_ROOT).join('\n'))
      .toMatch(/unexpected observation|duplicate observation/);
  });

  it('rejects a manifest whose frozen input hashes are tampered with', () => {
    const tmp = fs.mkdtempSync(path.join(REPO_ROOT, '.tmp-calibration-archive-'));
    try {
      fs.cpSync(ARCHIVE, tmp, { recursive: true });
      const manifestPath = path.join(tmp, 'manifest.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      manifest.frozenInputs.protocolSha256 = '0'.repeat(64);
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
      const result = verifyCalibrationArchive(tmp, REPO_ROOT);
      expect(result.problems.join('\n')).toMatch(/frozen protocol hash does not match/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Qoder Sonus 2026-12-31 staged calibration archive and pending adjudication queue', () => {
  it('verifies 3 byte-identical non-holdout staged records, clean sensitivity audit and null unknown credits', () => {
    const result = verifyCalibrationArchive(STAGED_ARCHIVE, REPO_ROOT, { expectedRecordCount: 3 });
    expect(result.problems).toEqual([]);
    expect(result.audit.passed).toBe(true);
    expect(result.audit.filesScanned).toBe(3);
    expect(result.manifest.holdoutCases).toEqual([]);
    expect(result.manifest.labelsProvisional).toBe(true);
    expect(result.manifest.liveInferenceThisCommit).toBe(false);
    const guardCore = result.manifest.records.find((r) => r.caseId === 'guard-core-symbol-review');
    expect(guardCore?.providerCredits).toBeNull();

    const committed = JSON.parse(fs.readFileSync(STAGED_QUEUE_PATH, 'utf-8'));
    const generated = buildUnmatchedAdjudicationQueue(STAGED_ARCHIVE, REPO_ROOT);
    expect(committed).toEqual(generated);
    expect(generated.items).toHaveLength(14);
    const observations = generated.items.flatMap((item) => item.observations);
    expect(observations).toHaveLength(18);
    expect(validateUnmatchedAdjudicationQueue(generated, STAGED_ARCHIVE, REPO_ROOT)).toEqual([]);
    expect(auditCalibrationText(fs.readFileSync(STAGED_QUEUE_PATH, 'utf-8'))).toEqual([]);
    expect(auditCalibrationText(fs.readFileSync(path.join(STAGED_ARCHIVE, 'README.md'), 'utf-8'))).toEqual([]);
    expect(auditCalibrationText(fs.readFileSync(path.join(STAGED_ARCHIVE, 'adjudication', 'README.md'), 'utf-8'))).toEqual([]);
  });
});
