/**
 * Shared type definitions for the guard module.
 */

/** Severity levels for rules and violations. */
export type Severity = 'low' | 'medium' | 'high' | 'critical';

/** A team-defined review rule. */
export interface GuardRule {
  id: string;
  description: string;
  severity: Severity;
  fixable: boolean;
  category: string;
}

/** A single symbol-level diff unit sent to the LLM for review. */
export interface SymbolDiffUnit {
  file: string;
  symbol: string;
  changeType: 'added' | 'modified' | 'deleted';
  oldSignature?: string;
  newSignature?: string;
  callers: string[];
  callees: string[];
  diffText: string;
}

/** Where a violation came from: the LLM reviewer or a deterministic scanner. */
export type ViolationSource = 'llm' | 'gitleaks' | 'semgrep' | 'osv-scanner';

/** A violation found by the review. */
export interface Violation {
  rule_id: string;
  file: string;
  symbol: string;
  line_start: number;
  line_end: number;
  severity: Severity;
  confidence: number;
  fixable: boolean;
  message: string;
  suggested_fix?: string;
  /** Verbatim line(s) from the file that the violation flags. Used to verify the finding. */
  evidence?: string;
  /** Set by the evidence verifier when the quote was found in the file. */
  evidence_verified?: boolean;
  /** Who produced the finding. Set by the runner, never taken from LLM output. */
  source?: ViolationSource;
}

/** Which deterministic scanners ran, and which were skipped and why. */
export interface ScannerReport {
  ran: string[];
  skipped: Array<{ name: string; reason: string }>;
}

/** The structured response contract from the LLM. */
export interface ReviewResponse {
  violations: Violation[];
  status: 'pass' | 'fail';
  summary: string;
}

/** Bounded budget for the opt-in review profile. */
export interface ReviewBudgets {
  maxInputTokensPerCall: number;
  maxTotalInputTokens: number;
  maxRequests: number;
  timeoutMs: number;
  maxParallel: number;
}

/** Truthful accounting of request estimates vs provider-reported usage. */
export interface ReviewUsageSummary {
  requests: number;
  /** Estimated input tokens for requests attempted (chars / 4). */
  estimatedInputTokens: number;
  /** True when at least one provider call returned actual token usage. */
  providerUsageAvailable: boolean;
  /** True when every provider call returned actual token usage. */
  providerUsageComplete: boolean;
  providerInputTokens?: number;
  providerOutputTokens?: number;
  source: 'provider' | 'mixed' | 'estimated' | 'none';
  note: string;
}

/** Metadata present only when the opt-in review profile is active. */
export interface ReviewMetadata {
  profile: 'standard';
  privacy: 'standard' | 'offline';
  provider: GuardConfig['provider'];
  transport: 'local' | 'subscription' | 'byok';
  remoteSourceTransfer: boolean;
  privacyDisclosure: string;
  budgets: ReviewBudgets;
  usage: ReviewUsageSummary;
  /** Files excluded from model input, with the reason. */
  excluded?: Array<{ file: string; reason: string }>;
}

/** Result of a full guard run. */
export interface GuardResult {
  response: ReviewResponse;
  rulesUsed: GuardRule[];
  symbolsReviewed: number;
  durationMs: number;
  /** Present when scanners were attempted for this review. */
  scanners?: ScannerReport;
  /** `llm` when a model reviewed the change; `scanners-only` when only the deterministic scanners ran. */
  reviewMode: 'llm' | 'scanners-only';
  /** Present only when the opt-in review profile is active; legacy output is unchanged. */
  review?: ReviewMetadata;
}

/** Guard configuration (provider, model, etc.). */
export interface GuardConfig {
  /** LLM provider: 'gemini' | 'openai' | 'claude-cli' | 'gemini-cli' | 'kiro-cli' | 'codex-cli' | 'ollama' */
  provider: 'gemini' | 'openai' | 'claude-cli' | 'gemini-cli' | 'kiro-cli' | 'codex-cli' | 'ollama';
  /** Model name (e.g. 'gemini-2.0-flash-exp', 'gpt-4o'). */
  model: string;
  /** API key (resolved from env if not set). Only needed for 'gemini' and 'openai' providers. */
  apiKey?: string;
  /** OpenAI-compatible base URL (for openai provider). */
  baseUrl?: string;
}
