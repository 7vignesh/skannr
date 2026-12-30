/**
 * Schemas for the blinded Guard review-quality benchmark corpus (R0).
 *
 * Public case manifests and reviewer inputs are kept separate from oracle
 * ground truth. All schemas are strict so an accidental oracle field cannot be
 * added to a manifest or fixture metadata.
 */

import { z } from 'zod';

export const SplitSchema = z.enum(['development', 'calibration', 'holdout']);
export const SeveritySchema = z.enum(['low', 'medium', 'high', 'critical']);

export const CommitShaSchema = z
  .string()
  .regex(/^[0-9a-f]{40}$/, 'must be a 40-character lowercase git commit SHA');
export const Sha256Schema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'must be a 64-character lowercase SHA-256 hex digest');
export const SlugSchema = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'must be lowercase words joined by hyphens');
/** Opaque reviewer-facing identifier; carries no verdict, cause or source hint. */
export const OpaqueReviewerIdSchema = z
  .string()
  .regex(/^rv-[a-f0-9]{12}$/, 'must be an opaque reviewer id (rv- followed by 12 lowercase hex characters)');

/** Repository-relative, forward-slash path with no `..`, drive letter or leading slash. */
export const RepoRelativePathSchema = z
  .string()
  .min(1)
  .refine(
    (p) =>
      !p.startsWith('/') &&
      !/^[A-Za-z]:/.test(p) &&
      !p.includes('\\') &&
      !p.split('/').includes('..') &&
      !p.split('/').includes('.') &&
      !p.split('/').includes(''),
    'must be a repository-relative path with forward slashes and no ".."',
  );

const FixtureSchema = z
  .object({
    id: SlugSchema,
    baseDir: RepoRelativePathSchema,
    candidateDir: RepoRelativePathSchema,
    candidatePatch: RepoRelativePathSchema,
    sha256: Sha256Schema,
  })
  .strict();

export const CaseManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: SlugSchema,
    reviewerId: OpaqueReviewerIdSchema,
    split: SplitSchema,
    series: SlugSchema,
    title: z.string().min(1),
    source: z
      .object({
        repository: z.string().url(),
        license: z.string().min(1),
        baseCommit: CommitShaSchema,
        candidateCommit: CommitShaSchema,
        fixCommits: z.array(CommitShaSchema),
        issueRefs: z.array(z.string().url()).min(1),
      })
      .strict(),
    language: z.enum(['typescript', 'javascript', 'documentation']),
    changedPaths: z.array(RepoRelativePathSchema).min(1),
    requirements: z.array(z.string().min(1)).min(1),
    fixture: FixtureSchema,
  })
  .strict()
  .superRefine((manifest, ctx) => {
    if (manifest.reviewerId === manifest.id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['reviewerId'],
        message: 'reviewerId must not equal the internal case id',
      });
    }
    if (manifest.source.baseCommit === manifest.source.candidateCommit) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['source', 'candidateCommit'],
        message: 'candidateCommit must differ from baseCommit',
      });
    }
    if (manifest.source.fixCommits.includes(manifest.source.candidateCommit)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['source', 'fixCommits'],
        message: 'a fix commit cannot be the candidate commit itself',
      });
    }
    const seen = new Set<string>();
    for (const p of manifest.changedPaths) {
      if (seen.has(p)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['changedPaths'],
          message: `duplicate changed path: ${p}`,
        });
      }
      seen.add(p);
    }
  });

export const EvidenceSchema = z
  .object({
    file: RepoRelativePathSchema,
    line: z.number().int().positive(),
    quote: z.string().min(1),
  })
  .strict();

export const LocationSchema = z
  .object({
    file: RepoRelativePathSchema,
    lineStart: z.number().int().positive(),
    lineEnd: z.number().int().positive(),
  })
  .strict()
  .refine((l) => l.lineEnd >= l.lineStart, 'lineEnd must be >= lineStart');

export const MatchSpecSchema = z
  .object({
    files: z.array(RepoRelativePathSchema).min(1),
    flawTerms: z.array(z.string().min(1)).min(1),
    consequenceTerms: z.array(z.string().min(1)).min(1),
  })
  .strict();

