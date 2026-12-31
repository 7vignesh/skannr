/**
 * Subscription-backed benchmark execution.
 *
 * The execution path uses an explicitly selected installed coding-agent CLI
 * (Kiro CLI first, plus the existing Codex CLI adapter) with the user's
 * existing login. It never auto-selects another provider or model, never buys
 * credits, and never converts subscription usage into an invented USD price.
 *
 * The frozen Gate 0 protocol does not authorize live model runs. Every entry
 * point that could execute inference checks that authorization before provider
 * discovery or any call, so the prepared path is inert until a separate,
 * explicitly authorized protocol change is made.
 */

import * as fs from 'fs';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import { DEFAULT_REVIEW_ROOT, loadBaseline, validateCorpus } from './corpus';
import { ExperimentBudgetLedger, runEvaluationCase } from './evaluation';
import { loadEvaluationProtocol, protocolMode, type LoadedEvaluationProtocol } from './protocol';
import {
  loadRawRecord,
  type RawReviewRecord,
  type ReviewerDescriptor,
} from './records';
import { writeCaseRecord } from './runner';
import type { Baseline, EvaluationMode } from './schema';
import { CreditAccountingError, CreditAccountingLedger } from '../guard/budgets';
import { getProviderAdapter, ProviderError, providerMetersCredits } from '../guard/providers';
import type {
  ProcessRunner,
  ProviderAdapter,
  ProviderCapabilities,
  ProviderDiscoveryResult,
} from '../guard/providers';

export const SUBSCRIPTION_BENCHMARK_PROVIDERS = ['kiro-cli', 'codex-cli', 'qoder-cli'] as const;
export type SubscriptionBenchmarkProvider = (typeof SUBSCRIPTION_BENCHMARK_PROVIDERS)[number];
export type SemanticEvaluationMode = Exclude<EvaluationMode, 'scanners-only'>;

export const SEMANTIC_EVALUATION_MODES: SemanticEvaluationMode[] = ['rules', 'correctness', 'deep'];

export function isSubscriptionBenchmarkProvider(
  value: string,
): value is SubscriptionBenchmarkProvider {
  return (SUBSCRIPTION_BENCHMARK_PROVIDERS as readonly string[]).includes(value);
}

export function isSemanticEvaluationMode(value: string): value is SemanticEvaluationMode {
  return (SEMANTIC_EVALUATION_MODES as readonly string[]).includes(value);
}

export interface SubscriptionProviderProfile {
  provider: SubscriptionBenchmarkProvider;
  displayName: string;
  transport: 'subscription';
  /** True when the CLI may emit token counts; false means all token usage is estimated. */
  reportsUsage: boolean;
  usageReporting: 'estimated-only' | 'provider-or-estimated';
  /** True when Guard passes a provider-side output token ceiling to the CLI. */
  providerOutputTokenCap: boolean;
  modelSelection: boolean;
  readOnly: boolean;
  toolAccess: string;
  limitations: string[];
}

