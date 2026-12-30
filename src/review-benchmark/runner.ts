/**
 * Offline fixture materialization and the pinned legacy Guard baseline runner.
 *
 * The runner reconstructs a case from fixture base + candidate.patch in a
 * temporary git repository, records the exact snapshot, runs the requested
 * reviewer and writes a normalized raw record. The default reviewer is the
 * deterministic legacy Guard scanners-only path: it needs no provider or API
 * key and performs no model inference.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { DEFAULT_REVIEW_ROOT, type LoadedCase } from './corpus';
import { loadEvaluationProtocol, evaluationMetadataFor, type LoadedEvaluationProtocol } from './protocol';
import type { Baseline } from './schema';
import {
  type Failure,
  type NormalizedFinding,
  type RawReviewRecord,
  type ReviewerDescriptor,
  type SnapshotDescriptor,
  type UsageRecord,
  writeRawRecord,
} from './records';
import { runGuardReview, type RunOptions } from '../guard/review-runner';
import type { GuardResult, Violation } from '../guard/types';

export const LEGACY_GUARD_REVIEWER_ID = 'legacy-guard-scanners-only';

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'skannr-review-benchmark',
  GIT_AUTHOR_EMAIL: 'benchmark@skannr.local',
  GIT_COMMITTER_NAME: 'skannr-review-benchmark',
  GIT_COMMITTER_EMAIL: 'benchmark@skannr.local',
  GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
};

function sha256(bytes: Buffer | string): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function toPosix(value: string): string {
  return value.split(path.sep).join('/');
}

function listFiles(dir: string, skipGit = false): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (skipGit && entry.name === '.git') continue;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) out.push(toPosix(path.relative(dir, abs)));
    }
  };
  walk(dir);
  return out.sort();
}

/** Deterministic digest over every file in a tree (relative path + NUL + bytes + NUL). */
export function treeDigest(dir: string): string {
  const h = crypto.createHash('sha256');
  for (const rel of listFiles(dir, true)) {
    h.update(rel);
    h.update('\0');
    h.update(fs.readFileSync(path.join(dir, ...rel.split('/'))));
    h.update('\0');
  }
  return h.digest('hex');
}

/** Exact snapshot metadata recorded in every raw record for a case. */
export function expectedSnapshotDescriptor(
  loaded: LoadedCase,
  baseline: Baseline,
  root: string = DEFAULT_REVIEW_ROOT,
): SnapshotDescriptor {
  const { manifest } = loaded;
  const baseDir = path.resolve(root, manifest.fixture.baseDir);
  const candidateDir = path.resolve(root, manifest.fixture.candidateDir);
  const patchPath = path.resolve(root, manifest.fixture.candidatePatch);
  return {
    baselineCommit: baseline.commit,
    baseCommit: manifest.source.baseCommit,
    candidateCommit: manifest.source.candidateCommit,
    fixtureId: manifest.fixture.id,
    fixtureSha256: manifest.fixture.sha256,
    baseTreeSha256: treeDigest(baseDir),
    candidateTreeSha256: treeDigest(candidateDir),
    candidatePatchSha256: sha256(fs.readFileSync(patchPath)),
    changedPaths: [...manifest.changedPaths],
    requirements: [...manifest.requirements],
  };
}

