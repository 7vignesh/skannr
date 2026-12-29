/**
 * Evidence verification: drop violations whose quoted code does not appear in
 * the file. The LLM must return the exact line(s) it flags as `evidence`. A
 * deterministic check reads the staged file and confirms the quote is really
 * there. Fabricated findings (wrong line, invented code) are removed.
 */

import * as path from 'path';
import * as fs from 'fs';
import { execFileSync } from 'child_process';
import type { Violation } from './types';
import type { ReviewSnapshot } from './review/snapshot';

/** Collapse runs of whitespace to a single space and trim, for tolerant matching. */
function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Read a file as staged (index), falling back to the working tree. Returns
 * null when the file cannot be read. Cached per run via the provided map.
 */
function readStaged(root: string, file: string, cache: Map<string, string | null>): string | null {
  if (cache.has(file)) return cache.get(file)!;
  let content: string | null = null;
  try {
    content = execFileSync('git', ['show', `:${file}`], {
      cwd: root,
      encoding: 'utf-8',
      maxBuffer: 5 * 1024 * 1024,
      windowsHide: true,
    });
  } catch {
    try {
      // Fall back to the working-tree file.
      content = fs.readFileSync(path.join(root, file), 'utf-8');
    } catch {
      content = null;
    }
  }
  cache.set(file, content);
  return content;
}

/** Result of verifying one violation. */
export interface VerifyOutcome {
  verified: boolean;
  reason?: string;
}

/**
 * Check one violation's evidence against file content. Pure given the content.
 * Exported for direct testing.
 */
export function verifyEvidence(
  violation: Pick<Violation, 'evidence' | 'line_start' | 'line_end'>,
  fileContent: string | null,
): VerifyOutcome {
  const evidence = (violation.evidence ?? '').trim();
  if (!evidence) return { verified: false, reason: 'no evidence quoted' };
  if (fileContent === null) return { verified: false, reason: 'file not readable' };

  const needle = normalize(evidence);
  if (!needle) return { verified: false, reason: 'evidence is whitespace only' };

  const lines = fileContent.split('\n');

  // First try the claimed line range (1-based, inclusive), with a small margin
  // for off-by-one line reports.
  const start = Math.max(1, (violation.line_start || 1) - 2);
  const end = Math.min(lines.length, (violation.line_end || violation.line_start || lines.length) + 2);
  if (end >= start) {
    const window = normalize(lines.slice(start - 1, end).join('\n'));
    if (window.includes(needle)) return { verified: true };
  }

  // Fall back to the whole file: a correct quote with a wrong line still counts,
  // but invented code does not appear anywhere and is dropped.
  const whole = normalize(fileContent);
  if (whole.includes(needle)) return { verified: true };

  return { verified: false, reason: 'quoted evidence not found in file' };
}

/**
 * Verify every violation against its file. Returns only the verified ones,
 * each marked `evidence_verified: true`. Reads each file at most once.
 */
export function verifyViolations(root: string, violations: Violation[]): Violation[] {
  const cache = new Map<string, string | null>();
  const kept: Violation[] = [];

  for (const v of violations) {
    const content = readStaged(root, v.file, cache);
    const outcome = verifyEvidence(v, content);
    if (outcome.verified) {
      kept.push({ ...v, evidence_verified: true });
    }
  }

  return kept;
}

/**
 * Verify findings against the captured review snapshot only. Deleted files are
 * checked against the old snapshot side; the working tree is never consulted.
 */
export function verifyViolationsFromSnapshot(
  snapshot: ReviewSnapshot,
  violations: Violation[],
): Violation[] {
  const cache = new Map<string, string | null>();
  const kept: Violation[] = [];

  for (const v of violations) {
    let content: string | null;
    if (cache.has(v.file)) {
      content = cache.get(v.file) ?? null;
    } else {
      content = snapshot.hasFile(v.file, 'new')
        ? snapshot.readFile(v.file, 'new')
        : snapshot.readFile(v.file, 'old');
      cache.set(v.file, content);
    }
    const outcome = verifyEvidence(v, content);
    if (outcome.verified) {
      kept.push({ ...v, evidence_verified: true });
    }
  }

  return kept;
}

/** Exact snapshot evidence reference used by R5.b verification. */
export interface SnapshotEvidenceRef {
  path: string;
  side?: 'old' | 'new';
  digest: string;
  lineStart: number;
  lineEnd: number;
  excerpt: string;
}

export interface SnapshotEvidenceOutcome {
  valid: boolean;
  side?: 'old' | 'new';
  path?: string;
  digest?: string;
  code?:
    | 'path_not_changed'
    | 'path_not_found'
    | 'digest_mismatch'
    | 'line_range_invalid'
    | 'excerpt_mismatch'; 
  reason: string;
}

function normalizeSnapshotPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function normalizedLineCount(text: string): number {
  return text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length;
}

/**
 * R5.b exact base/head evidence validation. Unlike the legacy tolerant
 * quote check above, this verifies the immutable snapshot side, exact blob
 * digest, exact 1-based inclusive line range and verbatim excerpt at that
 * exact range. The working tree is never consulted.
 */
export function verifySnapshotEvidence(
  snapshot: ReviewSnapshot,
  ref: SnapshotEvidenceRef,
): SnapshotEvidenceOutcome {
  const relPath = normalizeSnapshotPath(ref.path);
  const entry = snapshot.entryForPath(relPath);
  if (!entry) {
    return {
      valid: false,
      path: relPath,
      code: 'path_not_changed',
      reason: `Snapshot path "${ref.path}" is not a changed file in the captured snapshot.`,
    };
  }

  const oldPath = normalizeSnapshotPath(entry.oldPath ?? entry.path);
  const candidates: Array<{
    side: 'old' | 'new';
    path: string;
    exists: boolean;
    digest?: string;
    text: string | null;
  }> = [];
  if (entry.new.exists && entry.path === relPath) {
    candidates.push({
      side: 'new',
      path: entry.path,
      exists: true,
      digest: entry.new.digest,
      text: entry.new.text,
    });
  }
  if (entry.old.exists && oldPath === relPath) {
    candidates.push({
      side: 'old',
      path: oldPath,
      exists: true,
      digest: entry.old.digest,
      text: entry.old.text,
    });
  }
  if (candidates.length === 0) {
    return {
      valid: false,
      path: relPath,
      code: 'path_not_found',
      reason: `Snapshot path "${ref.path}" does not exist on a changed side of the captured snapshot.`,
    };
  }

  const sideScoped = ref.side
    ? candidates.filter((candidate) => candidate.side === ref.side)
    : candidates;
  if (sideScoped.length === 0) {
    return {
      valid: false,
      path: relPath,
      code: 'path_not_changed',
      reason: `Snapshot path "${ref.path}" is not available on the claimed ${ref.side} side.`,
    };
  }

  const digestMatches = sideScoped.filter((candidate) => candidate.digest === ref.digest);
  const chosen = digestMatches.find((candidate) => candidate.side === 'new') ?? digestMatches[0];
  if (!chosen) {
    const expected = sideScoped
      .map((candidate) => `${candidate.side}=${candidate.digest ?? 'none'}`)
      .join(', ');
    return {
      valid: false,
      path: relPath,
      code: 'digest_mismatch',
      reason: `Snapshot digest ${ref.digest} does not match captured ${relPath} (${expected}).`,
    };
  }

  if (chosen.text === null) {
    return {
      valid: false,
      side: chosen.side,
      path: chosen.path,
      digest: chosen.digest,
      code: 'excerpt_mismatch',
      reason: `Captured ${chosen.side} side of ${chosen.path} is not readable text.`,
    };
  }

  const totalLines = normalizedLineCount(chosen.text);
  const { lineStart, lineEnd } = ref;
  if (
    !Number.isInteger(lineStart)
    || !Number.isInteger(lineEnd)
    || lineStart < 1
    || lineEnd < lineStart
    || lineEnd > totalLines
  ) {
    return {
      valid: false,
      side: chosen.side,
      path: chosen.path,
      digest: chosen.digest,
      code: 'line_range_invalid',
      reason: `Line range ${lineStart}-${lineEnd} is outside captured ${chosen.path} (${chosen.side} side has ${totalLines} line(s)).`,
    };
  }

  const lines = chosen.text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const rangeText = lines.slice(lineStart - 1, lineEnd).join('\n');
  const excerpt = ref.excerpt.replace(/\r\n/g, '\n').replace(/\n$/, '');
  if (excerpt.trim() === '' || rangeText !== excerpt) {
    return {
      valid: false,
      side: chosen.side,
      path: chosen.path,
      digest: chosen.digest,
      code: 'excerpt_mismatch',
      reason: `Excerpt does not match captured ${chosen.path}:${lineStart}-${lineEnd} verbatim (${chosen.side} side).`,
    };
  }

  return {
    valid: true,
    side: chosen.side,
    path: chosen.path,
    digest: chosen.digest,
    reason: `Exact ${chosen.side} snapshot evidence validated for ${chosen.path}:${lineStart}-${lineEnd}.`,
  };
}

/** Alias clarifying the exact (non-tolerant) contract. */
export const verifySnapshotEvidenceExact = verifySnapshotEvidence;
