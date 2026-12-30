/**
 * R1.b review runner integration (#121): deterministic fake adapters for
 * budgets, usage reporting, timeout/cancellation, offline privacy, source
 * filtering, credential redaction and scanner disabling. No live provider or
 * network call is made.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { runGuardReview } from '../src/guard/review-runner';
import { formatGuardJson, formatGuardText } from '../src/guard/index';
import { buildSystemPrompt, buildUserPrompt } from '../src/guard/provider';
import { loadRules } from '../src/guard/rules-loader';
import { buildSymbolDiffs } from '../src/guard/symbol-diff';
import { estimateCallInputTokens, ReviewBudgetError } from '../src/guard/budgets';
import {
  ProviderError,
} from '../src/guard/providers';
import type {
  ProviderAdapter,
  ProviderCallRequest,
  ProviderCallResult,
  ProviderCapabilities,
  ProviderName,
  ProviderTransport,
  ProviderUsage,
} from '../src/guard/providers';
import { runScanners } from '../src/guard/scanners';
import type { ScannerAdapter } from '../src/guard/scanners/types';
import * as scannerModule from '../src/guard/scanners';
import { captureStagedSnapshot } from '../src/guard/review/snapshot';
import { buildReviewInventory } from '../src/guard/review/inventory';
import type { Violation } from '../src/guard/types';

const GOOD = JSON.stringify({ violations: [], status: 'pass', summary: 'All good.' });

function git(repo: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd: repo,
    stdio: 'ignore',
    windowsHide: true,
  });
}

function makeRepo(baseFiles: Record<string, string>, staged: Record<string, string>): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-profile-'));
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

interface FakeAdapterOptions {
  name?: ProviderName;
  transport?: ProviderTransport;
  capabilities?: Partial<ProviderCapabilities>;
  discoverAvailable?: boolean;
  discoverReason?: string;
  checkError?: Error;
  call?: (request: ProviderCallRequest, index: number) => Promise<ProviderCallResult>;
}

function createFakeAdapter(opts: FakeAdapterOptions = {}) {
  const name = opts.name ?? 'ollama';
  const transport = opts.transport ?? 'local';
  const capabilities: ProviderCapabilities = { ...DEFAULT_CAPS, ...opts.capabilities };
  const calls: ProviderCallRequest[] = [];
  let active = 0;
  let maxActive = 0;
  const usage: ProviderUsage = {
    available: true,
    source: 'provider',
    inputTokens: 40,
    outputTokens: 10,
  };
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
      if (opts.checkError) throw opts.checkError;
      if (!capabilities.review) {
        throw new ProviderError('missing-capability', name, `Provider ${name} does not support review.`);
      }
    }),
    call: jest.fn(async (request: ProviderCallRequest) => {
      calls.push(request);
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        if (opts.call) return await opts.call(request, calls.length - 1);
        return { text: GOOD, usage };
      } finally {
        active -= 1;
      }
    }),
  };
  return { adapter, calls, getMaxActive: () => maxActive };
}

function waitForAbort(request: ProviderCallRequest, provider: ProviderName): Promise<ProviderCallResult> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      resolve({
        text: GOOD,
        usage: { available: true, source: 'provider', inputTokens: 1, outputTokens: 1 },
      });
    }, 5000);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new ProviderError('cancelled', provider, `Provider call cancelled (${provider}).`));
    };
    if (request.signal?.aborted) onAbort();
    else request.signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const FN_BASE = 'function f() {\n  return 1;\n}\n';

describe('runGuardReview review profile', () => {
  const repos: string[] = [];
  const track = (repo: string): string => {
    repos.push(repo);
    return repo;
  };
  afterEach(() => {
    for (const repo of repos.splice(0)) fs.rmSync(repo, { recursive: true, force: true });
  });

  it('filters ignored/.env/excluded files, redacts credentials and reports truthful provider usage', async () => {
    const repo = track(makeRepo({ 'src/a.js': FN_BASE }, {
      'src/a.js': [
        'function f() {',
        '  const key = "sk-live-1234567890abcdef";',
        '  const marker = "VISIBLE_SOURCE_MARKER";',
        '  return key + marker;',
        '}',
      ].join('\n') + '\n',
      '.env': 'TOP_SECRET=ENV_SECRET_MARKER\n',
      'src/secret.js': 'function hidden() { return "EXCLUDED_SECRET_MARKER"; }\n',
    }));
    writeReviewConfig(repo, {
      profile: 'standard',
      privacy: 'offline',
      provider: 'ollama',
      model: 'local-test',
      exclude: ['src/secret.js'],
    });
    const fake = createFakeAdapter();

    const result = await runGuardReview({
      root: repo,
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    });

    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].maxOutputTokens).toBe(4096);
    const sent = `${fake.calls[0].systemPrompt}\n${fake.calls[0].userPrompt}`;
    expect(sent).toContain('VISIBLE_SOURCE_MARKER');
    expect(sent).not.toContain('ENV_SECRET_MARKER');
    expect(sent).not.toContain('EXCLUDED_SECRET_MARKER');
    expect(sent).not.toContain('sk-live-1234567890abcdef');
    expect(sent).toContain('[REDACTED]');
    expect(fake.calls[0].restricted).toBe(true);
    expect(fake.calls[0].root).toBe(repo);
    expect(fake.calls[0].signal).toBeDefined();

    expect(result.review).toBeDefined();
    expect(result.review).toMatchObject({
      profile: 'standard',
      privacy: 'offline',
      provider: 'ollama',
      transport: 'local',
      remoteSourceTransfer: false,
      budgets: {
        maxInputTokensPerCall: 24000,
        maxTotalInputTokens: 100000,
        maxRequests: 10,
        timeoutMs: 180000,
        maxParallel: 2,
      },
      usage: {
        requests: 1,
        providerUsageAvailable: true,
        providerUsageComplete: true,
        providerInputTokens: 40,
        providerOutputTokens: 10,
        source: 'provider',
      },
    });
    expect(result.review!.privacyDisclosure).toMatch(/Offline privacy mode is active/);
    const excluded = result.review!.excluded ?? [];
    expect(excluded.some((e) => e.file === '.env' && /\.env/.test(e.reason))).toBe(true);
    expect(excluded.some((e) => e.file === 'src/secret.js')).toBe(true);

    const json = JSON.parse(formatGuardJson(result));
    expect(json.review.provider).toBe('ollama');
    expect(JSON.stringify(json)).not.toContain('sk-live-1234567890abcdef');
    const text = formatGuardText(result);
    expect(text).toContain('Profile: standard | Privacy: offline | Provider: ollama (local)');
    expect(text).toContain('Offline privacy mode is active');
    expect(text).toContain('Excluded from model input');
  });

  it('reports estimated usage when the provider does not return token usage', async () => {
    const repo = track(makeRepo({ 'src/a.js': FN_BASE }, { 'src/a.js': FN_BASE.replace('1', '2') }));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const fake = createFakeAdapter({
      capabilities: { reportsUsage: false },
      call: async () => ({
        text: GOOD,
        usage: { available: false, source: 'unavailable' },
      }),
    });

    const result = await runGuardReview({
      root: repo,
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    });
    expect(result.review!.usage).toMatchObject({
      requests: 1,
      providerUsageAvailable: false,
      providerUsageComplete: false,
      source: 'estimated',
    });
    expect(result.review!.usage.estimatedInputTokens).toBeGreaterThan(0);
    expect(result.review!.usage.estimatedOutputTokens).toBeGreaterThan(0);
    expect(result.review!.usage).not.toHaveProperty('providerInputTokens');
    expect(result.review!.usage.note).toMatch(/estimated/i);
  });

  it('requires an explicit provider and never calls a fallback', async () => {
    const repo = track(makeRepo({ 'src/a.js': FN_BASE }, { 'src/a.js': FN_BASE.replace('1', '2') }));
    writeReviewConfig(repo, { profile: 'standard' });
    const fake = createFakeAdapter();
    await expect(runGuardReview({
      root: repo,
      noScanners: true,
      adapter: fake.adapter,
      env: { OPENAI_API_KEY: 'sk-should-not-be-used' },
    })).rejects.toThrow(/No review provider configured/);
    expect(fake.calls).toHaveLength(0);
  });

  it('offline privacy rejects remote providers before any adapter or network call', async () => {
    const repo = track(makeRepo({ 'src/a.js': FN_BASE }, { 'src/a.js': FN_BASE.replace('1', '2') }));
    writeReviewConfig(repo, { provider: 'openai', privacy: 'offline' });
    const fake = createFakeAdapter({ name: 'openai', transport: 'byok' });
    await expect(runGuardReview({
      root: repo,
      noScanners: true,
      adapter: fake.adapter,
      env: { OPENAI_API_KEY: 'sk-should-not-be-used' },
    })).rejects.toThrow(/Offline privacy mode cannot use provider "openai"/);
    expect(fake.calls).toHaveLength(0);
  });

  it('reports unavailable provider and missing capability without falling back', async () => {
    const repo = track(makeRepo({ 'src/a.js': FN_BASE }, { 'src/a.js': FN_BASE.replace('1', '2') }));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });

    const unavailable = createFakeAdapter({
      discoverAvailable: false,
      discoverReason: 'codex not installed',
    });
    const err1 = await runGuardReview({
      root: repo,
      noScanners: true,
      adapter: unavailable.adapter,
      env: {},
    }).then(() => null, (e: Error) => e);
    expect(err1).toBeInstanceOf(ProviderError);
    expect((err1 as ProviderError).code).toBe('unavailable');
    expect(err1!.message).toMatch(/unavailable/i);
    expect(unavailable.calls).toHaveLength(0);

    const noCapability = createFakeAdapter({
      capabilities: { review: false },
    });
    const err2 = await runGuardReview({
      root: repo,
      noScanners: true,
      adapter: noCapability.adapter,
      env: {},
    }).then(() => null, (e: Error) => e);
    expect((err2 as ProviderError).code).toBe('missing-capability');
    expect(noCapability.calls).toHaveLength(0);
  });

  it('rejects malformed provider output deterministically and reports the retry count', async () => {
    const repo = track(makeRepo({ 'src/a.js': FN_BASE }, { 'src/a.js': FN_BASE.replace('1', '2') }));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const fake = createFakeAdapter({
      call: async () => ({
        text: 'this is not review JSON',
        usage: { available: true, source: 'provider', inputTokens: 10, outputTokens: 2 },
      }),
    });
    await expect(runGuardReview({
      root: repo,
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    })).rejects.toThrow(/LLM response failed schema validation after 2 attempts/);
    expect(fake.calls).toHaveLength(2);
  });

  it('enforces maxInputTokensPerCall before any request', async () => {
    const repo = track(makeRepo({ 'src/a.js': FN_BASE }, { 'src/a.js': FN_BASE.replace('1', '2') }));
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      budgets: { maxInputTokensPerCall: 1 },
    });
    const fake = createFakeAdapter();
    const err = await runGuardReview({
      root: repo,
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    }).then(() => null, (e: Error) => e);
    expect(err).toBeInstanceOf(ReviewBudgetError);
    expect((err as ReviewBudgetError).limit).toBe('maxInputTokensPerCall');
    expect(fake.calls).toHaveLength(0);
  });

  it('enforces per-call and total output token caps on provider calls', async () => {
    const repo = track(makeRepo({ 'src/a.js': FN_BASE }, { 'src/a.js': FN_BASE.replace('1', '2') }));
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      budgets: { maxOutputTokensPerCall: 5, maxTotalOutputTokens: 5 },
    });
    const fake = createFakeAdapter({
      capabilities: { reportsUsage: false },
      call: async () => ({
        text: 'x'.repeat(40),
        usage: { available: false, source: 'unavailable' },
      }),
    });
    const err = await runGuardReview({
      root: repo,
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    }).then(() => null, (e: Error) => e);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].maxOutputTokens).toBe(5);
    expect(err).toBeInstanceOf(ReviewBudgetError);
    expect((err as ReviewBudgetError).limit).toBe('maxOutputTokensPerCall');

    const totalRepo = track(makeRepo({ 'src/a.js': FN_BASE }, { 'src/a.js': FN_BASE.replace('1', '2') }));
    writeReviewConfig(totalRepo, {
      provider: 'ollama',
      privacy: 'offline',
      budgets: { maxOutputTokensPerCall: 100, maxTotalOutputTokens: 100 },
    });
    const reportedFake = createFakeAdapter({
      call: async () => ({
        text: GOOD,
        usage: { available: true, source: 'provider', inputTokens: 1, outputTokens: 101 },
      }),
    });
    const totalErr = await runGuardReview({
      root: totalRepo,
      noScanners: true,
      adapter: reportedFake.adapter,
      env: {},
    }).then(() => null, (e: Error) => e);
    expect(totalErr).toBeInstanceOf(ReviewBudgetError);
    expect((totalErr as ReviewBudgetError).limit).toBe('maxOutputTokensPerCall');
  });

  it('enforces maxRequests across retries', async () => {
    const repo = track(makeRepo({ 'src/a.js': FN_BASE }, { 'src/a.js': FN_BASE.replace('1', '2') }));
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      budgets: { maxRequests: 1, maxInputTokensPerCall: 100000 },
    });
    const fake = createFakeAdapter({
      call: async (_req, index) => ({
        text: index === 0 ? 'not json' : GOOD,
        usage: { available: true, source: 'provider', inputTokens: 10, outputTokens: 2 },
      }),
    });
    const err = await runGuardReview({
      root: repo,
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    }).then(() => null, (e: Error) => e);
    expect(err).toBeInstanceOf(ReviewBudgetError);
    expect((err as ReviewBudgetError).limit).toBe('maxRequests');
    expect(fake.calls).toHaveLength(1);
  });

  it('enforces maxTotalInputTokens across requests', async () => {
    const repo = track(makeRepo({ 'src/a.js': FN_BASE }, { 'src/a.js': FN_BASE.replace('1', '2') }));
    const rules = loadRules(repo);
    const units = buildSymbolDiffs(repo);
    const firstEstimate = estimateCallInputTokens(buildSystemPrompt(rules), buildUserPrompt(units));
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      budgets: { maxInputTokensPerCall: 100000, maxTotalInputTokens: firstEstimate },
    });
    const fake = createFakeAdapter({
      call: async (_req, index) => ({
        text: index === 0 ? 'not json' : GOOD,
        usage: { available: true, source: 'provider', inputTokens: 10, outputTokens: 2 },
      }),
    });
    const err = await runGuardReview({
      root: repo,
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    }).then(() => null, (e: Error) => e);
    expect(err).toBeInstanceOf(ReviewBudgetError);
    expect((err as ReviewBudgetError).limit).toBe('maxTotalInputTokens');
    expect(fake.calls).toHaveLength(1);
  });

  it('enforces the overall timeout and maps it to a timeout provider error', async () => {
    const repo = track(makeRepo({ 'src/a.js': FN_BASE }, { 'src/a.js': FN_BASE.replace('1', '2') }));
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      budgets: { timeoutMs: 40 },
    });
    const fake = createFakeAdapter({
      call: async (request) => waitForAbort(request, 'ollama'),
    });
    const err = await runGuardReview({
      root: repo,
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    }).then(() => null, (e: Error) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe('timeout');
    expect(err!.message).toMatch(/timed out after 40ms/);
    expect(fake.calls).toHaveLength(1);
  });

  it('propagates external cancellation as a cancelled provider error', async () => {
    const repo = track(makeRepo({ 'src/a.js': FN_BASE }, { 'src/a.js': FN_BASE.replace('1', '2') }));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const fake = createFakeAdapter({
      call: async (request) => waitForAbort(request, 'ollama'),
    });
    const controller = new AbortController();
    const pending = runGuardReview({
      root: repo,
      noScanners: true,
      adapter: fake.adapter,
      env: {},
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 30);
    const err = await pending.then(() => null, (e: Error) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe('cancelled');
    expect(fake.calls).toHaveLength(1);

    const preAborted = new AbortController();
    preAborted.abort();
    const fake2 = createFakeAdapter();
    await expect(runGuardReview({
      root: repo,
      noScanners: true,
      adapter: fake2.adapter,
      env: {},
      signal: preAborted.signal,
    })).rejects.toMatchObject({ code: 'cancelled' });
    expect(fake2.calls).toHaveLength(0);
  });

  it('caps concurrency at maxParallel while processing multiple batches', async () => {
    const body = (i: number) =>
      `function f() {\n` +
      Array.from({ length: 30 }, (_, n) => `  const v${n} = ${n} + ${i};`).join('\n') +
      `\n  return f;\n}\n`;
    const repo = track(makeRepo(
      { 'src/a.js': body(0), 'src/b.js': body(1), 'src/c.js': body(2) },
      {
        'src/a.js': body(10),
        'src/b.js': body(11),
        'src/c.js': body(12),
      },
    ));
    const rules = loadRules(repo);
    const units = buildSymbolDiffs(repo);
    expect(units).toHaveLength(3);
    const systemPrompt = buildSystemPrompt(rules);
    const singleCosts = units.map((u) => estimateCallInputTokens(systemPrompt, buildUserPrompt([u])));
    const maxSingle = Math.max(...singleCosts);
    expect(estimateCallInputTokens(systemPrompt, buildUserPrompt(units.slice(0, 2)))).toBeGreaterThan(maxSingle);

    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      budgets: {
        maxInputTokensPerCall: maxSingle,
        maxTotalInputTokens: maxSingle * 10,
        maxRequests: 10,
        timeoutMs: 5000,
        maxParallel: 2,
      },
    });
    const fake = createFakeAdapter({
      call: async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return {
          text: GOOD,
          usage: { available: true, source: 'provider', inputTokens: 10, outputTokens: 1 },
        };
      },
    });
    const result = await runGuardReview({
      root: repo,
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    });
    expect(fake.calls).toHaveLength(3);
    expect(fake.getMaxActive()).toBe(2);
    expect(result.review!.budgets.maxParallel).toBe(2);
    expect(result.review!.usage.requests).toBe(3);
  });

  it('enforces maxInputTokensPerCall using full snapshot diffs, not legacy 100-line prompts', async () => {
    const body = (offset: number) =>
      Array.from({ length: 130 }, (_, i) => `  const v${i} = ${i + offset};`).join('\n');
    const base = `function huge() {\n${body(0)}\n}\n`;
    const staged = `function huge() {\n${body(1000)}\n}\n`;
    const repo = track(makeRepo({ 'src/huge.js': base }, { 'src/huge.js': staged }));
    const rules = loadRules(repo);
    const snapshot = captureStagedSnapshot(repo);
    const inventory = buildReviewInventory(snapshot, { maxDiffLines: 300 });
    const systemPrompt = buildSystemPrompt(rules);
    const fullEstimate = estimateCallInputTokens(
      systemPrompt,
      buildUserPrompt(inventory.units, { fullDiff: true }),
    );
    const truncatedEstimate = estimateCallInputTokens(
      systemPrompt,
      buildUserPrompt(inventory.units),
    );
    expect(fullEstimate).toBeGreaterThan(truncatedEstimate);
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      budgets: { maxInputTokensPerCall: truncatedEstimate + 10 },
    });
    const fake = createFakeAdapter();
    const err = await runGuardReview({
      root: repo,
      noScanners: true,
      adapter: fake.adapter,
      env: {},
      maxUnitDiffLines: 300,
    }).then(() => null, (e: Error) => e);
    expect(err).toBeInstanceOf(ReviewBudgetError);
    expect((err as ReviewBudgetError).limit).toBe('maxInputTokensPerCall');
    expect(fake.calls).toHaveLength(0);
  });

  it('reports snapshot diff coverage alongside review profile metadata and exclusions', async () => {
    const repo = track(makeRepo(
      { 'src/a.js': FN_BASE },
      {
        'src/a.js': FN_BASE.replace('1', '3'),
        '.env': 'TOP_SECRET=ENV_SECRET_MARKER\n',
      },
    ));
    writeReviewConfig(repo, {
      profile: 'standard',
      privacy: 'offline',
      provider: 'ollama',
      model: 'local-test',
    });
    const fake = createFakeAdapter();
    const result = await runGuardReview({
      root: repo,
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].userPrompt).not.toContain('ENV_SECRET_MARKER');
    expect(fake.calls[0].userPrompt).toContain('return 3;');
    expect(result.review).toBeDefined();
    expect(result.coverage).toBeDefined();
    expect(result.coverage!.complete).toBe(true);
    expect(result.coverage!.counts.reviewedHunks).toBe(1);
    expect(result.coverage!.counts.excludedHunks).toBe(1);
    expect(result.coverage!.excluded).toEqual([
      expect.objectContaining({ file: '.env', reason: 'environment-file' }),
    ]);
    expect(result.review!.excluded?.some((e) => e.file === '.env' && /\.env/.test(e.reason))).toBe(true);
    const json = JSON.parse(formatGuardJson(result));
    expect(json.review.provider).toBe('ollama');
    expect(json.coverage.complete).toBe(true);
    const text = formatGuardText(result);
    expect(text).toContain('Profile: standard');
    expect(text).toContain('Coverage: 1/2 hunk(s) reviewed');
  });

  it('returns review metadata and incomplete coverage when a blocking scanner finding survives an LLM failure', async () => {
    const repo = track(makeRepo({ 'src/a.js': FN_BASE }, { 'src/a.js': FN_BASE.replace('1', '2') }));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const secret: Violation = {
      rule_id: 'gitleaks:test',
      file: 'src/a.js',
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
    const fake = createFakeAdapter({
      call: async () => {
        throw new Error('provider down');
      },
    });
    try {
      const result = await runGuardReview({ root: repo, adapter: fake.adapter, env: {} });
      expect(result.response.status).toBe('fail');
      expect(result.review?.provider).toBe('ollama');
      expect(result.coverage?.complete).toBe(false);
      expect(result.coverage?.incomplete.some((i) => i.reason.includes('did not complete'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('passes offline mode to scanners so network-dependent scanners are skipped', async () => {    const repo = track(makeRepo({ 'src/a.js': FN_BASE }, { 'src/a.js': FN_BASE.replace('1', '2') }));
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline' });
    const fake = createFakeAdapter();
    const spy = jest.spyOn(scannerModule, 'runScanners').mockReturnValue({
      violations: [],
      report: {
        ran: ['gitleaks'],
        skipped: [
          { name: 'semgrep', reason: 'offline mode: network access disabled' },
          { name: 'osv-scanner', reason: 'offline mode: network access disabled' },
        ],
      },
    });
    try {
      const result = await runGuardReview({
        root: repo,
        adapter: fake.adapter,
        env: {},
      });
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ offline: true }));
      expect(result.scanners?.skipped.map((s) => s.name)).toEqual(['semgrep', 'osv-scanner']);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('runScanners offline mode', () => {
  it('skips semgrep and osv-scanner but still runs local gitleaks', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-scan-offline-'));
    try {
      git(repo, 'init');
      git(repo, 'config', 'user.email', 't@t.local');
      git(repo, 'config', 'user.name', 't');
      fs.mkdirSync(path.join(repo, 'src'));
      fs.writeFileSync(path.join(repo, 'src', 'a.js'), FN_BASE);
      git(repo, 'add', '-A');
      git(repo, 'commit', '-m', 'base');
      fs.writeFileSync(path.join(repo, 'src', 'a.js'), FN_BASE.replace('1', '2'));
      git(repo, 'add', '-A');

      const invoked: string[] = [];
      const makeAdapter = (name: ScannerAdapter['name']): ScannerAdapter => ({
        name,
        run: () => {
          invoked.push(name);
          return { findings: [] };
        },
      });

      const offline = runScanners({
        root: repo,
        mode: 'staged',
        offline: true,
        adapters: [
          makeAdapter('gitleaks'),
          makeAdapter('semgrep'),
          makeAdapter('osv-scanner'),
        ],
      });
      expect(invoked).toEqual(['gitleaks']);
      expect(offline.report.ran).toEqual(['gitleaks']);
      expect(offline.report.skipped).toEqual([
        { name: 'semgrep', reason: 'offline mode: network access disabled' },
        { name: 'osv-scanner', reason: 'offline mode: network access disabled' },
      ]);

      invoked.length = 0;
      const online = runScanners({
        root: repo,
        mode: 'staged',
        adapters: [
          makeAdapter('gitleaks'),
          makeAdapter('semgrep'),
          makeAdapter('osv-scanner'),
        ],
      });
      expect(invoked).toEqual(['gitleaks', 'semgrep', 'osv-scanner']);
      expect(online.report.ran).toEqual(['gitleaks', 'semgrep', 'osv-scanner']);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