export function subscriptionProviderProfile(
  provider: SubscriptionBenchmarkProvider,
): SubscriptionProviderProfile {
  switch (provider) {
    case 'kiro-cli':
      return {
        provider,
        displayName: 'Kiro CLI',
        transport: 'subscription',
        reportsUsage: false,
        usageReporting: 'estimated-only',
        providerOutputTokenCap: false,
        modelSelection: true,
        readOnly: true,
        toolAccess: 'none (kiro-cli chat --no-interactive --trust-tools= [--model <id>]; prompt on stdin)',
        limitations: [
          'Kiro CLI does not report token usage in this headless path; input and output usage are recorded as chars/4 estimates, never as provider-reported usage.',
          'Guard does not pass a provider-side output token ceiling to Kiro CLI; maxOutputTokensPerCall and maxTotalOutputTokens are enforced after each call from reported or estimated output.',
          'Each call is a fresh non-interactive Kiro CLI process with no trusted tools (--trust-tools=), the prompt on stdin, and explicit --model pinning.',
          'An explicit --model that Kiro does not honor (a stderr model warning on an otherwise successful exit) is treated as a configuration failure; no fallback model result is recorded.',
          'Kiro CLI may print per-turn credits/time to stderr on newer versions; Guard does not parse or record credits, so costUsd remains unavailable.',
          'Subscription quota and credits are not converted to a USD price schedule; costUsd remains unavailable and no purchase or automatic billing is performed.',
          'No fallback provider or model is selected when Kiro CLI is unavailable, unauthenticated, or fails.',
        ],
      };
    case 'codex-cli':
      return {
        provider,
        displayName: 'Codex CLI',
        transport: 'subscription',
        reportsUsage: true,
        usageReporting: 'provider-or-estimated',
        providerOutputTokenCap: false,
        modelSelection: true,
        readOnly: true,
        toolAccess: 'read-only sandbox (codex exec --json --sandbox read-only --skip-git-repo-check [-m <id>]; prompt on stdin)',
        limitations: [
          'Codex CLI reports token usage only when codex exec --json emits token-usage events; calls without usage events are recorded as chars/4 estimates rather than provider-reported usage.',
          'Guard does not pass a provider-side output token ceiling to Codex CLI; maxOutputTokensPerCall and maxTotalOutputTokens are enforced after each call from reported or estimated output.',
          'Each call is a fresh process in a read-only sandbox with the prompt on stdin and explicit -m model pinning.',
          'Subscription quota and credits are not converted to a USD price schedule; costUsd remains unavailable and no purchase or automatic billing is performed.',
          'No fallback provider or model is selected when Codex CLI is unavailable, unauthenticated, or fails.',
        ],
      };
    case 'qoder-cli':
      return {
        provider,
        displayName: 'Qoder CLI',
        transport: 'subscription',
        reportsUsage: true,
        usageReporting: 'provider-or-estimated',
        providerOutputTokenCap: true,
        modelSelection: true,
        readOnly: true,
        toolAccess: 'none (qodercli --tools "" --print --output-format json --no-session-persistence --permission-mode default --strict-mcp-config --setting-sources user [--model <id>] [--max-output-tokens <n>]; prompt on stdin)',
        limitations: [
          'Qoder CLI reports token usage (including cached input tokens when present) and per-session credits when qodercli --print --output-format json emits them; calls omitting token counts are recorded as chars/4 estimates rather than provider-reported usage.',
          'Guard passes --max-output-tokens <n> per call and enforces maxOutputTokensPerCall and maxTotalOutputTokens after each call from reported or estimated output.',
          'Each call is a fresh headless process with --no-session-persistence, all built-in tools disabled (--tools ""), MCP servers disabled (--strict-mcp-config), repo-level settings/hooks skipped (--setting-sources user), --permission-mode default, prompt on stdin, and explicit --model pinning.',
          'An explicit --model warning on stderr, configuration exit (42/52), authentication error (41 or error_code 105), quota exhaustion (error_code 110-122), or non-success JSON result fails the case with no fallback model or provider.',
          'Subscription credits are recorded only when reported (rawOutput.review.usage.providerCredits) and are never converted to a USD price schedule; costUsd remains unavailable and account remaining quota is monitored outside headless --print (interactive /usage or Qoder account Settings > Usage).',
          'No purchase, automatic billing, or fallback provider/model is performed when Qoder CLI is unavailable, unauthenticated, or fails.',
        ],
      };
    default: {
      const unsupported = provider as string;
      throw new Error(
        `Unsupported subscription benchmark provider: ${unsupported}. ` +
        `Supported providers: ${SUBSCRIPTION_BENCHMARK_PROVIDERS.join(', ')}.`,
      );
    }
  }
}

function requireSubscriptionCapabilities(
  provider: SubscriptionBenchmarkProvider,
  capabilities: ProviderCapabilities,
  requireVerification: boolean,
): void {
  const missing: string[] = [];
  if (!capabilities.review) missing.push('review');
  if (requireVerification && !capabilities.verification) missing.push('verification');
  if (!capabilities.structuredJson) missing.push('structuredJson');
  if (!capabilities.freshSession) missing.push('freshSession');
  if (!capabilities.readOnly) missing.push('readOnly');
  const profile = subscriptionProviderProfile(provider);
  if (capabilities.reportsUsage !== profile.reportsUsage) {
    missing.push(
      `truthful usage capability (${profile.reportsUsage ? 'provider may report usage' : 'provider reports no usage'})`,
    );
  }
  if (missing.length > 0) {
    throw new ProviderError(
      'missing-capability',
      provider,
      `Provider ${provider} is not usable for subscription benchmark review: missing ${missing.join(', ')}.`,
    );
  }
}

/** Guard does not yet pass an effort override to any subscription CLI. */
function normalizeEffort(effort?: string): 'provider-default' {
  const trimmed = effort?.trim();
  if (!trimmed || trimmed === 'provider-default') return 'provider-default';
  throw new Error(
    `subscription benchmark execution does not support effort override "${trimmed}"; ` +
    'only provider-default is supported because no CLI effort flag is passed',
  );
}

