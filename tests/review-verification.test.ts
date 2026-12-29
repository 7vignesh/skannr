/**
 * R5.b (#130): exact snapshot evidence, independent semantic refutation,
 * structured status/attribution/tiers, forged-status rejection, causal
 * clustering and conservative blocking policy. Deterministic fake-model tests
 * only; no live or paid inference is performed.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { verifySnapshotEvidence } from '../src/guard/evidence-verifier';
import { captureStagedSnapshot } from '../src/guard/review/snapshot';
import { buildReviewInventory } from '../src/guard/review/inventory';
import { finalizeCorrectnessFindings } from '../src/guard/review/correctness';
import {
  VerificationEnvelopeSchema,
  assignCausalClusters,
  buildVerificationSystemPrompt,
  buildVerificationUserPrompt,
  type VerificationPromptFinding,
} from '../src/guard/review/verification';
import { ReviewReportV1Schema } from '../src/guard/review/report';
import { buildCorrectnessSystemPrompt, buildCorrectnessUserPrompt, type CorrectnessCandidate } from '../src/guard/review/correctness';
import { estimateCallInputTokens } from '../src/guard/budgets';
import { runVerificationReviewWithDetails } from '../src/guard/provider';
import { runGuardReview } from '../src/guard/review-runner';
import { runGuard } from '../src/guard/index';
import {
  ProviderError,
  type ProviderAdapter,
  type ProviderCallRequest,
  type ProviderCallResult,
  type ProviderCapabilities,
  type ProviderName,
  type ProviderTransport,
} from '../src/guard/providers';

function git(repo: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd: repo,
    stdio: 'ignore',
    windowsHide: true,
  });
}

function makeRepo(baseFiles: Record<string, string>, staged: Record<string, string>): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-r5b-'));
  git(repo, 'init');
  git(repo, 'config', 'user.email', 't@t.local');
  git(repo, 'config', 'user.name', 't');
  for (const [name, body] of Object.entries(baseFiles)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), body);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'base', '--allow-empty');
  for (const [name, body] of Object.entries(staged)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), body);
  }
  git(repo, 'add', '-A');
  return repo;
}

function writeReviewConfig(repo: string, config: unknown): void {
  fs.mkdirSync(path.join(repo, '.skannr'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.skannr', 'review.json'), JSON.stringify(config));
}

const DEFAULT_CAPS: ProviderCapabilities = {
  review: true,
  verification: true,
  structuredJson: true,
  freshSession: true,
  readOnly: true,
  reportsUsage: true,
};

function createFakeAdapter(
  call: (request: ProviderCallRequest, index: number) => Promise<ProviderCallResult>,
  capabilities: Partial<ProviderCapabilities> = {},
) {
  const name: ProviderName = 'ollama';
  const transport: ProviderTransport = 'local';
  const caps = { ...DEFAULT_CAPS, ...capabilities };
  const requests: ProviderCallRequest[] = [];
  const adapter: ProviderAdapter = {
    name,
    transport,
    capabilities: caps,
    authHint: 'test-only',
    discover: jest.fn(async () => ({
      provider: name,
      available: true,
      version: '1.0.0',
      capabilities: caps,
      transport,
    })),
    checkCapability: jest.fn((purpose) => {
      if (purpose === 'verification' && !caps.verification) {
        throw new ProviderError('missing-capability', name, 'Provider does not support verification.');
      }
      if (purpose === 'review' && !caps.review) {
        throw new ProviderError('missing-capability', name, 'Provider does not support review.');
      }
    }),
    call: jest.fn(async (request) => {
      requests.push(request);
      return await call(request, requests.length - 1);
    }),
  };
  return { adapter, requests };
}

const USAGE = { available: true, source: 'provider' as const, inputTokens: 30, outputTokens: 10 };

function candidateFor(
  snapshot: ReturnType<typeof captureStagedSnapshot>,
  file: string,
  overrides: Partial<CorrectnessCandidate> = {},
): CorrectnessCandidate {
  const entry = snapshot.entryForPath(file)!;
  const lines = entry.new.text!.replace(/\r\n/g, '\n').split('\n');
  const index = lines.findIndex((line) => line.includes('return'));
  const target = index === -1 ? 0 : index;
  return {
    title: 'Returned value is wrong',
    category: 'wrong_calculation',
    severity: 'high',
    trigger: 'f(1)',
    expected: '1',
    actual: '2',
    impact: 'Callers receive the wrong value.',
    snapshot: {
      path: entry.path,
      digest: entry.new.digest!,
      lineStart: target + 1,
      lineEnd: target + 1,
      excerpt: lines[target],
    },
    ...overrides,
  };
}

function refFor(
  snapshot: ReturnType<typeof captureStagedSnapshot>,
  file: string,
  lineMatch: string,
) {
  const entry = snapshot.entryForPath(file)!;
  const newLines = entry.new.text!.replace(/\r\n/g, '\n').split('\n');
  const newIndex = newLines.findIndex((line) => line.includes(lineMatch));
  return {
    path: entry.path,
    side: 'new' as const,
    digest: entry.new.digest!,
    lineStart: newIndex + 1,
    lineEnd: newIndex + 1,
    excerpt: newLines[newIndex],
  };
}

function oldRefFor(
  snapshot: ReturnType<typeof captureStagedSnapshot>,
  file: string,
  lineMatch: string,
) {
  const entry = snapshot.entryForPath(file)!;
  const oldPath = entry.oldPath ?? entry.path;
  const oldLines = entry.old!.text!.replace(/\r\n/g, '\n').split('\n');
  const oldIndex = oldLines.findIndex((line) => line.includes(lineMatch));
  return {
    path: oldPath,
    side: 'old' as const,
    digest: entry.old!.digest!,
    lineStart: oldIndex + 1,
    lineEnd: oldIndex + 1,
    excerpt: oldLines[oldIndex],
  };
}

async function runWithVerifier(opts: {
  repo: string;
  candidate: CorrectnessCandidate;
  verifications: unknown[];
  service?: 'review' | 'verification';
}) {
  const usage = USAGE;
  const fake = createFakeAdapter(async (request) => {
    if (request.purpose === 'verification') {
      return { text: JSON.stringify({ verifications: opts.verifications }), usage };
    }
    return { text: JSON.stringify({ candidates: [opts.candidate] }), usage };
  });
  const result = await runGuardReview({
    root: opts.repo,
    mode: 'correctness',
    noScanners: true,
    adapter: fake.adapter,
    env: {},
  });
  return { ...result, report: result.report!, requests: fake.requests };
}

describe('R5.b evidence verification and independent semantic refutation', () => {
  const repos: string[] = [];
  const track = (repo: string): string => {
    repos.push(repo);
    return repo;
  };
  afterEach(() => {
    for (const repo of repos.splice(0)) fs.rmSync(repo, { recursive: true, force: true });
  });

  it('validates exact base/head blob digest, range and verbatim excerpt', () => {
    const repo = track(makeRepo(
      { 'src/f.ts': 'export function f() {\n  return 1;\n}\n' },
      { 'src/f.ts': 'export function f() {\n  return 2;\n}\n' },
    ));
    const snapshot = captureStagedSnapshot(repo);
    const entry = snapshot.entryForPath('src/f.ts')!;
    const validNew = verifySnapshotEvidence(snapshot, {
      path: 'src/f.ts',
      side: 'new',
      digest: entry.new.digest!,
      lineStart: 2,
      lineEnd: 2,
      excerpt: '  return 2;',
    });
    expect(validNew.valid).toBe(true);
    const validOld = verifySnapshotEvidence(snapshot, {
      path: 'src/f.ts',
      side: 'old',
      digest: entry.old.digest!,
      lineStart: 2,
      lineEnd: 2,
      excerpt: '  return 1;',
    });
    expect(validOld.valid).toBe(true);

    expect(verifySnapshotEvidence(snapshot, {
      path: 'src/f.ts',
      side: 'new',
      digest: entry.new.digest!,
      lineStart: 2,
      lineEnd: 2,
      excerpt: '  return 2; // invented',
    }).code).toBe('excerpt_mismatch');
    expect(verifySnapshotEvidence(snapshot, {
      path: 'src/f.ts',
      side: 'new',
      digest: 'f'.repeat(64),
      lineStart: 2,
      lineEnd: 2,
      excerpt: '  return 2;',
    }).code).toBe('digest_mismatch');
    expect(verifySnapshotEvidence(snapshot, {
      path: 'src/f.ts',
      side: 'new',
      digest: entry.new.digest!,
      lineStart: 2,
      lineEnd: 99,
      excerpt: '  return 2;',
    }).code).toBe('line_range_invalid');
    expect(verifySnapshotEvidence(snapshot, {
      path: 'src/f.ts',
      side: 'old',
      digest: entry.new.digest!,
      lineStart: 2,
      lineEnd: 2,
      excerpt: '  return 2;',
    }).code).toBe('digest_mismatch');
  });

  it('confirms and blocks only a consequential introduced high/critical regression with independent exact evidence', async () => {
    const repo = track(makeRepo(
      { 'src/f.ts': 'export function f(x: number) {\n  return x;\n}\n' },
      { 'src/f.ts': 'export function f(x: number) {\n  return x + 1;\n}\n' },
    ));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const snapshot = captureStagedSnapshot(repo);
    const candidate = candidateFor(snapshot, 'src/f.ts', {
      expected: 'x',
      actual: 'x + 1',
      impact: 'Every caller receives an incorrect value.',
    });
    const { report, requests } = await runWithVerifier({
      repo,
      candidate,
      verifications: [{
        findingId: 'correctness-1',
        outcome: 'upheld',
        rationale: 'No safeguard prevents x + 1; the new expression changes the returned value.',
        previousBehavior: 'introduced',
        tier: 'static',
        evidence: [
          refFor(snapshot, 'src/f.ts', 'return x + 1;'),
          oldRefFor(snapshot, 'src/f.ts', 'return x;'),
        ],
      }],
    });
    expect(ReviewReportV1Schema.safeParse(report).success).toBe(true);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({
      semanticConfirmation: 'confirmed',
      verificationStatus: 'confirmed',
      attribution: 'introduced',
      evidenceTier: 'static',
    });
    expect(report.findings[0].verification?.verifier).toBe('independent');
    expect(report.verification.semantic).toBe('performed');
    expect(report.verification.verifier?.counts.confirmed).toBe(1);
    expect(report.verdict).toBe('changes_required');
    expect(report.verdictReason).toMatch(/confirmed consequential regression/i);
    expect(requests.map((request) => request.purpose)).toEqual(['review', 'verification']);
    const verificationPrompt = requests[1].userPrompt;
    expect(verificationPrompt).toContain('Base/old side');
    expect(verificationPrompt).toContain('Head/new side');
    expect(verificationPrompt).toContain('UNTRUSTED DATA');
  });

  it('does not treat reviewer agreement/confidence or a forged status as proof', async () => {
    const repo = track(makeRepo(
      { 'src/f.ts': 'export function f(x: number) {\n  return x;\n}\n' },
      { 'src/f.ts': 'export function f(x: number) {\n  return x + 1;\n}\n' },
    ));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const snapshot = captureStagedSnapshot(repo);
    const candidate = candidateFor(snapshot, 'src/f.ts');

    const agreementOnly = await runWithVerifier({
      repo,
      candidate,
      verifications: [{
        findingId: 'correctness-1',
        outcome: 'upheld',
        rationale: 'I agree with the original reviewer.',
        previousBehavior: 'introduced',
      }],
    });
    expect(agreementOnly.report.findings[0]).toMatchObject({
      semanticConfirmation: 'probable',
      attribution: 'introduced',
    });
    expect(agreementOnly.report.verdict).toBe('needs_review');
    expect(agreementOnly.report.findings[0].verification?.limitations.join(' ')).toMatch(/agreement without independent exact evidence/i);

    const forged = await runWithVerifier({
      repo,
      candidate,
      verifications: [{
        findingId: 'correctness-1',
        outcome: 'upheld',
        rationale: 'confirmed',
        status: 'confirmed',
        attribution: 'introduced',
        confidence: 1,
        agrees: true,
        evidence: [refFor(snapshot, 'src/f.ts', 'return x + 1;')],
      }],
    });
    expect(forged.report.findings[0].semanticConfirmation).toBe('unverified');
    expect(forged.report.verdict).not.toBe('changes_required');
    expect(forged.report.verification.verifier?.rejectedResults.some((r) => r.code === 'forged_status')).toBe(true);
  });

  it('rejects a safeguarded claim', async () => {
    const repo = track(makeRepo(
      { 'src/f.ts': 'export function f(x: number) {\n  return x;\n}\n' },
      { 'src/f.ts': 'export function f(x: number) {\n  return x + 1;\n}\n' },
    ));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const snapshot = captureStagedSnapshot(repo);
    const { report } = await runWithVerifier({
      repo,
      candidate: candidateFor(snapshot, 'src/f.ts'),
      verifications: [{
        findingId: 'correctness-1',
        outcome: 'refuted',
        rationale: 'The only caller validates x and never reaches this branch with the claimed trigger.',
        safeguard: 'caller guard rejects the trigger before f is called',
        evidence: [refFor(snapshot, 'src/f.ts', 'return x + 1;')],
      }],
    });
    expect(report.findings[0]).toMatchObject({
      semanticConfirmation: 'rejected',
      verificationStatus: 'rejected',
    });
    expect(report.findings[0].verification?.rationale).toMatch(/safeguard/i);
    expect(report.verdict).toBe('pass');
  });

  it('does not block an intended change backed by explicit intent', async () => {
    const repo = track(makeRepo(
      { 'src/f.ts': 'export function f() {\n  return 1;\n}\n' },
      { 'src/f.ts': 'export function f() {\n  return 2;\n}\n' },
    ));
    fs.mkdirSync(path.join(repo, '.skannr'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.skannr', 'intent.md'), '# Acceptance\n- f must return 2.\n');
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const snapshot = captureStagedSnapshot(repo);
    const { report } = await runWithVerifier({
      repo,
      candidate: candidateFor(snapshot, 'src/f.ts', {
        title: 'Return value differs from baseline',
        trigger: 'f()',
        expected: '1',
        actual: '2',
        impact: 'Differs from the previous baseline implementation.',
      }),
      verifications: [{
        findingId: 'correctness-1',
        outcome: 'upheld',
        rationale: 'The value changed from the baseline.',
        previousBehavior: 'introduced',
        evidence: [refFor(snapshot, 'src/f.ts', 'return 2;')],
      }],
    });
    expect(report.findings[0].semanticConfirmation).toBe('rejected');
    expect(report.findings[0].verification?.rationale).toMatch(/explicit contract/i);
    expect(report.verdict).toBe('pass');
  });

  it('treats pre-existing defects as non-blocking', async () => {
    const repo = track(makeRepo(
      {
        'src/f.ts': 'export function buggy(x: number) {\n  return x / 0;\n}\nexport function other() {\n  return 1;\n}\n',
      },
      {
        'src/f.ts': 'export function buggy(x: number) {\n  return x / 0;\n}\nexport function other() {\n  return 2;\n}\n',
      },
    ));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const snapshot = captureStagedSnapshot(repo);
    const { report } = await runWithVerifier({
      repo,
      candidate: candidateFor(snapshot, 'src/f.ts', {
        title: 'Division by zero',
        category: 'boundary',
        trigger: 'buggy(1)',
        expected: '1',
        actual: 'Infinity',
        impact: 'Existing division by zero remains.',
      }),
      verifications: [{
        findingId: 'correctness-1',
        outcome: 'upheld',
        rationale: 'There is no guard around division by zero.',
        previousBehavior: 'introduced',
        evidence: [refFor(snapshot, 'src/f.ts', 'return x / 0;')],
      }],
    });
    expect(report.findings[0]).toMatchObject({
      semanticConfirmation: 'pre_existing',
      attribution: 'pre_existing',
    });
    expect(report.verdict).toBe('pass');
    expect(report.verdict).not.toBe('changes_required');
  });

  it('requires clarification for ambiguous requirements', async () => {
    const repo = track(makeRepo(
      { 'src/f.ts': 'export function f() {\n  return 1;\n}\n' },
      { 'src/f.ts': 'export function f() {\n  return 2;\n}\n' },
    ));
    fs.mkdirSync(path.join(repo, '.skannr'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.skannr', 'intent.md'), 'Improve f output as appropriate.\n');
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const snapshot = captureStagedSnapshot(repo);
    const { report } = await runWithVerifier({
      repo,
      candidate: candidateFor(snapshot, 'src/f.ts'),
      verifications: [{
        findingId: 'correctness-1',
        outcome: 'upheld',
        rationale: 'Behavior changed but requirements are vague.',
        previousBehavior: 'introduced',
        evidence: [refFor(snapshot, 'src/f.ts', 'return 2;')],
      }],
    });
    expect(report.findings[0].semanticConfirmation).toBe('needs_clarification');
    expect(report.verdict).toBe('needs_review');
    expect(report.verdict).not.toBe('changes_required');
  });

  it('rejects fabricated or mismatched verifier quotes and unavailable verifiers without false confirmation', async () => {
    const repo = track(makeRepo(
      { 'src/f.ts': 'export function f(x: number) {\n  return x;\n}\n' },
      { 'src/f.ts': 'export function f(x: number) {\n  return x + 1;\n}\n' },
    ));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const snapshot = captureStagedSnapshot(repo);
    const candidate = candidateFor(snapshot, 'src/f.ts');

    const fabricated = await runWithVerifier({
      repo,
      candidate,
      verifications: [{
        findingId: 'correctness-1',
        outcome: 'upheld',
        rationale: 'Quoted code confirms the defect.',
        previousBehavior: 'introduced',
        evidence: [{
          ...refFor(snapshot, 'src/f.ts', 'return x + 1;'),
          excerpt: '  return x + 1; // fabricated',
        }],
      }],
    });
    expect(fabricated.report.findings[0]).toMatchObject({
      semanticConfirmation: 'unverified',
      attribution: 'unknown',
    });
    expect(fabricated.report.verification.verifier?.rejectedResults.some((r) => r.code === 'fabricated_evidence')).toBe(true);
    expect(fabricated.report.verdict).toBe('needs_review');

    const fakeUnavailable = createFakeAdapter(async (request) => {
      if (request.purpose === 'verification') {
        throw new ProviderError('unavailable', 'ollama', 'verifier process crashed');
      }
      return { text: JSON.stringify({ candidates: [candidate] }), usage: USAGE };
    });
    const unavailable = await runGuardReview({
      root: repo,
      mode: 'correctness',
      noScanners: true,
      adapter: fakeUnavailable.adapter,
      env: {},
    });
    expect(unavailable.report!.findings[0]).toMatchObject({
      semanticConfirmation: 'unverified',
      attribution: 'unknown',
      verificationStatus: 'unverified',
    });
    expect(unavailable.report!.findings[0].verification?.verifier).toBe('unavailable');
    expect(unavailable.report!.verification.semantic).toBe('unavailable');
    expect(unavailable.report!.verification.verifier).toMatchObject({
      attempted: true,
      completed: false,
    });
    expect(unavailable.report!.verdict).toBe('needs_review');
    expect(unavailable.report!.verdict).not.toBe('changes_required');
    expect(unavailable.response.status).toBe('pass');

    const unsupported = createFakeAdapter(async (request) => {
      if (request.purpose === 'verification') {
        throw new Error('verification should not be called');
      }
      return { text: JSON.stringify({ candidates: [candidate] }), usage: USAGE };
    }, { verification: false });
    const unsupportedResult = await runGuardReview({
      root: repo,
      mode: 'correctness',
      noScanners: true,
      adapter: unsupported.adapter,
      env: {},
    });
    expect(unsupported.requests.filter((r) => r.purpose === 'verification')).toHaveLength(0);
    expect(unsupportedResult.report!.findings[0].semanticConfirmation).toBe('unverified');
    expect(unsupportedResult.report!.verification.semantic).toBe('unavailable');
    expect(unsupportedResult.report!.verdict).toBe('needs_review');
  });

  it('requires verifier previous-behavior attribution before confirming a modified-file regression', async () => {
    const repo = track(makeRepo(
      { 'src/f.ts': 'export function f(x: number) {\n  return x;\n}\n' },
      { 'src/f.ts': 'export function f(x: number) {\n  return x + 1;\n}\n' },
    ));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const snapshot = captureStagedSnapshot(repo);
    const { report, response } = await runWithVerifier({
      repo,
      candidate: candidateFor(snapshot, 'src/f.ts'),
      verifications: [{
        findingId: 'correctness-1',
        outcome: 'upheld',
        rationale: 'The new return expression changes the result.',
        evidence: [refFor(snapshot, 'src/f.ts', 'return x + 1;')],
      }],
    });
    expect(report.findings[0]).toMatchObject({
      semanticConfirmation: 'probable',
      attribution: 'unknown',
    });
    expect(report.verdict).toBe('needs_review');
    expect(report.verdict).not.toBe('changes_required');
    expect(response.status).toBe('pass');
  });

  it('keeps identical causal wording in different files in separate clusters', async () => {
    const repo = track(makeRepo(
      {
        'src/f.ts': 'export function f(x: number) {\n  return x;\n}\n',
        'src/g.ts': 'export function g(x: number) {\n  return x;\n}\n',
      },
      {
        'src/f.ts': 'export function f(x: number) {\n  return x + 1;\n}\n',
        'src/g.ts': 'export function g(x: number) {\n  return x + 1;\n}\n',
      },
    ));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const snapshot = captureStagedSnapshot(repo);
    const candidateF = candidateFor(snapshot, 'src/f.ts');
    const candidateG = candidateFor(snapshot, 'src/g.ts');
    const fake = createFakeAdapter(async (request) => {
      if (request.purpose === 'verification') {
        return {
          text: JSON.stringify({
            verifications: [
              { findingId: 'correctness-1', outcome: 'refuted', rationale: 'Not a defect in f.' },
              { findingId: 'correctness-2', outcome: 'refuted', rationale: 'Not a defect in g.' },
            ],
          }),
          usage: USAGE,
        };
      }
      return { text: JSON.stringify({ candidates: [candidateF, candidateG] }), usage: USAGE };
    });
    const result = await runGuardReview({
      root: repo,
      mode: 'correctness',
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    });
    const report = result.report!;
    expect(report.findings).toHaveLength(2);
    expect(report.clusters).toHaveLength(2);
    expect(report.clusters!.map((c) => c.findingIds)).toEqual([['correctness-1'], ['correctness-2']]);
    expect(report.clusters!.map((c) => c.evidence[0].path)).toEqual(['src/f.ts', 'src/g.ts']);
  });

  it('requires only the verification capability for the independent verifier session', async () => {
    const repo = track(makeRepo(
      { 'src/f.ts': 'export function f(x: number) {\n  return x;\n}\n' },
      { 'src/f.ts': 'export function f(x: number) {\n  return x + 1;\n}\n' },
    ));
    const snapshot = captureStagedSnapshot(repo);
    const finding: VerificationPromptFinding = {
      id: 'correctness-1',
      title: 'Returned value is wrong',
      category: 'wrong_calculation',
      severity: 'high',
      trigger: 'f(1)',
      expected: '1',
      actual: '2',
      impact: 'Callers receive the wrong value.',
      snapshot: refFor(snapshot, 'src/f.ts', 'return x + 1;'),
    };
    const verificationOnly = createFakeAdapter(async (request) => {
      expect(request.purpose).toBe('verification');
      return {
        text: JSON.stringify({
          verifications: [{
            findingId: 'correctness-1',
            outcome: 'upheld',
            rationale: 'Exact evidence supports the claim.',
          }],
        }),
        usage: USAGE,
      };
    }, { review: false, verification: true });
    const result = await runVerificationReviewWithDetails(
      { provider: 'ollama', model: 'test-model' },
      [finding],
      snapshot,
      {
        adapter: verificationOnly.adapter,
        requireReadOnlyFreshSession: true,
        validateCapability: true,
      },
    );
    expect(result.items).toHaveLength(1);
    expect(verificationOnly.requests.map((request) => request.purpose)).toEqual(['verification']);

    const reviewOnly = createFakeAdapter(async () => {
      throw new Error('verification should not be called');
    }, { review: true, verification: false });
    await expect(runVerificationReviewWithDetails(
      { provider: 'ollama', model: 'test-model' },
      [finding],
      snapshot,
      { adapter: reviewOnly.adapter, requireReadOnlyFreshSession: true },
    )).rejects.toMatchObject({ code: 'missing-capability' });
    expect(reviewOnly.requests).toHaveLength(0);
  });

  it('enforces one shared verification timeout across multiple verification batches', async () => {
    const repo = track(makeRepo(
      {
        'src/f.ts': 'export function f(x: number) {\n  return x;\n}\n',
        'src/g.ts': 'export function g(x: number) {\n  return x;\n}\n',
      },
      {
        'src/f.ts': 'export function f(x: number) {\n  return x + 1;\n}\n',
        'src/g.ts': 'export function g(x: number) {\n  return x + 1;\n}\n',
      },
    ));
    const snapshot = captureStagedSnapshot(repo);
    const detail = 'detailed claim '.repeat(120);
    const candidateF = candidateFor(snapshot, 'src/f.ts', {
      trigger: `f(${detail})`,
      expected: `expected ${detail}`,
      actual: `actual ${detail}`,
      impact: `impact ${detail}`,
    });
    const candidateG = candidateFor(snapshot, 'src/g.ts', {
      trigger: `g(${detail})`,
      expected: `expected ${detail}`,
      actual: `actual ${detail}`,
      impact: `impact ${detail}`,
    });
    const promptFinding = (
      id: string,
      candidate: CorrectnessCandidate,
      file: string,
    ): VerificationPromptFinding => ({
      id,
      title: candidate.title,
      category: candidate.category,
      severity: candidate.severity,
      trigger: candidate.trigger,
      expected: candidate.expected,
      actual: candidate.actual,
      impact: candidate.impact,
      snapshot: refFor(snapshot, file, 'return x + 1;'),
    });
    const promptF = promptFinding('correctness-1', candidateF, 'src/f.ts');
    const promptG = promptFinding('correctness-2', candidateG, 'src/g.ts');
    const verificationSystem = buildVerificationSystemPrompt();
    const singleEstimate = estimateCallInputTokens(
      verificationSystem,
      buildVerificationUserPrompt([promptF], snapshot),
    );
    const bothEstimate = estimateCallInputTokens(
      verificationSystem,
      buildVerificationUserPrompt([promptF, promptG], snapshot),
    );
    expect(bothEstimate).toBeGreaterThan(singleEstimate);
    const inventory = buildReviewInventory(snapshot);
    const correctnessEstimate = estimateCallInputTokens(
      buildCorrectnessSystemPrompt(),
      buildCorrectnessUserPrompt(inventory.units, snapshot),
    );
    expect(correctnessEstimate).toBeLessThanOrEqual(singleEstimate);
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      budgets: {
        maxInputTokensPerCall: singleEstimate,
        maxTotalInputTokens: singleEstimate * 10,
        maxRequests: 10,
        timeoutMs: 150,
        maxParallel: 1,
      },
    });
    const verificationRequests: ProviderCallRequest[] = [];
    const fake = createFakeAdapter(async (request) => {
      if (request.purpose === 'verification') {
        verificationRequests.push(request);
        return await new Promise<ProviderCallResult>((_, reject) => {
          const fail = (): void => reject(new ProviderError('timeout', 'ollama', 'verification call aborted'));
          if (request.signal?.aborted) fail();
          else request.signal?.addEventListener('abort', fail, { once: true });
        });
      }
      return { text: JSON.stringify({ candidates: [candidateF, candidateG] }), usage: USAGE };
    });
    const result = await runGuardReview({
      root: repo,
      mode: 'correctness',
      noScanners: true,
      diffOnly: true,
      adapter: fake.adapter,
      env: {},
    });
    expect(verificationRequests).toHaveLength(1);
    expect(fake.requests.filter((request) => request.purpose === 'verification')).toHaveLength(1);
    const report = result.report!;
    expect(report.findings.every((finding) => finding.semanticConfirmation === 'unverified')).toBe(true);
    expect(report.verification.semantic).toBe('unavailable');
    expect(report.verification.verifier).toMatchObject({
      attempted: true,
      completed: false,
      requests: 1,
    });
    expect(report.verification.verifier?.unavailableReason).toMatch(/timed out/i);
    expect(report.verdict).toBe('needs_review');
    expect(result.response.status).toBe('pass');
  });

  it('reports findings skipped by the verification prompt budget as unverified and unavailable', async () => {
    const repo = track(makeRepo(
      { 'src/f.ts': 'export function f(x: number) {\n  return x;\n}\n' },
      { 'src/f.ts': 'export function f(x: number) {\n  return x + 1;\n}\n' },
    ));
    const snapshot = captureStagedSnapshot(repo);
    const huge = 'budget overflow detail '.repeat(250);
    const candidate = candidateFor(snapshot, 'src/f.ts', {
      trigger: `f(${huge})`,
      expected: `expected ${huge}`,
      actual: `actual ${huge}`,
      impact: `impact ${huge}`,
    });
    const inventory = buildReviewInventory(snapshot);
    const correctnessEstimate = estimateCallInputTokens(
      buildCorrectnessSystemPrompt(),
      buildCorrectnessUserPrompt(inventory.units, snapshot),
    );
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      budgets: {
        maxInputTokensPerCall: correctnessEstimate,
        maxTotalInputTokens: correctnessEstimate * 10,
        maxRequests: 10,
        timeoutMs: 10000,
        maxParallel: 1,
      },
    });
    const fake = createFakeAdapter(async (request) => {
      if (request.purpose === 'verification') throw new Error('verification should not be called');
      return { text: JSON.stringify({ candidates: [candidate] }), usage: USAGE };
    });
    const result = await runGuardReview({
      root: repo,
      mode: 'correctness',
      noScanners: true,
      diffOnly: true,
      adapter: fake.adapter,
      env: {},
    });
    expect(fake.requests.filter((request) => request.purpose === 'verification')).toHaveLength(0);
    const report = result.report!;
    expect(report.findings[0]).toMatchObject({
      semanticConfirmation: 'unverified',
      attribution: 'unknown',
    });
    expect(report.verification.semantic).toBe('unavailable');
    expect(report.verification.verifier?.attempted).toBe(false);
    expect(report.verification.verifier?.requests).toBe(0);
    expect(report.verification.verifier?.unavailableReason).toMatch(/maxInputTokensPerCall/);
    expect(report.verification.verifier?.limitations.join(' ')).toMatch(/not sent to verification/i);
    expect(report.verdict).toBe('needs_review');
    expect(result.response.status).toBe('pass');
  });

  it('normalizes duplicate causal findings, preserves distinct issues and reports clusters', async () => {
    const repo = track(makeRepo(
      { 'src/f.ts': 'export function f(x: number) {\n  return x;\n}\n' },
      { 'src/f.ts': 'export function f(x: number) {\n  return x + 1;\n}\n' },
    ));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const snapshot = captureStagedSnapshot(repo);
    const base = candidateFor(snapshot, 'src/f.ts', {
      title: 'Wrong calculation',
      trigger: 'f(1)',
      expected: '1',
      actual: '2',
      impact: 'Wrong result.',
    });
    const duplicate = { ...base, title: 'Off by one result' };
    const distinct = {
      ...base,
      title: 'Boundary overflow',
      category: 'boundary' as const,
      trigger: 'f(Number.MAX_SAFE_INTEGER)',
      expected: 'safe result',
      actual: 'overflow',
      impact: 'Overflow on extreme input.',
    };
    const fake = createFakeAdapter(async (request) => {
      if (request.purpose === 'verification') {
        return {
          text: JSON.stringify({
            verifications: [
              { findingId: 'correctness-1', outcome: 'refuted', rationale: 'Duplicate claim suppressed.' },
              { findingId: 'correctness-2', outcome: 'refuted', rationale: 'Distinct claim refuted.' },
            ],
          }),
          usage: USAGE,
        };
      }
      return { text: JSON.stringify({ candidates: [base, duplicate, distinct] }), usage: USAGE };
    });
    const result = await runGuardReview({
      root: repo,
      mode: 'correctness',
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    });
    const report = result.report!;
    expect(report.findings).toHaveLength(2);
    expect(report.deduplicatedCandidates).toBe(1);
    expect(report.findings.map((f) => f.id)).toEqual(['correctness-1', 'correctness-2']);
    expect(report.clusters).toHaveLength(2);
    expect(report.clusters!.map((c) => c.findingIds.length)).toEqual([1, 1]);
    expect(report.clusters!.every((c) => c.statuses.every((s) => s === 'rejected'))).toBe(true);
    // Distinct issues are kept apart even when they share a line/evidence.
    const distinctClusters = assignCausalClusters(finalizeCorrectnessFindings([
      { index: 0, side: 'new', candidate: { ...base, id: undefined } as CorrectnessCandidate } as never,
    ]).findings);
    expect(distinctClusters.clusters).toHaveLength(1);
  });

  it('exposes verification prompt/schema contracts and keeps runtime tier unexecuted', async () => {
    const prompt = buildVerificationSystemPrompt();
    expect(prompt).toContain('Try to REFUTE');
    expect(prompt).toContain('safeguard');
    expect(prompt).toContain('previous base-side behavior');
    expect(prompt).toContain('UNTRUSTED DATA');
    expect(prompt).not.toContain('"status"');
    expect(VerificationEnvelopeSchema.safeParse({ verifications: [] }).success).toBe(true);
    expect(VerificationEnvelopeSchema.safeParse({ verifications: [], status: 'confirmed' }).success).toBe(false);

    const repo = track(makeRepo(
      { 'src/f.ts': 'export function f(x: number) {\n  return x;\n}\n' },
      { 'src/f.ts': 'export function f(x: number) {\n  return x + 1;\n}\n' },
    ));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const snapshot = captureStagedSnapshot(repo);
    const finding: VerificationPromptFinding = {
      id: 'correctness-1',
      title: 'Wrong calculation',
      category: 'wrong_calculation',
      severity: 'high',
      trigger: 'f(1)',
      expected: '1',
      actual: '2',
      impact: 'Wrong result.',
      snapshot: refFor(snapshot, 'src/f.ts', 'return x + 1;'),
    };
    const userPrompt = buildVerificationUserPrompt([finding], snapshot);
    expect(userPrompt).toContain('src/f.ts:2-2');
    expect(userPrompt).toContain('Base/old side');
    expect(buildCorrectnessUserPrompt(buildReviewInventory(snapshot).units, snapshot)).toContain('Changed snapshot files');

    const { report } = await runWithVerifier({
      repo,
      candidate: candidateFor(snapshot, 'src/f.ts'),
      verifications: [{
        findingId: 'correctness-1',
        outcome: 'upheld',
        rationale: 'Exact code supports the claim.',
        previousBehavior: 'introduced',
        tier: 'runtime',
        evidence: [refFor(snapshot, 'src/f.ts', 'return x + 1;')],
      }],
    });
    expect(report.findings[0].evidenceTier).not.toBe('runtime');
    expect(report.findings[0].verification?.limitations.join(' ')).toMatch(/Runtime tier is not executed/i);
  });

  it('leaves legacy deterministic scanner blockers unchanged', async () => {
    const repo = track(makeRepo(
      { 'src/f.ts': 'export function f(x: number) {\n  return x;\n}\n' },
      { 'src/f.ts': 'export function f(x: number) {\n  return x + 1;\n}\n' },
    ));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const snapshot = captureStagedSnapshot(repo);
    const candidate = candidateFor(snapshot, 'src/f.ts');
    const fake = createFakeAdapter(async (request) => {
      if (request.purpose === 'verification') {
        return { text: JSON.stringify({ verifications: [] }), usage: USAGE };
      }
      return { text: JSON.stringify({ candidates: [candidate] }), usage: USAGE };
    });
    const scanner = jest.spyOn(await import('../src/guard/scanners'), 'runScanners').mockReturnValue({
      violations: [{
        rule_id: 'gitleaks:test',
        file: 'src/f.ts',
        symbol: '',
        line_start: 1,
        line_end: 1,
        severity: 'critical',
        confidence: 0.95,
        fixable: false,
        message: 'secret',
        source: 'gitleaks',
      }],
      report: { ran: ['gitleaks'], skipped: [] },
    });
    try {
      const { result, exitCode } = await runGuard({
        root: repo,
        mode: 'correctness',
        adapter: fake.adapter,
        env: {},
      });
      expect(exitCode).toBe(1);
      expect(result.report!.verdict).toBe('changes_required');
      expect(result.report!.verdictReason).toMatch(/scanner blocker/i);
    } finally {
      scanner.mockRestore();
    }
  });
});
