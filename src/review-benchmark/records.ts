/**
 * Schemas and I/O helpers for reproducible raw review records and adjudications.
 *
 * A raw record captures the exact snapshot, reviewer/tool/model versions,
 * effort, allowances, prompt/tool access, measured run time and usage with an
 * explicit reported/estimated/unavailable status. Usage values never mix those
 * categories.
 */

import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import {
  CommitShaSchema,
  EvaluationBudgetsSchema,
  EvaluationModeSchema,
  EvaluationSettingsSchema,
  OpaqueReviewerIdSchema,
  RepoRelativePathSchema,
  SeveritySchema,
  Sha256Schema,
  SlugSchema,
} from './schema';

const TimestampSchema = z
  .string()
  .min(1)
  .refine((value) => !Number.isNaN(Date.parse(value)), 'must be an ISO timestamp');

const NonNegativeFiniteSchema = z
  .number()
  .refine((value) => Number.isFinite(value) && value >= 0, 'must be a finite non-negative number');

export const UsageValueSchema = z
  .object({
    status: z.enum(['reported', 'estimated', 'unavailable']),
    value: NonNegativeFiniteSchema.optional(),
    unit: z.string().min(1).optional(),
    source: z.string().min(1).optional(),
    method: z.string().min(1).optional(),
    reason: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((usage, ctx) => {
    const issue = (path: Array<string | number>, message: string): void => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
    };
    if (usage.status === 'reported') {
      if (usage.value === undefined) issue(['value'], 'reported usage requires a value');
      if (usage.unit === undefined) issue(['unit'], 'reported usage requires a unit');
      if (usage.source === undefined) issue(['source'], 'reported usage requires a source');
      if (usage.method !== undefined) issue(['method'], 'reported usage must not carry an estimation method');
      if (usage.reason !== undefined) issue(['reason'], 'reported usage must not carry an unavailable reason');
    } else if (usage.status === 'estimated') {
      if (usage.value === undefined) issue(['value'], 'estimated usage requires a value');
      if (usage.unit === undefined) issue(['unit'], 'estimated usage requires a unit');
      if (usage.method === undefined) issue(['method'], 'estimated usage requires an explicit method');
      if (usage.source !== undefined) issue(['source'], 'estimated usage must not be labelled as reported');
      if (usage.reason !== undefined) issue(['reason'], 'estimated usage must not carry an unavailable reason');
    } else {
      if (usage.reason === undefined) issue(['reason'], 'unavailable usage requires a reason');
      if (usage.value !== undefined) issue(['value'], 'unavailable usage must not carry a value');
      if (usage.unit !== undefined) issue(['unit'], 'unavailable usage must not carry a unit');
      if (usage.source !== undefined) issue(['source'], 'unavailable usage must not carry a source');
      if (usage.method !== undefined) issue(['method'], 'unavailable usage must not carry a method');
    }
  });

export const ReviewerDescriptorSchema = z
  .object({
    id: SlugSchema,
    name: z.string().min(1),
    kind: z.enum(['legacy-guard-scanners-only', 'external-model', 'fixture']),
    toolVersion: z.string().min(1),
    model: z.string().min(1).nullable(),
    modelVersion: z.string().min(1).nullable(),
    effort: z.string().min(1),
    allowances: z
      .object({
        maxRequests: z.number().int().nonnegative().nullable(),
        maxTokens: z.number().int().nonnegative().nullable(),
        timeoutMs: z.number().int().positive().nullable(),
        notes: z.array(z.string().min(1)),
      })
      .strict(),
    promptAccess: z.array(z.string().min(1)).min(1),
    toolAccess: z.array(z.string().min(1)).min(1),
  })
  .strict()
  .superRefine((reviewer, ctx) => {
    if (reviewer.kind === 'external-model' && reviewer.model === null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['model'], message: 'an external model reviewer must record its model' });
    }
    if (reviewer.kind === 'legacy-guard-scanners-only' && reviewer.model !== null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['model'], message: 'the scanners-only legacy reviewer has no model' });
    }
  });

