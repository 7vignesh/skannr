/**
 * Validated, opt-in review profile configuration (#121).
 *
 * Precedence in the new profile: explicit flags > environment > review file >
 * defaults. Legacy Guard keeps its existing `.skannr/guard.json` precedence
 * when no review profile is requested. Remote providers are never substituted
 * silently and offline mode rejects any provider that would send source off
 * the machine.
 */

import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { PROVIDER_NAMES, isLoopbackUrl } from './providers';
import type { ProviderName, ProviderTransport } from './providers';
import { getDefaultModel } from './rules-loader';
import type { GuardConfig, ReviewBudgets } from './types';

export const REVIEW_CONFIG_PATH = '.skannr/review.json';

export const DEFAULT_REVIEW_BUDGETS: ReviewBudgets = {
  maxInputTokensPerCall: 24000,
  maxTotalInputTokens: 100000,
  maxOutputTokensPerCall: 4096,
  maxTotalOutputTokens: 40960,
  maxRequests: 10,
  timeoutMs: 180000,
  maxParallel: 2,
};

/** Starting bounded budget for opt-in `--mode deep` (#127); overridable like standard budgets. */
export const DEEP_REVIEW_BUDGETS: ReviewBudgets = {
  maxInputTokensPerCall: 24000,
  maxTotalInputTokens: 250000,
  maxOutputTokensPerCall: 4096,
  maxTotalOutputTokens: 98304,
  maxRequests: 24,
  timeoutMs: 300000,
  maxParallel: 2,
};

export type ReviewProfileName = 'standard';
export type PrivacyMode = 'standard' | 'offline';

export interface CorrectnessBatchingConfig {
  maxUnitsPerBatch: number;
  targetInputTokensPerBatch: number;
  contextTokensPerBatch: number;
  perBatchTimeoutMs: number;
}

export type DeepBatchingConfig = CorrectnessBatchingConfig;

/** Tunable correctness batching defaults; protocol budgets remain authoritative caps. */
export const DEFAULT_CORRECTNESS_BATCHING: CorrectnessBatchingConfig = {
  maxUnitsPerBatch: 32,
  targetInputTokensPerBatch: 24000,
  contextTokensPerBatch: 2500,
  perBatchTimeoutMs: 60000,
};

/** Deep passes use token-packed batches and a bounded per-batch context slice. */
export const DEFAULT_DEEP_BATCHING: DeepBatchingConfig = {
  maxUnitsPerBatch: 1000,
  targetInputTokensPerBatch: 24000,
  contextTokensPerBatch: 2500,
  perBatchTimeoutMs: 60000,
};

export interface VerificationTimingConfig {
  verificationTimeReserveMs: number;
  minVerificationTimeMs: number;
}

/**
 * Provider-aware verification time reserve and minimum viable verification
 * window. Subscription CLIs spawn a fresh process per call and require a
 * larger tail reserve than local/HTTP providers.
 */
export function resolveVerificationTiming(
  transport: ProviderTransport,
  timeoutMs: number,
  overrideReserveMs?: number,
): VerificationTimingConfig {
  if (overrideReserveMs !== undefined) {
    const reserve = Math.min(overrideReserveMs, Math.max(0, timeoutMs - 1));
    const minTime = transport === 'subscription'
      ? Math.min(20_000, Math.floor(reserve * 0.5))
      : Math.min(1_000, Math.floor(reserve * 0.25));
    return { verificationTimeReserveMs: reserve, minVerificationTimeMs: minTime };
  }
  if (transport === 'subscription') {
    const reserve = Math.min(75_000, Math.floor((timeoutMs * 35) / 100));
    const minTime = Math.min(20_000, Math.floor(reserve / 2));
    return { verificationTimeReserveMs: reserve, minVerificationTimeMs: minTime };
  }
  const reserve = Math.min(30_000, Math.floor((timeoutMs * 20) / 100));
  const minTime = Math.min(1_000, Math.floor(reserve / 4));
  return { verificationTimeReserveMs: reserve, minVerificationTimeMs: minTime };
}

/**
 * Provider-aware per-batch timeout default. Subscription CLIs spawn a fresh
 * process per request and can exceed 60s on large diffs, so their default is
 * sized to the available review window (capped at 120s).
 */
export function defaultPerBatchTimeoutMs(
  transport: ProviderTransport,
  timeoutMs: number,
  verificationTimeReserveMs: number,
): number {
  if (transport === 'subscription') {
    const reviewWindowMs = Math.max(1, timeoutMs - verificationTimeReserveMs);
    return Math.min(120_000, reviewWindowMs);
  }
  return DEFAULT_CORRECTNESS_BATCHING.perBatchTimeoutMs;
}

