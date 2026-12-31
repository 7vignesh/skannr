/**
 * Versioned ReviewReportV1 contract and deterministic verdict/completeness
 * derivation (R3.b / #119).
 *
 * The model never supplies report status, IDs or attribution. The runner owns
 * completeness, verdict, evidence-validity labeling and exit-code mapping.
 * Evidence that matches the snapshot is NOT semantic confirmation; semantic
 * confirmation remains "not_performed" until R5.
 */

import { z } from 'zod';
import { SeveritySchema } from '../schema';
import type {
  CoverageExcluded,
  CoverageHunk,
  GuardConfig,
  ReviewCoverage,
  ReviewMetadata,
  ReviewUsageSummary,
  ScannerReport,
  Violation,
} from '../types';
import {
  CORRECTNESS_CATEGORIES,
  CorrectnessCandidateSchema,
  type CorrectnessFinding,
  type RejectedCorrectnessCandidate,
} from './correctness';
import type { ContextRetrievalMetadata } from './context-plan';
import type { ContextBrokerInventory } from './context-broker';
import { ContextBrokerInventorySchema } from './context-broker';
import { DeepReportMetadataSchema, type DeepReportMetadata } from './deep';
import { IntentExtractionSchema, type IntentExtraction } from './intent';
import {
  EVIDENCE_TIERS,
  FINDING_ATTRIBUTIONS,
  SEMANTIC_VERIFICATION_STATUSES,
  isBlockingRegression,
  type CausalCluster,
  type SemanticVerificationStatus,
  type VerifierRejectedResult,
} from './verification';
import type { ReviewSnapshot } from './snapshot';

export const REVIEW_REPORT_SCHEMA_VERSION = 1 as const;

export type ReviewCompleteness = 'complete' | 'partial' | 'unavailable';
export type ReviewVerdict = 'pass' | 'changes_required' | 'needs_review';

export interface ReviewReportBase {
  kind: 'commit' | 'tree';
  ref?: string;
  sha?: string;
  treeSha: string;
}

export interface ReviewReportHead {
  kind: 'commit' | 'index';
  sha?: string;
  treeSha: string;
}

export interface ReviewReportModel {
  status: 'not_called' | 'completed' | 'partial' | 'unavailable';
  error?: string;
}

export type ReviewReportSemanticState = 'not_performed' | 'performed' | 'partial' | 'unavailable';

export interface ReviewReportSemanticVerifier {
  attempted: boolean;
  completed: boolean;
  unavailableReason?: string;
  requests: number;
  counts: Record<SemanticVerificationStatus, number>;
  rejectedResults: VerifierRejectedResult[];
  limitations: string[];
}

export interface ReviewReportVerification {
  evidence: 'snapshot_validated' | 'not_applicable';
  semantic: ReviewReportSemanticState;
  note: string;
  verifier?: ReviewReportSemanticVerifier;
}

export interface ReviewReportScannerResults {
  report: ScannerReport;
  findings: Violation[];
}

export interface PromptDiagnostic {
  sequence: number;
  purpose: 'review' | 'verification';
  mode: 'correctness' | 'deep' | 'rules';
  passKind?: string;
  batchIndex?: number;
  findings?: number;
  units?: number;
  unitKeys?: string[];
  systemPromptTokens: number;
  basePromptTokens?: number;
  userPromptTokens: number;
  contextTokens?: number;
  contextSpans?: number;
  contextSpanKeys?: string[];
  totalInputTokens: number;
  timeoutMs?: number;
  remainingBudgetMs?: number;
  durationMs?: number;
  status: 'completed' | 'failed';
  failureReason?: string;
}

