/**
 * Calibration archive preservation and unmatched-finding adjudication preparation.
 *
 * These helpers never modify frozen benchmark files, raw observations or oracle
 * labels. They audit archived records for sensitive data, verify manifest
 * hashes, and build a separate pending queue for independent human adjudication.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { loadAllCases } from './corpus';
import type { LoadedCase } from './corpus';
import type { NormalizedFinding, RawReviewRecord } from './records';
import { defectMatchesFinding } from './scoring';

export const SENSITIVE_RECORD_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{12,}\b/ },
  { name: 'provider-key', re: /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/ },
  { name: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i },
  { name: 'email-address', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ },
  { name: 'windows-absolute-user-path', re: /\b[A-Za-z]:\\Users\\[^\s"']+/i },
  { name: 'posix-absolute-user-path', re: /(?:^|[\s"'(])\/(?:home|Users)\/(?!me\/|user\/|example\/|test\/)[A-Za-z0-9._-]+\// },
  { name: 'temp-directory-path', re: /(?:AppData[\\/]Local[\\/]Temp|\/tmp\/skannr-)/i },
  { name: 'secret-env-assignment', re: /\b(?:QODER_PERSONAL_ACCESS_TOKEN|KIRO_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY)\s*=\s*["']?[A-Za-z0-9._-]{12,}/ },
];

export interface SensitivityAuditResult {
  passed: boolean;
  filesScanned: number;
  patterns: string[];
  hits: Array<{ file: string; patterns: string[] }>;
}

export function auditCalibrationText(text: string): string[] {
  return SENSITIVE_RECORD_PATTERNS
    .filter((pattern) => pattern.re.test(text))
    .map((pattern) => pattern.name);
}

export interface CalibrationArchiveRecordEntry {
  mode: 'rules' | 'correctness' | 'deep';
  caseId: string;
  path: string;
  sha256: string;
  findings: number;
  durationMs: number;
  providerCredits: number | null;
}

export interface CalibrationArchiveManifest {
  schemaVersion: 1;
  calibrationId: string;
  createdAt: string;
  provider: string;
  toolVersion: string;
  model: string;
  status: 'non-holdout-calibration-archive';
  labelsProvisional: true;
  liveInferenceThisCommit: false;
  holdoutCases: string[];
  frozenProtocol: { protocolId: string; sha256: string; liveModelRunsAuthorized: false };
  frozenInputs: {
    protocolSha256: string;
    baselineSha256: string;
    adjudicationPendingSha256: string;
  };
  sensitivityAudit: { passed: boolean; filesScanned: number; patterns: string[] };
  records: CalibrationArchiveRecordEntry[];
  modes: Array<{ mode: 'rules' | 'correctness' | 'deep'; totalCredits: number; totalDurationMs: number; recordCount: number }>;
}

export interface UnmatchedObservation {
  observationId: string;
  findingId: string;
  sourceRecord: string;
  file: string;
  lineStart: number | null;
  lineEnd: number | null;
  severity: string | null;
  ruleId: string | null;
  symbol: string | null;
  message: string;
  evidence: string | null;
}

export interface UnmatchedAdjudicationItem {
  itemId: string;
  caseId: string;
  reviewerId: string;
  split: LoadedCase['manifest']['split'];
  title: string;
  changedPaths: string[];
  requirements: string[];
  observations: UnmatchedObservation[];
  status: 'pending-human-adjudication';
  humanConfirmed: false;
  independentReview: {
    reviewer: null;
    reviewedAt: null;
    decision: null;
    notes: null;
  };
}

export interface UnmatchedAdjudicationQueue {
  schemaVersion: 1;
  calibrationId: string;
  status: 'pending-human-adjudication';
  humanConfirmationRequired: true;
  agentLabelsProvisional: true;
  source: 'archived-calibration-records';
  note: string;
  items: UnmatchedAdjudicationItem[];
}

export function sha256Buffer(content: Buffer | string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export function sha256File(filePath: string): string {
  return sha256Buffer(fs.readFileSync(filePath));
}

export function verifyCalibrationArchive(
  archiveDir: string,
  repoRoot: string,
  options: { expectedRecordCount?: number } = {},
): { problems: string[]; manifest: CalibrationArchiveManifest; audit: SensitivityAuditResult } {
  const problems: string[] = [];
  const manifestPath = path.join(archiveDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as CalibrationArchiveManifest;
  const cases = new Map(loadAllCases(corpusRootFor(repoRoot)).map((loaded) => [loaded.manifest.id, loaded]));
  const seen = new Set<string>();
  const audit: SensitivityAuditResult = {
    passed: true,
    filesScanned: 0,
    patterns: SENSITIVE_RECORD_PATTERNS.map((pattern) => pattern.name),
    hits: [],
  };

  if (manifest.holdoutCases.length !== 0) {
    problems.push('calibration manifest must not reference holdout cases');
  }
  const expectedRecordCount = options.expectedRecordCount ?? 11;
  if (manifest.records.length !== expectedRecordCount) {
    problems.push(`calibration archive must contain exactly ${expectedRecordCount} records (found ${manifest.records.length})`);
  }
  const root = corpusRootFor(repoRoot);
  const protocolPath = path.join(root, 'protocol.json');
  const baselinePath = path.join(root, 'baseline.json');
  const pendingPath = path.join(root, 'adjudication', 'pending.json');
  if (fs.existsSync(protocolPath) && sha256File(protocolPath) !== manifest.frozenInputs?.protocolSha256) {
    problems.push('calibration archive frozen protocol hash does not match repo protocol.json');
  }
  if (fs.existsSync(baselinePath) && sha256File(baselinePath) !== manifest.frozenInputs?.baselineSha256) {
    problems.push('calibration archive frozen baseline hash does not match repo baseline.json');
  }
  if (fs.existsSync(pendingPath) && sha256File(pendingPath) !== manifest.frozenInputs?.adjudicationPendingSha256) {
    problems.push('calibration archive frozen adjudication queue hash does not match repo pending.json');
  }
  for (const entry of manifest.records) {
    const key = `${entry.mode}|${entry.caseId}`;
    if (seen.has(key)) problems.push(`duplicate archive record entry: ${key}`);
    seen.add(key);
    const loaded = cases.get(entry.caseId);
    if (!loaded) {
      problems.push(`archive references unknown case ${entry.caseId}`);
    } else if (loaded.manifest.split === 'holdout') {
      problems.push(`archive includes holdout case ${entry.caseId}`);
    }
    const filePath = path.join(archiveDir, entry.path);
    if (!fs.existsSync(filePath)) {
      problems.push(`missing archive record: ${entry.path}`);
      continue;
    }
    const content = fs.readFileSync(filePath);
    const digest = sha256Buffer(content);
    if (digest !== entry.sha256) {
      problems.push(`archive record hash mismatch: ${entry.path}`);
    }
    const text = content.toString('utf8');
    const hits = auditCalibrationText(text);
    audit.filesScanned += 1;
    if (hits.length > 0) {
      audit.hits.push({ file: entry.path, patterns: hits });
      audit.passed = false;
    }
    try {
      const record = JSON.parse(text) as RawReviewRecord;
      if (record.caseId !== entry.caseId) {
        problems.push(`archive record caseId mismatch: ${entry.path}`);
      }
      if (record.findings.length !== entry.findings) {
        problems.push(`archive record finding count mismatch: ${entry.path}`);
      }
    } catch {
      problems.push(`archive record is not valid JSON: ${entry.path}`);
    }
  }
  if (!audit.passed) {
    problems.push(`sensitive data audit failed for ${audit.hits.length} archive file(s)`);
  }
  if (
    manifest.sensitivityAudit.passed !== audit.passed
    || manifest.sensitivityAudit.filesScanned !== audit.filesScanned
  ) {
    problems.push('calibration manifest sensitivity audit metadata does not match computed audit');
  }
  return { problems, manifest, audit };
}

const GROUP_STOPWORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'be', 'been', 'being', 'of', 'to', 'for', 'and', 'or', 'so',
  'that', 'this', 'it', 'as', 'at', 'in', 'on', 'with', 'from', 'by', 'can', 'will', 'should',
  'would', 'must', 'then', 'when', 'if', 'not', 'no', 'into', 'after', 'before', 'while', 'where',
  'which', 'who', 'has', 'have', 'had', 'do', 'does', 'did', 'but', 'also', 'only', 'such', 'than',
  'its', 'their', 'these', 'those',
]);

function claimTokens(text: string): Set<string> {
  const canonical = text
    .toLowerCase()
    .replace(/`[^`]*`/g, ' <code> ')
    .replace(/\b(?:[a-z0-9_.-]+)?[\\/][^\s,.;:)]+/gi, ' <path> ')
    .replace(/\b[a-z0-9_.-]+\.(?:ts|tsx|js|jsx|json|md|bak)\b/gi, ' <path> ')
    .replace(/\b\d+(?:\.\d+)?\b/g, ' <num> ')
    .replace(/[^a-z<>_]+/g, ' ');
  return new Set(
    canonical
      .split(/\s+/)
      .filter((token) => token.length > 1 && !GROUP_STOPWORDS.has(token))
      .map((token) => token.replace(/s$/, '')),
  );
}

function observationText(observation: UnmatchedObservation): string {
  return `${observation.message} ${observation.evidence ?? ''}`;
}

function areCausalObservationsEquivalent(a: UnmatchedObservation, b: UnmatchedObservation): boolean {
  if (a.file.replace(/\\/g, '/') !== b.file.replace(/\\/g, '/')) return false;
  if (a.lineStart === null || b.lineStart === null) return false;
  const aEnd = a.lineEnd ?? a.lineStart;
  const bEnd = b.lineEnd ?? b.lineStart;
  if (a.lineStart > bEnd || b.lineStart > aEnd) return false;
  const aTokens = claimTokens(observationText(a));
  const bTokens = claimTokens(observationText(b));
  if (aTokens.size === 0 || bTokens.size === 0) return false;
  let intersection = 0;
  for (const token of aTokens) if (bTokens.has(token)) intersection += 1;
  const overlap = intersection / Math.min(aTokens.size, bTokens.size);
  return overlap >= 0.42;
}

function corpusRootFor(repoRoot: string): string {
  const nested = path.join(repoRoot, 'benchmarks', 'review');
  return fs.existsSync(path.join(nested, 'cases')) ? nested : repoRoot;
}

export function buildUnmatchedAdjudicationQueue(
  archiveDir: string,
  repoRoot: string,
): UnmatchedAdjudicationQueue {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(archiveDir, 'manifest.json'), 'utf-8'),
  ) as CalibrationArchiveManifest;
  const cases = new Map(loadAllCases(corpusRootFor(repoRoot)).map((loaded) => [loaded.manifest.id, loaded]));
  const observations: UnmatchedObservation[] = [];

  for (const entry of [...manifest.records].sort((a, b) => a.mode.localeCompare(b.mode) || a.caseId.localeCompare(b.caseId))) {
    const loaded = cases.get(entry.caseId);
    if (!loaded) continue;
    const recordPath = path.join(archiveDir, entry.path);
    const record = JSON.parse(fs.readFileSync(recordPath, 'utf-8')) as RawReviewRecord;
    for (const finding of record.findings) {
      const matched = loaded.oracle.defects.some((defect) => defectMatchesFinding(defect, finding));
      if (matched) continue;
      const observationId = `obs-${sha256Buffer(`${entry.mode}|${entry.caseId}|${finding.id}|${entry.sha256}`).slice(0, 16)}`;
      observations.push({
        observationId,
        findingId: finding.id,
        sourceRecord: entry.path,
        file: finding.file,
        lineStart: finding.lineStart,
        lineEnd: finding.lineEnd,
        severity: finding.severity,
        ruleId: finding.ruleId,
        symbol: finding.symbol,
        message: finding.message,
        evidence: finding.evidence,
      });
    }
  }

  observations.sort((a, b) =>
    a.file.localeCompare(b.file)
    || (a.lineStart ?? 0) - (b.lineStart ?? 0)
    || a.findingId.localeCompare(b.findingId)
    || a.observationId.localeCompare(b.observationId),
  );

  const groups: UnmatchedObservation[][] = [];
  for (const observation of observations) {
    const observationCaseFile = observation.sourceRecord.split('/').pop();
    const group = groups.find((existing) =>
      existing.some((other) =>
        other.sourceRecord.split('/').pop() === observationCaseFile
        && areCausalObservationsEquivalent(other, observation),
      ),
    );
    if (group) group.push(observation);
    else groups.push([observation]);
  }

  const items: UnmatchedAdjudicationItem[] = groups.map((group): UnmatchedAdjudicationItem => {
    const first = group[0];
    const loaded = cases.get(first.sourceRecord.split('/').pop()!.replace(/\.json$/, ''))!;
    return {
      itemId: `um-${sha256Buffer(group.map((obs) => obs.observationId).join('|')).slice(0, 12)}`,
      caseId: loaded.manifest.id,
      reviewerId: loaded.manifest.reviewerId,
      split: loaded.manifest.split,
      title: loaded.manifest.title,
      changedPaths: [...loaded.manifest.changedPaths],
      requirements: [...loaded.manifest.requirements],
      observations: group,
      status: 'pending-human-adjudication',
      humanConfirmed: false,
      independentReview: { reviewer: null, reviewedAt: null, decision: null, notes: null },
    };
  }).sort((a, b) => a.itemId.localeCompare(b.itemId));

  return {
    schemaVersion: 1,
    calibrationId: manifest.calibrationId,
    status: 'pending-human-adjudication',
    humanConfirmationRequired: true,
    agentLabelsProvisional: true,
    source: 'archived-calibration-records',
    note: 'Calibration-only unmatched findings pending independent human adjudication; provisional labels are not modified and no entry is human-confirmed.',
    items,
  };
}

export function validateUnmatchedAdjudicationQueue(
  queue: UnmatchedAdjudicationQueue,
  archiveDir: string,
  repoRoot: string,
): string[] {
  const problems: string[] = [];
  if (queue.status !== 'pending-human-adjudication' || !queue.humanConfirmationRequired || !queue.agentLabelsProvisional) {
    problems.push('unmatched queue must remain pending with agent labels provisional');
  }
  const cases = new Map(loadAllCases(corpusRootFor(repoRoot)).map((loaded) => [loaded.manifest.id, loaded]));
  const expected = buildUnmatchedAdjudicationQueue(archiveDir, repoRoot);
  const expectedObservationIds = new Set(expected.items.flatMap((item) => item.observations.map((obs) => obs.observationId)));
  const seenObservations = new Set<string>();
  for (const item of queue.items) {
    const loaded = cases.get(item.caseId);
    if (!loaded) problems.push(`unmatched item references unknown case ${item.caseId}`);
    else if (loaded.manifest.split === 'holdout') problems.push(`unmatched queue includes holdout case ${item.caseId}`);
    if (item.humanConfirmed !== false || item.status !== 'pending-human-adjudication') {
      problems.push(`unmatched item ${item.itemId} must remain pending and unconfirmed`);
    }
    if (item.independentReview.reviewer !== null || item.independentReview.decision !== null) {
      problems.push(`unmatched item ${item.itemId} records a decision before sign-off`);
    }
    for (const observation of item.observations) {
      if (seenObservations.has(observation.observationId)) {
        problems.push(`duplicate observation ${observation.observationId}`);
      }
      seenObservations.add(observation.observationId);
      if (!fs.existsSync(path.join(archiveDir, observation.sourceRecord))) {
        problems.push(`observation source record missing: ${observation.sourceRecord}`);
      }
      if (!expectedObservationIds.has(observation.observationId)) {
        problems.push(`queue contains unexpected observation ${observation.observationId}`);
      }
    }
  }
  for (const expectedId of expectedObservationIds) {
    if (!seenObservations.has(expectedId)) {
      problems.push(`queue is missing unmatched observation ${expectedId}`);
    }
  }
  return problems;
}

export type { NormalizedFinding };