export interface ReviewOverrides {
  profile?: string;
  privacy?: string;
  offline?: boolean;
  provider?: string;
  model?: string;
  maxInputTokensPerCall?: number;
  maxTotalInputTokens?: number;
  maxOutputTokensPerCall?: number;
  maxTotalOutputTokens?: number;
  maxRequests?: number;
  timeoutMs?: number;
  maxParallel?: number;
  verificationTimeReserveMs?: number;
  correctnessMaxUnitsPerBatch?: number;
  correctnessTargetInputTokensPerBatch?: number;
  correctnessContextTokensPerBatch?: number;
  correctnessPerBatchTimeoutMs?: number;
  deepMaxUnitsPerBatch?: number;
  deepTargetInputTokensPerBatch?: number;
  deepContextTokensPerBatch?: number;
  deepPerBatchTimeoutMs?: number;
  exclude?: string[];
  /** Explicit local intent/acceptance file (relative to root). */
  intentFile?: string;
  /** Supplied issue/requirement text (untrusted evidence, never policy). */
  intentText?: string;
  /** Optional explicitly chosen second model for deep-mode independent verification (no fallback). */
  secondModel?: string;
}

export interface ResolvedReviewConfig {
  profile: ReviewProfileName;
  privacy: PrivacyMode;
  provider: ProviderName;
  config: GuardConfig;
  transport: ProviderTransport;
  remoteSourceTransfer: boolean;
  privacyDisclosure: string;
  budgets: ReviewBudgets;
  verificationTimeReserveMs: number;
  minVerificationTimeMs: number;
  correctnessBatching: CorrectnessBatchingConfig;
  deepBatching: DeepBatchingConfig;
  exclude: string[];
  intentFile?: string;
  intentText?: string;
  secondModel?: string;
}

export interface ReviewConfigFile {
  profile?: ReviewProfileName;
  privacy?: PrivacyMode;
  provider?: ProviderName;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  budgets?: Partial<ReviewBudgets>;
  verificationTimeReserveMs?: number;
  correctnessMaxUnitsPerBatch?: number;
  correctnessTargetInputTokensPerBatch?: number;
  correctnessContextTokensPerBatch?: number;
  correctnessPerBatchTimeoutMs?: number;
  deepMaxUnitsPerBatch?: number;
  deepTargetInputTokensPerBatch?: number;
  deepContextTokensPerBatch?: number;
  deepPerBatchTimeoutMs?: number;
  exclude?: string[];
  intentFile?: string;
  intentText?: string;
  secondModel?: string;
}

const providerEnum = z.enum(PROVIDER_NAMES as [ProviderName, ...ProviderName[]]);
const positiveInt = z.number().int().positive();

const BudgetSchema = z.object({
  maxInputTokensPerCall: positiveInt.optional(),
  maxTotalInputTokens: positiveInt.optional(),
  maxOutputTokensPerCall: positiveInt.optional(),
  maxTotalOutputTokens: positiveInt.optional(),
  maxRequests: positiveInt.optional(),
  timeoutMs: positiveInt.optional(),
  timeoutSeconds: z.number().positive().optional(),
  maxParallel: positiveInt.optional(),
}).strict();

const RawReviewConfigSchema = z.object({
  $schema: z.string().optional(),
  version: z.union([z.literal(1), z.literal('1')]).optional(),
  profile: z.enum(['standard']).optional(),
  privacy: z.enum(['standard', 'offline', 'local']).optional(),
  provider: providerEnum.optional(),
  model: z.string().optional(),
  apiKey: z.string().optional(),
  baseUrl: z.string().min(1).optional(),
  budgets: BudgetSchema.optional(),
  verificationTimeReserveMs: positiveInt.optional(),
  correctnessMaxUnitsPerBatch: positiveInt.optional(),
  correctnessTargetInputTokensPerBatch: positiveInt.optional(),
  correctnessContextTokensPerBatch: positiveInt.optional(),
  correctnessPerBatchTimeoutMs: positiveInt.optional(),
  deepMaxUnitsPerBatch: positiveInt.optional(),
  deepTargetInputTokensPerBatch: positiveInt.optional(),
  deepContextTokensPerBatch: positiveInt.optional(),
  deepPerBatchTimeoutMs: positiveInt.optional(),
  exclude: z.array(z.string().min(1)).optional(),
  intentFile: z.string().min(1).optional(),
  intentText: z.string().min(1).optional(),
  secondModel: z.string().min(1).optional(),
}).strict();

