/**
 * LLM provider abstraction for guard reviews.
 * Supports Gemini (existing dep), OpenAI-compatible APIs, Ollama and typed CLI
 * adapters (Claude, Gemini, Kiro, Codex). Enforces structured JSON output —
 * never parses free text.
 */

import { ReviewResponseSchema } from './schema';
import {
  CorrectnessEnvelopeSchema,
  buildCorrectnessSystemPrompt,
  buildCorrectnessUserPrompt,
  parseCorrectnessCandidates,
} from './review/correctness';
import type {
  CorrectnessContextPrompt,
  IndexedCorrectnessCandidate,
  RejectedCorrectnessCandidate,
} from './review/correctness';
import type { ReviewSnapshot } from './review/snapshot';
import type { IntentExtraction } from './review/intent';
import {
  VerificationEnvelopeSchema,
  buildVerificationSystemPrompt,
  buildVerificationUserPrompt,
  parseVerificationItems,
  type VerificationPromptFinding,
  type VerificationItem,
  type VerifierRejectedResult,
} from './review/verification';
import {
  getProviderAdapter,
  ProviderError,
} from './providers';
import type {
  ProcessRunner,
  ProviderAdapter,
  ProviderCallResult,
  ProviderDiagnostics,
  ProviderName,
  ProviderPurpose,
  ProviderUsage,
} from './providers';
import type { GuardConfig, GuardRule, ReviewResponse, SymbolDiffUnit } from './types';

/** Maximum number of retry attempts when LLM returns invalid JSON. */
const MAX_RETRIES = 1;

export interface LlmReviewOptions {
  /** Review by default; new profiles can request a different capability-checked purpose. */
  purpose?: ProviderPurpose;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Project root used as the CLI provider's fresh working directory. */
  root?: string;
  /** Apply read-only/non-interactive CLI flags (new profile). */
  restricted?: boolean;
  /** Capability/version discovery before the first call (new profile). */
  validateCapability?: boolean;
  /** Correctness mode requires fresh, read-only, structured sessions. */
  requireReadOnlyFreshSession?: boolean;
  /** Optional pass-specific system prompt override (deep mode passes). */
  systemPrompt?: string;
  /** Injected process runner for deterministic tests. */
  runner?: ProcessRunner;
  /** Injected adapter for fake-adapter tests. */
  adapter?: ProviderAdapter;
  /** Redact sensitive text from prompts before they leave the process. */
  sanitizePrompt?: (text: string, kind: 'system' | 'user') => string;
  /** Called before every provider request, including schema retries. */
  beforeCall?: (info: {
    provider: ProviderName;
    attempt: number;
    systemPrompt: string;
    userPrompt: string;
  }) => void | { maxOutputTokens?: number } | Promise<void | { maxOutputTokens?: number }>;
  onUsage?: (usage: ProviderUsage, outputText?: string, reservedOutputTokens?: number) => void;
  onCallFailed?: (reservedOutputTokens?: number, error?: unknown) => void;
  /**
   * Include every line of each unit's diff. New snapshot-backed reviews split
   * oversized hunks themselves and pass this so nothing is silently truncated.
   */
  fullDiff?: boolean;
  /** R4.b retrieved snapshot context selected for this correctness batch. */
  correctnessContext?: CorrectnessContextPrompt;
  /** R5.a provenance-backed intent/contracts for this correctness batch. */
  intent?: IntentExtraction;
}

export interface LlmReviewCallRecord {
  usage: ProviderUsage;
  diagnostics?: ProviderDiagnostics;
}

export interface LlmReviewDetails {
  response: ReviewResponse;
  calls: LlmReviewCallRecord[];
}

export interface CorrectnessLlmDetails {
  candidates: IndexedCorrectnessCandidate[];
  rejected: RejectedCorrectnessCandidate[];
  calls: LlmReviewCallRecord[];
}

export interface VerificationLlmDetails {
  items: VerificationItem[];
  rejected: VerifierRejectedResult[];
  calls: LlmReviewCallRecord[];
}

