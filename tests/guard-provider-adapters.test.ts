/**
 * R1.a provider adapter tests: typed capability checks, portable argv/stdin
 * invocation (no shell/cat/command substitution), Codex JSON output, timeouts,
 * cancellation, authentication errors, redacted diagnostics, paths with spaces
 * and Unicode, and deterministic fake adapters. No live provider is called.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  createCliAdapter,
  discoverProvider,
  getProviderAdapter,
  parseQoderCliOutput,
  ProviderError,
  runProcess,
  verifyProviderCapability,
} from '../src/guard/providers';
import type {
  ProcessRunOptions,
  ProcessRunResult,
  ProcessRunner,
  ProviderAdapter,
  ProviderCallRequest,
  ProviderCallResult,
} from '../src/guard/providers';
import { runLlmReview, runLlmReviewWithDetails } from '../src/guard/provider';
import type { GuardConfig, GuardRule, SymbolDiffUnit } from '../src/guard/types';

const rules: GuardRule[] = [
  { id: 'no-any-type', description: 'no any', severity: 'high', fixable: true, category: 'type-safety' },
];
const units: SymbolDiffUnit[] = [
  {
    file: 'src/a.ts',
    symbol: 'parse',
    changeType: 'added',
    callers: [],
    callees: [],
    diffText: '@@ -0,0 +1,1 @@\n+export function parse(x: any) {}',
  },
];
const GOOD = JSON.stringify({ violations: [], status: 'pass', summary: 'All 1 symbol(s) pass review.' });

function ok(stdout: string): { status: number; stdout: string; stderr: string } {
  return { status: 0, stdout, stderr: '' };
}

describe('portable process runner', () => {
  it('passes paths with spaces and Unicode via argv, with stdin, without a shell', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr adapter space 🚀 '));
    const weirdArg = path.join(dir, 'file with space проба.ts');
    fs.writeFileSync(weirdArg, '// helper\n');
    try {
      const code =
        "let d='';process.stdin.setEncoding('utf8');" +
        "process.stdin.on('data',c=>d+=c);" +
        "process.stdin.on('end',()=>console.log(JSON.stringify({cwd:process.cwd(),arg:process.argv[1],stdin:d})));";
      const r = await runProcess(process.execPath, ['-e', code, weirdArg], {
        cwd: dir,
        input: 'héllo 🚀 "quoted" $(not-a-shell)',
        timeoutMs: 10_000,
      });
      expect(r.error).toBeUndefined();
      expect(r.status).toBe(0);
      const parsed = JSON.parse(r.stdout);
      expect(fs.realpathSync(parsed.cwd)).toBe(fs.realpathSync(dir));
      expect(fs.realpathSync(parsed.arg)).toBe(fs.realpathSync(weirdArg));
      expect(parsed.stdin).toBe('héllo 🚀 "quoted" $(not-a-shell)');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('kills a process on timeout and on AbortSignal cancellation', async () => {
    const timed = await runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
      timeoutMs: 50,
    });
    expect(timed.timedOut).toBe(true);
    expect(timed.status).toBeNull();

    const ac = new AbortController();
    const pending = runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
      signal: ac.signal,
      timeoutMs: 5000,
    });
    setTimeout(() => ac.abort(), 50);
    const cancelled = await pending;
    expect(cancelled.aborted).toBe(true);
    expect(cancelled.status).toBeNull();
  });

  it('reports ENOENT without throwing when the executable is missing', async () => {
    const r = await runProcess('skannr-provider-that-does-not-exist-xyz', ['--version']);
    expect(r.error?.code).toBe('ENOENT');
    expect(r.status).toBeNull();
  });
});

describe('typed CLI provider adapters (#47)', () => {
  const versionOutputs: Record<string, string> = {
    'claude-cli': '2.0.1 (Claude Code)',
    'gemini-cli': '0.1.0',
    'kiro-cli': 'kiro-cli 3.9.0',
    'codex-cli': 'codex-cli 0.50.0',
    'qoder-cli': '1.2.8',
  };

  type MockRunner = jest.Mock<Promise<ProcessRunResult>, [string, string[], ProcessRunOptions?]>;

  function makeRunner(stdout: string): MockRunner {
    return jest.fn(async (command: string, args: string[]) => {
      if (args.length === 1 && args[0] === '--version') {
        const name = command === 'kiro-cli' ? 'kiro-cli'
          : command === 'claude' ? 'claude-cli'
            : command === 'gemini' ? 'gemini-cli'
              : command === 'qodercli' ? 'qoder-cli'
                : 'codex-cli';
        return ok(versionOutputs[name]);
      }
      return ok(stdout);
    }) as unknown as MockRunner;
  }

  function request(overrides: Partial<ProviderCallRequest> = {}): ProviderCallRequest {
    return {
      purpose: 'review',
      systemPrompt: 'SYSTEM RULES',
      userPrompt: 'USER DIFF',
      model: '',
      root: '/tmp/a project/with spaces/проект',
      restricted: false,
      ...overrides,
    };
  }

  const expected = [
    { name: 'claude-cli' as const, command: 'claude', base: ['--print'], stdin: 'SYSTEM RULES\n\nUSER DIFF', argPrompt: false },
    { name: 'gemini-cli' as const, command: 'gemini', base: ['-p'], stdin: undefined, argPrompt: true },
    { name: 'kiro-cli' as const, command: 'kiro-cli', base: ['chat', '--no-interactive', '--trust-tools='], stdin: 'SYSTEM RULES\n\nUSER DIFF', argPrompt: false },
    { name: 'codex-cli' as const, command: 'codex', base: ['exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '-'], stdin: 'SYSTEM RULES\n\nUSER DIFF', argPrompt: false },
    {
      name: 'qoder-cli' as const,
      command: 'qodercli',
      base: [
        '--tools', '', '--print', '--output-format', 'json', '--no-session-persistence',
        '--permission-mode', 'default', '--strict-mcp-config', '--setting-sources', 'user',
      ],
      stdin: 'SYSTEM RULES\n\nUSER DIFF',
      argPrompt: false,
    },
  ];

  it.each(expected)('$name uses argv/stdin with no cat or $(...), and keeps legacy flags', async (spec) => {
    const runner = makeRunner(GOOD);
    const adapter = getProviderAdapter(spec.name, { runner });
    const result = await adapter.call(request());
    expect(result.text).toContain('"status":"pass"');

    const [command, args, opts] = runner.mock.calls[0];
    expect(command).toBe(spec.command);
    expect(args).toEqual(expect.arrayContaining(spec.base));
    expect(args.every((a) => typeof a === 'string')).toBe(true);
    const serialized = JSON.stringify(args);
    expect(serialized).not.toContain('cat ');
    expect(serialized).not.toContain('$(');
    if (spec.argPrompt) {
      expect(args).toContain('SYSTEM RULES\n\nUSER DIFF');
      expect(opts!.input).toBeUndefined();
    } else {
      expect(opts!.input).toBe('SYSTEM RULES\n\nUSER DIFF');
      expect(serialized).not.toContain('SYSTEM RULES');
    }
    expect(opts!.cwd).toBe('/tmp/a project/with spaces/проект');
  });

  it('applies fresh restricted read-only flags for new profiles', async () => {
    const runner = makeRunner(GOOD);
    const calls = await Promise.all(
      expected.map((spec) =>
        getProviderAdapter(spec.name, { runner }).call(request({
          restricted: true,
          model: 'a-model',
          maxOutputTokens: 99,
        })),
      ),
    );
    expect(calls).toHaveLength(5);

    const argsFor = (command: string): string[] =>
      runner.mock.calls.find(([c]) => c === command)![1];

    expect(argsFor('claude')).toEqual(['--print', '--permission-mode', 'plan', '--model', 'a-model']);
    expect(argsFor('gemini')).toEqual(['-m', 'a-model', '--approval-mode', 'plan', '-p', 'SYSTEM RULES\n\nUSER DIFF']);
    expect(argsFor('kiro-cli')).toEqual([
      'chat', '--no-interactive', '--trust-tools=', '--model', 'a-model',
    ]);
    expect(argsFor('codex')).toEqual([
      'exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '-m', 'a-model', '-',
    ]);
    expect(argsFor('qodercli')).toEqual([
      '--tools', '', '--print', '--output-format', 'json', '--no-session-persistence',
      '--permission-mode', 'default', '--strict-mcp-config', '--setting-sources', 'user',
      '--model', 'a-model', '--max-output-tokens', '99',
    ]);
    for (const [command, args] of runner.mock.calls) {
      const all = [command, ...args].join(' ');
      expect(all).not.toMatch(/\b(cat|continue|resume)\b/);
      if (command === 'qodercli') {
        expect(args).toEqual(expect.arrayContaining(['--max-output-tokens', '99']));
      } else {
        // Other CLI adapters do not expose a provider-side max output token flag.
        expect(args).not.toContain('99');
      }
    }
  });

  it('trims model ids and omits blank model pins for every CLI', async () => {
    const runner = makeRunner(GOOD);
    await createCliAdapter('kiro-cli', {}, runner).call(request({ model: '   ', restricted: true }));
    await createCliAdapter('codex-cli', {}, runner).call(request({ model: '  gpt-5-codex  ', restricted: true }));
    await createCliAdapter('claude-cli', {}, runner).call(request({ model: '  claude-x  ', restricted: true }));
    await createCliAdapter('gemini-cli', {}, runner).call(request({ model: '  gemini-x  ', restricted: true }));
    await createCliAdapter('qoder-cli', {}, runner).call(request({ model: '  Qwen4-Max  ', restricted: true }));

    const argsFor = (command: string): string[] =>
      runner.mock.calls.find(([c]) => c === command)![1];
    expect(argsFor('kiro-cli')).toEqual(['chat', '--no-interactive', '--trust-tools=']);
    expect(argsFor('codex')).toEqual([
      'exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '-m', 'gpt-5-codex', '-',
    ]);
    expect(argsFor('claude')).toEqual(['--print', '--permission-mode', 'plan', '--model', 'claude-x']);
    expect(argsFor('gemini')).toEqual(['-m', 'gemini-x', '--approval-mode', 'plan', '-p', 'SYSTEM RULES\n\nUSER DIFF']);
    expect(argsFor('qodercli')).toEqual([
      '--tools', '', '--print', '--output-format', 'json', '--no-session-persistence',
      '--permission-mode', 'default', '--strict-mcp-config', '--setting-sources', 'user',
      '--model', 'Qwen4-Max',
    ]);
  });

  it('fails a Kiro call whose successful exit warns that the requested model was not honored', async () => {
    const runner: ProcessRunner = async () => ({
      status: 0,
      stdout: GOOD,
      stderr: 'warning: could not set model "kiro-missing"; continuing with default model',
    });
    const adapter = createCliAdapter('kiro-cli', {}, runner);
    const err = await adapter.call(request({ model: 'kiro-missing', restricted: true }))
      .then(() => null, (e: ProviderError) => e);
    expect(err?.code).toBe('configuration');
    expect(err?.message).toMatch(/could not honor requested model "kiro-missing"/);
    expect(err?.message).toContain('could not set model');

    // No model pin was requested, so the same warning cannot label a model run.
    const unpinned = await adapter.call(request({ model: '   ', restricted: true }));
    expect(unpinned.text).toContain('"status":"pass"');
  });

  it('accepts Kiro stderr progress lines when the model pin is honored', async () => {
    const runner: ProcessRunner = async () => ({
      status: 0,
      stdout: GOOD,
      stderr: ' ▸ Credits: 0.42 • Time: 12s',
    });
    const result = await createCliAdapter('kiro-cli', {}, runner).call(
      request({ model: 'kiro-model-x', restricted: true }),
    );
    expect(result.text).toContain('"status":"pass"');
  });

  it('recognizes Kiro-style authentication failures without leaking credentials', async () => {
    const messages = [
      'Not authenticated. Please run "kiro-cli login" to sign in.',
      'Failed to get auth token. Authorization: Bearer sk-super-secret-value-123456',
    ];
    for (const stderr of messages) {
      const runner: ProcessRunner = async () => ({ status: 1, stdout: '', stderr });
      const adapter = createCliAdapter('kiro-cli', {}, runner);
      const auth = await adapter.call(request({
        model: 'kiro-model-x',
        apiKey: 'sk-super-secret-value-123456',
        restricted: true,
      })).then(() => null, (e: ProviderError) => e);
      expect(auth?.code).toBe('authentication');
      expect(auth?.message).toMatch(/authentication failed/i);
      expect(auth?.message).toContain('kiro-cli login');
      expect(auth?.message).not.toContain('sk-super-secret-value-123456');
    }
  });

  it('discovers and validates installed CLI versions before use', async () => {
    const runner = makeRunner(GOOD);
    const found = await discoverProvider('codex-cli', { runner });
    expect(found).toMatchObject({ provider: 'codex-cli', available: true, version: '0.50.0', transport: 'subscription' });
    expect(found.capabilities).toMatchObject({ review: true, verification: true, freshSession: true, readOnly: true });

    const oldRunner: ProcessRunner = async () => ok('codex-cli 0.0.1');
    const old = await discoverProvider('codex-cli', { runner: oldRunner });
    expect(old.available).toBe(false);
    expect(old.reason).toMatch(/older than the supported minimum/);

    const missingRunner: ProcessRunner = async () => ({
      status: null,
      stdout: '',
      stderr: '',
      error: Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }),
    });
    const missing = await discoverProvider('codex-cli', { runner: missingRunner });
    expect(missing.available).toBe(false);
    expect(missing.reason).toMatch(/not installed/);

    await expect(
      verifyProviderCapability('codex-cli', 'review', { runner: missingRunner }),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('runs a capability validation before a new review call and does not fall back', async () => {
    const runner = jest.fn(async () => ok('codex-cli 0.0.1'));
    await expect(
      runLlmReview({ provider: 'codex-cli', model: '' }, rules, units, {
        runner,
        validateCapability: true,
      }),
    ).rejects.toThrow(/Provider codex-cli is unavailable:.*older than the supported minimum/);
    // Only the discovery call ran; no hidden provider substitution happened.
    expect(runner).toHaveBeenCalledTimes(1);
  });
});

describe('Codex structured output and malformed replies', () => {
  it('extracts the final agent message and token usage from codex exec --json', async () => {
    const jsonl = [
      JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'item_1', type: 'agent_message', text: GOOD },
      }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 123, output_tokens: 45 } }),
    ].join('\n');
    const runner: ProcessRunner = async (_command, args) => {
      if (args[0] === '--version') return ok('codex-cli 0.50.0');
      return ok(jsonl);
    };
    const config: GuardConfig = { provider: 'codex-cli', model: '' };
    const details = await runLlmReviewWithDetails(config, rules, units, { runner });
    expect(details.response.status).toBe('pass');
    expect(details.calls).toHaveLength(1);
    expect(details.calls[0].usage).toEqual({
      inputTokens: 123,
      outputTokens: 45,
      available: true,
      source: 'provider',
    });
  });

  it('rejects invalid JSON from a CLI and retries once with a clear schema error', async () => {
    const runner = jest.fn(async () => ok('this is not JSON'));
    const config: GuardConfig = { provider: 'kiro-cli', model: '' };
    await expect(runLlmReview(config, rules, units, { runner })).rejects.toThrow(
      /LLM response failed schema validation after 2 attempts \(provider kiro-cli\)/,
    );
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it('maps non-zero exits and authentication failures to actionable errors without leaking keys', async () => {
    const failRunner: ProcessRunner = async () => ({
      status: 7,
      stdout: '',
      stderr: 'fatal: model request crashed',
    });
    const adapter = createCliAdapter('codex-cli', {}, failRunner);
    const crash = await adapter.call({
      purpose: 'review',
      systemPrompt: 's',
      userPrompt: 'u',
      model: '',
      apiKey: 'sk-super-secret-value-123456',
      restricted: true,
    }).then(() => null, (e: ProviderError) => e);
    expect(crash?.code).toBe('nonzero-exit');
    expect(crash?.message).toContain('exited with status 7');
    expect(crash?.message).toContain('fatal: model request crashed');
    expect(crash?.message).not.toContain('sk-super-secret-value-123456');

    const authRunner: ProcessRunner = async () => ({
      status: 1,
      stdout: '',
      stderr: 'Not logged in. Authorization: Bearer sk-super-secret-value-123456',
    });
    const authAdapter = createCliAdapter('codex-cli', {}, authRunner);
    const auth = await authAdapter.call({
      purpose: 'review',
      systemPrompt: 's',
      userPrompt: 'u',
      model: '',
      apiKey: 'sk-super-secret-value-123456',
      restricted: true,
    }).then(() => null, (e: ProviderError) => e);
    expect(auth?.code).toBe('authentication');
    expect(auth?.message).toMatch(/authentication failed/i);
    expect(auth?.message).toContain('codex login');
    expect(auth?.message).not.toContain('sk-super-secret-value-123456');
  });

  it('maps process timeout and cancellation to distinct provider errors', async () => {
    const adapter = createCliAdapter('codex-cli', {}, async () => ({
      status: null,
      stdout: '',
      stderr: '',
      timedOut: true,
    }));
    const req: ProviderCallRequest = {
      purpose: 'review',
      systemPrompt: 's',
      userPrompt: 'u',
      model: '',
      timeoutMs: 25,
      restricted: true,
    };
    const timed = await adapter.call(req).then(() => null, (e: ProviderError) => e);
    expect(timed?.code).toBe('timeout');
    expect(timed?.message).toMatch(/timed out after 25ms/);

    const abortAdapter = createCliAdapter('codex-cli', {}, async () => ({
      status: null,
      stdout: '',
      stderr: '',
      aborted: true,
    }));
    const cancelled = await abortAdapter.call(req).then(() => null, (e: ProviderError) => e);
    expect(cancelled?.code).toBe('cancelled');
    expect(cancelled?.message).toMatch(/cancelled/i);
  });

  it('redacts prompt arguments and configured keys in diagnostics', async () => {
    const runner: ProcessRunner = async (_command, args) => {
      if (args[0] === '--version') return ok('gemini 0.1.0');
      return ok(GOOD);
    };
    const adapter = getProviderAdapter('gemini-cli', { runner });
    const result = await adapter.call({
      purpose: 'review',
      systemPrompt: 'TOPSECRET SYSTEM',
      userPrompt: 'TOPSECRET USER',
      model: '',
      restricted: true,
    });
    expect(result.diagnostics?.args).toEqual(expect.arrayContaining([expect.stringMatching(/^<prompt:\d+ chars>$/)]));
    expect(JSON.stringify(result.diagnostics)).not.toContain('TOPSECRET');
  });
});

describe('Qoder CLI structured output, credits, errors and model pinning', () => {
  it('parses single -o json SDKResultMessage with cached input tokens, total_credits and reportedModels', async () => {
    const payload = JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: GOOD,
      usage: {
        input_tokens: 120,
        cache_read_input_tokens: 150,
        cache_creation_input_tokens: 50,
        output_tokens: 64,
      },
      total_credits: 1.25,
      modelUsage: {
        smodel: { inputTokens: 120, cacheReadInputTokens: 150, cacheCreationInputTokens: 50, outputTokens: 64, credits: 1.25 },
      },
    });
    const runner: ProcessRunner = async (_command, args) => {
      if (args[0] === '--version') return ok('1.2.8');
      return ok(payload);
    };
    const details = await runLlmReviewWithDetails(
      { provider: 'qoder-cli', model: 'Sonus' },
      rules,
      units,
      { runner, restricted: true, validateCapability: true },
    );
    expect(details.response.status).toBe('pass');
    expect(details.calls).toHaveLength(1);
    expect(details.calls[0].usage).toEqual({
      inputTokens: 320,
      outputTokens: 64,
      credits: 1.25,
      available: true,
      source: 'provider',
    });
    expect(details.calls[0].diagnostics?.reportedModels).toEqual(['smodel']);
  });

  it('omits --max-output-tokens for sub-1 fractional values and falls back to assistant text when result is empty', async () => {
    const runner = jest.fn(async () => ok(GOOD)) as unknown as ProcessRunner;
    await createCliAdapter('qoder-cli', {}, runner).call({
      purpose: 'review',
      systemPrompt: 's',
      userPrompt: 'u',
      model: 'Sonus',
      maxOutputTokens: 0.5,
      restricted: true,
    });
    const [, args] = (runner as unknown as jest.Mock).mock.calls[0];
    expect(args).not.toContain('--max-output-tokens');

    const streamWithEmptyResult = [
      JSON.stringify({ type: 'system', subtype: 'init', model: 'Sonus' }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: GOOD }],
          usage: { input_tokens: 50, output_tokens: 10, credits: 0 },
        },
      }),
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: '',
        total_credits: 0,
      }),
    ].join('\n');
    const parsed = parseQoderCliOutput(streamWithEmptyResult);
    expect(parsed.text).toBe(GOOD);
    expect(parsed.usage).toEqual({
      inputTokens: 50,
      outputTokens: 10,
      credits: 0,
      available: true,
      source: 'provider',
    });
    expect(parsed.reportedModels).toEqual(['Sonus']);
  });

  it('falls back to modelUsage when result.usage reports placeholder zeros, and to unavailable when all token counts are zero while preserving credits', () => {
    const withModelFallback = parseQoderCliOutput(JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: GOOD,
      usage: { input_tokens: 0, output_tokens: 0 },
      total_credits: 9.2,
      modelUsage: {
        smodel: { inputTokens: 1200, outputTokens: 250, credits: 9.2 },
      },
    }));
    expect(withModelFallback.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 250,
      credits: 9.2,
      available: true,
      source: 'provider',
    });

    const allZeroTokens = parseQoderCliOutput(JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: GOOD,
      usage: { input_tokens: 0, output_tokens: 0 },
      total_credits: 41.585216,
      modelUsage: {
        smodel: { inputTokens: 0, outputTokens: 0, credits: 41.585216 },
      },
    }));
    expect(allZeroTokens.usage).toEqual({
      credits: 41.585216,
      available: false,
      source: 'unavailable',
    });

    const cachedOnlyInput = parseQoderCliOutput(JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: GOOD,
      usage: { input_tokens: 0, cache_read_input_tokens: 1500, output_tokens: 64 },
      total_credits: 1.5,
    }));
    expect(cachedOnlyInput.usage).toEqual({
      inputTokens: 1500,
      outputTokens: 64,
      credits: 1.5,
      available: true,
      source: 'provider',
    });
  });

  it('does not double-count assistant request credits when result.total_credits is present', () => {
    const stream = [
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: GOOD }],
          usage: { input_tokens: 100, output_tokens: 20, credits: 0.4, billable: true },
        },
      }),
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: GOOD,
        total_credits: 0.4,
        modelUsage: {
          sonus: { inputTokens: 100, outputTokens: 20, credits: 0.4 },
        },
      }),
    ].join('\n');
    const parsed = parseQoderCliOutput(stream);
    expect(parsed.text).toBe(GOOD);
    expect(parsed.usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      credits: 0.4,
      available: true,
      source: 'provider',
    });
  });

  it('maps Qoder CLI exit codes (41, 42, 52, 130) and JSON result error codes cleanly', async () => {
    const callWith = (res: ProcessRunResult, model = 'Qwen4-Max') =>
      createCliAdapter('qoder-cli', {}, async () => res).call({
        purpose: 'review',
        systemPrompt: 's',
        userPrompt: 'u',
        model,
        apiKey: 'sk-super-secret-value-123456',
        restricted: true,
      }).then(() => null, (e: ProviderError) => e);

    const exit41 = await callWith({ status: 41, stdout: '', stderr: 'token expired Bearer sk-super-secret-value-123456' });
    expect(exit41?.code).toBe('authentication');
    expect(exit41?.message).toContain('qodercli login');
    expect(exit41?.message).not.toContain('sk-super-secret-value-123456');

    const exit42 = await callWith({ status: 42, stdout: '', stderr: 'unknown model "BadModel"' });
    expect(exit42?.code).toBe('configuration');

    const exit130 = await callWith({ status: 130, stdout: '', stderr: 'interrupted' });
    expect(exit130?.code).toBe('cancelled');

    const authResult = await callWith(ok(JSON.stringify({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      error_code: 105,
      errors: ['Access token expired'],
    })));
    expect(authResult?.code).toBe('authentication');

    const quotaResult = await callWith(ok(JSON.stringify({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      error_code: 118,
      errors: ['Personal Credits exhausted'],
    })));
    expect(quotaResult?.code).toBe('configuration');
    expect(quotaResult?.message).toMatch(/quota or credits exhausted.*118/i);

    const pinWarn = await callWith({
      status: 0,
      stdout: ok(GOOD).stdout,
      stderr: 'warning: could not set model "Qwen4-Max"; falling back to default model',
    });
    expect(pinWarn?.code).toBe('configuration');
    expect(pinWarn?.message).toMatch(/could not honor requested model "Qwen4-Max"/);

    const notFoundWarn = await callWith({
      status: 0,
      stdout: ok(GOOD).stdout,
      stderr: 'warning: model "Sonus" not found',
    }, 'Sonus');
    expect(notFoundWarn?.code).toBe('configuration');
    expect(notFoundWarn?.message).toMatch(/could not honor requested model "Sonus"/);

    const timedOut = await callWith({ status: null, stdout: '', stderr: '', timedOut: true });
    expect(timedOut?.code).toBe('timeout');
    expect(timedOut?.diagnostics).toMatchObject({ timedOut: true, exitCode: null, creditStatus: 'unknown' });

    const aborted = await callWith({ status: null, stdout: '', stderr: '', aborted: true });
    expect(aborted?.code).toBe('cancelled');
    expect(aborted?.diagnostics).toMatchObject({ aborted: true, exitCode: null, creditStatus: 'unknown' });

    const jsonErrWithZeroCredits = await callWith(ok(JSON.stringify({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      error_code: 118,
      total_credits: 0,
      errors: ['Personal Credits exhausted'],
    })));
    expect(jsonErrWithZeroCredits?.code).toBe('configuration');
    expect(jsonErrWithZeroCredits?.diagnostics).toMatchObject({ providerCredits: 0, creditStatus: 'reported' });

    const missingCredits = parseQoderCliOutput(JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: GOOD,
      usage: { input_tokens: 100, output_tokens: 20 },
    }));
    expect(missingCredits.usage.credits).toBeUndefined();
    expect(missingCredits.usage.creditStatus).toBe('unknown');
    expect(missingCredits.usage.creditUnknownReason).toMatch(/numeric credits/i);
  });

  it('validates Qoder CLI minimum version 1.2.0 during discovery', async () => {
    const okRes = await discoverProvider('qoder-cli', { runner: async () => ok('1.2.8') });
    expect(okRes).toMatchObject({
      provider: 'qoder-cli',
      available: true,
      version: '1.2.8',
      transport: 'subscription',
      capabilities: { review: true, verification: true, freshSession: true, readOnly: true, reportsUsage: true },
    });

    const oldRes = await discoverProvider('qoder-cli', { runner: async () => ok('1.1.9') });
    expect(oldRes.available).toBe(false);
    expect(oldRes.reason).toMatch(/older than the supported minimum 1\.2\.0/);
  });
});

describe('fake adapter contract', () => {
  function fakeAdapter(overrides: Partial<ProviderAdapter> = {}): ProviderAdapter {
    return {
      name: 'codex-cli',
      transport: 'subscription',
      capabilities: {
        review: true,
        verification: true,
        structuredJson: true,
        freshSession: true,
        readOnly: true,
        reportsUsage: true,
      },
      authHint: 'fake login',
      async discover() {
        return {
          provider: 'codex-cli',
          available: true,
          version: '1.2.3',
          capabilities: {
            review: true,
            verification: true,
            structuredJson: true,
            freshSession: true,
            readOnly: true,
            reportsUsage: true,
          },
          transport: 'subscription',
        };
      },
      checkCapability(purpose) {
        if (purpose === 'review' && !this.capabilities.review) {
          throw new ProviderError('missing-capability', this.name, 'missing review capability');
        }
      },
      async call(req): Promise<ProviderCallResult> {
        expect(req.root).toBe('/tmp/path with space');
        expect(req.restricted).toBe(true);
        return {
          text: GOOD,
          usage: { inputTokens: 10, outputTokens: 5, available: true, source: 'provider' },
        };
      },
      ...overrides,
    };
  }

  it('accepts an injected adapter and reports its capability failure', async () => {
    const fake = fakeAdapter();
    const details = await runLlmReviewWithDetails(
      { provider: 'codex-cli', model: 'm' },
      rules,
      units,
      { adapter: fake, root: '/tmp/path with space', restricted: true, validateCapability: true },
    );
    expect(details.response.status).toBe('pass');
    expect(details.calls[0].usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      available: true,
      source: 'provider',
    });

    const broken = fakeAdapter({
      capabilities: {
        review: false,
        verification: true,
        structuredJson: true,
        freshSession: true,
        readOnly: true,
        reportsUsage: false,
      },
    });
    await expect(
      runLlmReview({ provider: 'codex-cli', model: 'm' }, rules, units, { adapter: broken }),
    ).rejects.toThrow(/missing review capability|does not support the review purpose/i);
  });

  it('honors an already-aborted signal before invoking any adapter', async () => {
    const ac = new AbortController();
    ac.abort();
    const call = jest.fn();
    const fake = fakeAdapter({ call });
    await expect(
      runLlmReview({ provider: 'codex-cli', model: 'm' }, rules, units, {
        adapter: fake,
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ code: 'cancelled' });
    expect(call).not.toHaveBeenCalled();
  });
});