/** Normalize documented aliases before schema validation. */
function normalizeBudgetInput(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const b: Record<string, unknown> = { ...(input as Record<string, unknown>) };

  const moveAlias = (from: string, to: string): void => {
    if (from === to) return;
    if (b[from] !== undefined) {
      if (b[to] === undefined) b[to] = b[from];
      delete b[from];
    }
  };

  moveAlias('inputTokensPerCall', 'maxInputTokensPerCall');
  moveAlias('maxInputTokensPerRequest', 'maxInputTokensPerCall');
  moveAlias('maxInputTokens', 'maxInputTokensPerCall');
  moveAlias('maxTokensPerCall', 'maxInputTokensPerCall');
  moveAlias('perCallInputTokens', 'maxInputTokensPerCall');
  moveAlias('totalInputTokens', 'maxTotalInputTokens');
  moveAlias('maxTotalTokens', 'maxTotalInputTokens');
  moveAlias('totalEstimatedInputTokens', 'maxTotalInputTokens');
  moveAlias('outputTokensPerCall', 'maxOutputTokensPerCall');
  moveAlias('maxOutputTokens', 'maxOutputTokensPerCall');
  moveAlias('maxOutputTokensPerRequest', 'maxOutputTokensPerCall');
  moveAlias('totalOutputTokens', 'maxTotalOutputTokens');
  moveAlias('maxTotalOutputTokensPerReview', 'maxTotalOutputTokens');
  moveAlias('requests', 'maxRequests');
  moveAlias('maxRequestCount', 'maxRequests');
  moveAlias('parallel', 'maxParallel');
  moveAlias('parallelism', 'maxParallel');
  moveAlias('maxConcurrency', 'maxParallel');
  moveAlias('concurrency', 'maxParallel');
  moveAlias('timeoutSecondsTotal', 'timeoutSeconds');
  moveAlias('timeout', 'timeoutSeconds');

  if (b.timeoutSeconds !== undefined) {
    const seconds = b.timeoutSeconds;
    const validSeconds = typeof seconds === 'number'
      && Number.isFinite(seconds)
      && seconds > 0;
    if (validSeconds) {
      if (b.timeoutMs === undefined) {
        b.timeoutMs = Math.round(seconds * 1000);
      }
      delete b.timeoutSeconds;
    }
    // Leave invalid timeoutSeconds in place so schema validation rejects it.
  }
  return b;
}

function normalizeReviewConfigInput(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const src: Record<string, unknown> = { ...(input as Record<string, unknown>) };

  if (src.privacyMode !== undefined) {
    if (src.privacy === undefined) src.privacy = src.privacyMode;
    delete src.privacyMode;
  }
  if (src.budget !== undefined) {
    if (src.budgets === undefined) src.budgets = src.budget;
    delete src.budget;
  }
  if (src.acceptanceFile !== undefined) {
    if (src.intentFile === undefined) src.intentFile = src.acceptanceFile;
    delete src.acceptanceFile;
  }
  if (src.issueText !== undefined) {
    if (src.intentText === undefined) src.intentText = src.issueText;
    delete src.issueText;
  }

  const budgetAliases = [
    'maxInputTokensPerCall', 'inputTokensPerCall', 'maxInputTokensPerRequest',
    'maxInputTokens', 'maxTokensPerCall', 'perCallInputTokens',
    'maxTotalInputTokens', 'totalInputTokens', 'maxTotalTokens', 'totalEstimatedInputTokens',
    'maxOutputTokensPerCall', 'outputTokensPerCall', 'maxOutputTokens', 'maxOutputTokensPerRequest',
    'maxTotalOutputTokens', 'totalOutputTokens', 'maxTotalOutputTokensPerReview',
    'maxRequests', 'requests', 'maxRequestCount',
    'timeoutMs', 'timeoutSeconds', 'timeoutSecondsTotal', 'timeout',
    'maxParallel', 'parallel', 'parallelism', 'maxConcurrency', 'concurrency',
  ];
  const topLevelBudget: Record<string, unknown> = {};
  for (const key of budgetAliases) {
    if (src[key] !== undefined) {
      topLevelBudget[key] = src[key];
      delete src[key];
    }
  }
  if (Object.keys(topLevelBudget).length > 0) {
    if (src.budgets === undefined) {
      src.budgets = topLevelBudget;
    } else if (src.budgets && typeof src.budgets === 'object' && !Array.isArray(src.budgets)) {
      src.budgets = { ...(src.budgets as Record<string, unknown>), ...topLevelBudget };
    }
  }
  if (src.budgets !== undefined) {
    src.budgets = normalizeBudgetInput(src.budgets);
  }
  return src;
}

/** Public schema for `.skannr/review.json`. */
export const ReviewConfigFileSchema = z.preprocess(
  normalizeReviewConfigInput,
  RawReviewConfigSchema,
).transform((data): ReviewConfigFile => ({
  ...data,
  privacy: data.privacy === 'local' ? 'offline' : data.privacy,
}));

function issueList(error: z.ZodError): string {
  return error.issues
    .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('\n');
}

/** Read and validate `.skannr/review.json`; null when the file does not exist. */
export function readReviewConfigFile(root: string): ReviewConfigFile | null {
  const filePath = path.join(root, REVIEW_CONFIG_PATH);
  if (!fs.existsSync(filePath)) return null;

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid review config (${filePath}): failed to parse JSON (${detail})`);
  }
  const parsed = ReviewConfigFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid review config (${filePath}):\n${issueList(parsed.error)}`);
  }
  return parsed.data;
}