function git(args: string[], cwd: string): void {
  execFileSync('git', args, {
    cwd,
    env: GIT_ENV,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export interface MaterializedFixture {
  dir: string;
  snapshot: SnapshotDescriptor;
  cleanup: () => void;
}

/**
 * Reconstruct the candidate snapshot in a temporary git repository from the
 * fixture base plus candidate.patch, verifying the resulting tree hash.
 */
export function materializeFixture(
  loaded: LoadedCase,
  baseline: Baseline,
  root: string = DEFAULT_REVIEW_ROOT,
): MaterializedFixture {
  const snapshot = expectedSnapshotDescriptor(loaded, baseline, root);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-review-run-'));
  const cleanup = (): void => {
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  try {
    const baseDir = path.resolve(root, loaded.manifest.fixture.baseDir);
    for (const rel of listFiles(baseDir)) {
      const dest = path.join(tmp, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(baseDir, ...rel.split('/')), dest);
    }

    git(['init', '-q'], tmp);
    git(['config', 'core.autocrlf', 'false'], tmp);
    git(['config', 'user.name', 'skannr-review-benchmark'], tmp);
    git(['config', 'user.email', 'benchmark@skannr.local'], tmp);
    git(['config', 'commit.gpgsign', 'false'], tmp);
    git(['add', '-A'], tmp);
    git(['commit', '-q', '--allow-empty', '-m', 'base'], tmp);

    const patchPath = path.resolve(root, loaded.manifest.fixture.candidatePatch);
    git(['apply', '--whitespace=nowarn', patchPath], tmp);
    git(['add', '-A'], tmp);
    git(['commit', '-q', '-m', 'candidate'], tmp);

    const actualTree = treeDigest(tmp);
    if (actualTree !== snapshot.candidateTreeSha256) {
      throw new Error(
        `materialized candidate tree digest ${actualTree} differs from fixture candidate digest ${snapshot.candidateTreeSha256}`,
      );
    }
    return { dir: tmp, snapshot, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/** Convert legacy Guard violations into the normalized finding contract. */
export function normalizeGuardViolations(violations: Violation[]): NormalizedFinding[] {
  return violations.map((violation, index) => {
    const file = violation.file.replace(/\\/g, '/').replace(/^\.\//, '');
    const lineStart = Number.isInteger(violation.line_start) && violation.line_start > 0
      ? violation.line_start
      : null;
    const lineEnd = lineStart === null
      ? null
      : Number.isInteger(violation.line_end) && violation.line_end >= lineStart
        ? violation.line_end
        : lineStart;
    const confidence = Number.isFinite(violation.confidence)
      ? Math.min(1, Math.max(0, violation.confidence))
      : null;
    return {
      id: `finding-${index + 1}`,
      source: violation.source ?? 'llm',
      ruleId: violation.rule_id.length > 0 ? violation.rule_id : null,
      file,
      lineStart,
      lineEnd,
      severity: violation.severity,
      confidence,
      message: violation.message,
      evidence: violation.evidence && violation.evidence.length > 0 ? violation.evidence : null,
      symbol: violation.symbol && violation.symbol.length > 0 ? violation.symbol : null,
    };
  });
}

export function legacyGuardReviewerDescriptor(toolVersion: string): ReviewerDescriptor {
  return {
    id: LEGACY_GUARD_REVIEWER_ID,
    name: 'skannr Guard (legacy scanners-only)',
    kind: 'legacy-guard-scanners-only',
    toolVersion,
    model: null,
    modelVersion: null,
    effort: 'deterministic-scanners-only',
    allowances: {
      maxRequests: 0,
      maxTokens: null,
      timeoutMs: 360000,
      notes: [
        'Deterministic scanners-only path: no provider configuration, no model request and no paid API call.',
        'Scanner availability is recorded in rawOutput.scanners; unavailable scanners are reported as skipped.',
      ],
    },
    promptAccess: [
      'case requirements recorded in the snapshot (not consumed by the scanners-only pipeline)',
      'materialized base snapshot with candidate.patch applied as a base..candidate git history',
    ],
    toolAccess: [
      'git diff/show for changed files',
      'gitleaks if installed (otherwise reported as skipped)',
      'semgrep if installed (otherwise reported as skipped)',
      'osv-scanner if installed (otherwise reported as skipped)',
    ],
  };
}

export function legacyScannersOnlyUsage(): UsageRecord {
  const unavailable = {
    status: 'unavailable' as const,
    reason: 'legacy Guard scanners-only path makes no model call and reports no token usage',
  };
  return {
    inputTokens: unavailable,
    outputTokens: unavailable,
    totalTokens: unavailable,
    requests: {
      status: 'reported',
      value: 0,
      unit: 'requests',
      source: 'run harness: legacy Guard scanners-only path configures no provider',
    },
    costUsd: {
      status: 'reported',
      value: 0,
      unit: 'USD',
      source: 'run harness: no model inference or paid API call',
    },
  };
}

export function readRepoPackageVersion(): string {
  try {
    const pkgFile = path.resolve(__dirname, '..', '..', 'package.json');
    const parsed = JSON.parse(fs.readFileSync(pkgFile, 'utf-8')) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.length > 0 ? parsed.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

export interface LegacyRunOptions {
  root?: string;
  baseline: Baseline;
  toolVersion?: string;
  protocol?: LoadedEvaluationProtocol;
  runReview?: (options: RunOptions) => Promise<GuardResult>;
  now?: () => number;
}

function reasonOf(err: unknown): string {
  if (err instanceof Error) return err.message.split('\n')[0] || err.name;
  return String(err);
}

/**
 * Run the pinned legacy Guard scanners-only reviewer on one case and return a
 * raw record. Reviewer errors become a failed record instead of throwing.
 */
export async function runLegacyGuardScannersOnly(
  loaded: LoadedCase,
  options: LegacyRunOptions,
): Promise<RawReviewRecord> {
  const root = options.root ?? DEFAULT_REVIEW_ROOT;
  const runReview = options.runReview ?? runGuardReview;
  const now = options.now ?? (() => Date.now());
  const startedMs = now();
  const snapshot = expectedSnapshotDescriptor(loaded, options.baseline, root);
  const reviewer = legacyGuardReviewerDescriptor(options.toolVersion ?? readRepoPackageVersion());
  const protocol = options.protocol ?? loadEvaluationProtocol(root);
  const evaluation = evaluationMetadataFor(protocol, 'scanners-only', 'deterministic-replay');
  const baseRecord = {
    schemaVersion: 1 as const,
    caseId: loaded.manifest.id,
    reviewer,
    evaluation,
    snapshot,
  };

  let materialized: MaterializedFixture | undefined;
  let stage = 'materialize';
  try {
    materialized = materializeFixture(loaded, options.baseline, root);
    stage = 'guard';
    const candidatePatch = fs.readFileSync(path.resolve(root, loaded.manifest.fixture.candidatePatch), 'utf-8');
    const result = await runReview({
      root: materialized.dir,
      diffContent: candidatePatch,
      baseRef: 'HEAD~1',
      scannersOnly: true,
    });
    const finishedMs = now();
    return {
      ...baseRecord,
      startedAt: new Date(startedMs).toISOString(),
      finishedAt: new Date(finishedMs).toISOString(),
      durationMs: Math.max(0, finishedMs - startedMs),
      status: 'completed',
      failure: null,
      findings: normalizeGuardViolations(result.response.violations),
      usage: legacyScannersOnlyUsage(),
      rawOutput: result,
    };
  } catch (err) {
    const finishedMs = now();
    const failure: Failure = { stage, reason: reasonOf(err) };
    return {
      ...baseRecord,
      startedAt: new Date(startedMs).toISOString(),
      finishedAt: new Date(Math.max(startedMs, finishedMs)).toISOString(),
      durationMs: Math.max(0, finishedMs - startedMs),
      status: 'failed',
      failure,
      findings: [],
      usage: legacyScannersOnlyUsage(),
      rawOutput: null,
    };
  } finally {
    materialized?.cleanup();
  }
}

/** Write a raw record to `dir/<case-id>.json` with schema validation. */
export function writeCaseRecord(dir: string, record: RawReviewRecord): string {
  const file = path.join(dir, `${record.caseId}.json`);
  writeRawRecord(file, record);
  return file;
}
