/**
 * R1.b review profile configuration (#121): schema validation, explicit
 * provider selection, precedence (flags > env > file > defaults), privacy
 * modes and disclosure, and no silent cloud fallback.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  DEFAULT_REVIEW_BUDGETS,
  DEEP_REVIEW_BUDGETS,
  ReviewConfigFileSchema,
  classifyProviderTransport,
  isReviewModeRequested,
  normalizePrivacyMode,
  readReviewConfigFile,
  resolveReviewConfig,
  resolveReviewPrivacy,
} from '../src/guard/review-config';

function makeRoot(review?: unknown, guard?: unknown): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-review-cfg-'));
  if (review !== undefined) {
    fs.mkdirSync(path.join(root, '.skannr'), { recursive: true });
    fs.writeFileSync(path.join(root, '.skannr', 'review.json'), JSON.stringify(review));
  }
  if (guard !== undefined) {
    fs.mkdirSync(path.join(root, '.skannr'), { recursive: true });
    fs.writeFileSync(path.join(root, '.skannr', 'guard.json'), JSON.stringify(guard));
  }
  return root;
}

describe('review config schema (.skannr/review.json)', () => {
  const dirs: string[] = [];
  const temp = (review?: unknown, guard?: unknown): string => {
    const root = makeRoot(review, guard);
    dirs.push(root);
    return root;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('returns null when the file is absent', () => {
    expect(readReviewConfigFile(temp())).toBeNull();
  });

  it('parses a valid file including schema, version, budgets and exclude', () => {
    const parsed = readReviewConfigFile(temp({
      $schema: 'https://example.invalid/review.schema.json',
      version: 1,
      profile: 'standard',
      privacy: 'offline',
      provider: 'ollama',
      model: 'llama3',
      baseUrl: 'http://localhost:11434',
      budgets: {
        maxInputTokensPerCall: 1000,
        maxTotalInputTokens: 5000,
        maxRequests: 4,
        timeoutSeconds: 30,
        maxParallel: 1,
      },
      exclude: ['generated/**'],
    }));
    expect(parsed).toEqual({
      $schema: 'https://example.invalid/review.schema.json',
      version: 1,
      profile: 'standard',
      privacy: 'offline',
      provider: 'ollama',
      model: 'llama3',
      baseUrl: 'http://localhost:11434',
      budgets: {
        maxInputTokensPerCall: 1000,
        maxTotalInputTokens: 5000,
        maxRequests: 4,
        timeoutMs: 30000,
        maxParallel: 1,
      },
      exclude: ['generated/**'],
    });
  });

  it('accepts an optional non-empty second model and rejects an empty one', () => {
    expect(readReviewConfigFile(temp({ provider: 'ollama', secondModel: 'reviewer-2' }))?.secondModel)
      .toBe('reviewer-2');
    expect(() => readReviewConfigFile(temp({ provider: 'ollama', secondModel: '' })))
      .toThrow(/Invalid review config/);
  });

  it('normalizes the documented local privacy alias to offline', () => {
    const parsed = ReviewConfigFileSchema.parse({ provider: 'ollama', privacy: 'local' });
    expect(parsed.privacy).toBe('offline');
    expect(normalizePrivacyMode('local')).toBe('offline');
    expect(normalizePrivacyMode('OFFLINE')).toBe('offline');
    expect(normalizePrivacyMode('nope')).toBeNull();
  });

  it('accepts documented top-level and budget aliases', () => {
    const parsed = ReviewConfigFileSchema.parse({
      provider: 'ollama',
      privacyMode: 'local',
      totalInputTokens: 2000,
      requests: 3,
      timeoutSecondsTotal: 12,
      parallel: 1,
      budget: { maxTokensPerCall: 1500 },
    });
    expect(parsed).toMatchObject({
      privacy: 'offline',
      budgets: {
        maxInputTokensPerCall: 1500,
        maxTotalInputTokens: 2000,
        maxRequests: 3,
        timeoutMs: 12000,
        maxParallel: 1,
      },
    });
  });

  it('rejects unknown keys, unsupported profiles/providers/privacy and invalid budgets', () => {
    expect(() => readReviewConfigFile(temp({ provider: 'ollama', unknownKey: true })))
      .toThrow(/Unrecognized key/i);
    expect(() => readReviewConfigFile(temp({ provider: 'not-a-provider' })))
      .toThrow(/Invalid review config/);
    expect(() => readReviewConfigFile(temp({ provider: 'ollama', privacy: 'secret-cloud' })))
      .toThrow(/Invalid review config/);
    expect(() => readReviewConfigFile(temp({ provider: 'ollama', profile: 'aggressive' })))
      .toThrow(/Invalid review config/);
    expect(() => readReviewConfigFile(temp({ provider: 'ollama', budgets: { maxRequests: 0 } })))
      .toThrow(/Invalid review config/);
    expect(() => readReviewConfigFile(temp({
      provider: 'ollama',
      budget: { notAThing: 4 },
    }))).toThrow(/Invalid review config/);
    expect(() => readReviewConfigFile(temp({
      provider: 'ollama',
      budgets: { timeoutSeconds: '30' },
    }))).toThrow(/Invalid review config/);
    expect(() => ReviewConfigFileSchema.parse({
      provider: 'ollama',
      timeoutSeconds: '12',
    })).toThrow();
    expect(() => readReviewConfigFile(temp({
      provider: 'ollama',
      budgets: { timeoutSeconds: 0 },
    }))).toThrow(/Invalid review config/);
  });

  it('reports malformed JSON with the file path', () => {
    const root = temp();
    fs.mkdirSync(path.join(root, '.skannr'), { recursive: true });
    fs.writeFileSync(path.join(root, '.skannr', 'review.json'), '{not json');
    expect(() => readReviewConfigFile(root)).toThrow(/failed to parse JSON/);
    expect(() => readReviewConfigFile(root)).toThrow(/review\.json/);
  });
});

describe('isReviewModeRequested', () => {
  it('is opt-in: legacy projects without a review file, flag or env stay legacy', () => {
    const root = makeRoot();
    try {
      expect(isReviewModeRequested(root, {}, {})).toBe(false);
      expect(isReviewModeRequested(root, { exclude: [] }, { SKANNR_REVIEW_PROVIDER: '' })).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('activates for a review config file, new flags, or review env keys', () => {
    const root = makeRoot({ provider: 'ollama' });
    try {
      expect(isReviewModeRequested(root, {}, {})).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
    const empty = makeRoot();
    try {
      expect(isReviewModeRequested(empty, { privacy: 'offline' }, {})).toBe(true);
      expect(isReviewModeRequested(empty, { maxRequests: 2 }, {})).toBe(true);
      expect(isReviewModeRequested(empty, { exclude: ['x'] }, {})).toBe(true);
      expect(isReviewModeRequested(empty, { secondModel: 'reviewer-2' }, {})).toBe(true);
      expect(isReviewModeRequested(empty, {}, { SKANNR_REVIEW_PROVIDER: 'ollama' })).toBe(true);
      expect(isReviewModeRequested(empty, {}, { SKANNR_GUARD_PRIVACY: 'offline' })).toBe(true);
      expect(isReviewModeRequested(empty, {}, { SKANNR_REVIEW_MAX_OUTPUT_TOKENS_PER_CALL: '2048' })).toBe(true);
      expect(isReviewModeRequested(empty, {}, { SKANNR_GUARD_MAX_TOTAL_OUTPUT_TOKENS: '8192' })).toBe(true);
      expect(isReviewModeRequested(empty, { maxOutputTokensPerCall: 2048 }, {})).toBe(true);
      expect(isReviewModeRequested(empty, { maxTotalOutputTokens: 8192 }, {})).toBe(true);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe('resolveReviewConfig precedence and validation', () => {
  const dirs: string[] = [];
  const temp = (review?: unknown, guard?: unknown): string => {
    const root = makeRoot(review, guard);
    dirs.push(root);
    return root;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('applies defaults when only an explicit provider is configured', () => {
    const root = temp({ provider: 'ollama' });
    const cfg = resolveReviewConfig(root, {}, {});
    expect(cfg.profile).toBe('standard');
    expect(cfg.privacy).toBe('standard');
    expect(cfg.provider).toBe('ollama');
    expect(cfg.config.model).toBe('llama3');
    expect(cfg.budgets).toEqual(DEFAULT_REVIEW_BUDGETS);
    expect(cfg.budgets).toMatchObject({
      maxOutputTokensPerCall: 4096,
      maxTotalOutputTokens: 40960,
    });
    expect(cfg.exclude).toEqual([]);
    expect(cfg.transport).toBe('local');
    expect(cfg.remoteSourceTransfer).toBe(false);
    expect(cfg.privacyDisclosure).toMatch(/does not leave this machine/i);
  });

  it('resolves mode-specific adaptive batching defaults with file, env and flag precedence', () => {
    const root = temp({
      provider: 'ollama',
      correctnessMaxUnitsPerBatch: 4,
      correctnessTargetInputTokensPerBatch: 8000,
      correctnessContextTokensPerBatch: 1500,
      correctnessPerBatchTimeoutMs: 15000,
    });
    expect(resolveReviewConfig(temp({ provider: 'ollama' }), {}, {}).correctnessBatching).toEqual({
      maxUnitsPerBatch: 32,
      targetInputTokensPerBatch: 24000,
      contextTokensPerBatch: 2500,
      perBatchTimeoutMs: 60000,
    });
    expect(resolveReviewConfig(temp({ provider: 'ollama' }), {}, {}).deepBatching).toEqual({
      maxUnitsPerBatch: 1000,
      targetInputTokensPerBatch: 24000,
      contextTokensPerBatch: 2500,
      perBatchTimeoutMs: 60000,
    });
    expect(resolveReviewConfig(root, {}, {}).correctnessBatching).toEqual({
      maxUnitsPerBatch: 4,
      targetInputTokensPerBatch: 8000,
      contextTokensPerBatch: 1500,
      perBatchTimeoutMs: 15000,
    });
    expect(resolveReviewConfig(root, {}, {
      SKANNR_REVIEW_CORRECTNESS_MAX_UNITS_PER_BATCH: '3',
      SKANNR_REVIEW_CORRECTNESS_TARGET_INPUT_TOKENS_PER_BATCH: '7000',
      SKANNR_REVIEW_CORRECTNESS_CONTEXT_TOKENS_PER_BATCH: '1200',
      SKANNR_REVIEW_CORRECTNESS_PER_BATCH_TIMEOUT_MS: '9000',
      SKANNR_REVIEW_DEEP_MAX_UNITS_PER_BATCH: '12',
      SKANNR_REVIEW_DEEP_CONTEXT_TOKENS_PER_BATCH: '2000',
    }).correctnessBatching).toEqual({
      maxUnitsPerBatch: 3,
      targetInputTokensPerBatch: 7000,
      contextTokensPerBatch: 1200,
      perBatchTimeoutMs: 9000,
    });
    expect(resolveReviewConfig(root, {}, {
      SKANNR_REVIEW_DEEP_MAX_UNITS_PER_BATCH: '12',
      SKANNR_REVIEW_DEEP_CONTEXT_TOKENS_PER_BATCH: '2000',
    }).deepBatching).toEqual({
      maxUnitsPerBatch: 12,
      targetInputTokensPerBatch: 24000,
      contextTokensPerBatch: 2000,
      perBatchTimeoutMs: 60000,
    });
    expect(resolveReviewConfig(root, {
      correctnessMaxUnitsPerBatch: 2,
      correctnessTargetInputTokensPerBatch: 5000,
      correctnessContextTokensPerBatch: 900,
      correctnessPerBatchTimeoutMs: 4000,
    }, {
      SKANNR_REVIEW_CORRECTNESS_MAX_UNITS_PER_BATCH: '3',
    }).correctnessBatching).toEqual({
      maxUnitsPerBatch: 2,
      targetInputTokensPerBatch: 5000,
      contextTokensPerBatch: 900,
      perBatchTimeoutMs: 4000,
    });
    expect(() => resolveReviewConfig(temp({ provider: 'ollama' }), { correctnessMaxUnitsPerBatch: 0 }, {}))
      .toThrow(/positive integer/);
  });

  it('uses the deep starting budgets for the deep preset while honoring precedence', () => {
    expect(DEEP_REVIEW_BUDGETS).toEqual({
      maxInputTokensPerCall: 24000,
      maxTotalInputTokens: 250000,
      maxOutputTokensPerCall: 4096,
      maxTotalOutputTokens: 98304,
      maxRequests: 24,
      timeoutMs: 300000,
      maxParallel: 2,
    });
    const root = temp({
      provider: 'ollama',
      budgets: { maxRequests: 3 },
      secondModel: 'file-verifier',
    });
    const deep = resolveReviewConfig(root, {}, {}, { preset: 'deep' });
    expect(deep.budgets).toEqual({ ...DEEP_REVIEW_BUDGETS, maxRequests: 3 });
    expect(deep.secondModel).toBe('file-verifier');

    const standard = resolveReviewConfig(root, {}, {});
    expect(standard.budgets).toEqual({ ...DEFAULT_REVIEW_BUDGETS, maxRequests: 3 });
    expect(standard.secondModel).toBe('file-verifier');

    const fromEnv = resolveReviewConfig(root, {}, { SKANNR_REVIEW_SECOND_MODEL: 'env-verifier' }, { preset: 'deep' });
    expect(fromEnv.secondModel).toBe('env-verifier');

    const fromFlags = resolveReviewConfig(
      root,
      { secondModel: 'flag-verifier', maxRequests: 2, maxTotalInputTokens: 12345 },
      { SKANNR_REVIEW_SECOND_MODEL: 'env-verifier' },
      { preset: 'deep' },
    );
    expect(fromFlags.secondModel).toBe('flag-verifier');
    expect(fromFlags.budgets).toEqual({
      ...DEEP_REVIEW_BUDGETS,
      maxRequests: 2,
      maxTotalInputTokens: 12345,
    });

    const noSecond = resolveReviewConfig(temp({ provider: 'ollama' }), {}, {});
    expect(noSecond.secondModel).toBeUndefined();
  });

  it('resolves output token budgets and rejects reversed per-call/total caps', () => {
    const root = temp({
      provider: 'ollama',
      budgets: {
        maxOutputTokensPerCall: 2048,
        maxTotalOutputTokens: 8192,
      },
    });
    const fromFile = resolveReviewConfig(root, {}, {});
    expect(fromFile.budgets).toMatchObject({
      maxOutputTokensPerCall: 2048,
      maxTotalOutputTokens: 8192,
    });

    const fromEnv = resolveReviewConfig(root, {}, {
      SKANNR_REVIEW_MAX_OUTPUT_TOKENS_PER_CALL: '1024',
      SKANNR_GUARD_MAX_TOTAL_OUTPUT_TOKENS: '4096',
    });
    expect(fromEnv.budgets).toMatchObject({
      maxOutputTokensPerCall: 1024,
      maxTotalOutputTokens: 4096,
    });

    const fromFlags = resolveReviewConfig(root, {
      maxOutputTokensPerCall: 512,
      maxTotalOutputTokens: 16384,
    }, {
      SKANNR_REVIEW_MAX_OUTPUT_TOKENS_PER_CALL: '1024',
      SKANNR_REVIEW_MAX_TOTAL_OUTPUT_TOKENS: '4096',
    });
    expect(fromFlags.budgets).toMatchObject({
      maxOutputTokensPerCall: 512,
      maxTotalOutputTokens: 16384,
    });

    const reversed = temp({
      provider: 'ollama',
      budgets: { maxOutputTokensPerCall: 8192, maxTotalOutputTokens: 4096 },
    });
    expect(() => resolveReviewConfig(reversed, {}, {})).toThrow(/maxTotalOutputTokens.*must be >= maxOutputTokensPerCall/);
    expect(() => resolveReviewConfig(temp({ provider: 'ollama' }), {
      maxOutputTokensPerCall: 5000,
      maxTotalOutputTokens: 1000,
    }, {})).toThrow(/maxTotalOutputTokens/);
  });

  it('resolves flags > environment > review file > legacy file > defaults', () => {
    const root = temp(
      { provider: 'gemini', model: 'file-model', budgets: { maxRequests: 7, maxInputTokensPerCall: 4000 } },
      { provider: 'openai', model: 'legacy-model' },
    );
    const env = {
      SKANNR_REVIEW_PROVIDER: 'openai',
      SKANNR_REVIEW_MODEL: 'env-model',
      SKANNR_REVIEW_MAX_REQUESTS: '5',
      SKANNR_REVIEW_MAX_INPUT_TOKENS_PER_CALL: '6000',
      SKANNR_REVIEW_TIMEOUT_SECONDS: '12',
      OPENAI_API_KEY: 'env-openai-key',
    };
    const fromEnv = resolveReviewConfig(root, {}, env);
    expect(fromEnv.provider).toBe('openai');
    expect(fromEnv.config.model).toBe('env-model');
    expect(fromEnv.config.apiKey).toBe('env-openai-key');
    expect(fromEnv.budgets.maxRequests).toBe(5);
    expect(fromEnv.budgets.maxInputTokensPerCall).toBe(6000);
    expect(fromEnv.budgets.timeoutMs).toBe(12000);
    expect(fromEnv.budgets.maxTotalInputTokens).toBe(DEFAULT_REVIEW_BUDGETS.maxTotalInputTokens);

    const fromFlags = resolveReviewConfig(root, {
      provider: 'ollama',
      model: 'flag-model',
      maxRequests: 2,
      maxInputTokensPerCall: 3000,
      timeoutMs: 9000,
      maxParallel: 3,
      exclude: ['flag/**'],
    }, env);
    expect(fromFlags.provider).toBe('ollama');
    expect(fromFlags.config.model).toBe('flag-model');
    expect(fromFlags.budgets).toMatchObject({
      maxRequests: 2,
      maxInputTokensPerCall: 3000,
      maxTotalInputTokens: DEFAULT_REVIEW_BUDGETS.maxTotalInputTokens,
      timeoutMs: 9000,
      maxParallel: 3,
    });
    expect(fromFlags.exclude).toEqual(['flag/**']);
  });

  it('falls back to the legacy guard.json and legacy env provider/model when the review file omits them', () => {
    const root = temp({ model: 'review-model' }, { provider: 'openai', model: 'legacy-model', apiKey: 'legacy-key' });
    const cfg = resolveReviewConfig(root, {}, {});
    expect(cfg.provider).toBe('openai');
    expect(cfg.config.model).toBe('review-model');
    expect(cfg.config.apiKey).toBe('legacy-key');

    const envCfg = resolveReviewConfig(root, {}, {
      SKANNR_GUARD_PROVIDER: 'ollama',
      SKANNR_GUARD_MODEL: 'legacy-env-model',
    });
    expect(envCfg.provider).toBe('ollama');
    expect(envCfg.config.model).toBe('legacy-env-model');
  });

  it('reads exclude and privacy from env and review file with the documented precedence', () => {
    const root = temp({ provider: 'ollama', privacy: 'standard', exclude: ['file/**'] });
    expect(resolveReviewConfig(root, {}, {}).exclude).toEqual(['file/**']);
    expect(resolveReviewConfig(root, {}, { SKANNR_REVIEW_EXCLUDE: 'a/**, b/**' }).exclude).toEqual(['a/**', 'b/**']);
    expect(resolveReviewConfig(root, { exclude: ['flag/**'] }, { SKANNR_REVIEW_EXCLUDE: 'env/**' }).exclude)
      .toEqual(['flag/**']);
    expect(resolveReviewPrivacy(root, {}, { SKANNR_REVIEW_PRIVACY: 'local' })).toBe('offline');
    expect(resolveReviewPrivacy(root, { offline: true }, { SKANNR_REVIEW_PRIVACY: 'standard' })).toBe('offline');
  });

  it('requires an explicit provider and never auto-detects one', () => {
    const root = temp({ profile: 'standard' });
    const err = (() => {
      try {
        resolveReviewConfig(root, {}, { OPENAI_API_KEY: 'sk-test-only-key', GEMINI_API_KEY: 'x' });
        return null;
      } catch (e) {
        return e as Error;
      }
    })();
    expect(err).not.toBeNull();
    expect(err!.message).toMatch(/No review provider configured/);
    expect(err!.message).toMatch(/does not auto-detect/i);
  });

  it('explains unsupported combinations clearly', () => {
    const root = temp({ provider: 'ollama' });
    expect(() => resolveReviewConfig(root, { profile: 'frontier' }, {}))
      .toThrow(/Unsupported review profile "frontier"/);
    expect(() => resolveReviewConfig(root, { provider: 'magic-llm' }, {}))
      .toThrow(/Unsupported review provider "magic-llm"/);
    expect(() => resolveReviewConfig(root, { privacy: 'cloud-only' }, {}))
      .toThrow(/Invalid privacy mode/);
    expect(() => resolveReviewConfig(root, { offline: true, privacy: 'standard' }, {}))
      .toThrow(/Incompatible flags/);
    expect(() => resolveReviewConfig(root, { maxRequests: 0 }, {}))
      .toThrow(/expected a positive integer/);
    expect(() => resolveReviewConfig(root, {}, { SKANNR_REVIEW_MAX_REQUESTS: '-1' }))
      .toThrow(/expected a positive integer/);
  });

  it('classifies transport and discloses remote source transfer', () => {
    expect(classifyProviderTransport('ollama')).toBe('local');
    expect(classifyProviderTransport('ollama', 'http://10.0.0.5:11434')).toBe('byok');
    expect(classifyProviderTransport('openai')).toBe('byok');
    expect(classifyProviderTransport('openai', 'http://127.0.0.1:8000/v1')).toBe('local');
    expect(classifyProviderTransport('gemini')).toBe('byok');
    expect(classifyProviderTransport('claude-cli')).toBe('subscription');
    expect(classifyProviderTransport('codex-cli')).toBe('subscription');
    expect(classifyProviderTransport('qoder-cli')).toBe('subscription');

    const remoteByok = resolveReviewConfig(temp({ provider: 'openai' }), {}, {});
    expect(remoteByok.transport).toBe('byok');
    expect(remoteByok.remoteSourceTransfer).toBe(true);
    expect(remoteByok.privacyDisclosure).toContain('Remote source transfer');
    expect(remoteByok.privacyDisclosure).toContain('BYOK');

    const remoteSub = resolveReviewConfig(temp({ provider: 'codex-cli' }), {}, {});
    expect(remoteSub.transport).toBe('subscription');
    expect(remoteSub.privacyDisclosure).toContain('Remote source transfer');
    expect(remoteSub.privacyDisclosure).toContain('subscription CLI');

    const local = resolveReviewConfig(temp({ provider: 'ollama', privacy: 'offline' }), {}, {});
    expect(local.remoteSourceTransfer).toBe(false);
    expect(local.privacyDisclosure).toMatch(/no remote calls or telemetry/i);
  });

  it('offline mode rejects remote providers/endpoints with an actionable error', () => {
    const remoteCases: Array<{ review: unknown; env?: NodeJS.ProcessEnv }> = [
      { review: { provider: 'gemini', privacy: 'offline' } },
      { review: { provider: 'claude-cli', privacy: 'offline' } },
      { review: { provider: 'codex-cli', privacy: 'offline' } },
      { review: { provider: 'qoder-cli', privacy: 'offline' } },
      { review: { provider: 'openai', privacy: 'offline' } },
      { review: { provider: 'ollama', privacy: 'offline' }, env: { OLLAMA_BASE_URL: 'https://remote.example/v1' } },
    ];
    for (const c of remoteCases) {
      const root = temp(c.review);
      let err: Error | null = null;
      try {
        resolveReviewConfig(root, {}, c.env ?? {});
      } catch (e) {
        err = e as Error;
      }
      expect(err).not.toBeNull();
      expect(err!.message).toMatch(/Offline privacy mode cannot use provider/);
      expect(err!.message).toMatch(/local model\/provider|privacy mode "standard"/);
    }

    const loopback = resolveReviewConfig(
      temp({ provider: 'openai', privacy: 'offline', baseUrl: 'http://localhost:8000/v1' }),
      {},
      {},
    );
    expect(loopback.transport).toBe('local');
    expect(loopback.remoteSourceTransfer).toBe(false);
    expect(loopback.privacy).toBe('offline');
  });

  it('resolves provider-aware verification time reserves and enforces override precedence', () => {
    const qoderCorrectness = resolveReviewConfig(temp({ provider: 'qoder-cli', model: 'Sonus' }), {}, {});
    expect(qoderCorrectness.verificationTimeReserveMs).toBe(63000);
    expect(qoderCorrectness.minVerificationTimeMs).toBe(20000);

    const qoderDeep = resolveReviewConfig(temp({ provider: 'qoder-cli', model: 'Sonus' }), {}, {}, { preset: 'deep' });
    expect(qoderDeep.verificationTimeReserveMs).toBe(75000);
    expect(qoderDeep.minVerificationTimeMs).toBe(20000);

    const localStandard = resolveReviewConfig(temp({ provider: 'ollama', model: 'llama3' }), {}, {});
    expect(localStandard.verificationTimeReserveMs).toBe(30000);
    expect(localStandard.minVerificationTimeMs).toBe(1000);

    const fromFile = resolveReviewConfig(
      temp({ provider: 'qoder-cli', model: 'Sonus', verificationTimeReserveMs: 45000 }),
      {},
      {},
    );
    expect(fromFile.verificationTimeReserveMs).toBe(45000);

    const fromEnv = resolveReviewConfig(
      temp({ provider: 'qoder-cli', model: 'Sonus', verificationTimeReserveMs: 45000 }),
      {},
      { SKANNR_REVIEW_VERIFICATION_TIME_RESERVE_MS: '50000' },
    );
    expect(fromEnv.verificationTimeReserveMs).toBe(50000);

    const fromFlag = resolveReviewConfig(
      temp({ provider: 'qoder-cli', model: 'Sonus', verificationTimeReserveMs: 45000 }),
      { verificationTimeReserveMs: 55000 },
      { SKANNR_REVIEW_VERIFICATION_TIME_RESERVE_MS: '50000' },
    );
    expect(fromFlag.verificationTimeReserveMs).toBe(55000);

    expect(() => resolveReviewConfig(
      temp({ provider: 'qoder-cli', model: 'Sonus', budgets: { timeoutMs: 30000 } }),
      { verificationTimeReserveMs: 30000 },
      {},
    )).toThrow(/verificationTimeReserveMs.*must be < timeoutMs/);
  });

  it('sizes per-batch timeouts per provider transport while honoring explicit overrides', () => {
    const qoderCorrectness = resolveReviewConfig(temp({ provider: 'qoder-cli', model: 'Sonus' }), {}, {});
    expect(qoderCorrectness.correctnessBatching.perBatchTimeoutMs).toBe(117000);
    expect(qoderCorrectness.deepBatching.perBatchTimeoutMs).toBe(117000);

    const qoderDeep = resolveReviewConfig(temp({ provider: 'qoder-cli', model: 'Sonus' }), {}, {}, { preset: 'deep' });
    expect(qoderDeep.deepBatching.perBatchTimeoutMs).toBe(120000);

    const localStandard = resolveReviewConfig(temp({ provider: 'ollama', model: 'llama3' }), {}, {});
    expect(localStandard.correctnessBatching.perBatchTimeoutMs).toBe(60000);
    expect(localStandard.deepBatching.perBatchTimeoutMs).toBe(60000);

    const overridden = resolveReviewConfig(
      temp({ provider: 'qoder-cli', model: 'Sonus', correctnessPerBatchTimeoutMs: 85000, deepPerBatchTimeoutMs: 95000 }),
      { correctnessPerBatchTimeoutMs: 90000 },
      { SKANNR_REVIEW_DEEP_PER_BATCH_TIMEOUT_MS: '105000' },
      { preset: 'deep' },
    );
    expect(overridden.correctnessBatching.perBatchTimeoutMs).toBe(90000);
    expect(overridden.deepBatching.perBatchTimeoutMs).toBe(105000);
  });
});