export const RegressionReferenceSchema = z
  .object({
    commit: CommitShaSchema,
    path: RepoRelativePathSchema,
    testName: z.string().min(1),
  })
  .strict();

export const OracleDefectSchema = z
  .object({
    id: SlugSchema,
    title: z.string().min(1),
    severity: SeveritySchema,
    causalFlaw: z.string().min(1),
    consequence: z.string().min(1),
    locations: z.array(LocationSchema).min(1),
    changedPaths: z.array(RepoRelativePathSchema).min(1),
    evidence: z.array(EvidenceSchema).min(1),
    match: MatchSpecSchema,
    fixCommit: CommitShaSchema,
    fixPatch: RepoRelativePathSchema,
    regressionReferences: z.array(RegressionReferenceSchema).min(1),
  })
  .strict();

export const CleanAdjudicationSchema = z
  .object({
    rationale: z.string().min(20),
    filesReviewed: z.array(RepoRelativePathSchema).min(1),
    checks: z.array(z.string().min(1)).min(1),
  })
  .strict();

export const OracleSchema = z
  .object({
    schemaVersion: z.literal(1),
    caseId: SlugSchema,
    verdict: z.enum(['defect', 'clean']),
    curation: z
      .object({
        adjudicatedBy: z.string().min(1),
        adjudicatedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        method: z.string().min(1),
        humanConfirmed: z.boolean(),
      })
      .strict(),
    defects: z.array(OracleDefectSchema),
    clean: CleanAdjudicationSchema.nullable(),
  })
  .strict()
  .superRefine((oracle, ctx) => {
    if (oracle.verdict === 'defect') {
      if (oracle.defects.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['defects'],
          message: 'a defect case must list at least one confirmed defect',
        });
      }
      if (oracle.clean !== null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['clean'],
          message: 'a defect case must not carry a clean adjudication block',
        });
      }
    } else {
      if (oracle.defects.length !== 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['defects'],
          message: 'a clean case must not list defects',
        });
      }
      if (oracle.clean === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['clean'],
          message: 'a clean case requires a clean adjudication block',
        });
      }
    }
    const seen = new Set<string>();
    for (const defect of oracle.defects) {
      if (seen.has(defect.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['defects'],
          message: `duplicate defect id: ${defect.id}`,
        });
      }
      seen.add(defect.id);
    }
  });

export const BaselineSchema = z
  .object({
    schemaVersion: z.literal(1),
    pinnedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    repository: z.string().url(),
    license: z.string().min(1),
    commit: CommitShaSchema,
    commitDate: z.string().min(1),
    commitSubject: z.string().min(1),
    package: z
      .object({
        name: z.literal('skannr'),
        version: z.string().min(1),
        nodeEngine: z.string().min(1),
      })
      .strict(),
    toolVersions: z
      .object({
        node: z.string().min(1),
        npm: z.string().min(1),
        git: z.string().min(1),
        typescript: z.string().min(1),
        jest: z.string().min(1),
        tsJest: z.string().min(1),
        zod: z.string().min(1),
      })
      .strict(),
    legacyGuard: z
      .object({
        sourceGlobs: z.array(z.string().min(1)).min(1),
        publicEntryPoints: z.array(z.string().min(1)).min(1),
        behaviorNotes: z.array(z.string().min(1)).min(1),
        fileSha256: z.record(RepoRelativePathSchema, Sha256Schema),
      })
      .strict(),
    environment: z
      .object({
        ciMatrix: z.string().min(1),
        liveModelRunsAuthorized: z.boolean(),
      })
      .strict(),
  })
  .strict();

export type Split = z.infer<typeof SplitSchema>;
export type Severity = z.infer<typeof SeveritySchema>;
export type CaseManifest = z.infer<typeof CaseManifestSchema>;
export type OracleDefect = z.infer<typeof OracleDefectSchema>;
export type Oracle = z.infer<typeof OracleSchema>;
export type Evidence = z.infer<typeof EvidenceSchema>;
export type MatchSpec = z.infer<typeof MatchSpecSchema>;
export type Baseline = z.infer<typeof BaselineSchema>;

export const EvaluationModeSchema = z.enum(['scanners-only', 'rules', 'correctness', 'deep']);

