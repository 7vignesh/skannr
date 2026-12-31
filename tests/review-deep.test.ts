/**
 * R6.b (#127): opt-in deep review passes. Deterministic fake-model pipeline
 * tests only (no live or paid inference). They cover documentation-only
 * routing, bounded pass selection, context broker inventory integration,
 * timeout/budget retention of completed findings, explicit second-model
 * verification with no fallback, and a deterministic single-vs-adaptive
 * matched-budget comparison. They demonstrate pipeline behavior, not
 * model-quality improvement.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { runGuardReview } from '../src/guard/review-runner';
import { captureStagedSnapshot } from '../src/guard/review/snapshot';
import { buildReviewInventory } from '../src/guard/review/inventory';
import {
  DEEP_REVIEW_VERSION,
  DeepReportMetadataSchema,
  deepUnitKey,
  routeDeepPasses,
  isDocumentationPath,
  buildDeepPassSystemPrompt,
  type DeepPassKind,
} from '../src/guard/review/deep';
import { ReviewReportV1Schema } from '../src/guard/review/report';
import { ContextBrokerInventorySchema } from '../src/guard/review/context-broker';
import type { CorrectnessCandidate } from '../src/guard/review/correctness';
import { ProviderError } from '../src/guard/providers';
import type {
  ProviderAdapter,
  ProviderCallRequest,
  ProviderCallResult,
  ProviderCapabilities,
  ProviderName,
  ProviderTransport,
} from '../src/guard/providers';

function git(repo: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd: repo,
    stdio: 'ignore',
    windowsHide: true,
  });
}

function makeRepo(baseFiles: Record<string, string>, staged: Record<string, string>): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-deep-'));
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
  call?: (request: ProviderCallRequest, index: number) => Promise<ProviderCallResult>;
} = {}) {
  const name: ProviderName = 'ollama';
  const transport: ProviderTransport = 'local';
  const capabilities = DEFAULT_CAPS;
  const calls: ProviderCallRequest[] = [];
  const usage = { available: true, source: 'provider' as const, inputTokens: 40, outputTokens: 10 };
  const adapter: ProviderAdapter = {
    name,
    transport,
    capabilities,
    authHint: 'test-only',
    discover: jest.fn(async () => ({
      provider: name,
      available: true,
      version: '1.0.0',
      capabilities,
      transport,
    })),
    checkCapability: jest.fn(),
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
  findLine: (line: string) => boolean,
  overrides: Partial<CorrectnessCandidate> = {},
): CorrectnessCandidate {
  const entry = snapshot.entryForPath(file)!;
  const text = entry.new.text!.replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const targetIndex = lines.findIndex(findLine);
  if (targetIndex < 0) throw new Error(`No matching line in ${file}`);
  return {
    title: 'Boundary condition defect in changed loop',
    category: 'boundary',
    severity: 'high',
    trigger: 'items is empty or at its final index',
    expected: 'loop stops before items.length',
    actual: 'loop reads past the final index',
    impact: 'callers receive an incorrect total or a runtime error',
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

function emptyVerificationResult(): ProviderCallResult {
  return {
    text: JSON.stringify({ verifications: [] }),
    usage: { available: true, source: 'provider', inputTokens: 20, outputTokens: 5 },
  };
}

function candidatesResult(candidates: CorrectnessCandidate[]): ProviderCallResult {
  return {
    text: JSON.stringify({ candidates }),
    usage: { available: true, source: 'provider', inputTokens: 40, outputTokens: 10 },
  };
}

const BOUNDARY_BASE = {
  'src/logic.ts': [
    'function run(items: number[]) {',
    '  let total = 0;',
    '  for (let i = 0; i < items.length; i++) {',
    '    total += items[i] ?? 0;',
    '  }',
    '  return total;',
    '}',
    '',
  ].join('\n'),
};

const BOUNDARY_STAGED = {
  'src/logic.ts': [
    'function run(items: number[]) {',
    '  let total = 0;',
    '  for (let i = 0; i <= items.length; i++) {',
    '    total += items[i] ?? 0;',
    '  }',
    '  return total;',
    '}',
    '',
  ].join('\n'),
};

const GREET_BASE = {
  'src/greet.ts': [
    'function greet(name: string) {',
    "  return 'hi ' + name;",
    '}',
    '',
  ].join('\n'),
};

const GREET_STAGED = {
  'src/greet.ts': [
    'function greet(name: string) {',
    "  return 'hello ' + name;",
    '}',
    '',
  ].join('\n'),
};

describe('deep review routing (R6.b #127)', () => {
  const repos: string[] = [];
  const track = (repo: string): string => {
    repos.push(repo);
    return repo;
  };
  afterEach(() => {
    for (const repo of repos.splice(0)) fs.rmSync(repo, { recursive: true, force: true });
  });

  it('recognizes documentation paths and skips every pass for documentation-only changes', () => {
    expect(isDocumentationPath('README.md')).toBe(true);
    expect(isDocumentationPath('docs/guide/getting-started.mdx')).toBe(true);
    expect(isDocumentationPath('src/readme.ts')).toBe(false);
    expect(isDocumentationPath('package.json')).toBe(false);

    const repo = track(makeRepo(
      { 'README.md': '# Docs\n\nOld text.\n' },
      { 'README.md': '# Docs\n\nUpdated text.\n' },
    ));
    const snapshot = captureStagedSnapshot(repo);
    const routing = routeDeepPasses({ units: buildReviewInventory(snapshot).units, snapshot });
    expect(routing.changeKind).toBe('documentation_only');
    expect(routing.active).toEqual([]);
    expect(routing.skipped).toHaveLength(6);
    expect(routing.skipped.every((entry) => entry.reason === 'documentation_only')).toBe(true);
    expect(routing.passes.every((entry) => !entry.active)).toBe(true);
    expect(buildDeepPassSystemPrompt('boundary')).toContain('DEEP REVIEW PASS: boundary');
  });

  it('routes specialized passes deterministically from changed lines, paths and signatures', () => {
    const boundaryRepo = track(makeRepo(BOUNDARY_BASE, BOUNDARY_STAGED));
    const boundarySnapshot = captureStagedSnapshot(boundaryRepo);
    const boundaryRouting = routeDeepPasses({
      units: buildReviewInventory(boundarySnapshot).units,
      snapshot: boundarySnapshot,
    });
    expect(boundaryRouting.changeKind).toBe('code');
    expect(boundaryRouting.active).toEqual<DeepPassKind[]>([
      'functional_correctness',
      'boundary',
      'test_adequacy',
    ]);
    const boundaryEntry = boundaryRouting.passes.find((p) => p.kind === 'boundary')!;
    expect(boundaryEntry.active).toBe(true);
    expect(boundaryEntry.signals).toContain('boundary_keyword');
    expect(boundaryEntry.signals).toContain('boundary_operator');
    expect(boundaryRouting.skipped.map((s) => s.kind).sort()).toEqual([
      'async_ordering',
      'compatibility',
      'persistence_lifecycle',
    ]);

    const plainRepo = track(makeRepo(GREET_BASE, GREET_STAGED));
    const plainSnapshot = captureStagedSnapshot(plainRepo);
    const plainRouting = routeDeepPasses({
      units: buildReviewInventory(plainSnapshot).units,
      snapshot: plainSnapshot,
    });
    expect(plainRouting.changeKind).toBe('code');
    expect(plainRouting.active).toEqual<DeepPassKind[]>([
      'functional_correctness',
      'test_adequacy',
    ]);
    expect(plainRouting.skipped.map((s) => s.kind).sort()).toEqual([
      'async_ordering',
      'boundary',
      'compatibility',
      'persistence_lifecycle',
    ]);

    const mixedRepo = track(makeRepo(
      { ...GREET_BASE, 'README.md': '# Docs\n\nOld.\n' },
      { ...GREET_STAGED, 'README.md': '# Docs\n\nNew.\n' },
    ));
    const mixedSnapshot = captureStagedSnapshot(mixedRepo);
    const mixedRouting = routeDeepPasses({
      units: buildReviewInventory(mixedSnapshot).units,
      snapshot: mixedSnapshot,
    });
    expect(mixedRouting.changeKind).toBe('mixed');
    expect(mixedRouting.active).toEqual<DeepPassKind[]>([
      'functional_correctness',
      'test_adequacy',
    ]);
  });

  it('scopes specialized passes to units that carry the pass signal while keeping functional coverage', () => {
    const repo = track(makeRepo(
      {
        'src/async.ts': 'export async function load() {\n  return Promise.resolve(1);\n}\n',
        'src/plain.ts': 'export function total(x: number) {\n  return x;\n}\n',
      },
      {
        'src/async.ts': 'export async function load() {\n  return await Promise.resolve(2);\n}\n',
        'src/plain.ts': 'export function total(x: number) {\n  return x + 2;\n}\n',
      },
    ));
    const snapshot = captureStagedSnapshot(repo);
    const units = buildReviewInventory(snapshot).units;
    const routing = routeDeepPasses({ units, snapshot });
    expect(routing.unitKeysByPass.functional_correctness).toEqual(units.map(deepUnitKey));
    expect(routing.unitKeysByPass.test_adequacy).toEqual(units.map(deepUnitKey));
    const asyncKeys = new Set(routing.unitKeysByPass.async_ordering);
    const asyncUnits = units.filter((unit) => asyncKeys.has(deepUnitKey(unit)));
    expect(asyncUnits.length).toBeGreaterThan(0);
    expect(asyncUnits.every((unit) => unit.file === 'src/async.ts')).toBe(true);
    expect(asyncKeys.size).toBeLessThan(units.length);
  });

  it('applies the review source filter before routing change kind and pass signals', () => {
    const repo = track(makeRepo(
      { ...GREET_BASE, 'README.md': '# Docs\n\nOld.\n' },
      { ...GREET_STAGED, 'README.md': '# Docs\n\nNew.\n' },
    ));
    const snapshot = captureStagedSnapshot(repo);
    const routing = routeDeepPasses({
      units: buildReviewInventory(snapshot).units,
      snapshot,
      includeFile: (rel) => !rel.startsWith('src/'),
    });
    expect(routing.changeKind).toBe('documentation_only');
    expect(routing.active).toEqual([]);
    expect(routing.skipped.every((entry) => entry.reason === 'documentation_only')).toBe(true);
  });

  it('skips all model calls for a documentation-only change and records the explicit outcome', async () => {
    const repo = track(makeRepo(
      { 'README.md': '# Docs\n\nOld text.\n' },
      { 'README.md': '# Docs\n\nUpdated text.\n' },
    ));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline', model: 'fake' });
    const fake = createFakeAdapter();
    const result = await runGuardReview({
      root: repo,
      mode: 'deep',
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    });
    const report = result.report!;
    expect(ReviewReportV1Schema.safeParse(report).success).toBe(true);
    expect(fake.calls).toHaveLength(0);
    expect(report.findings).toEqual([]);
    expect(report.rejectedCandidates).toEqual([]);
    expect(report.completeness).toBe('complete');
    expect(report.verdict).toBe('pass');
    expect(report.contextBroker).toBeUndefined();
    expect(report.deep).toBeDefined();
    expect(DeepReportMetadataSchema.safeParse(report.deep).success).toBe(true);
    expect(report.deep).toMatchObject({
      version: DEEP_REVIEW_VERSION,
      mode: 'deep',
      changeKind: 'documentation_only',
      termination: { reason: 'documentation_only' },
    });
    expect(report.deep!.routing.active).toEqual([]);
    expect(report.deep!.passes).toHaveLength(6);
    expect(report.deep!.passes.every((p) => p.status === 'skipped')).toBe(true);
    expect(report.deep!.limitations.some((line) => /Documentation-only change/.test(line))).toBe(true);
    expect(report.deep!.limitations.some((line) => /not model-quality improvement/.test(line))).toBe(true);
  });
});

describe('deep review passes and pipeline integration (R6.b #127)', () => {
  const repos: string[] = [];
  const track = (repo: string): string => {
    repos.push(repo);
    return repo;
  };
  afterEach(() => {
    for (const repo of repos.splice(0)) fs.rmSync(repo, { recursive: true, force: true });
  });

  function boundaryFixture(): { repo: string; snapshot: ReturnType<typeof captureStagedSnapshot>; candidate: CorrectnessCandidate } {
    const repo = track(makeRepo(BOUNDARY_BASE, BOUNDARY_STAGED));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline', model: 'fake' });
    const snapshot = captureStagedSnapshot(repo);
    const candidate = candidateFor(snapshot, 'src/logic.ts', (line) => line.includes('i <='));
    return { repo, snapshot, candidate };
  }

  it('runs active passes with pass-specific prompts, validates mock output and records broker inventory', async () => {
    const { repo, snapshot, candidate } = boundaryFixture();
    const fake = createFakeAdapter({
      call: async (request) => {
        if (request.purpose === 'verification') return emptyVerificationResult();
        if (request.systemPrompt?.includes('DEEP REVIEW PASS: boundary')) {
          return candidatesResult([candidate]);
        }
        return candidatesResult([]);
      },
    });

    const result = await runGuardReview({
      root: repo,
      mode: 'deep',
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    });
    const report = result.report!;
    expect(ReviewReportV1Schema.safeParse(report).success).toBe(true);
    expect(DeepReportMetadataSchema.safeParse(report.deep).success).toBe(true);
    expect(report.deep).toMatchObject({
      version: DEEP_REVIEW_VERSION,
      mode: 'deep',
      changeKind: 'code',
      termination: { reason: 'complete' },
    });
    const deep = report.deep!;
    expect(deep.routing.active).toEqual<DeepPassKind[]>([
      'functional_correctness',
      'boundary',
      'test_adequacy',
    ]);
    expect(deep.routing.skipped.map((s) => s.kind).sort()).toEqual([
      'async_ordering',
      'compatibility',
      'persistence_lifecycle',
    ]);
    expect(deep.passes).toHaveLength(6);
    for (const pass of deep.passes) {
      if (deep.routing.active.includes(pass.kind)) {
        expect(pass.status).toBe('completed');
        expect(pass.requests).toBe(1);
        expect(pass.batchesCompleted).toBe(pass.batchesPlanned);
      } else {
        expect(pass.status).toBe('skipped');
        expect(pass.requests).toBe(0);
      }
    }
    expect(deep.coverage).toMatchObject({
      unitsPlanned: 1,
      unitsReviewed: 1,
      passesPlanned: 6,
      passesActive: 3,
      passesCompleted: 3,
      passesSkipped: 3,
      batchesPlanned: 3,
      batchesCompleted: 3,
    });

    const passKinds = fake.calls
      .map((call) => call.systemPrompt.match(/DEEP REVIEW PASS: ([a-z_]+)/)?.[1])
      .filter((kind): kind is string => Boolean(kind));
    expect(passKinds).toEqual([
      'functional_correctness',
      'boundary',
      'test_adequacy',
    ]);
    for (const skipped of deep.routing.skipped) {
      expect(passKinds).not.toContain(skipped.kind);
    }
    const reviewCalls = fake.calls.filter((call) => call.purpose === 'review');
    expect(reviewCalls).toHaveLength(3);
    expect(reviewCalls.every((call) => call.restricted === true && call.root === repo)).toBe(true);
    for (const call of reviewCalls) {
      const contextHeaders = call.userPrompt.match(/^--- context .*$/gm) ?? [];
      expect(new Set(contextHeaders).size).toBe(contextHeaders.length);
    }
    expect(fake.calls.filter((call) => call.purpose === 'verification')).toHaveLength(1);
    expect(report.promptDiagnostics).toBeDefined();
    const deepReviewDiags = report.promptDiagnostics!.filter((diag) => diag.purpose === 'review');
    expect(deepReviewDiags).toHaveLength(3);
    expect(deepReviewDiags.every((diag) => diag.mode === 'deep' && diag.status === 'completed')).toBe(true);
    expect(deepReviewDiags.map((diag) => diag.passKind)).toEqual([
      'functional_correctness',
      'boundary',
      'test_adequacy',
    ]);
    for (const diag of deepReviewDiags) {
      expect(diag.units).toBe(1);
      expect(diag.totalInputTokens).toBeGreaterThanOrEqual(diag.systemPromptTokens);
      expect(new Set(diag.contextSpanKeys ?? []).size).toBe((diag.contextSpanKeys ?? []).length);
    }
    const deepVerificationDiag = report.promptDiagnostics!.find((diag) => diag.purpose === 'verification');
    expect(deepVerificationDiag).toMatchObject({ mode: 'deep', findings: 1, status: 'completed' });

    expect(report.contextBroker).toBeDefined();
    expect(ContextBrokerInventorySchema.safeParse(report.contextBroker).success).toBe(true);
    expect(report.contextBroker!.snapshot).toEqual({
      manifestDigest: snapshot.identity.manifestDigest,
      mode: 'staged',
    });
    expect(report.contextBroker!.usage.requests).toBeGreaterThan(0);
    expect(reviewCalls.some((call) => call.userPrompt.includes('group context-broker'))).toBe(true);
    expect(report.retrieval?.prompt).toBeDefined();
    expect(report.retrieval!.prompt!.batches).toBe(3);
    expect(report.retrieval!.prompt!.spansDelivered).toBeGreaterThan(0);
    expect(report.retrieval!.prompt!.tokensDelivered).toBeGreaterThan(0);
    expect(report.retrieval!.prompt!.maxTokensPerBatch).toBeGreaterThan(0);

    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({
      id: 'correctness-1',
      category: 'boundary',
      evidenceStatus: 'snapshot_validated',
      semanticConfirmation: 'unverified',
      verificationStatus: 'unverified',
    });
    expect(report.rejectedCandidates).toEqual([]);
    expect(report.completeness).toBe('complete');
    expect(report.verdict).toBe('needs_review');
    expect(report.requests).toBe(4);
  });

  it('preserves completed findings when a later pass exhausts the request budget', async () => {
    const { repo, candidate } = boundaryFixture();
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      model: 'fake',
      budgets: { maxRequests: 1, timeoutMs: 30000 },
    });
    const fake = createFakeAdapter({
      call: async (request) => {
        if (request.purpose === 'verification') return emptyVerificationResult();
        if (request.systemPrompt?.includes('DEEP REVIEW PASS: functional_correctness')) {
          return candidatesResult([candidate]);
        }
        return candidatesResult([]);
      },
    });
    const result = await runGuardReview({
      root: repo,
      mode: 'deep',
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    });
    const report = result.report!;
    expect(ReviewReportV1Schema.safeParse(report).success).toBe(true);
    expect(DeepReportMetadataSchema.safeParse(report.deep).success).toBe(true);
    expect(fake.calls).toHaveLength(1);
    expect(report.findings).toHaveLength(1);
    expect(report.completeness).toBe('partial');
    expect(report.verdict).toBe('needs_review');
    expect(report.deep!.termination.reason).toBe('request_budget');
    expect(report.deep!.termination.detail).toMatch(/maxRequests/);
    const statuses = Object.fromEntries(report.deep!.passes.map((p) => [p.kind, p.status]));
    expect(statuses).toEqual({
      functional_correctness: 'completed',
      compatibility: 'skipped',
      persistence_lifecycle: 'skipped',
      async_ordering: 'skipped',
      boundary: 'budget_exhausted',
      test_adequacy: 'not_run',
    });
    const boundaryPass = report.deep!.passes.find((p) => p.kind === 'boundary')!;
    expect(boundaryPass.error).toMatch(/maxRequests/);
    expect(report.deep!.coverage.passesCompleted).toBe(1);
    expect(report.verification.semantic).toBe('unavailable');
    expect(report.verification.verifier?.attempted).toBe(false);
    expect(report.deep!.limitations.some((line) => /Pass coverage is partial/.test(line))).toBe(true);
  }, 15000);

  it('reserves one request for verification before deep passes begin', async () => {
    const { repo, candidate } = boundaryFixture();
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      model: 'fake',
      budgets: { maxRequests: 2, timeoutMs: 30000, maxParallel: 1 },
    });
    const fake = createFakeAdapter({
      call: async (request) => {
        if (request.purpose === 'verification') return emptyVerificationResult();
        if (request.systemPrompt?.includes('DEEP REVIEW PASS: functional_correctness')) {
          return candidatesResult([candidate]);
        }
        return candidatesResult([]);
      },
    });
    const result = await runGuardReview({
      root: repo,
      mode: 'deep',
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    });
    const report = result.report!;
    const reviewCalls = fake.calls.filter((call) => call.purpose === 'review');
    const verificationCalls = fake.calls.filter((call) => call.purpose === 'verification');
    expect(reviewCalls).toHaveLength(1);
    expect(verificationCalls).toHaveLength(1);
    expect(report.verification.verifier?.attempted).toBe(true);
    expect(report.verification.semantic).toBe('performed');
    expect(report.deep!.termination.reason).toBe('request_budget');
  }, 30000);

  it('preserves completed findings and marks remaining passes not_run on timeout', async () => {
    const { repo, candidate } = boundaryFixture();
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      model: 'fake',
      budgets: { timeoutMs: 3000, maxParallel: 1 },
    });
    let startedSlowCall!: () => void;
    const slowCallStarted = new Promise<void>((resolve) => { startedSlowCall = resolve; });
    const fake = createFakeAdapter({
      call: async (request) => {
        if (request.purpose === 'verification') return emptyVerificationResult();
        if (request.systemPrompt?.includes('DEEP REVIEW PASS: functional_correctness')) {
          return candidatesResult([candidate]);
        }
        return await new Promise<ProviderCallResult>((_, reject) => {
          startedSlowCall();
          const cancel = (): void => {
            reject(new ProviderError('cancelled', 'ollama', 'Provider call cancelled (ollama).'));
          };
          if (request.signal?.aborted) cancel();
          else request.signal?.addEventListener('abort', cancel, { once: true });
        });
      },
    });
    const result = await runGuardReview({
      root: repo,
      mode: 'deep',
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    });
    await slowCallStarted;
    const report = result.report!;
    expect(ReviewReportV1Schema.safeParse(report).success).toBe(true);
    expect(DeepReportMetadataSchema.safeParse(report.deep).success).toBe(true);
    expect(fake.calls).toHaveLength(3);
    expect(report.findings).toHaveLength(1);
    expect(report.completeness).toBe('partial');
    expect(report.verdict).toBe('needs_review');
    expect(report.deep!.termination.reason).toBe('time_budget');
    expect(report.deep!.termination.detail).toMatch(/timed out/i);
    const statuses = Object.fromEntries(report.deep!.passes.map((p) => [p.kind, p.status]));
    expect(statuses).toEqual({
      functional_correctness: 'completed',
      compatibility: 'skipped',
      persistence_lifecycle: 'skipped',
      async_ordering: 'skipped',
      boundary: 'timed_out',
      test_adequacy: 'not_run',
    });
    expect(report.verification.verifier?.attempted).toBe(true);
  }, 15000);

  it('uses an explicit second model only for verification and never falls back', async () => {
    const repo = track(makeRepo(GREET_BASE, GREET_STAGED));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline', model: 'primary-model' });
    const snapshot = captureStagedSnapshot(repo);
    const candidate = candidateFor(
      snapshot,
      'src/greet.ts',
      (line) => line.includes('hello'),
      {
        title: 'Greeting returns the wrong text',
        category: 'wrong_calculation',
        trigger: "greet('Ada')",
        expected: 'hello Ada',
        actual: 'hi Ada',
        impact: 'callers receive an unexpected greeting',
      },
    );
    const fake = createFakeAdapter({
      call: async (request) => {
        if (request.purpose === 'verification') return emptyVerificationResult();
        if (request.systemPrompt?.includes('DEEP REVIEW PASS: functional_correctness')) {
          return candidatesResult([candidate]);
        }
        return candidatesResult([]);
      },
    });
    const result = await runGuardReview({
      root: repo,
      mode: 'deep',
      noScanners: true,
      secondModel: 'verifier-model',
      adapter: fake.adapter,
      env: {},
    });
    const report = result.report!;
    expect(ReviewReportV1Schema.safeParse(report).success).toBe(true);
    expect(DeepReportMetadataSchema.safeParse(report.deep).success).toBe(true);
    const reviewCalls = fake.calls.filter((call) => call.purpose === 'review');
    const verificationCalls = fake.calls.filter((call) => call.purpose === 'verification');
    expect(reviewCalls.length).toBe(2);
    expect(reviewCalls.every((call) => call.model === 'primary-model')).toBe(true);
    expect(verificationCalls).toHaveLength(1);
    expect(verificationCalls[0].model).toBe('verifier-model');
    expect(report.deep!.secondModel).toEqual({
      model: 'verifier-model',
      purpose: 'semantic_verification',
      used: true,
      fallback: 'none',
    });
    expect(report.deep!.limitations.some((line) => /verifier-model/.test(line) && /no fallback/i.test(line))).toBe(true);
    expect(report.findings).toHaveLength(1);
    expect(report.verification.semantic).toBe('performed');
  });

  it('reports a second-model verification failure without substituting the primary model', async () => {
    const repo = track(makeRepo(GREET_BASE, GREET_STAGED));
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      model: 'primary-model',
      secondModel: 'verifier-model',
    });
    const snapshot = captureStagedSnapshot(repo);
    const candidate = candidateFor(
      snapshot,
      'src/greet.ts',
      (line) => line.includes('hello'),
      {
        title: 'Greeting returns the wrong text',
        category: 'wrong_calculation',
        trigger: "greet('Ada')",
        expected: 'hello Ada',
        actual: 'hi Ada',
        impact: 'callers receive an unexpected greeting',
      },
    );
    const fake = createFakeAdapter({
      call: async (request) => {
        if (request.purpose === 'verification') {
          throw new ProviderError('unavailable', 'ollama', 'verifier model unavailable');
        }
        if (request.systemPrompt?.includes('DEEP REVIEW PASS: functional_correctness')) {
          return candidatesResult([candidate]);
        }
        return candidatesResult([]);
      },
    });
    const result = await runGuardReview({
      root: repo,
      mode: 'deep',
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    });
    const report = result.report!;
    expect(ReviewReportV1Schema.safeParse(report).success).toBe(true);
    const verificationCalls = fake.calls.filter((call) => call.purpose === 'verification');
    expect(verificationCalls).toHaveLength(1);
    expect(verificationCalls[0].model).toBe('verifier-model');
    expect(fake.calls.filter((call) => call.purpose === 'verification' && call.model === 'primary-model')).toHaveLength(0);
    expect(report.deep!.secondModel).toMatchObject({
      model: 'verifier-model',
      used: true,
      fallback: 'none',
    });
    expect(report.verification.semantic).toBe('unavailable');
    expect(report.findings).toHaveLength(1);
    expect(report.verdict).toBe('needs_review');
  });

  it('uses the review source filter for documentation-only routing when no units remain', async () => {
    const repo = track(makeRepo(
      { ...GREET_BASE, 'README.md': '# Docs\n\nOld.\n' },
      { ...GREET_STAGED, 'README.md': '# Docs\n\nNew.\n' },
    ));
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      model: 'fake',
      exclude: ['src/**'],
    });
    const fake = createFakeAdapter();
    const result = await runGuardReview({
      root: repo,
      mode: 'deep',
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    });
    const report = result.report!;
    expect(ReviewReportV1Schema.safeParse(report).success).toBe(true);
    expect(fake.calls).toHaveLength(0);
    expect(report.completeness).toBe('complete');
    expect(report.verdict).toBe('pass');
    expect(report.deep).toMatchObject({
      changeKind: 'documentation_only',
      termination: { reason: 'documentation_only' },
    });
    expect(report.deep!.routing.active).toEqual([]);
    expect(report.deep!.passes.every((p) => p.status === 'skipped')).toBe(true);
  });

  it('marks the review partial and needs_review when cancellation stops the review between active passes', async () => {
    const { repo } = boundaryFixture();
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      model: 'fake',
      budgets: { timeoutMs: 30000, maxParallel: 1 },
    });
    const controller = new AbortController();
    const fake = createFakeAdapter({
      call: async (request) => {
        if (request.purpose === 'verification') return emptyVerificationResult();
        if (request.systemPrompt?.includes('DEEP REVIEW PASS: functional_correctness')) {
          controller.abort();
          return candidatesResult([]);
        }
        return candidatesResult([]);
      },
    });
    const result = await runGuardReview({
      root: repo,
      mode: 'deep',
      noScanners: true,
      adapter: fake.adapter,
      env: {},
      signal: controller.signal,
    });
    const report = result.report!;
    expect(ReviewReportV1Schema.safeParse(report).success).toBe(true);
    expect(DeepReportMetadataSchema.safeParse(report.deep).success).toBe(true);
    expect(fake.calls).toHaveLength(1);
    expect(report.findings).toEqual([]);
    expect(report.completeness).toBe('partial');
    expect(report.model.status).toBe('partial');
    expect(report.model.error).toMatch(/cancelled/i);
    expect(report.verdict).toBe('needs_review');
    expect(report.deep!.termination.reason).toBe('aborted');
    const statuses = Object.fromEntries(report.deep!.passes.map((p) => [p.kind, p.status]));
    expect(statuses).toEqual({
      functional_correctness: 'completed',
      compatibility: 'skipped',
      persistence_lifecycle: 'skipped',
      async_ordering: 'skipped',
      boundary: 'not_run',
      test_adequacy: 'not_run',
    });
  }, 15000);

  it('compares single-pass correctness with adaptive deep passes at matched budgets deterministically', async () => {
    const { repo, candidate } = boundaryFixture();
    const matchedBudgets = {
      maxInputTokensPerCall: 24000,
      maxTotalInputTokens: 250000,
      maxOutputTokensPerCall: 4096,
      maxTotalOutputTokens: 40960,
      maxRequests: 4,
      timeoutMs: 30000,
      maxParallel: 1,
    };
    const call = async (request: ProviderCallRequest): Promise<ProviderCallResult> => {
      if (request.purpose === 'verification') return emptyVerificationResult();
      if (request.systemPrompt?.includes('DEEP REVIEW PASS: boundary')) {
        return candidatesResult([candidate]);
      }
      return candidatesResult([]);
    };

    const singleFake = createFakeAdapter({ call });
    const single = await runGuardReview({
      root: repo,
      mode: 'correctness',
      noScanners: true,
      ...matchedBudgets,
      adapter: singleFake.adapter,
      env: {},
    });
    const adaptiveFake = createFakeAdapter({ call });
    const adaptive = await runGuardReview({
      root: repo,
      mode: 'deep',
      noScanners: true,
      ...matchedBudgets,
      adapter: adaptiveFake.adapter,
      env: {},
    });

    const singleReport = single.report!;
    const adaptiveReport = adaptive.report!;
    expect(ReviewReportV1Schema.safeParse(singleReport).success).toBe(true);
    expect(ReviewReportV1Schema.safeParse(adaptiveReport).success).toBe(true);
    expect(singleReport.review?.budgets).toEqual(matchedBudgets);
    expect(adaptiveReport.review?.budgets).toEqual(matchedBudgets);

    expect(singleFake.calls).toHaveLength(1);
    expect(singleReport.requests).toBe(1);
    expect(singleReport.findings).toEqual([]);

    expect(adaptiveReport.findings).toHaveLength(1);
    expect(adaptiveReport.findings[0].category).toBe('boundary');
    expect(adaptiveFake.calls).toHaveLength(4);
    expect(adaptiveReport.requests).toBe(4);
    expect(adaptiveReport.requests).toBeLessThanOrEqual(matchedBudgets.maxRequests);
    expect(adaptiveReport.deep!.routing.active).toEqual<DeepPassKind[]>([
      'functional_correctness',
      'boundary',
      'test_adequacy',
    ]);
    expect(adaptiveReport.deep!.routing.skipped.map((s) => s.kind).sort()).toEqual([
      'async_ordering',
      'compatibility',
      'persistence_lifecycle',
    ]);
    expect(adaptiveReport.deep!.coverage).toMatchObject({
      passesActive: 3,
      passesCompleted: 3,
      passesSkipped: 3,
    });
    const adaptivePassKinds = adaptiveFake.calls
      .map((callRecord) => callRecord.systemPrompt.match(/DEEP REVIEW PASS: ([a-z_]+)/)?.[1])
      .filter((kind): kind is string => Boolean(kind));
    expect(adaptivePassKinds).toEqual(['functional_correctness', 'boundary', 'test_adequacy']);
    // Deterministic pipeline comparison only: the fake adapter keys on the
    // routed pass prompt, so this demonstrates routing/contract behavior, not
    // a claim about real model-quality improvement.
    expect(adaptiveFake.calls.filter((c) => c.purpose === 'review').length)
      .toBeGreaterThan(singleFake.calls.filter((c) => c.purpose === 'review').length);
  });

  it('applies deepPerBatchTimeoutMs to deep pass provider calls and records it in promptDiagnostics', async () => {
    const { repo } = boundaryFixture();
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      model: 'fake',
      deepPerBatchTimeoutMs: 42000,
      budgets: { timeoutMs: 300000, maxParallel: 1 },
    });
    const fake = createFakeAdapter({
      call: async (request) => {
        if (request.purpose === 'verification') return emptyVerificationResult();
        return candidatesResult([]);
      },
    });
    const result = await runGuardReview({
      root: repo,
      mode: 'deep',
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    });
    const report = result.report!;
    expect(ReviewReportV1Schema.safeParse(report).success).toBe(true);
    const reviewCalls = fake.calls.filter((c) => c.purpose === 'review');
    expect(reviewCalls.length).toBeGreaterThan(0);
    for (const call of reviewCalls) {
      expect(call.timeoutMs).toBeLessThanOrEqual(42000);
    }
    const reviewDiags = report.promptDiagnostics!.filter((d) => d.purpose === 'review');
    expect(reviewDiags.length).toBe(reviewCalls.length);
    for (const diag of reviewDiags) {
      expect(diag.timeoutMs).toBeLessThanOrEqual(42000);
      expect(diag.durationMs).toBeGreaterThanOrEqual(0);
    }
  });

  it('classifies a per-batch deep timeout before reviewDeadline as timed_out/time_budget while preserving the provider diagnostic', async () => {
    const { repo, candidate } = boundaryFixture();
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      model: 'fake',
      deepPerBatchTimeoutMs: 42000,
      budgets: { timeoutMs: 300000, maxParallel: 1 },
    });
    const fake = createFakeAdapter({
      call: async (request) => {
        if (request.purpose === 'verification') return emptyVerificationResult();
        if (request.systemPrompt?.includes('DEEP REVIEW PASS: functional_correctness')) {
          return candidatesResult([candidate]);
        }
        throw new ProviderError('timeout', 'ollama', 'Provider call timed out after 42000ms (ollama).');
      },
    });
    const result = await runGuardReview({
      root: repo,
      mode: 'deep',
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    });
    const report = result.report!;
    expect(ReviewReportV1Schema.safeParse(report).success).toBe(true);
    expect(report.findings).toHaveLength(1);
    expect(report.deep!.termination.reason).toBe('time_budget');
    expect(report.deep!.termination.detail).toContain('Provider call timed out after 42000ms (ollama).');
    const boundaryPass = report.deep!.passes.find((p) => p.kind === 'boundary')!;
    expect(boundaryPass.status).toBe('timed_out');
    expect(boundaryPass.error).toContain('42000ms');
  });
});