export interface ReviewReportV1 {
  schemaVersion: 1;
  /** Alias kept alongside schemaVersion for report consumers. */
  version: 1;
  kind: 'staged' | 'range';
  base: ReviewReportBase;
  head: ReviewReportHead;
  manifestDigest: string;
  hunkDispositions: CoverageHunk[];
  excludedFiles: CoverageExcluded[];
  completeness: ReviewCompleteness;
  completenessReason: string;
  verdict: ReviewVerdict;
  verdictReason: string;
  findings: CorrectnessFinding[];
  rejectedCandidates: RejectedCorrectnessCandidate[];
  deduplicatedCandidates: number;
  scannerResults: ReviewReportScannerResults;
  verification: ReviewReportVerification;
  usage: ReviewUsageSummary;
  requests: number;
  durationMs: number;
  model: ReviewReportModel;
  review?: ReviewMetadata;
  /** R4.b snapshot-only retrieved context spans, labels and budget usage (optional). */
  retrieval?: ContextRetrievalMetadata;
  /** R5.a provenance-backed intent/behavioural contracts when intent sources were supplied. */
  intent?: IntentExtraction;
  /** R5.b causal clusters grouping normalized findings while preserving distinct issues. */
  clusters?: CausalCluster[];
  /** R6.b deep-mode pass routing, execution coverage and termination metadata. */
  deep?: DeepReportMetadata;
  /** R6.a snapshot-only context broker request/result inventory (deep mode). */
  contextBroker?: ContextBrokerInventory;
  /** Actual per-request prompt composition diagnostics for correctness/deep requests. */
  promptDiagnostics?: PromptDiagnostic[];
}

export const ReviewVerdictSchema = z.enum(['pass', 'changes_required', 'needs_review']);
export const ReviewCompletenessSchema = z.enum(['complete', 'partial', 'unavailable']);

const CorrectnessFindingSchema = CorrectnessCandidateSchema.extend({
  id: z.string().min(1),
  snapshot: z.object({
    path: z.string().min(1),
    side: z.enum(['old', 'new']),
    digest: z.string().regex(/^[0-9a-f]{64}$/),
    lineStart: z.number().int().positive(),
    lineEnd: z.number().int().positive(),
    excerpt: z.string().min(1),
  }).strict(),
  source: z.literal('model'),
  evidenceStatus: z.literal('snapshot_validated'),
  semanticConfirmation: z.enum([...SEMANTIC_VERIFICATION_STATUSES, 'not_performed']),
  verificationStatus: z.enum(SEMANTIC_VERIFICATION_STATUSES).optional(),
  attribution: z.enum(FINDING_ATTRIBUTIONS).optional(),
  evidenceTier: z.enum(EVIDENCE_TIERS).optional(),
  verification: z.object({
    status: z.enum(SEMANTIC_VERIFICATION_STATUSES),
    attribution: z.enum(FINDING_ATTRIBUTIONS),
    evidenceTier: z.enum(EVIDENCE_TIERS),
    evidenceTiers: z.array(z.enum(EVIDENCE_TIERS)),
    rationale: z.string().min(1),
    verifier: z.enum(['independent', 'unavailable']),
    evidenceValid: z.boolean(),
    limitations: z.array(z.string()),
  }).strict().optional(),
  clusterId: z.string().min(1).optional(),
}).strict();

const RejectedCandidateSchema = z.object({
  index: z.number().int().nonnegative(),
  stage: z.enum(['schema', 'snapshot']),
  code: z.enum([
    'invalid_schema',
    'path_not_changed',
    'path_not_reviewed',
    'digest_mismatch',
    'line_range_invalid',
    'excerpt_mismatch',
  ]),
  reason: z.string().min(1),
  title: z.string().optional(),
  file: z.string().optional(),
  lineStart: z.number().optional(),
  lineEnd: z.number().optional(),
}).strict();

const CoverageHunkSchema = z.object({
  id: z.string().min(1),
  file: z.string().min(1),
  oldPath: z.string().optional(),
  status: z.enum(['reviewed', 'excluded', 'incomplete']),
  reason: z.string().optional(),
  unitIds: z.array(z.string()),
}).strict();

const ExcludedFileSchema = z.object({
  file: z.string().min(1),
  oldPath: z.string().optional(),
  reason: z.string().min(1),
  hunks: z.number().int().nonnegative(),
}).strict();

const ViolationReportSchema = z.object({
  rule_id: z.string().min(1),
  file: z.string().min(1),
  symbol: z.string(),
  line_start: z.number().int().nonnegative(),
  line_end: z.number().int().nonnegative(),
  severity: SeveritySchema,
  confidence: z.number().min(0).max(1),
  fixable: z.boolean(),
  message: z.string().min(1),
  suggested_fix: z.string().optional(),
  evidence: z.string().optional(),
  evidence_verified: z.boolean().optional(),
  source: z.enum(['llm', 'gitleaks', 'semgrep', 'osv-scanner']).optional(),
}).passthrough();