function requireFreshReadOnly(
  adapter: ProviderAdapter,
  config: GuardConfig,
  capabilities = adapter.capabilities,
  purpose: ProviderPurpose = 'review',
): void {
  const missing: string[] = [];
  if (purpose === 'verification') {
    if (!capabilities.verification) missing.push('verification');
  } else if (!capabilities.review) {
    missing.push('review');
  }
  if (!capabilities.structuredJson) missing.push('structuredJson');
  if (!capabilities.freshSession) missing.push('freshSession');
  if (!capabilities.readOnly) missing.push('readOnly');
  if (missing.length > 0) {
    throw new ProviderError(
      'missing-capability',
      config.provider,
      `Provider ${config.provider} cannot run a fresh bounded read-only ${purpose} session: missing ${missing.join(', ')}.`,
    );
  }
}

/**
 * Build the system prompt for the guard review.
 */
export function buildSystemPrompt(rules: GuardRule[]): string {
  const rulesText = rules
    .map((r) => `- [${r.id}] (${r.severity}, fixable=${r.fixable}): ${r.description}`)
    .join('\n');

  return [
    'You are a code review tool. Review the provided symbol-level diffs against the rules below.',
    'For each violation found, output a structured JSON object matching the exact schema.',
    '',
    'Rules:',
    rulesText,
    '',
    'Response format (strict JSON, no text before or after):',
    '{',
    '  "violations": [{ "rule_id": "...", "file": "...", "symbol": "...", "line_start": N, "line_end": N, "severity": "...", "confidence": 0.0-1.0, "fixable": bool, "message": "...", "suggested_fix": "...", "evidence": "..." }],',
    '  "status": "pass" | "fail",',
    '  "summary": "..."',
    '}',
    '',
    'IMPORTANT:',
    '- Only flag violations for rules listed above.',
    '- The "fixable" field MUST match the rule definition — do not override it.',
    '- "confidence" reflects how certain you are this is a real violation (0.0-1.0).',
    '- "suggested_fix" is required only when fixable=true.',
    '- "evidence" MUST be the exact line(s) from the changed code that the violation refers to, copied verbatim. Do not paraphrase. A finding with no matching line in the file will be discarded.',
    '- If no violations found, return status "pass" with an empty violations array.',
    '- Return ONLY the JSON object. No markdown, no explanation, no preamble.',
  ].join('\n');
}

/**
 * Build the user prompt with symbol diff units.
 * Exported for deterministic prompt-scope regression tests.
 */
export function buildUserPrompt(units: SymbolDiffUnit[], options: LlmReviewOptions = {}): string {
  const parts: string[] = ['Review these symbol-level changes:\n'];

  for (const unit of units) {
    const partLabel = unit.parts && unit.parts > 1 ? ` [part ${unit.part ?? 1}/${unit.parts}]` : '';
    parts.push(`--- ${unit.file} :: ${unit.symbol} (${unit.changeType})${partLabel} ---`);
    if (unit.oldPath && unit.oldPath !== unit.file) parts.push(`Old path: ${unit.oldPath}`);
    if (unit.oldSignature) parts.push(`Old: ${unit.oldSignature}`);
    if (unit.newSignature) parts.push(`New: ${unit.newSignature}`);
    if (unit.callers.length > 0) parts.push(`Callers: ${unit.callers.join(', ')}`);
    if (unit.callees.length > 0) parts.push(`Callees: ${unit.callees.join(', ')}`);
    parts.push('');
    // Legacy callers keep the historical first-100-line trim. New snapshot
    // reviews pass fullDiff and receive every line of the (already split) unit.
    const diffLines = options.fullDiff
      ? unit.diffText.split('\n')
      : unit.diffText.split('\n').slice(0, 100);
    parts.push(diffLines.join('\n'));
    parts.push('');
  }

  return parts.join('\n');
}

/**
 * Extract JSON from a response that might have text before/after.
 * This handles the exact failure mode from gga: providers prepending
 * acknowledgment text before the actual JSON response.
 */
function extractJson(text: string): string {
  // Try to find a JSON object in the response
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    throw new Error('No JSON object found in response');
  }
  return text.slice(firstBrace, lastBrace + 1);
}