function readLegacyGuardFile(root: string): Record<string, unknown> {
  const filePath = path.join(root, '.skannr', 'guard.json');
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function firstNonEmpty(values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return undefined;
}

export function normalizePrivacyMode(raw: string): PrivacyMode | null {
  const value = raw.trim().toLowerCase();
  if (value === 'standard') return 'standard';
  if (value === 'offline' || value === 'local') return 'offline';
  return null;
}

const REVIEW_TRIGGER_ENV_KEYS = [
  'SKANNR_REVIEW_PROFILE',
  'SKANNR_REVIEW_PRIVACY',
  'SKANNR_REVIEW_PROVIDER',
  'SKANNR_REVIEW_MODEL',
  'SKANNR_REVIEW_BASE_URL',
  'SKANNR_REVIEW_API_KEY',
  'SKANNR_REVIEW_MAX_INPUT_TOKENS_PER_CALL',
  'SKANNR_REVIEW_MAX_INPUT_TOKENS',
  'SKANNR_REVIEW_MAX_TOTAL_INPUT_TOKENS',
  'SKANNR_REVIEW_MAX_OUTPUT_TOKENS_PER_CALL',
  'SKANNR_REVIEW_MAX_TOTAL_OUTPUT_TOKENS',
  'SKANNR_REVIEW_MAX_REQUESTS',
  'SKANNR_REVIEW_TIMEOUT_MS',
  'SKANNR_REVIEW_TIMEOUT_SECONDS',
  'SKANNR_REVIEW_MAX_PARALLEL',
  'SKANNR_REVIEW_EXCLUDE',
  'SKANNR_REVIEW_INTENT_FILE',
  'SKANNR_REVIEW_INTENT_TEXT',
  'SKANNR_REVIEW_SECOND_MODEL',
  'SKANNR_GUARD_PROFILE',
  'SKANNR_GUARD_PRIVACY',
  'SKANNR_GUARD_MAX_INPUT_TOKENS_PER_CALL',
  'SKANNR_GUARD_MAX_TOTAL_INPUT_TOKENS',
  'SKANNR_GUARD_MAX_OUTPUT_TOKENS_PER_CALL',
  'SKANNR_GUARD_MAX_TOTAL_OUTPUT_TOKENS',
  'SKANNR_GUARD_MAX_REQUESTS',
  'SKANNR_GUARD_TIMEOUT_MS',
  'SKANNR_GUARD_MAX_PARALLEL',
  'SKANNR_REVIEW_CORRECTNESS_MAX_UNITS_PER_BATCH',
  'SKANNR_REVIEW_CORRECTNESS_TARGET_INPUT_TOKENS_PER_BATCH',
  'SKANNR_REVIEW_CORRECTNESS_CONTEXT_TOKENS_PER_BATCH',
  'SKANNR_REVIEW_CORRECTNESS_PER_BATCH_TIMEOUT_MS',
  'SKANNR_REVIEW_DEEP_MAX_UNITS_PER_BATCH',
  'SKANNR_REVIEW_DEEP_TARGET_INPUT_TOKENS_PER_BATCH',
  'SKANNR_REVIEW_DEEP_CONTEXT_TOKENS_PER_BATCH',
  'SKANNR_REVIEW_DEEP_PER_BATCH_TIMEOUT_MS',
  'SKANNR_GUARD_EXCLUDE',
];

/** True when the opt-in review profile should run instead of legacy Guard. */
export function isReviewModeRequested(
  root: string,
  overrides: ReviewOverrides = {},
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (fs.existsSync(path.join(root, REVIEW_CONFIG_PATH))) return true;
  if (overrides.offline === true) return true;
  if (overrides.profile !== undefined || overrides.privacy !== undefined) return true;
  if (overrides.provider !== undefined || overrides.model !== undefined) return true;
  if (
    overrides.maxInputTokensPerCall !== undefined ||
    overrides.maxTotalInputTokens !== undefined ||
    overrides.maxOutputTokensPerCall !== undefined ||
    overrides.maxTotalOutputTokens !== undefined ||
    overrides.maxRequests !== undefined ||
    overrides.timeoutMs !== undefined ||
    overrides.maxParallel !== undefined ||
    overrides.correctnessMaxUnitsPerBatch !== undefined ||
    overrides.correctnessTargetInputTokensPerBatch !== undefined ||
    overrides.correctnessContextTokensPerBatch !== undefined ||
    overrides.correctnessPerBatchTimeoutMs !== undefined ||
    overrides.deepMaxUnitsPerBatch !== undefined ||
    overrides.deepTargetInputTokensPerBatch !== undefined ||
    overrides.deepContextTokensPerBatch !== undefined ||
    overrides.deepPerBatchTimeoutMs !== undefined
  ) {
    return true;
  }
  if (overrides.exclude && overrides.exclude.length > 0) return true;
  if (overrides.intentFile !== undefined || overrides.intentText !== undefined) return true;
  if (overrides.secondModel !== undefined) return true;
  return REVIEW_TRIGGER_ENV_KEYS.some((key) => {
    const value = env[key];
    return typeof value === 'string' && value.trim() !== '';
  });
}

function parsePositiveIntEnv(env: NodeJS.ProcessEnv, keys: string[], label: string): number | undefined {
  for (const key of keys) {
    const raw = env[key];
    if (raw === undefined || raw.trim() === '') continue;
    if (!/^\d+$/.test(raw.trim()) || Number(raw) <= 0) {
      throw new Error(`Invalid ${key}: expected a positive integer, got "${raw}".`);
    }
    void label;
    return Number(raw);
  }
  return undefined;
}

function parsePositiveSecondsEnv(env: NodeJS.ProcessEnv, keys: string[], label: string): number | undefined {
  for (const key of keys) {
    const raw = env[key];
    if (raw === undefined || raw.trim() === '') continue;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`Invalid ${key}: expected a positive number of seconds, got "${raw}".`);
    }
    void label;
    return Math.round(value * 1000);
  }
  return undefined;
}

