/**
 * Subscription-backed benchmark execution tests.
 *
 * All provider behavior is simulated with injected process runners or fake
 * adapters. No live model, paid API, network call, purchase or Windows-only
 * claim is exercised; the frozen Gate 0 protocol remains unauthorized.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DEFAULT_REVIEW_ROOT } from '../src/review-benchmark/corpus';
import { loadEvaluationProtocol, protocolMode } from '../src/review-benchmark/protocol';
import {
  isSemanticEvaluationMode,
  isSubscriptionBenchmarkProvider,
  prepareSubscriptionReviewer,
  runSubscriptionBenchmark,
  subscriptionProviderProfile,
  subscriptionReviewerDescriptor,
  SUBSCRIPTION_BENCHMARK_PROVIDERS,
} from '../src/review-benchmark/subscription';
import { loadRawRecord } from '../src/review-benchmark/records';
import { CreditAccountingError, CreditAccountingLedger } from '../src/guard/budgets';
import { createCliAdapter, ProviderError } from '../src/guard/providers';
import type {
  ProcessRunOptions,
  ProcessRunResult,
  ProcessRunner,
  ProviderAdapter,
  ProviderCallResult,
  ProviderCapabilities,
  ProviderTransport,
} from '../src/guard/providers';
import { parseArgs } from '../benchmarks/review-baseline';
import type { GuardResult } from '../src/guard/types';

const GOOD = JSON.stringify({
  violations: [],
  status: 'pass',
  summary: 'All 1 symbol(s) pass review.',
});

const protocol = loadEvaluationProtocol();

function ok(stdout: string): ProcessRunResult {
  return { status: 0, stdout, stderr: '' };
}

function copyCorpus(authorize: boolean): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-review-subscription-'));
  fs.cpSync(DEFAULT_REVIEW_ROOT, tmp, { recursive: true });
  if (authorize) {
    const file = path.join(tmp, 'protocol.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
    raw.liveModelRunsAuthorized = true;
    fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
  }
  return tmp;
}

type MockProcessRunner = jest.Mock<Promise<ProcessRunResult>, [string, string[], ProcessRunOptions?]>;

function makeCliRunner(
  versionLine: string,
  response: (args: string[]) => ProcessRunResult,
): MockProcessRunner {
  return jest.fn(async (_command: string, args: string[]) => {
    if (args.length === 1 && args[0] === '--version') return ok(versionLine);
    return response(args);
  }) as unknown as MockProcessRunner;
}

const DEFAULT_CAPS: ProviderCapabilities = {
  review: true,
  verification: true,
  structuredJson: true,
  freshSession: true,
  readOnly: true,
  reportsUsage: false,
};

interface FakeAdapterOptions {
  name?: 'kiro-cli' | 'codex-cli' | 'qoder-cli';
  transport?: ProviderTransport;
  capabilities?: Partial<ProviderCapabilities>;
  discoveryCapabilities?: Partial<ProviderCapabilities>;
  available?: boolean;
  version?: string;
}

function makeFakeAdapter(options: FakeAdapterOptions = {}) {
  const name = options.name ?? 'kiro-cli';
  const transport = options.transport ?? 'subscription';
  const capabilities: ProviderCapabilities = {
    ...DEFAULT_CAPS,
    reportsUsage: name === 'codex-cli' || name === 'qoder-cli',
    ...options.capabilities,
  };
  const discoveryCapabilities: ProviderCapabilities = {
    ...capabilities,
    ...options.discoveryCapabilities,
  };
  const discover = jest.fn(async () => ({
    provider: name,
    available: options.available ?? true,
    ...(options.available === false ? { reason: 'test CLI is not installed' } : {}),
    version: options.version ?? (name === 'kiro-cli' ? '3.9.0' : name === 'qoder-cli' ? '1.2.8' : '0.50.0'),
    capabilities: discoveryCapabilities,
    transport,
  }));
  const call = jest.fn(async (): Promise<ProviderCallResult> => ({
    text: GOOD,
    usage: { available: false, source: 'unavailable' },
  }));
  const adapter: ProviderAdapter = {
    name,
    transport,
    capabilities,
    authHint: 'test login',
    discover,
    checkCapability(purpose) {
      if (purpose === 'review' && !capabilities.review) {
        throw new ProviderError('missing-capability', name, 'missing review capability');
      }
      if (purpose === 'verification' && !capabilities.verification) {
        throw new ProviderError('missing-capability', name, 'missing verification capability');
      }
    },
    call,
  };
  return { adapter, discover, call };
}

describe('subscription benchmark provider profiles', () => {
  it('prioritizes Kiro CLI and documents truthful usage and capability limitations', () => {
    expect(SUBSCRIPTION_BENCHMARK_PROVIDERS).toEqual(['kiro-cli', 'codex-cli', 'qoder-cli']);
    expect(isSubscriptionBenchmarkProvider('kiro-cli')).toBe(true);
    expect(isSubscriptionBenchmarkProvider('codex-cli')).toBe(true);
    expect(isSubscriptionBenchmarkProvider('qoder-cli')).toBe(true);
    expect(isSubscriptionBenchmarkProvider('openai')).toBe(false);
    expect(isSemanticEvaluationMode('rules')).toBe(true);
    expect(isSemanticEvaluationMode('scanners-only')).toBe(false);

    const kiro = subscriptionProviderProfile('kiro-cli');
    expect(kiro).toMatchObject({
      provider: 'kiro-cli',
      transport: 'subscription',
      reportsUsage: false,
      usageReporting: 'estimated-only',
      providerOutputTokenCap: false,
      modelSelection: true,
      readOnly: true,
    });
    expect(kiro.toolAccess).toContain('--trust-tools=');
    expect(kiro.toolAccess).toContain('--model <id>');
    expect(kiro.limitations.join('\n')).toMatch(/does not report token usage/);
    expect(kiro.limitations.join('\n')).toMatch(/chars\/4 estimates/);
    expect(kiro.limitations.join('\n')).toMatch(/provider-side output token ceiling/);
    expect(kiro.limitations.join('\n')).toMatch(/does not honor.*configuration failure/);
    expect(kiro.limitations.join('\n')).toMatch(/costUsd remains unavailable/);
    expect(kiro.limitations.join('\n')).toMatch(/No fallback provider or model/);

    const codex = subscriptionProviderProfile('codex-cli');
    expect(codex).toMatchObject({
      provider: 'codex-cli',
      transport: 'subscription',
      reportsUsage: true,
      usageReporting: 'provider-or-estimated',
      providerOutputTokenCap: false,
      modelSelection: true,
      readOnly: true,
    });
    expect(codex.toolAccess).toContain('--sandbox read-only');
    expect(codex.toolAccess).toContain('-m <id>');
    expect(codex.limitations.join('\n')).toMatch(/token-usage events/);
    expect(codex.limitations.join('\n')).toMatch(/rather than provider-reported usage/);
    expect(codex.limitations.join('\n')).toMatch(/provider-side output token ceiling/);

    const qoder = subscriptionProviderProfile('qoder-cli');
    expect(qoder).toMatchObject({
      provider: 'qoder-cli',
      transport: 'subscription',
      reportsUsage: true,
      usageReporting: 'provider-or-estimated',
      providerOutputTokenCap: true,
      modelSelection: true,
      readOnly: true,
    });
    expect(qoder.toolAccess).toContain('--tools ""');
    expect(qoder.toolAccess).toContain('--no-session-persistence');
    expect(qoder.toolAccess).toContain('--strict-mcp-config');
    expect(qoder.toolAccess).toContain('--setting-sources user');
    expect(qoder.toolAccess).toContain('--max-output-tokens <n>');
    expect(qoder.toolAccess).toContain('--model <id>');
    expect(qoder.limitations.join('\n')).toMatch(/providerCredits/);
    expect(qoder.limitations.join('\n')).toMatch(/costUsd remains unavailable/);
  });

  it('requires an explicit model and records protocol budgets plus limitations', () => {
    expect(() => subscriptionReviewerDescriptor({
      provider: 'kiro-cli',
      model: '   ',
      toolVersion: '3.9.0',
      mode: 'rules',
      protocol,
    })).toThrow(/non-empty model/);

    const reviewer = subscriptionReviewerDescriptor({
      provider: 'kiro-cli',
      model: ' kiro-model-x ',
      toolVersion: '3.9.0',
      mode: 'correctness',
      protocol,
    });
    expect(reviewer).toMatchObject({
      id: 'kiro-cli',
      kind: 'external-model',
      toolVersion: '3.9.0',
      model: 'kiro-model-x',
      modelVersion: null,
    });
    const budgets = protocolMode(protocol.protocol, 'correctness').budgets;
    expect(reviewer.allowances).toMatchObject({
      maxRequests: budgets.maxRequests,
      maxTokens: budgets.maxTotalOutputTokens,
      timeoutMs: budgets.timeoutMs,
    });
    expect(reviewer.allowances.notes.join('\n')).toMatch(/no provider-side output token ceiling|does not pass a provider-side output token ceiling/);
    expect(reviewer.allowances.notes.join('\n')).toMatch(/no per-call API key, purchase, or automatic billing/);
    expect(reviewer.toolAccess[0]).toContain('--trust-tools=');

    expect(() => subscriptionReviewerDescriptor({
      provider: 'kiro-cli',
      model: 'kiro-model-x',
      toolVersion: '3.9.0',
      mode: 'rules',
      protocol,
      effort: 'high',
    })).toThrow(/does not support effort override "high"/);
    expect(subscriptionReviewerDescriptor({
      provider: 'kiro-cli',
      model: 'kiro-model-x',
      toolVersion: '3.9.0',
      mode: 'rules',
      protocol,
      effort: ' provider-default ',
    }).effort).toBe('provider-default');
  });
});

describe('subscription capability and authorization checks', () => {
  it('refuses missing capabilities, wrong transports and mismatched usage claims', async () => {
    const noReadOnly = makeFakeAdapter({ capabilities: { readOnly: false } });
    await expect(prepareSubscriptionReviewer({
      provider: 'kiro-cli',
      model: 'm',
      mode: 'rules',
      protocol,
      adapter: noReadOnly.adapter,
    })).rejects.toMatchObject({ code: 'missing-capability', message: expect.stringMatching(/missing readOnly/) });
    expect(noReadOnly.call).not.toHaveBeenCalled();

    const noVerification = makeFakeAdapter({ capabilities: { verification: false } });
    await expect(prepareSubscriptionReviewer({
      provider: 'kiro-cli',
      model: 'm',
      mode: 'correctness',
      protocol,
      adapter: noVerification.adapter,
    })).rejects.toMatchObject({ code: 'missing-capability', message: expect.stringMatching(/missing verification/) });

    const wrongTransport = makeFakeAdapter({ transport: 'byok' });
    await expect(prepareSubscriptionReviewer({
      provider: 'kiro-cli',
      model: 'm',
      mode: 'rules',
      protocol,
      adapter: wrongTransport.adapter,
    })).rejects.toMatchObject({ code: 'configuration', message: expect.stringMatching(/not a subscription transport/) });

    const wrongUsageClaim = makeFakeAdapter({ capabilities: { reportsUsage: true } });
    await expect(prepareSubscriptionReviewer({
      provider: 'kiro-cli',
      model: 'm',
      mode: 'rules',
      protocol,
      adapter: wrongUsageClaim.adapter,
    })).rejects.toMatchObject({
      code: 'missing-capability',
      message: expect.stringMatching(/truthful usage capability/),
    });

    const effortOverride = makeFakeAdapter();
    await expect(prepareSubscriptionReviewer({
      provider: 'kiro-cli',
      model: 'm',
      mode: 'rules',
      protocol,
      adapter: effortOverride.adapter,
      effort: 'high',
    })).rejects.toThrow(/does not support effort override "high"/);
    expect(effortOverride.discover).not.toHaveBeenCalled();
    expect(effortOverride.call).not.toHaveBeenCalled();
  });

  it('refuses unavailable CLIs and unexpected adapter identities without fallback', async () => {
    const unavailable = makeFakeAdapter({ name: 'codex-cli', available: false });
    await expect(prepareSubscriptionReviewer({
      provider: 'codex-cli',
      model: 'gpt-5-codex',
      mode: 'rules',
      protocol,
      adapter: unavailable.adapter,
    })).rejects.toMatchObject({ code: 'unavailable', message: expect.stringMatching(/not installed/) });
    expect(unavailable.call).not.toHaveBeenCalled();

    const wrongName = makeFakeAdapter({ name: 'codex-cli' });
    await expect(prepareSubscriptionReviewer({
      provider: 'kiro-cli',
      model: 'm',
      mode: 'rules',
      protocol,
      adapter: wrongName.adapter,
    })).rejects.toMatchObject({ code: 'configuration', message: expect.stringMatching(/Expected adapter kiro-cli/) });
  });

  it('refuses the frozen protocol before discovery or calls', async () => {
    const fake = makeFakeAdapter();
    await expect(runSubscriptionBenchmark({
      root: DEFAULT_REVIEW_ROOT,
      provider: 'kiro-cli',
      model: 'kiro-model-x',
      mode: 'rules',
      adapter: fake.adapter,
    })).rejects.toThrow(/not authorized by the frozen protocol.*no provider was discovered or called/);
    expect(fake.discover).not.toHaveBeenCalled();
    expect(fake.call).not.toHaveBeenCalled();
  });

  it('parses explicit subscription flags and rejects ambiguous combinations', () => {
    expect(parseArgs([
      '--provider', 'kiro-cli',
      '--model', 'kiro-model-x',
      '--mode', 'correctness',
      '--root', '/tmp/review',
    ])).toEqual({
      root: '/tmp/review',
      reportOnly: false,
      replay: false,
      help: false,
      provider: 'kiro-cli',
      model: 'kiro-model-x',
      mode: 'correctness',
    });
    expect(() => parseArgs(['--provider', 'openai', '--model', 'm'])).toThrow(/Unsupported subscription provider/);
    expect(() => parseArgs(['--provider', 'kiro-cli'])).toThrow(/requires --model/);
    expect(() => parseArgs(['--model', 'm'])).toThrow(/requires --provider/);
    expect(() => parseArgs(['--mode', 'rules'])).toThrow(/requires --provider/);
    expect(() => parseArgs(['--case', 'clean-update-cli'])).toThrow(/requires --provider/);
    expect(() => parseArgs(['--provider', 'kiro-cli', '--model', 'm', '--case']))
      .toThrow(/--case requires a case id/);
    expect(() => parseArgs(['--provider', 'kiro-cli', '--model', 'm', '--mode', 'scanners-only']))
      .toThrow(/Unsupported subscription benchmark mode/);
    expect(() => parseArgs(['--provider', 'kiro-cli', '--model', 'm', '--replay']))
      .toThrow(/cannot be combined/);
    expect(() => parseArgs(['--provider', 'kiro-cli', '--model', 'm', '--case', 'clean-update-cli', '--replay']))
      .toThrow(/cannot be combined/);
    expect(parseArgs([
      '--provider', 'kiro-cli',
      '--model', 'kiro-model-x',
      '--case', 'clean-update-cli',
      '--case', 'guard-kiro-provider',
    ])).toEqual({
      root: undefined,
      reportOnly: false,
      replay: false,
      help: false,
      provider: 'kiro-cli',
      model: 'kiro-model-x',
      caseIds: ['clean-update-cli', 'guard-kiro-provider'],
    });
    expect(parseArgs([
      '--provider', 'qoder-cli',
      '--model', 'Qwen4-Max',
      '--mode', 'rules',
      '--case', 'clean-accuracy-harness',
    ])).toEqual({
      root: undefined,
      reportOnly: false,
      replay: false,
      help: false,
      provider: 'qoder-cli',
      model: 'Qwen4-Max',
      mode: 'rules',
      caseIds: ['clean-accuracy-harness'],
    });
  });
});

describe('subscription benchmark execution with fake CLI processes', () => {
  const roots: string[] = [];
  const track = (root: string): string => {
    roots.push(root);
    return root;
  };
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  it('executes a Kiro arbitration record with model pinning and estimated usage only', async () => {
    const root = track(copyCorpus(true));
    const runner = makeCliRunner('kiro-cli 3.9.0', () => ok(GOOD));
    const result = await runSubscriptionBenchmark({
      root,
      provider: 'kiro-cli',
      model: 'kiro-model-x',
      mode: 'rules',
      runner,
      caseIds: ['clean-accuracy-harness'],
    });

    expect(result.records).toHaveLength(1);
    expect(result.recordsWritten).toEqual([
      path.join(root, 'records', 'kiro-cli', 'clean-accuracy-harness.json'),
    ]);
    expect(fs.existsSync(result.recordsWritten[0])).toBe(true);
    const record = loadRawRecord(result.recordsWritten[0]);
    expect(record.status).toBe('completed');
    expect(record.reviewer).toMatchObject({
      id: 'kiro-cli',
      kind: 'external-model',
      toolVersion: '3.9.0',
      model: 'kiro-model-x',
      modelVersion: null,
    });
    expect(record.evaluation).toMatchObject({
      mode: 'rules',
      execution: 'live-provider',
      liveInference: true,
    });
    expect(record.usage.requests).toMatchObject({ status: 'reported', value: 2, unit: 'requests' });
    expect(record.usage.inputTokens).toMatchObject({ status: 'estimated', unit: 'tokens' });
    expect(record.usage.outputTokens).toMatchObject({ status: 'estimated', unit: 'tokens' });
    expect(record.usage.totalTokens).toMatchObject({ status: 'estimated', unit: 'tokens' });
    expect(record.usage.costUsd).toMatchObject({ status: 'unavailable' });
    expect(record.usage.inputTokens).not.toHaveProperty('source');
    expect(record.usage.outputTokens).not.toHaveProperty('source');
    expect((record.rawOutput as GuardResult).review?.usage.source).toBe('estimated');
    expect(result.ledger.snapshot()).toMatchObject({ used: { cases: 1 } });
    expect(result.ledger.snapshot().reserved).toEqual({ cases: 0, requests: 0, inputTokens: 0, outputTokens: 0 });

    const reviewCall = runner.mock.calls.find((entry) => entry[1][0] !== '--version')!;
    expect(reviewCall[0]).toBe('kiro-cli');
    expect(reviewCall[1]).toEqual([
      'chat', '--no-interactive', '--trust-tools=', '--model', 'kiro-model-x',
    ]);
    expect(reviewCall[2]?.input).toContain('Review these symbol-level changes');
    expect(reviewCall[2]?.input).not.toContain('clean-accuracy-harness');
    expect(reviewCall[2]?.input).not.toContain('oracle');
  });

  it('records Codex provider-reported usage when JSON events include it', async () => {
    const root = track(copyCorpus(true));
    const jsonl = [
      JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'item_1', type: 'agent_message', text: GOOD },
      }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 123, output_tokens: 45 } }),
    ].join('\n');
    const runner = makeCliRunner('codex-cli 0.50.0', () => ok(jsonl));
    const result = await runSubscriptionBenchmark({
      root,
      provider: 'codex-cli',
      model: 'gpt-5-codex',
      mode: 'rules',
      runner,
      caseIds: ['clean-accuracy-harness'],
    });

    const record = result.records[0];
    expect(record.status).toBe('completed');
    expect(record.reviewer).toMatchObject({
      id: 'codex-cli',
      kind: 'external-model',
      toolVersion: '0.50.0',
      model: 'gpt-5-codex',
    });
    expect(record.usage.requests).toMatchObject({ status: 'reported', value: 2 });
    expect(record.usage.inputTokens).toMatchObject({ status: 'reported', value: 246 });
    expect(record.usage.outputTokens).toMatchObject({ status: 'reported', value: 90 });
    expect(record.usage.totalTokens).toMatchObject({ status: 'reported', value: 336 });
    expect(record.usage.costUsd).toMatchObject({ status: 'unavailable' });

    const reviewCall = runner.mock.calls.find((entry) => entry[1][0] !== '--version')!;
    expect(reviewCall[0]).toBe('codex');
    expect(reviewCall[1]).toEqual([
      'exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check',
      '-m', 'gpt-5-codex', '-',
    ]);
    expect(reviewCall[2]?.input).toContain('Review these symbol-level changes');
  });

  it('keeps Codex usage estimated when JSON events omit token counts', async () => {
    const root = track(copyCorpus(true));
    const jsonl = [
      JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'item_1', type: 'agent_message', text: GOOD },
      }),
    ].join('\n');
    const runner = makeCliRunner('codex-cli 0.50.0', () => ok(jsonl));
    const result = await runSubscriptionBenchmark({
      root,
      provider: 'codex-cli',
      model: 'gpt-5-codex',
      mode: 'rules',
      runner,
      caseIds: ['clean-accuracy-harness'],
    });

    const record = result.records[0];
    expect(record.status).toBe('completed');
    expect(record.usage.inputTokens).toMatchObject({ status: 'estimated' });
    expect(record.usage.outputTokens).toMatchObject({ status: 'estimated' });
    expect(record.usage.totalTokens).toMatchObject({ status: 'estimated' });
    expect(record.usage.costUsd).toMatchObject({ status: 'unavailable' });
  });

  it('records a Kiro model-pin warning as a failed case instead of a mislabeled completion', async () => {
    const root = track(copyCorpus(true));
    const runner = makeCliRunner('kiro-cli 3.9.0', () => ({
      status: 0,
      stdout: GOOD,
      stderr: 'warning: failed to set model "kiro-model-x"; continuing with default model',
    }));
    const result = await runSubscriptionBenchmark({
      root,
      provider: 'kiro-cli',
      model: 'kiro-model-x',
      mode: 'rules',
      runner,
      caseIds: ['clean-accuracy-harness'],
    });

    expect(result.records).toHaveLength(1);
    expect(result.records[0].status).toBe('failed');
    expect(result.records[0].reviewer.model).toBe('kiro-model-x');
    expect(result.records[0].failure?.reason).toMatch(/could not honor requested model|failed to set model/);
  });

  it('keeps output-cap limitations visible while Guard budgets are applied after calls', async () => {
    const root = track(copyCorpus(true));
    const runner = makeCliRunner('kiro-cli 3.9.0', () => ok(GOOD));
    const adapter = createCliAdapter('kiro-cli', {}, runner);
    const result = await runSubscriptionBenchmark({
      root,
      provider: 'kiro-cli',
      model: 'kiro-model-x',
      mode: 'rules',
      adapter,
      caseIds: ['clean-accuracy-harness'],
    });
    expect(result.reviewer.allowances.notes.join('\n')).toMatch(/provider-side output token ceiling/);
    expect(result.records[0].reviewer.allowances.notes.join('\n')).toMatch(/provider-side output token ceiling/);
    expect(result.profile.providerOutputTokenCap).toBe(false);

    const calls = runner.mock.calls.filter((entry) => entry[1][0] !== '--version');
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call[1]).not.toContain('4096');
      expect(call[1]).not.toContain('--max-output-tokens');
    }
  });

  it('executes a Qoder CLI benchmark case with read-only isolation, model pinning, output cap and credits', async () => {
    const root = track(copyCorpus(true));
    const jsonResult = JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: GOOD,
      usage: { input_tokens: 210, output_tokens: 55 },
      total_credits: 0.75,
    });
    const runner = makeCliRunner('1.2.8', () => ok(jsonResult));
    const result = await runSubscriptionBenchmark({
      root,
      provider: 'qoder-cli',
      model: 'Qwen4-Max',
      mode: 'rules',
      runner,
      caseIds: ['clean-accuracy-harness'],
    });

    expect(result.profile.providerOutputTokenCap).toBe(true);
    const record = loadRawRecord(result.recordsWritten[0]);
    expect(record.status).toBe('completed');
    expect(record.reviewer).toMatchObject({
      id: 'qoder-cli',
      kind: 'external-model',
      toolVersion: '1.2.8',
      model: 'Qwen4-Max',
      modelVersion: null,
    });
    expect(record.usage.requests).toMatchObject({ status: 'reported', value: 2 });
    expect(record.usage.inputTokens).toMatchObject({ status: 'reported', value: 420 });
    expect(record.usage.outputTokens).toMatchObject({ status: 'reported', value: 110 });
    expect(record.usage.totalTokens).toMatchObject({ status: 'reported', value: 530 });
    expect(record.usage.costUsd).toMatchObject({ status: 'unavailable' });
    expect((record.rawOutput as GuardResult).review?.usage.providerCredits).toBe(1.5);

    const reviewCalls = runner.mock.calls.filter((entry) => entry[1][0] !== '--version');
    expect(reviewCalls).toHaveLength(2);
    for (const [command, args, opts] of reviewCalls) {
      expect(command).toBe('qodercli');
      expect(args).toEqual([
        '--tools', '', '--print', '--output-format', 'json', '--no-session-persistence',
        '--permission-mode', 'default', '--strict-mcp-config', '--setting-sources', 'user',
        '--model', 'Qwen4-Max', '--max-output-tokens', '4096',
      ]);
      expect(opts?.input).toContain('Review these symbol-level changes');
      expect(opts?.input).not.toContain('clean-accuracy-harness');
    }
  });

  it('records Qoder CLI quota exhaustion as a failed case without fallback', async () => {
    const root = track(copyCorpus(true));
    const quotaJson = JSON.stringify({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      error_code: 118,
      errors: ['Personal Credits exhausted'],
    });
    const runner = makeCliRunner('1.2.8', () => ok(quotaJson));
    const result = await runSubscriptionBenchmark({
      root,
      provider: 'qoder-cli',
      model: 'Qwen4-Max',
      mode: 'rules',
      runner,
      caseIds: ['clean-accuracy-harness'],
    });

    expect(result.records).toHaveLength(1);
    expect(result.records[0].status).toBe('failed');
    expect(result.records[0].failure?.reason).toMatch(/quota or credits exhausted.*118/i);
  });

  it('records estimated tokens while preserving providerCredits when Qoder CLI emits 0/0 placeholder token counts', async () => {
    const root = track(copyCorpus(true));
    const zeroTokenJson = JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: GOOD,
      usage: { input_tokens: 0, output_tokens: 0 },
      total_credits: 20.5,
      modelUsage: {
        smodel: { inputTokens: 0, outputTokens: 0, credits: 20.5 },
      },
    });
    const runner = makeCliRunner('1.2.8', () => ok(zeroTokenJson));
    const result = await runSubscriptionBenchmark({
      root,
      provider: 'qoder-cli',
      model: 'Sonus',
      mode: 'rules',
      runner,
      caseIds: ['clean-accuracy-harness'],
    });

    const record = loadRawRecord(result.recordsWritten[0]);
    expect(record.status).toBe('completed');
    expect(record.usage.inputTokens.status).toBe('estimated');
    expect(record.usage.inputTokens.value).toBeGreaterThan(0);
    expect(record.usage.outputTokens.status).toBe('estimated');
    expect(record.usage.outputTokens.value).toBeGreaterThan(0);
    expect(record.usage.totalTokens.status).toBe('estimated');
    expect(record.usage.totalTokens.value).toBeGreaterThan(0);
    expect(record.usage.costUsd.status).toBe('unavailable');
    expect((record.rawOutput as GuardResult).review?.usage.providerCredits).toBe(41);
    expect((record.rawOutput as GuardResult).review?.usage.providerCreditsStatus).toBe('reported');
  });

  it('enforces sequential execution under strict credit monitoring even when protocol maxParallel > 1', async () => {
    const root = track(copyCorpus(true));
    let inFlight = 0;
    let maxInFlight = 0;
    const runner: ProcessRunner = async (_command, args) => {
      if (args.length === 1 && args[0] === '--version') return ok('1.2.8');
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 25));
      inFlight -= 1;
      return ok(JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: JSON.stringify({ candidates: [] }),
        usage: { input_tokens: 100, output_tokens: 10 },
        total_credits: 5,
      }));
    };

    const result = await runSubscriptionBenchmark({
      root,
      provider: 'qoder-cli',
      model: 'Sonus',
      mode: 'correctness',
      runner,
      caseIds: ['clean-accuracy-harness'],
      maxCredits: 500,
    });

    expect(maxInFlight).toBe(1);
    expect(result.records[0].status).toBe('completed');
    expect(result.creditHalted).toBe(false);
    expect(result.creditLedger?.snapshot()).toMatchObject({
      status: 'reported',
      totalCreditsKnown: true,
      unknownRequests: 0,
      halted: false,
    });
  }, 30000);

  it('halts persistently on unknown credits from a timed-out batch, preserves partial findings & diagnostics, skips retries/verification/next case', async () => {
    const root = track(copyCorpus(true));
    const stateFile = path.join(root, 'credit-state.json');
    let reviewCallIndex = 0;
    const runner: MockProcessRunner = jest.fn(async (_command: string, args: string[], opts?: ProcessRunOptions) => {
      if (args.length === 1 && args[0] === '--version') return ok('1.2.8');
      reviewCallIndex += 1;
      if (reviewCallIndex === 1) {
        // Extract an exact file/digest/line/excerpt from the snapshot prompt so batch 1 produces a validated partial finding.
        const prompt = opts?.input ?? '';
        const pathMatch = prompt.match(/Snapshot path:\s+([^\r\n]+)/);
        const digestMatch = prompt.match(/Snapshot digest:\s+([0-9a-f]{64})/);
        const hunkMatch = prompt.match(/@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@[^\n]*\n\+([^\n]+)/);
        const candidates = digestMatch && pathMatch && hunkMatch
          ? [{
              title: 'Partial batch-1 finding preserved across halt',
              category: 'contract_violation',
              severity: 'medium',
              trigger: 'Batch 1 completed before batch 2 timed out.',
              expected: 'Partial findings from completed batches must be preserved.',
              actual: 'Simulated finding in batch 1.',
              impact: 'Verifies partial findings survive fail-closed credit halt.',
              snapshot: {
                path: pathMatch[1].trim(),
                digest: digestMatch[1],
                lineStart: Number(hunkMatch[1]),
                lineEnd: Number(hunkMatch[1]),
                excerpt: hunkMatch[2],
              },
            }]
          : [];
        return ok(JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: JSON.stringify({ candidates }),
          usage: { input_tokens: 150, output_tokens: 40 },
          total_credits: 12.5,
        }));
      }
      // Batch 2 times out without emitting numeric credits (status=null, timedOut=true).
      return { status: null, stdout: '', stderr: '', timedOut: true };
    }) as unknown as MockProcessRunner;

    const result = await runSubscriptionBenchmark({
      root,
      provider: 'qoder-cli',
      model: 'Sonus',
      mode: 'correctness',
      runner,
      caseIds: ['clean-accuracy-harness', 'guard-core-symbol-review'],
      maxCredits: 500,
      creditStateFile: stateFile,
    });

    // Exactly 2 provider calls total: batch 1 + timed-out batch 2. Zero split retries, zero verification, zero calls for case 2.
    const reviewCalls = runner.mock.calls.filter((entry) => entry[1][0] !== '--version');
    expect(reviewCalls).toHaveLength(2);
    expect(result.records).toHaveLength(1);
    expect(result.skippedCaseIds).toEqual(['guard-core-symbol-review']);
    expect(result.creditHalted).toBe(true);
    expect(result.creditHaltReason).toMatch(/Credit consumption is unknown/i);

    const record = loadRawRecord(result.recordsWritten[0]);
    expect(record.status).toBe('incomplete');
    expect(record.failure).not.toBeNull();
    expect(record.failure?.stage).toBe('credit-accounting');
    // Original timeout diagnostic is preserved and explicitly annotated as unknown consumption.
    expect(record.failure?.reason).toMatch(/timed out.*credit consumption unknown/i);
    // Partial finding from batch 1 is preserved.
    expect(record.findings.length).toBeGreaterThanOrEqual(1);
    const guardResult = record.rawOutput as GuardResult;
    expect(guardResult.review?.usage.providerCredits).toBe(12.5);
    expect(guardResult.review?.usage.providerCreditsStatus).toBe('unknown');
    expect(guardResult.review?.usage.providerCreditsUnknownRequests).toBe(1);
    expect(guardResult.report?.verification.verifier?.attempted).toBe(false);
    expect(guardResult.report?.promptDiagnostics?.[1]?.failureReason).toMatch(/timed out/i);

    // Persisted fail-closed ledger on disk blocks a subsequent invocation before discovery or any call.
    expect(fs.existsSync(stateFile)).toBe(true);
    const secondRunner = makeCliRunner('1.2.8', () => ok(GOOD));
    await expect(runSubscriptionBenchmark({
      root,
      provider: 'qoder-cli',
      model: 'Sonus',
      mode: 'correctness',
      runner: secondRunner,
      caseIds: ['guard-core-symbol-review'],
      maxCredits: 500,
      creditStateFile: stateFile,
    })).rejects.toBeInstanceOf(CreditAccountingError);
    expect(secondRunner).not.toHaveBeenCalled();
  }, 30000);

  it('classifies zero-unit failed review as failed (not completed) and never coerces unknown credits to zero', async () => {
    const root = track(copyCorpus(true));
    const runner = makeCliRunner('1.2.8', () => ({
      status: null,
      stdout: '',
      stderr: '',
      timedOut: true,
    }));

    const result = await runSubscriptionBenchmark({
      root,
      provider: 'qoder-cli',
      model: 'Sonus',
      mode: 'correctness',
      runner,
      caseIds: ['guard-core-symbol-review', 'ranker-regex-metachar'],
      maxCredits: 500,
    });

    // Only 1 review attempt launched (sequential + fail-closed immediately halts after batch 0 fails).
    const reviewCalls = runner.mock.calls.filter((entry) => entry[1][0] !== '--version');
    expect(reviewCalls).toHaveLength(1);
    expect(result.records).toHaveLength(1);
    expect(result.records[0].caseId).toBe('guard-core-symbol-review');
    expect(result.skippedCaseIds).toEqual(['ranker-regex-metachar']);
    expect(result.creditHalted).toBe(true);

    const record = loadRawRecord(result.recordsWritten[0]);
    expect(record.status).toBe('failed');
    expect(record.failure?.reason).toMatch(/timed out/i);
    const usage = (record.rawOutput as GuardResult).review?.usage;
    expect(usage?.providerCredits).toBeUndefined();
    expect(usage?.providerCreditsStatus).toBe('unknown');
    expect(usage?.providerCreditsUnknownRequests).toBe(1);
  }, 30000);

  it('halts after an exit-0 response that omits numeric credits while preserving its findings', async () => {
    const root = track(copyCorpus(true));
    const runner = makeCliRunner('1.2.8', () => ok(JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: JSON.stringify({ candidates: [] }),
      usage: { input_tokens: 100, output_tokens: 10 },
      // total_credits intentionally omitted
    })));

    const result = await runSubscriptionBenchmark({
      root,
      provider: 'qoder-cli',
      model: 'Sonus',
      mode: 'correctness',
      runner,
      caseIds: ['clean-accuracy-harness', 'guard-core-symbol-review'],
      maxCredits: 500,
    });

    const reviewCalls = runner.mock.calls.filter((entry) => entry[1][0] !== '--version');
    expect(reviewCalls).toHaveLength(1);
    expect(result.records[0].status).toBe('incomplete');
    expect(result.records[0].failure?.stage).toBe('credit-accounting');
    expect(result.skippedCaseIds).toEqual(['guard-core-symbol-review']);
    expect(result.creditHalted).toBe(true);
    expect(result.creditLedger?.snapshot()).toMatchObject({
      status: 'unknown',
      totalCreditsKnown: false,
      reportedCredits: 0,
      reportedRequests: 0,
      unknownRequests: 1,
      halted: true,
    });
  }, 30000);

  it('fails closed on corrupt persisted credit ledger files and respects explicit zero-credit errors', () => {
    const dir = track(fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-credit-ledger-')));
    const corruptFile = path.join(dir, 'corrupt.json');
    fs.writeFileSync(corruptFile, '{not valid json', 'utf-8');
    const corruptLedger = new CreditAccountingLedger({
      provider: 'qoder-cli',
      stateFile: corruptFile,
    });
    expect(corruptLedger.isHalted()).toBe(true);
    expect(corruptLedger.hasUnknownCredits()).toBe(true);
    expect(() => corruptLedger.assertCanStartRequest()).toThrow(CreditAccountingError);

    const cleanFile = path.join(dir, 'clean.json');
    const cleanLedger = new CreditAccountingLedger({
      provider: 'qoder-cli',
      maxCredits: 25,
      stateFile: cleanFile,
    });
    cleanLedger.recordCallFailure(new ProviderError('unavailable', 'qoder-cli', 'executable not found'));
    expect(cleanLedger.isHalted()).toBe(false);
    expect(cleanLedger.hasUnknownCredits()).toBe(false);

    cleanLedger.recordCallFailure(new ProviderError('configuration', 'qoder-cli', 'quota exhausted', {
      providerCredits: 0,
      creditStatus: 'reported',
    }));
    expect(cleanLedger.hasUnknownCredits()).toBe(false);
    expect(cleanLedger.snapshot().reportedRequests).toBe(1);
    expect(cleanLedger.snapshot().reportedCredits).toBe(0);

    cleanLedger.recordCallResult({ available: true, source: 'provider', credits: 15 });
    // Next request would leave 10 < maxRequestCredits (15) headroom -> fail closed before exceeding cap.
    expect(() => cleanLedger.assertCanStartRequest({ purpose: 'review' })).toThrow(CreditAccountingError);
    expect(cleanLedger.isHalted()).toBe(true);

    // Non-object JSON (array) in persisted state must fail closed.
    const arrayFile = path.join(dir, 'array.json');
    fs.writeFileSync(arrayFile, '[]', 'utf-8');
    const arrayLedger = new CreditAccountingLedger({ provider: 'qoder-cli', stateFile: arrayFile });
    expect(arrayLedger.isHalted()).toBe(true);
    expect(arrayLedger.hasUnknownCredits()).toBe(true);

    // Simulated mid-request crash: inFlightRequests persisted on disk converts to unknown on reload.
    const crashFile = path.join(dir, 'crash.json');
    const beforeCrash = new CreditAccountingLedger({ provider: 'qoder-cli', maxCredits: 100, stateFile: crashFile });
    beforeCrash.markRequestStarted();
    expect(beforeCrash.snapshot().inFlightRequests).toBe(1);
    const afterRestart = new CreditAccountingLedger({ provider: 'qoder-cli', maxCredits: 100, stateFile: crashFile });
    expect(afterRestart.isHalted()).toBe(true);
    expect(afterRestart.hasUnknownCredits()).toBe(true);
    expect(afterRestart.snapshot().inFlightRequests).toBe(0);
    expect(afterRestart.snapshot().unknownRequests).toBe(1);
    expect(afterRestart.haltReason()).toMatch(/unsettled in-flight/i);
    expect(() => afterRestart.assertCanStartRequest()).toThrow(CreditAccountingError);

    // Reloading persisted reported credits against a stricter maxCredits latches halted immediately.
    const spentFile = path.join(dir, 'spent.json');
    const first = new CreditAccountingLedger({ provider: 'qoder-cli', maxCredits: 100, stateFile: spentFile });
    first.markRequestStarted();
    first.recordCallResult({ available: true, source: 'provider', credits: 30 });
    expect(first.isHalted()).toBe(false);
    const stricter = new CreditAccountingLedger({ provider: 'qoder-cli', maxCredits: 25, stateFile: spentFile });
    expect(stricter.isHalted()).toBe(true);
    expect(stricter.hasUnknownCredits()).toBe(false);
    expect(() => stricter.assertCanStartRequest()).toThrow(CreditAccountingError);

    expect(() => new CreditAccountingLedger({ provider: 'qoder-cli', maxCredits: 0 })).toThrow(/Invalid maxCredits/);
  });
});