export const EvaluationBudgetsSchema = z
  .object({
    maxInputTokensPerCall: z.number().int().nonnegative(),
    maxTotalInputTokens: z.number().int().nonnegative(),
    maxOutputTokensPerCall: z.number().int().nonnegative(),
    maxTotalOutputTokens: z.number().int().nonnegative(),
    maxRequests: z.number().int().nonnegative(),
    timeoutMs: z.number().int().positive(),
    maxParallel: z.number().int().nonnegative(),
  })
  .strict();

export const EvaluationSettingsSchema = z
  .object({
    scannerPolicy: z.enum(['enabled', 'disabled', 'scanners-only']),
    contextPolicy: z.enum(['none', 'diff-only', 'selective', 'broker-routed']).optional(),
    verification: z.enum(['none', 'same-model', 'second-model']).optional(),
  })
  .strict();

export const ExperimentBudgetSchema = z
  .object({
    maxCases: z.number().int().positive(),
    maxRequests: z.number().int().nonnegative(),
    maxInputTokens: z.number().int().nonnegative(),
    maxOutputTokens: z.number().int().nonnegative(),
  })
  .strict();

const ProtocolModeSchema = z
  .object({
    mode: EvaluationModeSchema,
    purpose: z.string().min(1),
    settings: EvaluationSettingsSchema,
    budgets: EvaluationBudgetsSchema,
  })
  .strict();

export const EvaluationProtocolSchema = z
  .object({
    schemaVersion: z.literal(1),
    protocolId: z.string().min(1),
    frozenAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    status: z.literal('frozen'),
    liveModelRunsAuthorized: z.boolean(),
    modes: z.array(ProtocolModeSchema).min(1),
    scannerPolicy: z.string().min(1),
    splitPolicy: z
      .object({
        development: z.string().min(1),
        calibration: z.string().min(1),
        holdout: z.string().min(1),
      })
      .strict(),
    blinding: z
      .object({
        reviewerIds: z.string().min(1),
        adjudication: z.string().min(1),
      })
      .strict(),
    adjudication: z
      .object({
        humanConfirmationRequired: z.boolean(),
        agentLabelsAreProvisional: z.boolean(),
        procedure: z.string().min(1),
        pendingQueue: z.string().min(1),
      })
      .strict(),
    metrics: z.array(z.string().min(1)).min(1),
    statistics: z
      .object({
        pairedBootstrapSeed: z.number().int(),
        pairedBootstrapIterations: z.number().int().positive(),
        confidenceLevel: z.string().min(1),
      })
      .strict(),
    experimentBudget: ExperimentBudgetSchema,
    humanConfirmationRequired: z.array(z.string().min(1)).min(1),
    notes: z.array(z.string().min(1)),
  })
  .strict()
  .superRefine((protocol, ctx) => {
    const seen = new Set<string>();
    for (const entry of protocol.modes) {
      if (seen.has(entry.mode)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['modes'],
          message: `duplicate protocol mode: ${entry.mode}`,
        });
      }
      seen.add(entry.mode);
      if (entry.budgets.maxTotalOutputTokens < entry.budgets.maxOutputTokensPerCall) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['modes'],
          message: `${entry.mode}: maxTotalOutputTokens must be >= maxOutputTokensPerCall`,
        });
      }
      if (entry.settings.scannerPolicy === 'scanners-only' && entry.mode !== 'scanners-only') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['modes'],
          message: `${entry.mode}: scannerPolicy scanners-only requires the scanners-only mode`,
        });
      }
      if (entry.mode === 'scanners-only' && entry.settings.scannerPolicy !== 'scanners-only') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['modes'],
          message: 'scanners-only mode requires scannerPolicy scanners-only',
        });
      }
    }
  });

export type EvaluationMode = z.infer<typeof EvaluationModeSchema>;
export type EvaluationBudgets = z.infer<typeof EvaluationBudgetsSchema>;
export type EvaluationSettings = z.infer<typeof EvaluationSettingsSchema>;
export type ExperimentBudget = z.infer<typeof ExperimentBudgetSchema>;
export type EvaluationProtocol = z.infer<typeof EvaluationProtocolSchema>;