export const SnapshotDescriptorSchema = z
  .object({
    baselineCommit: CommitShaSchema,
    baseCommit: CommitShaSchema,
    candidateCommit: CommitShaSchema,
    fixtureId: SlugSchema,
    fixtureSha256: Sha256Schema,
    baseTreeSha256: Sha256Schema,
    candidateTreeSha256: Sha256Schema,
    candidatePatchSha256: Sha256Schema,
    changedPaths: z.array(RepoRelativePathSchema).min(1),
    requirements: z.array(z.string().min(1)).min(1),
  })
  .strict();

export const NormalizedFindingSchema = z
  .object({
    id: z.string().min(1),
    source: z.string().min(1),
    ruleId: z.string().min(1).nullable(),
    file: RepoRelativePathSchema,
    lineStart: z.number().int().positive().nullable(),
    lineEnd: z.number().int().positive().nullable(),
    severity: SeveritySchema.nullable(),
    confidence: z.number().min(0).max(1).nullable(),
    message: z.string().min(1),
    evidence: z.string().nullable(),
    symbol: z.string().min(1).nullable(),
  })
  .strict()
  .superRefine((finding, ctx) => {
    if (finding.lineStart === null && finding.lineEnd !== null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['lineStart'], message: 'lineStart is required when lineEnd is set' });
    }
    if (finding.lineStart !== null && finding.lineEnd !== null && finding.lineEnd < finding.lineStart) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['lineEnd'], message: 'lineEnd must be >= lineStart' });
    }
  });

export const UsageRecordSchema = z
  .object({
    inputTokens: UsageValueSchema,
    outputTokens: UsageValueSchema,
    totalTokens: UsageValueSchema,
    requests: UsageValueSchema,
    costUsd: UsageValueSchema,
  })
  .strict()
  .superRefine((usage, ctx) => {
    const checkUnit = (
      field: 'inputTokens' | 'outputTokens' | 'totalTokens' | 'requests' | 'costUsd',
      expected: string,
    ): void => {
      const value = usage[field];
      if (value.status !== 'unavailable' && value.unit !== expected) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field, 'unit'],
          message: `${field} usage must use unit "${expected}"`,
        });
      }
    };
    checkUnit('inputTokens', 'tokens');
    checkUnit('outputTokens', 'tokens');
    checkUnit('totalTokens', 'tokens');
    checkUnit('requests', 'requests');
    checkUnit('costUsd', 'USD');
  });

export const FailureSchema = z
  .object({
    stage: z.string().min(1),
    reason: z.string().min(1),
  })
  .strict();


export const EvaluationRecordMetadataSchema = z
  .object({
    mode: EvaluationModeSchema,
    protocolId: z.string().min(1),
    protocolSha256: Sha256Schema,
    execution: z.enum(['deterministic-replay', 'live-provider']),
    liveInference: z.boolean(),
    budgets: EvaluationBudgetsSchema,
    settings: EvaluationSettingsSchema,
  })
  .strict()
  .superRefine((evaluation, ctx) => {
    if (evaluation.liveInference !== (evaluation.execution === 'live-provider')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['liveInference'],
        message: 'liveInference must be true exactly for live-provider execution',
      });
    }
    if (evaluation.mode === 'scanners-only') {
      if (evaluation.liveInference) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['mode'],
          message: 'scanners-only evaluation cannot perform live inference',
        });
      }
      if (evaluation.settings.scannerPolicy !== 'scanners-only') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['settings', 'scannerPolicy'],
          message: 'scanners-only evaluation requires scannerPolicy scanners-only',
        });
      }
      if (evaluation.budgets.maxRequests !== 0 ||
          evaluation.budgets.maxInputTokensPerCall !== 0 ||
          evaluation.budgets.maxTotalInputTokens !== 0 ||
          evaluation.budgets.maxOutputTokensPerCall !== 0 ||
          evaluation.budgets.maxTotalOutputTokens !== 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['budgets'],
          message: 'scanners-only evaluation must record zero model request and token budgets',
        });
      }
    } else if (evaluation.settings.scannerPolicy === 'scanners-only') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['settings', 'scannerPolicy'],
        message: 'semantic review modes cannot use scannerPolicy scanners-only',
      });
    }
    if (evaluation.budgets.maxTotalOutputTokens < evaluation.budgets.maxOutputTokensPerCall) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['budgets', 'maxTotalOutputTokens'],
        message: 'maxTotalOutputTokens must be >= maxOutputTokensPerCall',
      });
    }
  });