const UsageSchema = z.object({
  requests: z.number().int().nonnegative(),
  estimatedInputTokens: z.number().int().nonnegative(),
  providerUsageAvailable: z.boolean(),
  providerUsageComplete: z.boolean(),
  providerInputTokens: z.number().nonnegative().optional(),
  providerOutputTokens: z.number().nonnegative().optional(),
  providerCredits: z.number().nonnegative().optional(),
  providerCreditsStatus: z.enum(['reported', 'unknown', 'not-applicable']).optional(),
  providerCreditsUnknownRequests: z.number().int().nonnegative().optional(),
  providerCreditsUnknownReason: z.string().min(1).optional(),
  estimatedOutputTokens: z.number().nonnegative().optional(),
  source: z.enum(['provider', 'mixed', 'estimated', 'none']),
  note: z.string(),
}).strict();

const CausalClusterSchema = z.object({
  id: z.string().min(1),
  causalBehavior: z.string().min(1),
  trigger: z.string().min(1),
  category: z.string().min(1),
  findingIds: z.array(z.string().min(1)),
  evidence: z.array(z.object({
    path: z.string().min(1),
    side: z.enum(['old', 'new']),
    digest: z.string().regex(/^[0-9a-f]{64}$/),
    lineStart: z.number().int().positive(),
    lineEnd: z.number().int().positive(),
    excerpt: z.string().min(1),
  }).strict()),
  statuses: z.array(z.enum(SEMANTIC_VERIFICATION_STATUSES)),
}).strict();

const PromptDiagnosticSchema = z.object({
  sequence: z.number().int().positive(),
  purpose: z.enum(['review', 'verification']),
  mode: z.enum(['correctness', 'deep', 'rules']),
  passKind: z.string().min(1).optional(),
  batchIndex: z.number().int().nonnegative().optional(),
  findings: z.number().int().nonnegative().optional(),
  units: z.number().int().nonnegative().optional(),
  unitKeys: z.array(z.string()).optional(),
  systemPromptTokens: z.number().int().nonnegative(),
  basePromptTokens: z.number().int().nonnegative().optional(),
  userPromptTokens: z.number().int().nonnegative(),
  contextTokens: z.number().int().nonnegative().optional(),
  contextSpans: z.number().int().nonnegative().optional(),
  contextSpanKeys: z.array(z.string()).optional(),
  totalInputTokens: z.number().int().nonnegative(),
  timeoutMs: z.number().int().positive().optional(),
  remainingBudgetMs: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  status: z.enum(['completed', 'failed']),
  failureReason: z.string().min(1).optional(),
}).strict();

const RetrievalMetadataSchema = z.object({
  version: z.literal('r4-context-plan-v1'),
  groups: z.array(z.unknown()),
  spans: z.array(z.unknown()),
  unresolved: z.array(z.unknown()),
  budget: z.unknown(),
  index: z.array(z.unknown()),
  fileGraph: z.unknown(),
  prompt: z.unknown().optional(),
}).strict();