function validateBudgetOverride(name: string, value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid review budget ${name}: expected a positive integer, got "${value}".`);
  }
  return value;
}

function resolveBudget(
  name: keyof ReviewBudgets,
  override: number | undefined,
  env: NodeJS.ProcessEnv,
  envKeys: string[],
  fileValue: number | undefined,
  defaults: ReviewBudgets,
): number {
  const flagValue = validateBudgetOverride(name, override);
  if (flagValue !== undefined) return flagValue;
  const parsedEnv = name === 'timeoutMs'
    ? parsePositiveIntEnv(env, envKeys.slice(0, 2), name)
      ?? parsePositiveSecondsEnv(env, envKeys.slice(2), name)
    : parsePositiveIntEnv(env, envKeys, name);
  if (parsedEnv !== undefined) return parsedEnv;
  if (fileValue !== undefined) return fileValue;
  return defaults[name];
}

/** Classify how source leaves the machine for a provider. */
export function classifyProviderTransport(
  provider: ProviderName,
  baseUrl?: string,
): ProviderTransport {
  if (provider === 'ollama') {
    const effective = baseUrl || 'http://localhost:11434';
    return isLoopbackUrl(effective) ? 'local' : 'byok';
  }
  if (provider === 'openai') {
    const effective = baseUrl || 'https://api.openai.com/v1';
    return isLoopbackUrl(effective) ? 'local' : 'byok';
  }
  if (provider === 'gemini') {
    return 'byok';
  }
  return 'subscription';
}

function buildDisclosure(
  provider: ProviderName,
  transport: ProviderTransport,
  privacy: PrivacyMode,
  baseUrl?: string,
): string {
  if (privacy === 'offline') {
    return `Offline privacy mode is active: no remote calls or telemetry. Provider "${provider}" is local (${baseUrl || 'loopback'}); source does not leave this machine.`;
  }
  if (transport === 'local') {
    return `Provider "${provider}" is local (${baseUrl || 'loopback'}); source does not leave this machine.`;
  }
  if (transport === 'subscription') {
    return `Remote source transfer: provider "${provider}" is a subscription CLI using your existing login; changed source and context are sent to its remote service.`;
  }
  return `Remote source transfer: provider "${provider}" is BYOK; changed source and context are sent to ${baseUrl || 'the provider API'} using your API key.`;
}

function resolvePrivacyFrom(
  fileCfg: ReviewConfigFile | null,
  overrides: ReviewOverrides,
  env: NodeJS.ProcessEnv,
): PrivacyMode {
  const flagPrivacyRaw = overrides.privacy !== undefined
    ? overrides.privacy
    : overrides.offline === true
      ? 'offline'
      : undefined;
  if (overrides.offline === true && overrides.privacy !== undefined) {
    const flagPrivacy = normalizePrivacyMode(overrides.privacy);
    if (flagPrivacy !== 'offline') {
      throw new Error(
        `Incompatible flags: --offline conflicts with --privacy ${overrides.privacy}. Use one privacy mode.`,
      );
    }
  }
  const privacyRaw = firstNonEmpty([
    flagPrivacyRaw,
    env.SKANNR_REVIEW_PRIVACY,
    env.SKANNR_GUARD_PRIVACY,
    fileCfg?.privacy,
    'standard',
  ])!;
  const privacy = normalizePrivacyMode(privacyRaw);
  if (!privacy) {
    throw new Error(
      `Invalid privacy mode "${privacyRaw}". Supported: standard, offline (local is an alias for offline).`,
    );
  }
  return privacy;
}

/** Resolve only privacy (used by scanners-only mode, which needs no provider). */
export function resolveReviewPrivacy(
  root: string,
  overrides: ReviewOverrides = {},
  env: NodeJS.ProcessEnv = process.env,
): PrivacyMode {
  const fileCfg = readReviewConfigFile(root);
  return resolvePrivacyFrom(fileCfg, overrides, env);
}

/** Resolve the validated review profile with flags > env > file > defaults precedence. */
export function resolveReviewConfig(
  root: string,
  overrides: ReviewOverrides = {},
  env: NodeJS.ProcessEnv = process.env,
  options: { preset?: 'standard' | 'deep' } = {},
): ResolvedReviewConfig {
  const fileCfg = readReviewConfigFile(root);
  const budgetDefaults = options.preset === 'deep' ? DEEP_REVIEW_BUDGETS : DEFAULT_REVIEW_BUDGETS;
  const legacyFile = readLegacyGuardFile(root);

  const profileRaw = firstNonEmpty([
    overrides.profile,
    env.SKANNR_REVIEW_PROFILE,
    env.SKANNR_GUARD_PROFILE,
    fileCfg?.profile,
    'standard',
  ])!;
  if (profileRaw !== 'standard') {
    throw new Error(`Unsupported review profile "${profileRaw}". Supported: standard.`);
  }

  const privacy = resolvePrivacyFrom(fileCfg, overrides, env);

  const providerRaw = firstNonEmpty([
    overrides.provider,
    env.SKANNR_REVIEW_PROVIDER,
    env.SKANNR_GUARD_PROVIDER,
    fileCfg?.provider,
    typeof legacyFile.provider === 'string' ? legacyFile.provider : undefined,
  ]);
  if (!providerRaw) {
    throw new Error(
      'No review provider configured. Set provider in .skannr/review.json, SKANNR_REVIEW_PROVIDER, or --provider. ' +
      'The review profile does not auto-detect or fall back to a cloud provider.',
    );
  }
  if (!PROVIDER_NAMES.includes(providerRaw as ProviderName)) {
    throw new Error(
      `Unsupported review provider "${providerRaw}". Supported: ${PROVIDER_NAMES.join(', ')}.`,
    );
  }
  const provider = providerRaw as ProviderName;

  const modelRaw = firstNonEmpty([
    overrides.model,
    env.SKANNR_REVIEW_MODEL,
    env.SKANNR_GUARD_MODEL,
    fileCfg?.model,
    typeof legacyFile.model === 'string' ? legacyFile.model : undefined,
  ]);
  const model = modelRaw || getDefaultModel(provider);

  const providerEnvKey = provider === 'openai'
    ? env.OPENAI_API_KEY
    : provider === 'gemini'
      ? env.GEMINI_API_KEY
      : undefined;
  const apiKey = firstNonEmpty([
    env.SKANNR_REVIEW_API_KEY,
    providerEnvKey,
    env.SKANNR_GUARD_API_KEY,
    fileCfg?.apiKey,
    typeof legacyFile.apiKey === 'string' ? legacyFile.apiKey : undefined,
  ]);

  const providerBaseUrlEnv = provider === 'ollama'
    ? env.OLLAMA_BASE_URL
    : provider === 'openai'
      ? env.OPENAI_BASE_URL
      : undefined;
  const baseUrl = firstNonEmpty([
    env.SKANNR_REVIEW_BASE_URL,
    providerBaseUrlEnv,
    fileCfg?.baseUrl,
    typeof legacyFile.baseUrl === 'string' ? legacyFile.baseUrl : undefined,
  ]);

  const budgets: ReviewBudgets = {
    maxInputTokensPerCall: resolveBudget(
      'maxInputTokensPerCall',
      overrides.maxInputTokensPerCall,
      env,
      ['SKANNR_REVIEW_MAX_INPUT_TOKENS_PER_CALL', 'SKANNR_GUARD_MAX_INPUT_TOKENS_PER_CALL', 'SKANNR_REVIEW_MAX_INPUT_TOKENS'],
      fileCfg?.budgets?.maxInputTokensPerCall,
      budgetDefaults,
    ),
    maxTotalInputTokens: resolveBudget(
      'maxTotalInputTokens',
      overrides.maxTotalInputTokens,
      env,
      ['SKANNR_REVIEW_MAX_TOTAL_INPUT_TOKENS', 'SKANNR_GUARD_MAX_TOTAL_INPUT_TOKENS'],
      fileCfg?.budgets?.maxTotalInputTokens,
      budgetDefaults,
    ),
    maxOutputTokensPerCall: resolveBudget(
      'maxOutputTokensPerCall',
      overrides.maxOutputTokensPerCall,
      env,
      ['SKANNR_REVIEW_MAX_OUTPUT_TOKENS_PER_CALL', 'SKANNR_GUARD_MAX_OUTPUT_TOKENS_PER_CALL'],
      fileCfg?.budgets?.maxOutputTokensPerCall,
      budgetDefaults,
    ),
    maxTotalOutputTokens: resolveBudget(
      'maxTotalOutputTokens',
      overrides.maxTotalOutputTokens,
      env,
      ['SKANNR_REVIEW_MAX_TOTAL_OUTPUT_TOKENS', 'SKANNR_GUARD_MAX_TOTAL_OUTPUT_TOKENS'],
      fileCfg?.budgets?.maxTotalOutputTokens,
      budgetDefaults,
    ),
    maxRequests: resolveBudget(
      'maxRequests',
      overrides.maxRequests,
      env,
      ['SKANNR_REVIEW_MAX_REQUESTS', 'SKANNR_GUARD_MAX_REQUESTS'],
      fileCfg?.budgets?.maxRequests,
      budgetDefaults,
    ),
    timeoutMs: resolveBudget(
      'timeoutMs',
      overrides.timeoutMs,
      env,
      [
        'SKANNR_REVIEW_TIMEOUT_MS', 'SKANNR_GUARD_TIMEOUT_MS',
        'SKANNR_REVIEW_TIMEOUT_SECONDS', 'SKANNR_GUARD_TIMEOUT_SECONDS',
      ],
      fileCfg?.budgets?.timeoutMs,
      budgetDefaults,
    ),
    maxParallel: resolveBudget(
      'maxParallel',
      overrides.maxParallel,
      env,
      ['SKANNR_REVIEW_MAX_PARALLEL', 'SKANNR_GUARD_MAX_PARALLEL'],
      fileCfg?.budgets?.maxParallel,
      budgetDefaults,
    ),
  };

  if (budgets.maxTotalOutputTokens < budgets.maxOutputTokensPerCall) {
    throw new Error(
      `Invalid review budgets: maxTotalOutputTokens (${budgets.maxTotalOutputTokens}) ` +
      `must be >= maxOutputTokensPerCall (${budgets.maxOutputTokensPerCall}).`,
    );
  }

  let exclude: string[] = [];
  if (overrides.exclude && overrides.exclude.length > 0) {
    exclude = overrides.exclude;
  } else {
    const excludeEnv = firstNonEmpty([env.SKANNR_REVIEW_EXCLUDE, env.SKANNR_GUARD_EXCLUDE]);
    if (excludeEnv) exclude = excludeEnv.split(',').map((s) => s.trim()).filter(Boolean);
    else if (fileCfg?.exclude) exclude = fileCfg.exclude;
  }

  const intentFile = firstNonEmpty([
    overrides.intentFile,
    env.SKANNR_REVIEW_INTENT_FILE,
    fileCfg?.intentFile,
  ]);
  const intentText = firstNonEmpty([
    overrides.intentText,
    env.SKANNR_REVIEW_INTENT_TEXT,
    fileCfg?.intentText,
  ]);
  const secondModel = firstNonEmpty([
    overrides.secondModel,
    env.SKANNR_REVIEW_SECOND_MODEL,
    fileCfg?.secondModel,
  ]);

  const transport = classifyProviderTransport(provider, baseUrl);
  const remoteSourceTransfer = transport !== 'local';
  if (privacy === 'offline' && remoteSourceTransfer) {
    const detail = transport === 'subscription'
      ? 'a subscription CLI sends source to a remote service'
      : 'this endpoint is not loopback and sends source over the network';
    throw new Error(
      `Offline privacy mode cannot use provider "${provider}" (${transport}): ${detail}. ` +
      'Use a local model/provider (for example Ollama on loopback or an OpenAI-compatible loopback URL), ' +
      'or switch to privacy mode "standard".',
    );
  }

  const explicitVerificationReserve = (() => {
    const flag = validateBudgetOverride('verificationTimeReserveMs', overrides.verificationTimeReserveMs);
    if (flag !== undefined) return flag;
    const fromEnv = parsePositiveIntEnv(
      env,
      ['SKANNR_REVIEW_VERIFICATION_TIME_RESERVE_MS'],
      'verificationTimeReserveMs',
    );
    if (fromEnv !== undefined) return fromEnv;
    return fileCfg?.verificationTimeReserveMs;
  })();
  if (explicitVerificationReserve !== undefined && explicitVerificationReserve >= budgets.timeoutMs) {
    throw new Error(
      `Invalid review budgets: verificationTimeReserveMs (${explicitVerificationReserve}) ` +
      `must be < timeoutMs (${budgets.timeoutMs}).`,
    );
  }
  const verificationTiming = resolveVerificationTiming(
    transport,
    budgets.timeoutMs,
    explicitVerificationReserve,
  );
  const providerDefaultPerBatchTimeoutMs = defaultPerBatchTimeoutMs(
    transport,
    budgets.timeoutMs,
    verificationTiming.verificationTimeReserveMs,
  );

  const resolvePositiveSetting = (
    name: string,
    flagValue: number | undefined,
    envKey: string,
    fileValue: number | undefined,
    defaultValue: number,
  ): number => {
    const flag = validateBudgetOverride(name, flagValue);
    if (flag !== undefined) return flag;
    const fromEnv = parsePositiveIntEnv(env, [envKey], name);
    if (fromEnv !== undefined) return fromEnv;
    return fileValue ?? defaultValue;
  };
  const correctnessBatching: CorrectnessBatchingConfig = {
    maxUnitsPerBatch: resolvePositiveSetting(
      'correctnessMaxUnitsPerBatch',
      overrides.correctnessMaxUnitsPerBatch,
      'SKANNR_REVIEW_CORRECTNESS_MAX_UNITS_PER_BATCH',
      fileCfg?.correctnessMaxUnitsPerBatch,
      DEFAULT_CORRECTNESS_BATCHING.maxUnitsPerBatch,
    ),
    targetInputTokensPerBatch: resolvePositiveSetting(
      'correctnessTargetInputTokensPerBatch',
      overrides.correctnessTargetInputTokensPerBatch,
      'SKANNR_REVIEW_CORRECTNESS_TARGET_INPUT_TOKENS_PER_BATCH',
      fileCfg?.correctnessTargetInputTokensPerBatch,
      DEFAULT_CORRECTNESS_BATCHING.targetInputTokensPerBatch,
    ),
    contextTokensPerBatch: resolvePositiveSetting(
      'correctnessContextTokensPerBatch',
      overrides.correctnessContextTokensPerBatch,
      'SKANNR_REVIEW_CORRECTNESS_CONTEXT_TOKENS_PER_BATCH',
      fileCfg?.correctnessContextTokensPerBatch,
      DEFAULT_CORRECTNESS_BATCHING.contextTokensPerBatch,
    ),
    perBatchTimeoutMs: resolvePositiveSetting(
      'correctnessPerBatchTimeoutMs',
      overrides.correctnessPerBatchTimeoutMs,
      'SKANNR_REVIEW_CORRECTNESS_PER_BATCH_TIMEOUT_MS',
      fileCfg?.correctnessPerBatchTimeoutMs,
      providerDefaultPerBatchTimeoutMs,
    ),
  };
  const deepBatching: DeepBatchingConfig = {
    maxUnitsPerBatch: resolvePositiveSetting(
      'deepMaxUnitsPerBatch',
      overrides.deepMaxUnitsPerBatch,
      'SKANNR_REVIEW_DEEP_MAX_UNITS_PER_BATCH',
      fileCfg?.deepMaxUnitsPerBatch,
      DEFAULT_DEEP_BATCHING.maxUnitsPerBatch,
    ),
    targetInputTokensPerBatch: resolvePositiveSetting(
      'deepTargetInputTokensPerBatch',
      overrides.deepTargetInputTokensPerBatch,
      'SKANNR_REVIEW_DEEP_TARGET_INPUT_TOKENS_PER_BATCH',
      fileCfg?.deepTargetInputTokensPerBatch,
      DEFAULT_DEEP_BATCHING.targetInputTokensPerBatch,
    ),
    contextTokensPerBatch: resolvePositiveSetting(
      'deepContextTokensPerBatch',
      overrides.deepContextTokensPerBatch,
      'SKANNR_REVIEW_DEEP_CONTEXT_TOKENS_PER_BATCH',
      fileCfg?.deepContextTokensPerBatch,
      DEFAULT_DEEP_BATCHING.contextTokensPerBatch,
    ),
    perBatchTimeoutMs: resolvePositiveSetting(
      'deepPerBatchTimeoutMs',
      overrides.deepPerBatchTimeoutMs,
      'SKANNR_REVIEW_DEEP_PER_BATCH_TIMEOUT_MS',
      fileCfg?.deepPerBatchTimeoutMs,
      providerDefaultPerBatchTimeoutMs,
    ),
  };

  return {
    profile: 'standard',
    privacy,
    provider,
    config: {
      provider,
      model,
      apiKey,
      baseUrl,
    },
    transport,
    remoteSourceTransfer,
    privacyDisclosure: buildDisclosure(provider, transport, privacy, baseUrl),
    budgets,
    verificationTimeReserveMs: verificationTiming.verificationTimeReserveMs,
    minVerificationTimeMs: verificationTiming.minVerificationTimeMs,
    correctnessBatching,
    deepBatching,
    exclude,
    ...(intentFile ? { intentFile } : {}),
    ...(intentText ? { intentText } : {}),
    ...(secondModel ? { secondModel } : {}),
  };
}