export type EvaluationRecordMetadata = z.infer<typeof EvaluationRecordMetadataSchema>;

export const RawReviewRecordSchema = z
  .object({
    schemaVersion: z.literal(1),
    caseId: SlugSchema,
    reviewer: ReviewerDescriptorSchema,
    evaluation: EvaluationRecordMetadataSchema,
    snapshot: SnapshotDescriptorSchema,
    startedAt: TimestampSchema,
    finishedAt: TimestampSchema,
    durationMs: NonNegativeFiniteSchema,
    status: z.enum(['completed', 'failed', 'incomplete']),
    failure: FailureSchema.nullable(),
    findings: z.array(NormalizedFindingSchema),
    usage: UsageRecordSchema,
    rawOutput: z.unknown(),
  })
  .strict()
  .superRefine((record, ctx) => {
    if (record.status === 'completed' && record.failure !== null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['failure'], message: 'a completed record must not have a failure' });
    }
    if (record.status !== 'completed' && record.failure === null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['failure'], message: 'a failed/incomplete record must state its failure' });
    }
    if (Date.parse(record.finishedAt) < Date.parse(record.startedAt)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['finishedAt'], message: 'finishedAt must be >= startedAt' });
    }
    const ids = new Set<string>();
    for (const finding of record.findings) {
      if (ids.has(finding.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['findings'], message: `duplicate finding id: ${finding.id}` });
      }
      ids.add(finding.id);
    }
  });

export const AdjudicationSchema = z
  .object({
    caseId: SlugSchema,
    findingId: z.string().min(1),
    decision: z.enum(['true_defect', 'false_positive', 'duplicate', 'out_of_scope']),
    defectId: SlugSchema.nullable(),
    note: z.string().min(1),
    adjudicatedBy: z.string().min(1),
    adjudicatedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  })
  .strict()
  .superRefine((adjudication, ctx) => {
    if (adjudication.decision === 'duplicate' && adjudication.defectId === null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['defectId'], message: 'duplicate adjudications require a defectId' });
    }
    if ((adjudication.decision === 'false_positive' || adjudication.decision === 'out_of_scope') && adjudication.defectId !== null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['defectId'], message: `${adjudication.decision} adjudications must not map to a defect` });
    }
  });