/** Strict schema for consumers and regression tests of review-report-v1. */
export const ReviewReportV1Schema = z.object({
  schemaVersion: z.literal(1),
  version: z.literal(1),
  kind: z.enum(['staged', 'range']),
  base: z.object({
    kind: z.enum(['commit', 'tree']),
    ref: z.string().optional(),
    sha: z.string().optional(),
    treeSha: z.string().min(1),
  }).strict(),
  head: z.object({
    kind: z.enum(['commit', 'index']),
    sha: z.string().optional(),
    treeSha: z.string().min(1),
  }).strict(),
  manifestDigest: z.string().min(1),
  hunkDispositions: z.array(CoverageHunkSchema),
  excludedFiles: z.array(ExcludedFileSchema),
  completeness: ReviewCompletenessSchema,
  completenessReason: z.string().min(1),
  verdict: ReviewVerdictSchema,
  verdictReason: z.string().min(1),
  findings: z.array(CorrectnessFindingSchema),
  rejectedCandidates: z.array(RejectedCandidateSchema),
  deduplicatedCandidates: z.number().int().nonnegative(),
  scannerResults: z.object({
    report: z.object({
      ran: z.array(z.string()),
      skipped: z.array(z.object({ name: z.string(), reason: z.string() }).strict()),
    }).strict(),
    findings: z.array(ViolationReportSchema),
  }).strict(),
  verification: z.object({
    evidence: z.enum(['snapshot_validated', 'not_applicable']),
    semantic: z.enum(['not_performed', 'performed', 'partial', 'unavailable']),
    note: z.string().min(1),
    verifier: z.object({
      attempted: z.boolean(),
      completed: z.boolean(),
      unavailableReason: z.string().optional(),
      requests: z.number().int().nonnegative(),
      counts: z.object({
        confirmed: z.number().int().nonnegative(),
        probable: z.number().int().nonnegative(),
        rejected: z.number().int().nonnegative(),
        pre_existing: z.number().int().nonnegative(),
        needs_clarification: z.number().int().nonnegative(),
        unverified: z.number().int().nonnegative(),
      }).strict(),
      rejectedResults: z.array(z.object({
        index: z.number().int().nonnegative(),
        findingId: z.string().optional(),
        code: z.enum(['invalid_schema', 'forged_status', 'fabricated_evidence', 'duplicate']),
        reason: z.string().min(1),
      }).strict()),
      limitations: z.array(z.string()),
    }).strict().optional(),
  }).strict(),
  usage: UsageSchema,
  requests: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
  model: z.object({
    status: z.enum(['not_called', 'completed', 'partial', 'unavailable']),
    error: z.string().optional(),
  }).strict(),
  review: z.unknown().optional(),
  retrieval: RetrievalMetadataSchema.optional(),
  intent: IntentExtractionSchema.optional(),
  clusters: z.array(CausalClusterSchema).optional(),
  deep: DeepReportMetadataSchema.optional(),
  contextBroker: ContextBrokerInventorySchema.optional(),
  promptDiagnostics: z.array(PromptDiagnosticSchema).optional(),
}).strict();

export const VERIFICATION_NOTE =
  'Snapshot validation confirms only that the cited path, digest, line range and excerpt exist in the immutable captured snapshot. ' +
  'It is not semantic confirmation; independent semantic verification is not performed in R3.';

/** Same deterministic threshold legacy Guard uses for scanner/rule blockers. */
export function isBlockingViolation(v: Violation): boolean {
  return v.confidence >= 0.7 && (v.severity === 'high' || v.severity === 'critical');
}

export function buildReportRefs(snapshot: ReviewSnapshot): {
  base: ReviewReportBase;
  head: ReviewReportHead;
} {
  const id = snapshot.identity;
  if (snapshot.mode === 'range') {
    return {
      base: {
        kind: 'commit',
        ...(id.baseRef ? { ref: id.baseRef } : {}),
        ...(id.mergeBaseSha ? { sha: id.mergeBaseSha } : {}),
        treeSha: id.oldTreeSha,
      },
      head: {
        kind: 'commit',
        ...(id.headSha ? { sha: id.headSha } : {}),
        treeSha: id.newTreeSha,
      },
    };
  }
  return {
    base: {
      kind: id.headSha ? 'commit' : 'tree',
      ...(id.headSha ? { sha: id.headSha } : {}),
      treeSha: id.oldTreeSha,
    },
    head: {
      kind: 'index',
      treeSha: id.indexTreeSha ?? id.newTreeSha,
    },
  };
}

export interface DeriveCompletenessInput {
  coverage?: ReviewCoverage;
  hadReviewableUnits: boolean;
  reviewedUnits: number;
  modelError?: string;
}