function wrapProviderError(provider: ProviderName, err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err);
  const wrapped = message.includes(`(${provider})`) || message.startsWith(`Provider ${provider}`)
    ? message
    : `Provider call failed (${provider}): ${message}`;
  if (err instanceof ProviderError) {
    return new ProviderError(err.code, provider, wrapped, err.diagnostics);
  }
  return new Error(wrapped);
}

async function prepareAdapter(
  config: GuardConfig,
  options: LlmReviewOptions,
  purpose: ProviderPurpose,
): Promise<ProviderAdapter> {
  let adapter: ProviderAdapter;
  try {
    adapter = options.adapter ?? getProviderAdapter(config.provider, { runner: options.runner });
    adapter.checkCapability(purpose);
    if (purpose === 'verification' && !adapter.capabilities.verification) {
      throw new ProviderError(
        'missing-capability',
        config.provider,
        `Provider ${config.provider} does not support the verification purpose.`,
      );
    }
    if (options.requireReadOnlyFreshSession) {
      requireFreshReadOnly(adapter, config, adapter.capabilities, purpose);
    }

    if (options.validateCapability) {
      const discovery = await adapter.discover({
        signal: options.signal,
        timeoutMs: 3000,
      });
      if (!discovery.available) {
        throw new ProviderError(
          'unavailable',
          config.provider,
          `Provider ${config.provider} is unavailable: ${discovery.reason ?? 'not installed or unsupported'}`,
          { version: discovery.version },
        );
      }
      if (options.requireReadOnlyFreshSession) {
        requireFreshReadOnly(adapter, config, discovery.capabilities ?? adapter.capabilities, purpose);
      }
    }
  } catch (err) {
    throw wrapProviderError(config.provider, err);
  }
  return adapter;
}

async function callAdapter(
  adapter: ProviderAdapter,
  config: GuardConfig,
  request: {
    purpose: ProviderPurpose;
    systemPrompt: string;
    userPrompt: string;
    maxOutputTokens?: number;
    options: LlmReviewOptions;
  },
): Promise<ProviderCallResult> {
  try {
    return await adapter.call({
      purpose: request.purpose,
      systemPrompt: request.systemPrompt,
      userPrompt: request.userPrompt,
      model: config.model,
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      root: request.options.root,
      signal: request.options.signal,
      timeoutMs: request.options.timeoutMs,
      ...(request.maxOutputTokens !== undefined ? { maxOutputTokens: request.maxOutputTokens } : {}),
      restricted: request.options.restricted,
    });
  } catch (err) {
    throw wrapProviderError(config.provider, err);
  }
}

/**
 * Run the LLM review and return the validated response plus per-call usage.
 * Retries once on validation failure with a correction prompt.
 */