export const AdjudicationsFileSchema = z
  .object({
    schemaVersion: z.literal(1),
    reviewerId: SlugSchema,
    adjudications: z.array(AdjudicationSchema),
  })
  .strict()
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    for (const adjudication of file.adjudications) {
      const key = `${adjudication.caseId}\0${adjudication.findingId}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['adjudications'],
          message: `duplicate adjudication for ${adjudication.caseId}/${adjudication.findingId}`,
        });
      }
      seen.add(key);
    }
  });

export const PendingAdjudicationItemSchema = z
  .object({
    caseId: SlugSchema,
    reviewerId: OpaqueReviewerIdSchema,
    split: z.enum(['development', 'calibration', 'holdout']),
    title: z.string().min(1),
    verdict: z.enum(['defect', 'clean']),
    changedPaths: z.array(RepoRelativePathSchema).min(1),
    requirements: z.array(z.string().min(1)).min(1),
    defects: z.array(
      z.object({
        id: SlugSchema,
        title: z.string().min(1),
        severity: SeveritySchema,
        causalFlaw: z.string().min(1),
        consequence: z.string().min(1),
        locations: z.array(z.object({
          file: RepoRelativePathSchema,
          lineStart: z.number().int().positive(),
          lineEnd: z.number().int().positive(),
        }).strict()).min(1),
      }).strict(),
    ),
    cleanRationale: z.string().min(1).nullable(),
    curation: z
      .object({
        adjudicatedBy: z.string().min(1),
        adjudicatedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        method: z.string().min(1),
        humanConfirmed: z.literal(false),
      })
      .strict(),
    status: z.literal('pending-human-confirmation'),
    humanConfirmed: z.literal(false),
    independentReview: z
      .object({
        reviewer: z.null(),
        reviewedAt: z.null(),
        decision: z.null(),
        notes: z.null(),
      })
      .strict(),
  })
  .strict()
  .superRefine((item, ctx) => {
    if (item.verdict === 'defect' && item.defects.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['defects'], message: 'defect queue items require defects' });
    }
    if (item.verdict === 'defect' && item.cleanRationale !== null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cleanRationale'], message: 'defect queue items must not have a clean rationale' });
    }
    if (item.verdict === 'clean' && item.defects.length > 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['defects'], message: 'clean queue items must not list defects' });
    }
    if (item.verdict === 'clean' && item.cleanRationale === null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cleanRationale'], message: 'clean queue items require a clean rationale' });
    }
    if (item.reviewerId === item.caseId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['reviewerId'], message: 'reviewerId must not equal the internal case id' });
    }
  });

export const PendingAdjudicationQueueSchema = z
  .object({
    schemaVersion: z.literal(1),
    protocolId: z.string().min(1),
    protocolSha256: Sha256Schema,
    generatedAt: z.string().min(1).refine((v) => !Number.isNaN(Date.parse(v)), 'must be an ISO timestamp'),
    status: z.literal('pending-human-adjudication'),
    humanConfirmationRequired: z.literal(true),
    agentLabelsProvisional: z.literal(true),
    items: z.array(PendingAdjudicationItemSchema).min(1),
  })
  .strict()
  .superRefine((queue, ctx) => {
    const seenCaseIds = new Set<string>();
    const seenReviewerIds = new Set<string>();
    for (const item of queue.items) {
      if (seenCaseIds.has(item.caseId)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['items'], message: `duplicate case in adjudication queue: ${item.caseId}` });
      }
      if (seenReviewerIds.has(item.reviewerId)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['items'], message: `duplicate opaque reviewer id in adjudication queue: ${item.reviewerId}` });
      }
      seenCaseIds.add(item.caseId);
      seenReviewerIds.add(item.reviewerId);
    }
  });

export type UsageValue = z.infer<typeof UsageValueSchema>;
export type ReviewerDescriptor = z.infer<typeof ReviewerDescriptorSchema>;
export type SnapshotDescriptor = z.infer<typeof SnapshotDescriptorSchema>;
export type NormalizedFinding = z.infer<typeof NormalizedFindingSchema>;
export type UsageRecord = z.infer<typeof UsageRecordSchema>;
export type Failure = z.infer<typeof FailureSchema>;
export type RawReviewRecord = z.infer<typeof RawReviewRecordSchema>;
export type Adjudication = z.infer<typeof AdjudicationSchema>;
export type AdjudicationsFile = z.infer<typeof AdjudicationsFileSchema>;
export type PendingAdjudicationItem = z.infer<typeof PendingAdjudicationItemSchema>;
export type PendingAdjudicationQueue = z.infer<typeof PendingAdjudicationQueueSchema>;

function readJson(file: string): unknown {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    throw new Error(`Cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function parseSchema<T>(
  schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false; error: { issues: Array<{ path: Array<string | number>; message: string }> } } },
  raw: unknown,
  source: string,
): T {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const details = parsed.error.issues
    .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('\n');
  throw new Error(`${source} is invalid:\n${details}`);
}

export function loadRawRecord(file: string): RawReviewRecord {
  return parseSchema(RawReviewRecordSchema, readJson(file), path.basename(file));
}

export function loadRawRecords(dir: string): RawReviewRecord[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => loadRawRecord(path.join(dir, name)));
}

export function writeRawRecord(file: string, record: RawReviewRecord): void {
  const parsed = parseSchema(RawReviewRecordSchema, record, path.basename(file));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`);
}

export function loadAdjudications(file: string): AdjudicationsFile {
  return parseSchema(AdjudicationsFileSchema, readJson(file), path.basename(file));
}

export function writeAdjudications(file: string, value: AdjudicationsFile): void {
  const parsed = parseSchema(AdjudicationsFileSchema, value, path.basename(file));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`);
}

export function loadPendingAdjudicationQueue(file: string): PendingAdjudicationQueue {
  return parseSchema(PendingAdjudicationQueueSchema, readJson(file), path.basename(file));
}