export function deriveCompleteness(input: DeriveCompletenessInput): {
  completeness: ReviewCompleteness;
  reason: string;
} {
  const { coverage, hadReviewableUnits, reviewedUnits, modelError } = input;

  if (!hadReviewableUnits) {
    if (coverage && !coverage.complete) {
      return {
        completeness: 'unavailable',
        reason: `No reviewable model units completed and ${coverage.counts.incompleteHunks} hunk(s) could not be assigned.`,
      };
    }
    return {
      completeness: 'complete',
      reason: 'No reviewable model units were required for this snapshot (all changes excluded or empty).',
    };
  }

  if (modelError) {
    if (reviewedUnits === 0) {
      return {
        completeness: 'unavailable',
        reason: `Model review unavailable and no model units completed: ${modelError}`,
      };
    }
    return {
      completeness: 'partial',
      reason: `Model review completed ${reviewedUnits} unit(s) before/after an error: ${modelError}`,
    };
  }

  if (!coverage) {
    return {
      completeness: reviewedUnits > 0 ? 'complete' : 'unavailable',
      reason: reviewedUnits > 0
        ? 'All reviewable units completed.'
        : 'Snapshot coverage is unavailable.',
    };
  }

  if (coverage.complete) {
    return {
      completeness: 'complete',
      reason: `All ${coverage.counts.reviewedUnits}/${coverage.counts.totalUnits} reviewable unit(s) and ${coverage.counts.reviewedHunks}/${coverage.counts.totalHunks} hunk(s) were reviewed (${coverage.counts.excludedHunks} excluded hunk(s) do not count as incomplete).`,
    };
  }

  if (reviewedUnits === 0) {
    return {
      completeness: 'unavailable',
      reason: `No model units completed (${coverage.counts.incompleteHunks} incomplete hunk(s)).`,
    };
  }

  return {
    completeness: 'partial',
    reason: `Only ${coverage.counts.reviewedUnits}/${coverage.counts.totalUnits} reviewable unit(s) completed; ${coverage.counts.incompleteHunks} hunk(s) remain incomplete.`,
  };
}

export interface DeriveVerdictInput {
  scannerFindings: Violation[];
  findingsCount: number;
  rejectedCandidates: number;
  completeness: ReviewCompleteness;
  modelError?: string;
  /** R5.b verified findings; when present, rejected/pre-existing findings do not require action. */
  verifiedFindings?: CorrectnessFinding[];
  /** Optional precomputed count of blocking confirmed regressions. */
  blockingRegressions?: number;
}

export function deriveVerdict(input: DeriveVerdictInput): {
  verdict: ReviewVerdict;
  reason: string;
} {
  const blockers = input.scannerFindings.filter(isBlockingViolation);
  if (blockers.length > 0) {
    return {
      verdict: 'changes_required',
      reason: `Deterministic scanner blocker(s): ${blockers.length} high/critical finding(s) with confidence >= 0.7.`,
    };
  }

  const verified = input.verifiedFindings;
  const blockingCount = input.blockingRegressions
    ?? (verified ? verified.filter(isBlockingRegression).length : 0);
  if (blockingCount > 0) {
    return {
      verdict: 'changes_required',
      reason: `Confirmed consequential regression(s): ${blockingCount} high/critical introduced/worsened finding(s) with exact snapshot evidence.`,
    };
  }

  const uncertain: string[] = [];
  if (input.completeness !== 'complete') {
    uncertain.push(`completeness is ${input.completeness}`);
  }
  if (input.modelError) {
    uncertain.push(`model error: ${input.modelError}`);
  }
  if (input.rejectedCandidates > 0) {
    uncertain.push(`${input.rejectedCandidates} candidate(s) were rejected`);
  }
  if (verified) {
    const actionable = verified.filter((finding) => {
      const status = finding.verification?.status ?? finding.verificationStatus ?? finding.semanticConfirmation;
      return status !== 'rejected' && status !== 'pre_existing';
    });
    if (actionable.length > 0) {
      const counts = new Map<string, number>();
      for (const finding of actionable) {
        const status = finding.verification?.status ?? finding.verificationStatus ?? finding.semanticConfirmation;
        counts.set(status, (counts.get(status) ?? 0) + 1);
      }
      const detail = Array.from(counts.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([status, count]) => `${count} ${status}`)
        .join(', ');
      uncertain.push(`${actionable.length} correctness finding(s) require review (${detail})`);
    }
  } else if (input.findingsCount > 0) {
    uncertain.push(`${input.findingsCount} correctness finding(s) are evidence-validated but not semantically confirmed`);
  }

  if (uncertain.length > 0) {
    return {
      verdict: 'needs_review',
      reason: `No deterministic blocker, but review requires human review: ${uncertain.join('; ')}.`,
    };
  }

  return {
    verdict: 'pass',
    reason: 'Complete review with no blocker detected. Pass means no blocker was detected; it does not claim semantic confirmation.',
  };
}

