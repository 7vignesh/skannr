/**
 * R3.a-2 / R3.b integration (#126, #119): deterministic fake-model correctness
 * scenarios (wrong calculation, boundary, state transition, clean, forged
 * output), discovery/capability checks, read-only fresh sessions, incomplete
 * coverage and comparison against legacy rules mode.
 *
 * These are deterministic pipeline tests. They do NOT measure model quality and
 * make no live or paid inference call.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { runGuardReview } from '../src/guard/review-runner';
import { runGuard } from '../src/guard/index';
import { captureStagedSnapshot } from '../src/guard/review/snapshot';
import { buildReviewInventory } from '../src/guard/review/inventory';
import {
  buildCorrectnessSystemPrompt,
  buildCorrectnessUserPrompt,
  type CorrectnessCandidate,
} from '../src/guard/review/correctness';
import { ReviewReportV1Schema } from '../src/guard/review/report';
import { estimateCallInputTokens, ReviewBudgetError } from '../src/guard/budgets';
import { ProviderError } from '../src/guard/providers';
import * as scannerModule from '../src/guard/scanners';
import type { Violation } from '../src/guard/types';
import type {
  ProviderAdapter,
  ProviderCallRequest,
  ProviderCallResult,
  ProviderCapabilities,
  ProviderName,
  ProviderTransport,
} from '../src/guard/providers';

const GOOD_RULES = JSON.stringify({ violations: [], status: 'pass', summary: 'All good.' });

function git(repo: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd: repo,
    stdio: 'ignore',
    windowsHide: true,
  });
}

function makeRepo(baseFiles: Record<string, string>, staged: Record<string, string>): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-correct-runner-'));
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

function createFakeAdapter(opts: {
  name?: ProviderName;
  transport?: ProviderTransport;
  capabilities?: Partial<ProviderCapabilities>;
  discoverAvailable?: boolean;
  discoverReason?: string;
  call?: (request: ProviderCallRequest, index: number) => Promise<ProviderCallResult>;
} = {}) {
  const name: ProviderName = opts.name ?? 'ollama';
  const transport: ProviderTransport = opts.transport ?? 'local';
  const capabilities = { ...DEFAULT_CAPS, ...opts.capabilities };
  const calls: ProviderCallRequest[] = [];
  const usage = { available: true, source: 'provider' as const, inputTokens: 40, outputTokens: 10 };
  const adapter: ProviderAdapter = {
    name,
    transport,
    capabilities,
    authHint: 'test-only',
    discover: jest.fn(async () => ({
      provider: name,
      available: opts.discoverAvailable ?? true,
      ...(opts.discoverReason ? { reason: opts.discoverReason } : {}),
      version: '1.0.0',
      capabilities,
      transport,
    })),
    checkCapability: jest.fn(() => {
      if (!capabilities.review) {
        throw new ProviderError('missing-capability', name, `Provider ${name} does not support review.`);
      }
    }),
    call: jest.fn(async (request: ProviderCallRequest) => {
      calls.push(request);
      if (opts.call) return await opts.call(request, calls.length - 1);
      return { text: JSON.stringify({ candidates: [] }), usage };
    }),
  };
  return { adapter, calls, usage };
}

function candidateFor(
  snapshot: ReturnType<typeof captureStagedSnapshot>,
  file: string,
  overrides: Partial<CorrectnessCandidate> = {},
): CorrectnessCandidate {
  const entry = snapshot.entryForPath(file)!;
  const text = entry.new.text!.replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const lineIndex = lines.findIndex((line) => line.trim() !== '' && line.trim() !== '{' && line.trim() !== '}');
  const targetIndex = lineIndex === -1 ? 0 : lineIndex;
  return {
    title: 'Wrong calculation in changed code',
    category: 'wrong_calculation',
    severity: 'high',
    trigger: 'normal input',
    expected: 'correct result',
    actual: 'wrong result',
    impact: 'callers receive an incorrect value',
    snapshot: {
      path: entry.path,
      digest: entry.new.digest!,
      lineStart: targetIndex + 1,
      lineEnd: targetIndex + 1,
      excerpt: lines[targetIndex],
    },
    ...overrides,
  };
}

describe('correctness mode runner integration (R3.a-2 / R3.b)', () => {
  const repos: string[] = [];
  const track = (repo: string): string => {
    repos.push(repo);
    return repo;
  };
  afterEach(() => {
    for (const repo of repos.splice(0)) fs.rmSync(repo, { recursive: true, force: true });
  });

  it('reports a wrong calculation and compares with legacy rules mode deterministically', async () => {
    const repo = track(makeRepo(
      { 'src/calc.ts': 'function average(values: number[]) {\n  return values.reduce((a, b) => a + b, 0) / values.length;\n}\n' },
      { 'src/calc.ts': 'function average(values: number[]) {\n  return values.reduce((a, b) => a + b, 0) / (values.length + 1);\n}\n' },
    ));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline', model: 'fake' });
    const snapshot = captureStagedSnapshot(repo);
    const modeled = candidateFor(snapshot, 'src/calc.ts', {
      title: 'Average divides by length plus one',
      trigger: 'average([1, 2])',
      expected: '1.5',
      actual: '1',
    });
    const fake = createFakeAdapter({
      call: async (request) => request.purpose === 'verification'
        ? { text: JSON.stringify({ verifications: [] }), usage: { available: true, source: 'provider', inputTokens: 20, outputTokens: 5 } }
        : { text: JSON.stringify({ candidates: [modeled] }), usage: { available: true, source: 'provider', inputTokens: 40, outputTokens: 10 } },
    });

    const result = await runGuardReview({
      root: repo,
      mode: 'correctness',
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    });
    const report = result.report!;
    expect(ReviewReportV1Schema.safeParse(report).success).toBe(true);
    expect(report.kind).toBe('staged');
    expect(report.manifestDigest).toBe(snapshot.identity.manifestDigest);
    expect(report.base.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(report.head).toMatchObject({ kind: 'index', treeSha: snapshot.identity.newTreeSha });
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({
      id: 'correctness-1',
      category: 'wrong_calculation',
      source: 'model',
      evidenceStatus: 'snapshot_validated',
      semanticConfirmation: 'unverified',
      verificationStatus: 'unverified',
      attribution: 'unknown',
    });
    expect(report.completeness).toBe('complete');
    expect(report.verdict).toBe('needs_review');
    expect(report.verification.semantic).toBe('performed');
    expect(report.requests).toBe(2);
    expect(report.usage.source).toBe('provider');
    expect(report.hunkDispositions[0].status).toBe('reviewed');
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]).toMatchObject({ restricted: true, root: repo, purpose: 'review' });
    expect(fake.calls[1]).toMatchObject({ restricted: true, root: repo, purpose: 'verification' });
    expect(report.promptDiagnostics?.map((diag) => diag.purpose)).toEqual(['review', 'verification']);
    const reviewDiagnostic = report.promptDiagnostics![0];
    expect(reviewDiagnostic).toMatchObject({ mode: 'correctness', batchIndex: 0 });
    expect(reviewDiagnostic.units).toBeGreaterThan(0);
    expect(reviewDiagnostic.systemPromptTokens).toBeGreaterThan(0);
    expect(reviewDiagnostic.basePromptTokens).toBeGreaterThan(0);
    expect(reviewDiagnostic.userPromptTokens).toBeGreaterThan(0);
    expect(reviewDiagnostic.totalInputTokens).toBeGreaterThan(0);
    expect(reviewDiagnostic.status).toBe('completed');
    expect(new Set(reviewDiagnostic.contextSpanKeys ?? []).size).toBe((reviewDiagnostic.contextSpanKeys ?? []).length);

    // Deterministic pilot comparison: legacy rules mode misses the same defect.
    const rulesFake = createFakeAdapter({
      call: async () => ({ text: GOOD_RULES, usage: { available: true, source: 'provider', inputTokens: 40, outputTokens: 10 } }),
    });
    const rulesResult = await runGuardReview({
      root: repo,
      noScanners: true,
      adapter: rulesFake.adapter,
      env: {},
    });
    expect(rulesResult.report).toBeUndefined();
    expect(rulesResult.response.violations).toHaveLength(0);
    expect(rulesResult.response.status).toBe('pass');
  });

  it.each([
    [
      'boundary',
      'for (let i = 0; i < items.length; i++) {\n    total += items[i] ?? 0;\n  }',
      'for (let i = 0; i <= items.length; i++) {\n    total += items[i] ?? 0;\n  }',
    ],
    [
      'state_transition',
      'let ready = true;\n  process.nextTick(() => { ready = true; });\n  return ready;',
      'let ready = false;\n  process.nextTick(() => { ready = true; });\n  return ready;',
    ],
  ] as const)('reports a %s defect from structured fake output', async (category, baseBody, stagedBody) => {
    const repo = track(makeRepo(
      { 'src/logic.ts': `function run(items: number[]) {\n  let total = 0;\n  ${baseBody.split('\n').join('\n  ')}\n  return total;\n}\n` },
      {
        'src/logic.ts': `function run(items: number[]) {\n  let total = 0;\n  ${stagedBody.split('\n').join('\n  ')}\n  return total;\n}\n`,
      },
    ));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const snapshot = captureStagedSnapshot(repo);
    const modeled = candidateFor(snapshot, 'src/logic.ts', {
      title: `${category} defect`,
      category,
      severity: 'high',
      trigger: 'edge input',
      expected: 'expected behavior',
      actual: 'actual behavior',
    });
    const fake = createFakeAdapter({
      call: async () => ({ text: JSON.stringify({ candidates: [modeled] }), usage: { available: true, source: 'provider', inputTokens: 40, outputTokens: 10 } }),
    });
    const result = await runGuardReview({ root: repo, mode: 'correctness', noScanners: true, adapter: fake.adapter, env: {} });
    expect(result.report!.findings).toHaveLength(1);
    expect(result.report!.findings[0].category).toBe(category);
    expect(result.report!.verdict).toBe('needs_review');
    expect(result.report!.completeness).toBe('complete');
  });

  it('passes a clean change with an empty candidate list and exits 0', async () => {
    const repo = track(makeRepo(
      { 'src/clean.ts': 'export function add(a: number, b: number) {\n  return a + b;\n}\n' },
      { 'src/clean.ts': 'export function add(a: number, b: number) {\n  return a + b;\n}\n\nexport function use() {\n  return add(1, 2);\n}\n' },
    ));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const fake = createFakeAdapter();
    const { result, exitCode } = await runGuard({
      root: repo,
      mode: 'correctness',
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    });
    expect(exitCode).toBe(0);
    expect(result.report!.verdict).toBe('pass');
    expect(result.report!.completeness).toBe('complete');
    expect(result.report!.findings).toEqual([]);
    expect(result.report!.rejectedCandidates).toEqual([]);
    expect(result.report!.verification.semantic).toBe('not_performed');
  });

  it('records every forged or schema-invalid candidate rejection without silent skipping', async () => {
    const repo = track(makeRepo(
      { 'src/a.ts': 'export function f() {\n  return 1;\n}\n' },
      { 'src/a.ts': 'export function f() {\n  return 2;\n}\n' },
    ));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const snapshot = captureStagedSnapshot(repo);
    const entry = snapshot.entryForPath('src/a.ts')!;
    const forged = [
      { title: 'missing fields' },
      candidateFor(snapshot, 'src/a.ts', {
        title: 'wrong digest',
        snapshot: { ...candidateFor(snapshot, 'src/a.ts').snapshot, digest: 'f'.repeat(64) },
      }),
      candidateFor(snapshot, 'src/a.ts', {
        title: 'invented excerpt',
        snapshot: { ...candidateFor(snapshot, 'src/a.ts').snapshot, excerpt: 'return 999;' },
      }),
      candidateFor(snapshot, 'src/a.ts', {
        title: 'untouched path',
        snapshot: { ...candidateFor(snapshot, 'src/a.ts').snapshot, path: 'src/untouched.ts' },
      }),
      candidateFor(snapshot, 'src/a.ts', {
        title: 'wrong range',
        snapshot: { ...candidateFor(snapshot, 'src/a.ts').snapshot, lineStart: 50, lineEnd: 60 },
      }),
    ];
    const fake = createFakeAdapter({
      call: async () => ({ text: JSON.stringify({ candidates: forged }), usage: { available: true, source: 'provider', inputTokens: 40, outputTokens: 10 } }),
    });
    const { result, exitCode } = await runGuard({ root: repo, mode: 'correctness', noScanners: true, adapter: fake.adapter, env: {} });
    const report = result.report!;
    expect(exitCode).toBe(2);
    expect(report.findings).toEqual([]);
    expect(report.rejectedCandidates).toHaveLength(5);
    expect(report.rejectedCandidates.map((r) => r.code).sort()).toEqual([
      'digest_mismatch',
      'excerpt_mismatch',
      'invalid_schema',
      'line_range_invalid',
      'path_not_changed',
    ]);
    expect(report.rejectedCandidates.every((r) => r.reason.length > 0)).toBe(true);
    expect(report.rejectedCandidates.map((r) => r.index)).toEqual([0, 1, 2, 3, 4]);
    expect(entry.new.digest).toBeTruthy();
    expect(report.verdict).toBe('needs_review');
    expect(report.completeness).toBe('complete');
    expect(fake.calls).toHaveLength(1);
  });

  it('requires fresh read-only structured sessions and reports provider discovery availability', async () => {
    const repo = track(makeRepo(
      { 'src/a.ts': 'export function f() {\n  return 1;\n}\n' },
      { 'src/a.ts': 'export function f() {\n  return 2;\n}\n' },
    ));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });

    const unavailable = createFakeAdapter({ discoverAvailable: false, discoverReason: 'not installed' });
    const r1 = await runGuardReview({ root: repo, mode: 'correctness', noScanners: true, adapter: unavailable.adapter, env: {} });
    expect(unavailable.calls).toHaveLength(0);
    expect(r1.report!.model).toMatchObject({ status: 'unavailable' });
    expect(r1.report!.model.error).toMatch(/unavailable/i);
    expect(r1.report!.completeness).toBe('unavailable');
    expect(r1.report!.verdict).toBe('needs_review');
    expect(r1.report!.requests).toBe(0);

    for (const missing of ['readOnly', 'freshSession'] as const) {
      const fake = createFakeAdapter({ capabilities: { [missing]: false } });
      const r = await runGuardReview({ root: repo, mode: 'correctness', noScanners: true, adapter: fake.adapter, env: {} });
      expect(fake.calls).toHaveLength(0);
      expect(r.report!.model.error).toMatch(new RegExp(`missing .*${missing}|${missing}`));
      expect(r.report!.verdict).toBe('needs_review');
    }
  });

  it('retains partial findings when a later model batch fails', async () => {
    const makeBody = (n: number) => `export function f(x: number) {\n  return x + ${n};\n}\n`;
    const repo = track(makeRepo(
      { 'src/a.ts': makeBody(1), 'src/b.ts': makeBody(2) },
      { 'src/a.ts': makeBody(10), 'src/b.ts': makeBody(20) },
    ));
    const snapshot = captureStagedSnapshot(repo);
    const inventory = buildReviewInventory(snapshot);
    expect(inventory.units.length).toBe(2);
    const systemPrompt = buildCorrectnessSystemPrompt();
    const singleCosts = inventory.units.map((u) => estimateCallInputTokens(systemPrompt, buildCorrectnessUserPrompt([u], snapshot)));
    const maxSingle = Math.max(...singleCosts);
    expect(estimateCallInputTokens(systemPrompt, buildCorrectnessUserPrompt(inventory.units, snapshot))).toBeGreaterThan(maxSingle);
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      budgets: { maxInputTokensPerCall: maxSingle, maxTotalInputTokens: maxSingle * 10, maxRequests: 10, maxParallel: 1 },
    });
    const fake = createFakeAdapter({
      call: async (request, index) => {
        if (index === 0) {
          const file = request.userPrompt.includes('src/a.ts') ? 'src/a.ts' : 'src/b.ts';
          return {
            text: JSON.stringify({ candidates: [candidateFor(snapshot, file)] }),
            usage: { available: true, source: 'provider', inputTokens: 20, outputTokens: 5 },
          };
        }
        throw new ProviderError('unavailable', 'ollama', 'provider down on second batch');
      },
    });
    const result = await runGuardReview({ root: repo, mode: 'correctness', noScanners: true, adapter: fake.adapter, env: {} });
    const report = result.report!;
    expect(report.findings).toHaveLength(1);
    expect(report.completeness).toBe('partial');
    expect(report.model.status).toBe('partial');
    expect(report.model.error).toMatch(/provider down/i);
    expect(report.verdict).toBe('needs_review');
    expect(report.hunkDispositions.some((h) => h.status === 'incomplete')).toBe(true);
    expect(report.requests).toBe(3);
    expect(report.verification.verifier?.attempted).toBe(true);
  });


  it('never edits production files or the index in correctness mode', async () => {
    const repo = track(makeRepo(
      { 'src/a.ts': 'export function f() {\n  return 1;\n}\n' },
      { 'src/a.ts': 'export function f() {\n  return 2;\n}\n' },
    ));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const before = {
      worktree: fs.readFileSync(path.join(repo, 'src', 'a.ts'), 'utf-8'),
      diff: execFileSync('git', ['diff'], { cwd: repo, encoding: 'utf-8' }),
      cached: execFileSync('git', ['diff', '--cached'], { cwd: repo, encoding: 'utf-8' }),
    };
    const snapshot = captureStagedSnapshot(repo);
    const modeled = candidateFor(snapshot, 'src/a.ts');
    const fake = createFakeAdapter({
      call: async () => ({ text: JSON.stringify({ candidates: [modeled] }), usage: { available: true, source: 'provider', inputTokens: 20, outputTokens: 5 } }),
    });
    const result = await runGuardReview({ root: repo, mode: 'correctness', noScanners: true, adapter: fake.adapter, env: {} });
    expect(result.report!.findings).toHaveLength(1);
    expect(fs.readFileSync(path.join(repo, 'src', 'a.ts'), 'utf-8')).toBe(before.worktree);
    expect(execFileSync('git', ['diff'], { cwd: repo, encoding: 'utf-8' })).toBe(before.diff);
    expect(execFileSync('git', ['diff', '--cached'], { cwd: repo, encoding: 'utf-8' })).toBe(before.cached);
  });

  it('retains scanner findings and exits 1 when a deterministic blocker survives model unavailability', async () => {
    const repo = track(makeRepo(
      { 'src/a.ts': 'export function f() {\n  return 1;\n}\n' },
      { 'src/a.ts': 'export function f() {\n  return 2;\n}\n' },
    ));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const secret: Violation = {
      rule_id: 'gitleaks:test',
      file: 'src/a.ts',
      symbol: '',
      line_start: 2,
      line_end: 2,
      severity: 'critical',
      confidence: 0.9,
      fixable: false,
      message: 'secret',
      source: 'gitleaks',
    };
    const spy = jest.spyOn(scannerModule, 'runScanners').mockReturnValue({
      violations: [secret],
      report: { ran: ['gitleaks'], skipped: [] },
    });
    const fake = createFakeAdapter({ discoverAvailable: false, discoverReason: 'provider down' });
    try {
      const { result, exitCode } = await runGuard({
        root: repo,
        mode: 'correctness',
        adapter: fake.adapter,
        env: {},
      });
      expect(exitCode).toBe(1);
      expect(result.report!.verdict).toBe('changes_required');
      expect(result.report!.completeness).toBe('unavailable');
      expect(result.report!.model.status).toBe('unavailable');
      expect(result.report!.scannerResults.findings).toHaveLength(1);
      expect(result.report!.findings).toEqual([]);
      expect(result.response.status).toBe('fail');
    } finally {
      spy.mockRestore();
    }
  });

  it('pins a committed range snapshot when --base is used in correctness mode', async () => {
    const repo = track(makeRepo(
      { 'src/a.ts': 'export function f() {\n  return 1;\n}\n' },
      {},
    ));
    git(repo, 'branch', 'main-base');
    git(repo, 'checkout', '-b', 'feature');
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export function f() {\n  return 2;\n}\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-m', 'change');
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const fake = createFakeAdapter();
    const result = await runGuardReview({
      root: repo,
      mode: 'correctness',
      baseRef: 'main-base',
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    });
    const report = result.report!;
    expect(report.kind).toBe('range');
    expect(report.base).toMatchObject({ kind: 'commit', ref: 'main-base' });
    expect(report.base.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(report.head).toMatchObject({ kind: 'commit' });
    expect(report.head.sha).toMatch(/^[0-9a-f]{40}$/);
  });

  it('treats excluded hunks as complete coverage and records their dispositions', async () => {
    const repo = track(makeRepo(
      { 'src/a.ts': 'export function f() {\n  return 1;\n}\n' },
      { 'src/a.ts': 'export function f() {\n  return 2;\n}\n', '.env': 'SECRET=value\n' },
    ));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const fake = createFakeAdapter();
    const result = await runGuardReview({ root: repo, mode: 'correctness', noScanners: true, adapter: fake.adapter, env: {} });
    const report = result.report!;
    expect(report.completeness).toBe('complete');
    expect(report.verdict).toBe('pass');
    expect(report.hunkDispositions.some((h) => h.file === '.env' && h.status === 'excluded')).toBe(true);
    expect(report.excludedFiles.some((e) => e.file === '.env')).toBe(true);
    expect(fake.calls[0].userPrompt).not.toContain('SECRET=value');
    expect(fake.calls[0].userPrompt).not.toContain('.env');
  });

  it('rejects candidates on excluded paths even when snapshot evidence would otherwise validate', async () => {
    const repo = track(makeRepo(
      { 'src/a.ts': 'export function f() {\n  return 1;\n}\n' },
      { 'src/a.ts': 'export function f() {\n  return 2;\n}\n', '.env': 'SECRET=value\n' },
    ));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const snapshot = captureStagedSnapshot(repo);
    const excluded = candidateFor(snapshot, '.env');
    const fake = createFakeAdapter({
      call: async () => ({ text: JSON.stringify({ candidates: [excluded] }), usage: { available: true, source: 'provider', inputTokens: 20, outputTokens: 5 } }),
    });
    const result = await runGuardReview({ root: repo, mode: 'correctness', noScanners: true, adapter: fake.adapter, env: {} });
    const report = result.report!;
    expect(fake.calls[0].userPrompt).not.toContain('.env');
    expect(report.findings).toEqual([]);
    expect(report.rejectedCandidates).toHaveLength(1);
    expect(report.rejectedCandidates[0]).toMatchObject({
      stage: 'snapshot',
      code: 'path_not_reviewed',
    });
    expect(report.verdict).toBe('needs_review');
  });

  it('enforces maxRequests/maxTotalInputTokens in correctness mode and retains partial findings', async () => {
    const makeBody = (n: number) => `export function f(x: number) {\n  return x + ${n};\n}\n`;
    const repo = track(makeRepo(
      { 'src/a.ts': makeBody(1), 'src/b.ts': makeBody(2) },
      { 'src/a.ts': makeBody(10), 'src/b.ts': makeBody(20) },
    ));
    const snapshot = captureStagedSnapshot(repo);
    const inventory = buildReviewInventory(snapshot);
    expect(inventory.units.length).toBe(2);
    const systemPrompt = buildCorrectnessSystemPrompt();
    const maxSingle = Math.max(...inventory.units.map((u) =>
      estimateCallInputTokens(systemPrompt, buildCorrectnessUserPrompt([u], snapshot))));
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      budgets: { maxInputTokensPerCall: maxSingle, maxTotalInputTokens: maxSingle * 10, maxRequests: 1, maxParallel: 1 },
    });
    const fake = createFakeAdapter({
      call: async (request) => {
        const file = request.userPrompt.includes('src/a.ts') ? 'src/a.ts' : 'src/b.ts';
        return {
          text: JSON.stringify({ candidates: [candidateFor(snapshot, file)] }),
          usage: { available: true, source: 'provider', inputTokens: 20, outputTokens: 5 },
        };
      },
    });
    const result = await runGuardReview({ root: repo, mode: 'correctness', noScanners: true, adapter: fake.adapter, env: {} });
    const report = result.report!;
    expect(fake.calls).toHaveLength(1);
    expect(report.requests).toBe(1);
    expect(report.findings).toHaveLength(1);
    expect(report.model.status).toBe('partial');
    expect(report.model.error).toMatch(/maxRequests/);
    expect(report.completeness).toBe('partial');
    expect(report.verdict).toBe('needs_review');
  });

  it('enforces maxTotalInputTokens and maxInputTokensPerCall before issuing calls', async () => {
    const repo = track(makeRepo(
      { 'src/a.ts': 'export function f(x: number) {\n  return x;\n}\n' },
      { 'src/a.ts': 'export function f(x: number) {\n  return x + 1;\n}\n' },
    ));
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      budgets: { maxTotalInputTokens: 1 },
    });
    const totalFake = createFakeAdapter();
    const totalResult = await runGuardReview({ root: repo, mode: 'correctness', noScanners: true, adapter: totalFake.adapter, env: {} });
    expect(totalFake.calls).toHaveLength(0);
    expect(totalResult.report!.requests).toBe(0);
    expect(totalResult.report!.model.error).toMatch(/maxTotalInputTokens/);
    expect(totalResult.report!.verdict).toBe('needs_review');

    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      budgets: { maxInputTokensPerCall: 1 },
    });
    const perCallFake = createFakeAdapter();
    const perCallError = await runGuardReview({ root: repo, mode: 'correctness', noScanners: true, adapter: perCallFake.adapter, env: {} })
      .then(() => null, (err) => err);
    expect(perCallError).toBeInstanceOf(ReviewBudgetError);
    expect(perCallError).toMatchObject({ limit: 'maxInputTokensPerCall' });
    expect(perCallFake.calls).toHaveLength(0);
  });

  it('bounds correctness batches with tunable defaults and reviews all 70 units in the large fixture', async () => {
    const makeBody = (n: number, version: number) =>
      `export function fn${n}(x: number) {\n  return x + ${version};\n}\n`;
    const base: Record<string, string> = {};
    const staged: Record<string, string> = {};
    const bigBase: string[] = [];
    const bigStaged: string[] = [];
    for (let n = 0; n < 70; n += 1) {
      bigBase.push(makeBody(n, 1));
      bigStaged.push(makeBody(n, 2));
    }
    base['src/big.ts'] = bigBase.join('');
    staged['src/big.ts'] = bigStaged.join('');
    const repo = track(makeRepo(base, staged));
    const snapshot = captureStagedSnapshot(repo);
    const expectedUnits = buildReviewInventory(snapshot).units.length;
    expect(expectedUnits).toBeGreaterThanOrEqual(70);
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      model: 'fake',
      budgets: {
        maxInputTokensPerCall: 24000,
        maxTotalInputTokens: 100000,
        maxRequests: 10,
        timeoutMs: 180000,
        maxParallel: 2,
      },
    });
    const fake = createFakeAdapter();
    const result = await runGuardReview({ root: repo, mode: 'correctness', noScanners: true, adapter: fake.adapter, env: {} });
    const report = result.report!;
    expect(report.completeness).toBe('complete');
    expect(result.coverage?.counts.reviewedUnits).toBe(expectedUnits);
    expect(fake.calls.length).toBeLessThanOrEqual(10);
    for (const call of fake.calls) {
      const unitHeaders = call.userPrompt.match(/^--- src\/big\.ts :: .* ---$/gm) ?? [];
      expect(unitHeaders.length).toBeGreaterThan(0);
      expect(unitHeaders.length).toBeLessThanOrEqual(32);
    }
  }, 30000);

  it('splits a timed-out correctness batch and preserves partial coverage within budget', async () => {
    const makeBody = (n: number, version: number) =>
      `export function fn${n}(x: number) {\n  return x + ${version};\n}\n`;
    const bigBase: string[] = [];
    const bigStaged: string[] = [];
    for (let n = 0; n < 70; n += 1) {
      bigBase.push(makeBody(n, 1));
      bigStaged.push(makeBody(n, 2));
    }
    const repo = track(makeRepo({ 'src/big.ts': bigBase.join('') }, { 'src/big.ts': bigStaged.join('') }));
    const snapshot = captureStagedSnapshot(repo);
    const expectedUnits = buildReviewInventory(snapshot).units.length;
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      model: 'fake',
      budgets: {
        maxInputTokensPerCall: 24000,
        maxTotalInputTokens: 100000,
        maxRequests: 10,
        timeoutMs: 180000,
        maxParallel: 2,
      },
    });
    let timedOutOnce = false;
    const fake = createFakeAdapter({
      call: async (request) => {
        if (!timedOutOnce) {
          timedOutOnce = true;
          throw new ProviderError('timeout', 'ollama', 'simulated batch timeout');
        }
        return { text: JSON.stringify({ candidates: [] }), usage: { available: true, source: 'provider', inputTokens: 20, outputTokens: 5 } };
      },
    });
    const result = await runGuardReview({ root: repo, mode: 'correctness', noScanners: true, adapter: fake.adapter, env: {} });
    const report = result.report!;
    expect(fake.calls.length).toBeLessThanOrEqual(10);
    expect(result.coverage?.counts.reviewedUnits).toBeGreaterThanOrEqual(16);
    expect(result.coverage?.counts.reviewedUnits).toBeLessThanOrEqual(expectedUnits);
    expect(report.completeness).toMatch(/partial|complete/);
  }, 30000);

  it('reserves time for verification instead of starting another correctness batch near the deadline', async () => {
    const makeBody = (n: number) => `export function f${n}(x: number) {\n  return x + ${n};\n}\n`;
    const repo = track(makeRepo(
      { 'src/a.ts': makeBody(1), 'src/b.ts': makeBody(2) },
      { 'src/a.ts': makeBody(10), 'src/b.ts': makeBody(20) },
    ));
    const snapshot = captureStagedSnapshot(repo);
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      model: 'fake',
      correctnessMaxUnitsPerBatch: 1,
      budgets: {
        maxInputTokensPerCall: 24000,
        maxTotalInputTokens: 100000,
        maxRequests: 5,
        timeoutMs: 2500,
        maxParallel: 1,
      },
    });
    const fake = createFakeAdapter({
      call: async (request) => {
        if (request.purpose === 'verification') {
          return { text: JSON.stringify({ verifications: [] }), usage: { available: true, source: 'provider', inputTokens: 20, outputTokens: 5 } };
        }
        await new Promise((resolve) => setTimeout(resolve, 2200));
        const file = request.userPrompt.includes('src/a.ts') ? 'src/a.ts' : 'src/b.ts';
        return { text: JSON.stringify({ candidates: [candidateFor(snapshot, file)] }), usage: { available: true, source: 'provider', inputTokens: 20, outputTokens: 5 } };
      },
    });
    const result = await runGuardReview({ root: repo, mode: 'correctness', noScanners: true, adapter: fake.adapter, env: {} });
    const report = result.report!;
    const reviewCalls = fake.calls.filter((call) => call.purpose !== 'verification');
    expect(reviewCalls).toHaveLength(1);
    expect(report.verification.verifier?.attempted).toBe(true);
    expect(report.verification.verifier?.requests).toBeGreaterThanOrEqual(1);
    expect(report.model.error).toMatch(/reserve time for verification/i);
  }, 30000);

  it('enforces the correctness timeout budget and reports useful uncertainty', async () => {
    const repo = track(makeRepo(
      { 'src/a.ts': 'export function f(x: number) {\n  return x;\n}\n' },
      { 'src/a.ts': 'export function f(x: number) {\n  return x + 1;\n}\n' },
    ));
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      budgets: { timeoutMs: 50 },
    });
    const fake = createFakeAdapter({
      call: async (request) => await new Promise<ProviderCallResult>((_, reject) => {
        request.signal?.addEventListener('abort', () => {
          reject(new ProviderError('cancelled', 'ollama', 'Provider call cancelled (ollama).'));
        });
      }),
    });
    const result = await runGuardReview({ root: repo, mode: 'correctness', noScanners: true, adapter: fake.adapter, env: {} });
    expect(fake.calls).toHaveLength(1);
    expect(result.report!.model.error).toMatch(/timed out/i);
    expect(result.report!.model.status).toBe('unavailable');
    expect(result.report!.verdict).toBe('needs_review');
  });

  it('propagates external cancellation instead of treating it as a model error', async () => {
    const repo = track(makeRepo(
      { 'src/a.ts': 'export function f(x: number) {\n  return x;\n}\n' },
      { 'src/a.ts': 'export function f(x: number) {\n  return x + 1;\n}\n' },
    ));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const controller = new AbortController();
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const fake = createFakeAdapter({
      call: async (request) => await new Promise<ProviderCallResult>((_, reject) => {
        markStarted();
        request.signal?.addEventListener('abort', () => {
          reject(new ProviderError('cancelled', 'ollama', 'Provider call cancelled (ollama).'));
        });
      }),
    });
    const pending = runGuardReview({
      root: repo,
      mode: 'correctness',
      noScanners: true,
      adapter: fake.adapter,
      signal: controller.signal,
      env: {},
    });
    await started;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('reports actual effective verification timeout and records timing in promptDiagnostics', async () => {
    const repo = track(makeRepo(
      { 'src/a.ts': 'export function f(x: number) {\n  return x;\n}\n' },
      { 'src/a.ts': 'export function f(x: number) {\n  return x + 1;\n}\n' },
    ));
    const snapshot = captureStagedSnapshot(repo);
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      model: 'fake',
      budgets: { timeoutMs: 1200, maxParallel: 1 },
      verificationTimeReserveMs: 300,
    });
    const fake = createFakeAdapter({
      call: async (request) => {
        if (request.purpose === 'verification') {
          return await new Promise<ProviderCallResult>((_, reject) => {
            request.signal?.addEventListener('abort', () => {
              reject(new ProviderError('cancelled', 'ollama', 'Provider call cancelled (ollama).'));
            });
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 800));
        return {
          text: JSON.stringify({ candidates: [candidateFor(snapshot, 'src/a.ts')] }),
          usage: { available: true, source: 'provider', inputTokens: 20, outputTokens: 5 },
        };
      },
    });
    const result = await runGuardReview({ root: repo, mode: 'correctness', noScanners: true, adapter: fake.adapter, env: {} });
    const report = result.report!;
    expect(ReviewReportV1Schema.safeParse(report).success).toBe(true);
    expect(report.verification.semantic).toBe('unavailable');
    expect(report.verification.verifier?.attempted).toBe(true);
    // Must report the actual remaining verification window (< 1200ms), not pretend it waited 1200ms.
    expect(report.verification.verifier?.unavailableReason).toMatch(/Verification timed out after \d+ms \(case timeout budget 1200ms\)/);
    const match = report.verification.verifier?.unavailableReason?.match(/Verification timed out after (\d+)ms/);
    expect(Number(match?.[1])).toBeLessThan(900);
    const reviewDiag = report.promptDiagnostics!.find((d) => d.purpose === 'review')!;
    const verifyDiag = report.promptDiagnostics!.find((d) => d.purpose === 'verification')!;
    expect(reviewDiag.timeoutMs).toBeGreaterThan(0);
    expect(reviewDiag.remainingBudgetMs).toBeGreaterThanOrEqual(0);
    expect(reviewDiag.durationMs).toBeGreaterThanOrEqual(0);
    expect(verifyDiag.timeoutMs).toBeLessThan(900);
    expect(verifyDiag.durationMs).toBeGreaterThanOrEqual(0);
    expect(verifyDiag.status).toBe('failed');
  }, 15000);

  it('skips verification instead of launching a doomed call when remaining time is below the minimum threshold', async () => {
    const repo = track(makeRepo(
      { 'src/a.ts': 'export function f(x: number) {\n  return x;\n}\n' },
      { 'src/a.ts': 'export function f(x: number) {\n  return x + 1;\n}\n' },
    ));
    const snapshot = captureStagedSnapshot(repo);
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      model: 'fake',
      budgets: { timeoutMs: 600, maxParallel: 1 },
      verificationTimeReserveMs: 400,
    });
    const fake = createFakeAdapter({
      call: async (request) => {
        if (request.purpose === 'verification') {
          throw new Error('verification must not be launched when remaining time is below minimum');
        }
        // Sleep past the entire 600ms case budget without honoring signal.
        await new Promise((resolve) => setTimeout(resolve, 650));
        return {
          text: JSON.stringify({ candidates: [candidateFor(snapshot, 'src/a.ts')] }),
          usage: { available: true, source: 'provider', inputTokens: 20, outputTokens: 5 },
        };
      },
    });
    const result = await runGuardReview({ root: repo, mode: 'correctness', noScanners: true, adapter: fake.adapter, env: {} });
    const report = result.report!;
    expect(ReviewReportV1Schema.safeParse(report).success).toBe(true);
    expect(fake.calls.filter((c) => c.purpose === 'verification')).toHaveLength(0);
    expect(report.findings).toHaveLength(1);
    expect(report.verification.semantic).toBe('unavailable');
    expect(report.verification.verifier?.attempted).toBe(false);
    expect(report.verification.verifier?.requests).toBe(0);
    expect(report.verification.verifier?.unavailableReason).toMatch(/Verification not attempted: insufficient remaining time budget/i);
  }, 15000);

  it('uses provider-aware per-batch timeout for subscription CLIs and forbids split-retry after an unknown-credit timeout', async () => {
    const makeBody = (n: number, version: number) =>
      `export function sym${n}(x: number) {\n  return x + ${version};\n}\n`;
    const bigBase: string[] = [];
    const bigStaged: string[] = [];
    for (let n = 0; n < 70; n += 1) {
      bigBase.push(makeBody(n, 1));
      bigStaged.push(makeBody(n, 2));
    }
    const repo = track(makeRepo({ 'src/core.ts': bigBase.join('') }, { 'src/core.ts': bigStaged.join('') }));
    writeReviewConfig(repo, {
      provider: 'qoder-cli',
      privacy: 'standard',
      model: 'Sonus',
      budgets: {
        maxInputTokensPerCall: 24000,
        maxTotalInputTokens: 100000,
        maxRequests: 10,
        timeoutMs: 180000,
        maxParallel: 2,
      },
    });
    const observedTimeouts: number[] = [];
    let callCount = 0;
    const fake = createFakeAdapter({
      name: 'qoder-cli',
      transport: 'subscription',
      call: async (request) => {
        callCount += 1;
        if (request.timeoutMs !== undefined) observedTimeouts.push(request.timeoutMs);
        if (callCount === 1) {
          return {
            text: JSON.stringify({ candidates: [] }),
            usage: { available: true, source: 'provider', inputTokens: 100, outputTokens: 20, credits: 14 },
          };
        }
        throw new ProviderError(
          'timeout',
          'qoder-cli',
          `Provider call timed out after ${request.timeoutMs}ms (qoder-cli).`,
          { timedOut: true, timeoutMs: request.timeoutMs, creditStatus: 'unknown' },
        );
      },
    });

    const result = await runGuardReview({
      root: repo,
      mode: 'correctness',
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    });
    const report = result.report!;
    expect(ReviewReportV1Schema.safeParse(report).success).toBe(true);
    // Provider-aware timeout for qoder-cli correctness (180s budget - 63s reserve = 117s) exceeds the legacy 60s cap.
    expect(observedTimeouts[0]).toBeGreaterThan(60000);
    expect(observedTimeouts[0]).toBeLessThanOrEqual(117000);
    // Must halt after batch 2 timed out with unknown credits: no split-and-retry, no batch 3, no verification.
    expect(fake.calls).toHaveLength(2);
    expect(report.completeness).toBe('partial');
    expect(report.model.error).toMatch(/Provider call timed out/i);
    expect(report.usage.providerCredits).toBe(14);
    expect(report.usage.providerCreditsStatus).toBe('unknown');
    expect(report.usage.providerCreditsUnknownRequests).toBe(1);
    expect(result.coverage?.counts.reviewedUnits).toBe(32);
  }, 30000);
});