export interface PrepareSubscriptionReviewerOptions {
  provider: SubscriptionBenchmarkProvider;
  model: string;
  mode: SemanticEvaluationMode;
  protocol: LoadedEvaluationProtocol;
  adapter?: ProviderAdapter;
  runner?: ProcessRunner;
  signal?: AbortSignal;
  timeoutMs?: number;
  effort?: string;
}

export interface PreparedSubscriptionReviewer {
  provider: SubscriptionBenchmarkProvider;
  model: string;
  adapter: ProviderAdapter;
  discovery: ProviderDiscoveryResult;
  profile: SubscriptionProviderProfile;
  reviewer: ReviewerDescriptor;
}

export interface SubscriptionReviewerDescriptorOptions {
  provider: SubscriptionBenchmarkProvider;
  model: string;
  toolVersion: string;
  mode: SemanticEvaluationMode;
  protocol: LoadedEvaluationProtocol;
  effort?: string;
}

/** Build the strict reviewer descriptor recorded for a subscription benchmark arm. */
export function subscriptionReviewerDescriptor(
  options: SubscriptionReviewerDescriptorOptions,
): ReviewerDescriptor {
  const profile = subscriptionProviderProfile(options.provider);
  const model = options.model.trim();
  if (!model) {
    throw new Error('subscription benchmark execution requires a non-empty model id');
  }
  const toolVersion = options.toolVersion.trim();
  if (!toolVersion) {
    throw new Error('subscription benchmark execution requires a discovered CLI tool version');
  }
  const modeConfig = protocolMode(options.protocol.protocol, options.mode);
  const effort = normalizeEffort(options.effort);
  return {
    id: options.provider,
    name: `${profile.displayName} (subscription benchmark)`,
    kind: 'external-model',
    toolVersion,
    model,
    modelVersion: null,
    effort,
    allowances: {
      maxRequests: modeConfig.budgets.maxRequests,
      maxTokens: modeConfig.budgets.maxTotalOutputTokens,
      timeoutMs: modeConfig.budgets.timeoutMs,
      notes: [
        'Subscription CLI transport uses the existing installed login; the harness adds no per-call API key, purchase, or automatic billing.',
        `Mode ${options.mode} budgets come from the evaluation protocol; output limits are enforced after each call from provider-reported or chars/4-estimated output.`,
        ...profile.limitations,
      ],
    },
    promptAccess: [
      'opaque reviewer id, case requirements, base snapshot files and candidate.patch',
      `Guard ${options.mode} review prompts compiled from the materialized snapshot`,
    ],
    toolAccess: [profile.toolAccess],
  };
}

/**
 * Discover the explicitly selected CLI, verify its capabilities and build the
 * reviewer descriptor. This performs no inference (only the CLI version check).
 */
export async function prepareSubscriptionReviewer(
  options: PrepareSubscriptionReviewerOptions,
): Promise<PreparedSubscriptionReviewer> {
  if (!isSemanticEvaluationMode(options.mode)) {
    throw new Error('subscription benchmark execution requires a semantic evaluation mode');
  }
  const model = options.model.trim();
  if (!model) {
    throw new Error('subscription benchmark execution requires a non-empty model id');
  }
  const effort = normalizeEffort(options.effort);
  const profile = subscriptionProviderProfile(options.provider);
  const adapter = options.adapter ?? getProviderAdapter(options.provider, {
    ...(options.runner ? { runner: options.runner } : {}),
  });
  if (adapter.name !== options.provider) {
    throw new ProviderError(
      'configuration',
      options.provider,
      `Expected adapter ${options.provider}, received ${adapter.name}.`,
    );
  }
  if (adapter.transport !== 'subscription') {
    throw new ProviderError(
      'configuration',
      options.provider,
      `Provider ${options.provider} is not a subscription transport (got ${adapter.transport}).`,
    );
  }
  const requireVerification = options.mode !== 'rules';
  requireSubscriptionCapabilities(options.provider, adapter.capabilities, requireVerification);
  adapter.checkCapability('review');
  if (requireVerification) adapter.checkCapability('verification');

  const discovery = await adapter.discover({
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
  });
  if (!discovery.available) {
    throw new ProviderError(
      'unavailable',
      options.provider,
      `Subscription provider ${options.provider} is unavailable: ${discovery.reason ?? 'not installed or unsupported'}`,
      { version: discovery.version },
    );
  }
  if (discovery.transport !== 'subscription') {
    throw new ProviderError(
      'configuration',
      options.provider,
      `Provider ${options.provider} discovery reported transport ${discovery.transport}, expected subscription.`,
    );
  }
  requireSubscriptionCapabilities(options.provider, discovery.capabilities, requireVerification);
  if (!discovery.version) {
    throw new ProviderError(
      'unavailable',
      options.provider,
      `Subscription provider ${options.provider} did not report a CLI version.`,
    );
  }

  const reviewer = subscriptionReviewerDescriptor({
    provider: options.provider,
    model,
    toolVersion: discovery.version,
    mode: options.mode,
    protocol: options.protocol,
    effort,
  });

  return {
    provider: options.provider,
    model,
    adapter,
    discovery,
    profile,
    reviewer,
  };
}