export function deriveModelStatus(input: {
  hadReviewableUnits: boolean;
  reviewedUnits: number;
  modelError?: string;
}): ReviewReportModel {
  if (!input.hadReviewableUnits) return { status: 'not_called' };
  if (!input.modelError) return input.reviewedUnits > 0 ? { status: 'completed' } : { status: 'not_called' };
  if (input.reviewedUnits === 0) {
    return { status: 'unavailable', error: input.modelError };
  }
  return { status: 'partial', error: input.modelError };
}

export function exitCodeForVerdict(verdict: ReviewVerdict): 0 | 1 | 2 {
  switch (verdict) {
    case 'pass':
      return 0;
    case 'changes_required':
      return 1;
    case 'needs_review':
      return 2;
  }
}

export interface BuildReviewReportInput {
  snapshot: ReviewSnapshot;
  coverage?: ReviewCoverage;
  hunkDispositions: CoverageHunk[];
  excludedFiles: CoverageExcluded[];
  completeness: ReviewCompleteness;
  completenessReason: string;
  verdict: ReviewVerdict;
  verdictReason: string;
  findings: CorrectnessFinding[];
  rejectedCandidates: RejectedCorrectnessCandidate[];
  deduplicatedCandidates: number;
  scannerReport?: ScannerReport;
  scannerFindings: Violation[];
  usage: ReviewUsageSummary;
  durationMs: number;
  model: ReviewReportModel;
  review?: ReviewMetadata;
  retrieval?: ContextRetrievalMetadata;
  intent?: IntentExtraction;
  verification?: ReviewReportVerification;
  clusters?: CausalCluster[];
  deep?: DeepReportMetadata;
  contextBroker?: ContextBrokerInventory;
  promptDiagnostics?: PromptDiagnostic[];
}

export function buildReviewReport(input: BuildReviewReportInput): ReviewReportV1 {
  const refs = buildReportRefs(input.snapshot);
  const report: ReviewReportV1 = {
    schemaVersion: REVIEW_REPORT_SCHEMA_VERSION,
    version: REVIEW_REPORT_SCHEMA_VERSION,
    kind: input.snapshot.mode,
    base: refs.base,
    head: refs.head,
    manifestDigest: input.snapshot.identity.manifestDigest,
    hunkDispositions: input.hunkDispositions.map((h) => ({ ...h, unitIds: [...h.unitIds] })),
    excludedFiles: input.excludedFiles.map((e) => ({ ...e })),
    completeness: input.completeness,
    completenessReason: input.completenessReason,
    verdict: input.verdict,
    verdictReason: input.verdictReason,
    findings: input.findings,
    rejectedCandidates: input.rejectedCandidates,
    deduplicatedCandidates: input.deduplicatedCandidates,
    scannerResults: {
      report: input.scannerReport ?? { ran: [], skipped: [] },
      findings: input.scannerFindings,
    },
    verification: input.verification ?? {
      evidence: input.snapshot ? 'snapshot_validated' : 'not_applicable',
      semantic: 'not_performed',
      note: VERIFICATION_NOTE,
    },
    usage: input.usage,
    requests: input.usage.requests,
    durationMs: input.durationMs,
    model: input.model,
    ...(input.review ? { review: input.review } : {}),
    ...(input.retrieval ? { retrieval: input.retrieval } : {}),
    ...(input.intent ? { intent: input.intent } : {}),
    ...(input.clusters ? { clusters: input.clusters } : {}),
    ...(input.deep ? { deep: input.deep } : {}),
    ...(input.contextBroker ? { contextBroker: input.contextBroker } : {}),
    ...(input.promptDiagnostics && input.promptDiagnostics.length > 0
      ? { promptDiagnostics: input.promptDiagnostics }
      : {}),
  };
  void input.coverage;
  return report;
}

// Keep rule/verdict imports type-checked without changing legacy types.
export type ReviewReportProvider = GuardConfig['provider'];
export const REPORT_CORRECTNESS_CATEGORIES = CORRECTNESS_CATEGORIES;