export async function runLlmReviewWithDetails(
  config: GuardConfig,
  rules: GuardRule[],
  units: SymbolDiffUnit[],
  options: LlmReviewOptions = {},
): Promise<LlmReviewDetails> {
  const purpose: ProviderPurpose = options.purpose ?? 'review';
  const adapter = await prepareAdapter(config, options, purpose);

  const rawSystemPrompt = buildSystemPrompt(rules);
  const systemPrompt = options.sanitizePrompt
    ? options.sanitizePrompt(rawSystemPrompt, 'system')
    : rawSystemPrompt;
  const userPromptBase = buildUserPrompt(units, options);

  let lastError: string | null = null;
  const calls: LlmReviewCallRecord[] = [];

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (options.signal?.aborted) {
      throw new ProviderError(
        'cancelled',
        config.provider,
        `Provider call cancelled (${config.provider}).`,
      );
    }

    const rawPrompt = attempt === 0
      ? userPromptBase
      : `${userPromptBase}\n\n[RETRY: Your last response didn't match the required schema. Error: ${lastError}. Return ONLY valid JSON matching the schema.]`;
    const prompt = options.sanitizePrompt
      ? options.sanitizePrompt(rawPrompt, 'user')
      : rawPrompt;

    const budget = options.beforeCall
      ? await options.beforeCall({
          provider: config.provider,
          attempt,
          systemPrompt,
          userPrompt: prompt,
        })
      : undefined;
    const reservedOutputTokens = budget && typeof budget === 'object'
      ? budget.maxOutputTokens
      : undefined;

    let callResult: ProviderCallResult;
    try {
      callResult = await callAdapter(adapter, config, {
        purpose,
        systemPrompt,
        userPrompt: prompt,
        ...(reservedOutputTokens !== undefined ? { maxOutputTokens: reservedOutputTokens } : {}),
        options,
      });
    } catch (err) {
      options.onCallFailed?.(reservedOutputTokens, err);
      throw err instanceof Error ? err : new Error(String(err));
    }

    calls.push({
      usage: callResult.usage,
      diagnostics: callResult.diagnostics,
    });
    options.onUsage?.(callResult.usage, callResult.text, reservedOutputTokens);

    const rawResponse = callResult.text;

    // Extract and validate JSON
    try {
      const jsonStr = extractJson(rawResponse);
      const parsed = JSON.parse(jsonStr);
      const result = ReviewResponseSchema.safeParse(parsed);

      if (result.success) {
        // Enforce: fixable field must match the rule definition
        for (const violation of result.data.violations) {
          const rule = rules.find((r) => r.id === violation.rule_id);
          if (rule) {
            violation.fixable = rule.fixable;
          }
        }
        return { response: result.data, calls };
      }

      lastError = result.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ');
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  // All retries exhausted
  throw new Error(
    `LLM response failed schema validation after ${MAX_RETRIES + 1} attempts (provider ${config.provider}): ${lastError}. ` +
      `The provider answered with something other than a review; guard needs the JSON schema from its prompt. ` +
      `Set SKANNR_GUARD_PROVIDER to another provider to avoid this one.`,
  );
}

/**
 * Run the LLM review and return a validated response.
 * Retries once on validation failure with a correction prompt.
 */
export async function runLlmReview(
  config: GuardConfig,
  rules: GuardRule[],
  units: SymbolDiffUnit[],
  options: LlmReviewOptions = {},
): Promise<ReviewResponse> {
  const result = await runLlmReviewWithDetails(config, rules, units, options);
  return result.response;
}

/**
 * Run the correctness review over a captured snapshot. Only structured
 * candidates from the fixed rubric/schema are accepted; status, IDs, evidence
 * labels and verdict are assigned by the runner. The adapter must support a
 * fresh, read-only, structured session.
 */
export async function runCorrectnessReviewWithDetails(
  config: GuardConfig,
  units: SymbolDiffUnit[],
  snapshot: ReviewSnapshot,
  options: LlmReviewOptions = {},
): Promise<CorrectnessLlmDetails> {
  const adapter = await prepareAdapter(config, options, 'review');
  requireFreshReadOnly(adapter, config);

  const rawSystemPrompt = options.systemPrompt ?? buildCorrectnessSystemPrompt();
  const systemPrompt = options.sanitizePrompt
    ? options.sanitizePrompt(rawSystemPrompt, 'system')
    : rawSystemPrompt;
  const userPromptBase = buildCorrectnessUserPrompt(units, snapshot, options.correctnessContext, options.intent);

  let lastError: string | null = null;
  const calls: LlmReviewCallRecord[] = [];

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (options.signal?.aborted) {
      throw new ProviderError(
        'cancelled',
        config.provider,
        `Provider call cancelled (${config.provider}).`,
      );
    }

    const rawPrompt = attempt === 0
      ? userPromptBase
      : `${userPromptBase}\n\n[RETRY: Your last response didn't match the required correctness schema. Error: ${lastError}. Return ONLY valid JSON matching the schema.]`;
    const prompt = options.sanitizePrompt
      ? options.sanitizePrompt(rawPrompt, 'user')
      : rawPrompt;

    const budget = options.beforeCall
      ? await options.beforeCall({
          provider: config.provider,
          attempt,
          systemPrompt,
          userPrompt: prompt,
        })
      : undefined;
    const reservedOutputTokens = budget && typeof budget === 'object'
      ? budget.maxOutputTokens
      : undefined;

    let callResult: ProviderCallResult;
    try {
      callResult = await callAdapter(adapter, config, {
        purpose: 'review',
        systemPrompt,
        userPrompt: prompt,
        ...(reservedOutputTokens !== undefined ? { maxOutputTokens: reservedOutputTokens } : {}),
        options: { ...options, restricted: options.restricted ?? true },
      });
    } catch (err) {
      options.onCallFailed?.(reservedOutputTokens, err);
      throw err;
    }

    calls.push({ usage: callResult.usage, diagnostics: callResult.diagnostics });
    options.onUsage?.(callResult.usage, callResult.text, reservedOutputTokens);

    try {
      const jsonStr = extractJson(callResult.text);
      const parsed = JSON.parse(jsonStr);
      const envelope = CorrectnessEnvelopeSchema.safeParse(parsed);
      if (envelope.success) {
        const parsedCandidates = parseCorrectnessCandidates(envelope.data.candidates);
        return {
          candidates: parsedCandidates.valid,
          rejected: parsedCandidates.rejected,
          calls,
        };
      }
      lastError = envelope.error.issues
        .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
        .join('; ');
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  throw new Error(
    `Correctness review response failed schema validation after ${MAX_RETRIES + 1} attempts (provider ${config.provider}): ${lastError}. ` +
      `The provider must return the correctness JSON schema from its prompt.`,
  );
}


/**
 * Run the independent semantic verification session over snapshot-validated
 * findings. The verifier may only return the limited refutation protocol;
 * runner-owned status/attribution fields are rejected by the parser.
 */
export async function runVerificationReviewWithDetails(
  config: GuardConfig,
  findings: VerificationPromptFinding[],
  snapshot: ReviewSnapshot,
  options: LlmReviewOptions = {},
): Promise<VerificationLlmDetails> {
  const adapter = await prepareAdapter(config, { ...options, purpose: 'verification' }, 'verification');
  requireFreshReadOnly(adapter, config, adapter.capabilities, 'verification');

  const rawSystemPrompt = buildVerificationSystemPrompt();
  const systemPrompt = options.sanitizePrompt
    ? options.sanitizePrompt(rawSystemPrompt, 'system')
    : rawSystemPrompt;
  const userPromptBase = buildVerificationUserPrompt(findings, snapshot, options.intent);

  let lastError: string | null = null;
  const calls: LlmReviewCallRecord[] = [];

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (options.signal?.aborted) {
      throw new ProviderError(
        'cancelled',
        config.provider,
        `Provider call cancelled (${config.provider}).`,
      );
    }

    const rawPrompt = attempt === 0
      ? userPromptBase
      : `${userPromptBase}\n\n[RETRY: Your last response didn't match the required verification schema. Error: ${lastError}. Return ONLY valid JSON matching the schema.]`;
    const prompt = options.sanitizePrompt
      ? options.sanitizePrompt(rawPrompt, 'user')
      : rawPrompt;

    const budget = options.beforeCall
      ? await options.beforeCall({
          provider: config.provider,
          attempt,
          systemPrompt,
          userPrompt: prompt,
        })
      : undefined;
    const reservedOutputTokens = budget && typeof budget === 'object'
      ? budget.maxOutputTokens
      : undefined;

    let callResult: ProviderCallResult;
    try {
      callResult = await callAdapter(adapter, config, {
        purpose: 'verification',
        systemPrompt,
        userPrompt: prompt,
        ...(reservedOutputTokens !== undefined ? { maxOutputTokens: reservedOutputTokens } : {}),
        options: { ...options, restricted: options.restricted ?? true },
      });
    } catch (err) {
      options.onCallFailed?.(reservedOutputTokens, err);
      throw err;
    }

    calls.push({ usage: callResult.usage, diagnostics: callResult.diagnostics });
    options.onUsage?.(callResult.usage, callResult.text, reservedOutputTokens);

    try {
      const jsonStr = extractJson(callResult.text);
      const parsed = JSON.parse(jsonStr);
      const envelope = VerificationEnvelopeSchema.safeParse(parsed);
      if (envelope.success) {
        const parsedItems = parseVerificationItems(envelope.data.verifications);
        return {
          items: parsedItems.items,
          rejected: parsedItems.rejected,
          calls,
        };
      }
      lastError = envelope.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ');
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  throw new Error(
    `Verification response failed schema validation after ${MAX_RETRIES + 1} attempts (provider ${config.provider}): ${lastError}. ` +
      `The provider must return the verification JSON schema from its prompt.`,
  );
}