export interface SubscriptionBenchmarkRunOptions {
  root?: string;
  provider: SubscriptionBenchmarkProvider;
  model: string;
  mode: SemanticEvaluationMode;
  protocol?: LoadedEvaluationProtocol;
  adapter?: ProviderAdapter;
  runner?: ProcessRunner;
  ledger?: ExperimentBudgetLedger;
  /** Optional shared persistent credit ledger across cases/invocations. */
  creditLedger?: CreditAccountingLedger;
  /** Optional cumulative credit stopping cap enforced before every request and case. */
  maxCredits?: number;
  /** Optional JSON file path to persist fail-closed credit state across restarts. */
  creditStateFile?: string;
  now?: () => number;
  log?: (message: string) => void;
  /** Optional subset for targeted reruns; defaults to every corpus case. */
  caseIds?: string[];
}

export interface SubscriptionBenchmarkRunResult {
  root: string;
  provider: SubscriptionBenchmarkProvider;
  mode: SemanticEvaluationMode;
  model: string;
  protocol: LoadedEvaluationProtocol;
  baseline: Baseline;
  discovery: ProviderDiscoveryResult;
  profile: SubscriptionProviderProfile;
  reviewer: ReviewerDescriptor;
  ledger: ExperimentBudgetLedger;
  creditLedger?: CreditAccountingLedger;
  creditHalted: boolean;
  creditHaltReason?: string;
  skippedCaseIds: string[];
  records: RawReviewRecord[];
  recordsWritten: string[];
}

/**
 * Execute every requested corpus case through a subscription CLI adapter and
 * write strict raw records under records/<reviewer-id>/.
 *
 * Refuses before discovery or any provider call unless the loaded protocol
 * explicitly authorizes live model runs.
 */
