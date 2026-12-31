/**
 * Shared type definitions for the guard module.
 */

import type { ReviewReportV1 } from './review/report';
export type { ReviewReportV1 };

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
  /** Snapshot inventory metadata (#123). Present for units built from a review snapshot. */
  coverageId?: string;
  unitKind?: 'symbol' | 'file';
  /** Old-side path when the old side exists (rename/copy changes, or deletions). */
  oldPath?: string;
  /** New-side path when the new side exists. */
  newPath?: string;
  /** Hunk ids from the snapshot inventory covered by this unit part. */
  hunkIds?: string[];
  /** Inclusive 1-based old-side line range for the symbol, when parsed. */
  oldLineRange?: [number, number];
  /** Inclusive 1-based new-side line range for the symbol, when parsed. */
  newLineRange?: [number, number];
  /** 1-based part number when a large unit was split with overlapping context. */
  part?: number;
  /** Total number of parts for this unit. */
  parts?: number;
}

/** Status of one reviewed input (a changed hunk). */
export type CoverageInputStatus = 'reviewed' | 'excluded' | 'incomplete';

/** A changed hunk tracked by the snapshot inventory. */
export interface CoverageHunk {
  id: string;
  file: string;
  oldPath?: string;
  status: CoverageInputStatus;
  reason?: string;
  unitIds: string[];
}

/** A file explicitly excluded from LLM review, with the reason. */
export interface CoverageExcluded {
  file: string;
  oldPath?: string;
  reason: string;
  hunks: number;
}

/** A unit delivered to and completed by the provider. */
export interface CoverageReviewedUnit {
  unitId: string;
  file: string;
  oldPath?: string;
  symbol: string;
  changeType: SymbolDiffUnit['changeType'];
  kind: 'symbol' | 'file';
  hunkIds: string[];
  part: number;
  parts: number;
}

/** A unit or input that could not be completed, with the reason. */
export interface CoverageIncomplete {
  unitId?: string;
  file?: string;
  oldPath?: string;
  symbol?: string;
  hunkIds: string[];
  reason: string;
}

/**
 * Coverage of the snapshot's textual inputs. Counts describe delivered and
 * completed inputs, not whether their review was correct.
 */
export interface ReviewCoverage {
  complete: boolean;
  counts: {
    totalHunks: number;
    reviewedHunks: number;
    excludedHunks: number;
    incompleteHunks: number;
    totalUnits: number;
    reviewedUnits: number;
    excludedFiles: number;
  };
  hunks: CoverageHunk[];
  excluded: CoverageExcluded[];
  reviewed: CoverageReviewedUnit[];
  incomplete: CoverageIncomplete[];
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
  maxOutputTokensPerCall: number;
  maxTotalOutputTokens: number;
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
  /** Provider-reported subscription credits consumed across requests, when emitted. */
  providerCredits?: number;
  /** Tri-state credit accounting status when a credit-metered provider is used. */
  providerCreditsStatus?: 'reported' | 'unknown' | 'not-applicable';
  /** Number of attempted requests whose credit consumption could not be observed. */
  providerCreditsUnknownRequests?: number;
  /** First failure/omission reason that caused credit consumption to become unknown. */
  providerCreditsUnknownReason?: string;
  /** Output tokens estimated from response text when the provider omitted usage. */
  estimatedOutputTokens?: number;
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
  /** Snapshot diff coverage, present when the review was built from a review snapshot (#123). */
  coverage?: ReviewCoverage;
  /** Present only in --mode correctness; legacy GuardResult fields remain intact. */
  report?: ReviewReportV1;
}

/** Guard configuration (provider, model, etc.). */
export interface GuardConfig {
  /** LLM provider: 'gemini' | 'openai' | 'claude-cli' | 'gemini-cli' | 'kiro-cli' | 'codex-cli' | 'qoder-cli' | 'ollama' */
  provider: 'gemini' | 'openai' | 'claude-cli' | 'gemini-cli' | 'kiro-cli' | 'codex-cli' | 'qoder-cli' | 'ollama';
  /** Model name (e.g. 'gemini-2.0-flash-exp', 'gpt-4o'). */
  model: string;
  /** API key (resolved from env if not set). Only needed for 'gemini' and 'openai' providers. */
  apiKey?: string;
  /** OpenAI-compatible base URL (for openai provider). */
  baseUrl?: string;
}