export async function runSubscriptionBenchmark(
  options: SubscriptionBenchmarkRunOptions,
): Promise<SubscriptionBenchmarkRunResult> {
  const root = path.resolve(options.root ?? DEFAULT_REVIEW_ROOT);
  if (!isSubscriptionBenchmarkProvider(options.provider)) {
    subscriptionProviderProfile(options.provider as SubscriptionBenchmarkProvider);
  }
  if (!isSemanticEvaluationMode(options.mode)) {
    throw new Error('subscription benchmark execution requires a semantic evaluation mode');
  }
  const protocol = options.protocol ?? loadEvaluationProtocol(root);
  if (!protocol.protocol.liveModelRunsAuthorized) {
    throw new Error(
      'subscription-backed benchmark execution is not authorized by the frozen protocol ' +
      '(liveModelRunsAuthorized=false); no provider was discovered or called',
    );
  }

  const validation = validateCorpus(root, { verifyPatches: true });
  if (validation.problems.length > 0) {
    throw new Error(`Corpus validation failed:\n${validation.problems.map((problem) => `  - ${problem}`).join('\n')}`);
  }
  const baseline = loadBaseline(root);
  let cases = validation.cases;
  if (options.caseIds) {
    if (options.caseIds.length === 0) {
      throw new Error('caseIds must not be empty when supplied');
    }
    const selected = new Set(options.caseIds);
    const known = new Set(cases.map((loaded) => loaded.manifest.id));
    const unknown = options.caseIds.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new Error(`Unknown case id(s): ${unknown.join(', ')}`);
    }
    cases = cases.filter((loaded) => selected.has(loaded.manifest.id));
  }

  const creditLedger = options.creditLedger ?? (
    providerMetersCredits(options.provider)
    || options.maxCredits !== undefined
    || options.creditStateFile !== undefined
      ? new CreditAccountingLedger({
          provider: options.provider,
          metered: providerMetersCredits(options.provider) || options.maxCredits !== undefined,
          strictMonitoring: true,
          ...(options.maxCredits !== undefined ? { maxCredits: options.maxCredits, reserveRequestHeadroom: true } : {}),
          ...(options.creditStateFile ? { stateFile: options.creditStateFile } : {}),
        })
      : undefined
  );
  if (creditLedger?.isHalted()) {
    throw new CreditAccountingError(
      creditLedger.hasUnknownCredits() ? 'unknown-credits' : 'credit-cap',
      creditLedger.haltReason() ?? 'Credit ledger is already halted; reconcile account balance before starting inference.',
    );
  }

  const prepared = await prepareSubscriptionReviewer({
    provider: options.provider,
    model: options.model,
    mode: options.mode,
    protocol,
    ...(options.adapter ? { adapter: options.adapter } : {}),
    ...(options.runner ? { runner: options.runner } : {}),
  });

  const recordsDir = path.join(root, 'records', prepared.reviewer.id);
  if (fs.existsSync(recordsDir)) {
    for (const name of fs.readdirSync(recordsDir).filter((file) => file.endsWith('.json')).sort()) {
      const existing = loadRawRecord(path.join(recordsDir, name));
      if (!isDeepStrictEqual(existing.reviewer, prepared.reviewer)) {
        throw new Error(
          `Existing records in records/${prepared.reviewer.id} use a different reviewer descriptor ` +
          `(${name}); use a separate benchmark root or remove/replace those records first.`,
        );
      }
    }
  }

  const ledger = options.ledger ?? new ExperimentBudgetLedger(protocol.protocol.experimentBudget);
  const log = options.log ?? (() => undefined);
  const records: RawReviewRecord[] = [];
  const recordsWritten: string[] = [];
  const skippedCaseIds: string[] = [];
  let creditHalted = false;
  let creditHaltReason: string | undefined;
  for (const loaded of cases) {
    if (creditHalted) {
      skippedCaseIds.push(loaded.manifest.id);
      log(`${loaded.manifest.id}: skipped (${creditHaltReason ?? 'credit monitoring halted'})`);
      continue;
    }
    if (creditLedger) {
      const check = creditLedger.canStartCase(loaded.manifest.id);
      if (!check.allowed) {
        creditHalted = true;
        creditHaltReason = check.reason;
        skippedCaseIds.push(loaded.manifest.id);
        log(`${loaded.manifest.id}: skipped (${check.reason ?? 'credit monitoring halted'})`);
        continue;
      }
    }
    const creditsBeforeCase = creditLedger?.snapshot().reportedCredits ?? 0;
    creditLedger?.setActiveCase(loaded.manifest.id);
    let record: RawReviewRecord;
    try {
      record = await runEvaluationCase(loaded, {
        root,
        baseline,
        protocol,
        mode: options.mode,
        execution: 'live-provider',
        reviewer: prepared.reviewer,
        adapter: prepared.adapter,
        provider: options.provider,
        model: prepared.model,
        ledger,
        ...(creditLedger ? { creditLedger } : {}),
        ...(options.now ? { now: options.now } : {}),
      });
    } finally {
      creditLedger?.recordCaseCompleted(loaded.manifest.id, creditsBeforeCase);
      creditLedger?.setActiveCase(undefined);
    }
    const file = writeCaseRecord(recordsDir, record);
    records.push(record);
    recordsWritten.push(file);
    log(
      `${loaded.manifest.id}: ${record.status}, ${record.findings.length} finding(s), ` +
      `usage input=${record.usage.inputTokens.status} output=${record.usage.outputTokens.status} ` +
      `requests=${record.usage.requests.status} -> ${path.relative(root, file).split(path.sep).join('/')}`,
    );
    if (creditLedger?.isHalted()) {
      creditHalted = true;
      creditHaltReason = creditLedger.haltReason();
    }
  }

  return {
    root,
    provider: options.provider,
    mode: options.mode,
    model: prepared.model,
    protocol,
    baseline,
    discovery: prepared.discovery,
    profile: prepared.profile,
    reviewer: prepared.reviewer,
    ledger,
    ...(creditLedger ? { creditLedger } : {}),
    creditHalted,
    ...(creditHaltReason ? { creditHaltReason } : {}),
    skippedCaseIds,
    records,
    recordsWritten,
  };
}
