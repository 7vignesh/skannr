/**
 * R6.b (#127): opt-in deep review passes, risk-based routing and metadata.
 *
 * Deep mode runs a bounded set of specialized read-only analysis passes over
 * the same immutable snapshot using the R3 correctness candidate schema and
 * the R5 normalization/verification pipeline. Routing is deterministic and
 * based on changed lines/paths/signatures; documentation-only changes skip all
 * model passes. Deep mode does not claim a model-quality improvement.
 */

import { z } from 'zod';
import type { SymbolDiffUnit } from '../types';
import type { ReviewSnapshot } from './snapshot';
import { buildCorrectnessSystemPrompt } from './correctness';

export const DEEP_REVIEW_VERSION = 'r6-deep-v1' as const;

export const DEEP_PASS_KINDS = [
  'functional_correctness',
  'compatibility',
  'persistence_lifecycle',
  'async_ordering',
  'boundary',
  'test_adequacy',
] as const;

export type DeepPassKind = typeof DEEP_PASS_KINDS[number];

export const DeepPassKindSchema = z.enum(DEEP_PASS_KINDS);

export interface DeepPassDefinition {
  kind: DeepPassKind;
  label: string;
  focus: string;
  guidance: string;
}

export const DEEP_PASS_DEFINITIONS: Record<DeepPassKind, DeepPassDefinition> = {
  functional_correctness: {
    kind: 'functional_correctness',
    label: 'Functional correctness',
    focus: 'wrong calculations, state transitions, explicit contract violations and general functional defects',
    guidance: 'Look for concrete functional defects caused or exposed by the changed lines. Avoid speculation.',
  },
  compatibility: {
    kind: 'compatibility',
    label: 'Compatibility',
    focus: 'public API, type, config/schema and cross-version behavioural compatibility',
    guidance:
      'Check whether changed signatures, exported contracts, defaults, config/schema shapes or removed behaviours break existing callers or persisted formats.',
  },
  persistence_lifecycle: {
    kind: 'persistence_lifecycle',
    label: 'Persistence and lifecycle',
    focus: 'filesystem/database/state persistence, cleanup, initialization and shutdown lifecycle defects',
    guidance:
      'Check write/read ordering, partial persistence, stale cached state, missing cleanup/close/dispose, lifecycle initialization and migration defects.',
  },
  async_ordering: {
    kind: 'async_ordering',
    label: 'Async ordering',
    focus: 'async/await, promise, callback, event, concurrency, cancellation and ordering defects',
    guidance:
      'Check missing awaits, unhandled rejection ordering, race conditions, stale closures, listener/subscription leaks and cancellation/abort handling.',
  },
  boundary: {
    kind: 'boundary',
    label: 'Boundary conditions',
    focus: 'off-by-one, inclusive/exclusive ranges, empty/limit inputs and numeric/text boundary defects',
    guidance:
      'Check line/range/index bounds, empty collections, zero/negative/limit inputs, slicing/splitting and comparison edge cases.',
  },
  test_adequacy: {
    kind: 'test_adequacy',
    label: 'Test adequacy',
    focus: 'whether changed behaviour has meaningful tests covering the new or changed edge cases',
    guidance:
      'Look for missing or stale test expectations for the changed behaviour. Only report a concrete test-adequacy defect tied to the changed lines; do not report style or coverage percentages.',
  },
};

/**
 * Build a pass-specific system prompt. It keeps the same strict correctness
 * candidate envelope so the provider parser and snapshot validator remain
 * unchanged; the pass directive narrows the analyst focus, not the schema.
 */
export function buildDeepPassSystemPrompt(kind: DeepPassKind): string {
  const def = DEEP_PASS_DEFINITIONS[kind];
  return [
    `DEEP REVIEW PASS: ${kind}`,
    `Pass label: ${def.label}`,
    `Pass focus: ${def.focus}`,
    `Pass guidance: ${def.guidance}`,
    '',
    buildCorrectnessSystemPrompt(),
  ].join('\n');
}

export type DeepChangeKind = 'code' | 'mixed' | 'documentation_only';

const DOCUMENTATION_EXTENSIONS = new Set([
  '.md',
  '.mdx',
  '.markdown',
  '.rst',
  '.txt',
  '.adoc',
  '.asciidoc',
]);

const DOCUMENTATION_PATH_RE = /(^|\/)(docs?|documentation)\//i;

function normalizeRel(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function isDocumentationPath(relPath: string): boolean {
  const clean = normalizeRel(relPath);
  const ext = clean.includes('.') ? `.${clean.split('.').pop()!.toLowerCase()}` : '';
  if (DOCUMENTATION_EXTENSIONS.has(ext)) return true;
  return DOCUMENTATION_PATH_RE.test(clean);
}

function filePathsOfUnit(unit: SymbolDiffUnit): string[] {
  const paths = new Set<string>();
  for (const value of [unit.file, unit.oldPath, unit.newPath]) {
    if (typeof value === 'string' && value.trim() !== '') paths.add(normalizeRel(value));
  }
  return Array.from(paths);
}

function changedLinesOf(unit: SymbolDiffUnit): string[] {
  return unit.diffText
    .split('\n')
    .filter((line) => {
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) return false;
      return line.startsWith('+') || line.startsWith('-');
    })
    .map((line) => line.slice(1));
}

interface PassSignals {
  compatibility: string[];
  persistence_lifecycle: string[];
  async_ordering: string[];
  boundary: string[];
}

const SIGNAL_PATTERNS: Record<Exclude<DeepPassKind, 'functional_correctness' | 'test_adequacy'>, Array<{ name: string; re: RegExp }>> = {
  compatibility: [
    {
      name: 'signature_changed',
      re: /\b(?:export|public|interface|type|enum|namespace|class|extends|implements|readonly|deprecated|breaking|compat\w*|version|contract|api|options?|config|schema)\b/i,
    },
    { name: 'contract_path', re: /(^|\/)(api|public|contracts?|types?|schemas?|config)\//i },
  ],
  persistence_lifecycle: [
    {
      name: 'persistence_keyword',
      re: /\b(?:readFile\w*|writeFile\w*|unlink\w*|rename\w*|mkdir\w*|openSync|closeSync|persist\w*|save\w*|load\w*|migrat\w*|snapshot\w*|manifest\w*|session\w*|transaction\w*|cleanup|dispose|destroy|shutdown|initialize\w*|startup|storage|cache|database|sql|repository|lease|lock)\b/i,
    },
    { name: 'persistence_path', re: /(^|\/)(migrations?|schemas?|store|stores|persist\w*|db|database|storage|cache|snapshots?|manifest)\//i },
  ],
  async_ordering: [
    {
      name: 'async_keyword',
      re: /\b(?:async|await|Promise|setTimeout|setInterval|queueMicrotask|nextTick|parallel|concurren\w*|race|locks?|mutex|AbortController|abort\w*|signal|listener|subscribe|unsubscribe|emit|event|stream|worker|thread|spawn|schedule|debounce|throttle|ordering|sequence|callback)\b|\.then\b/,
    },
  ],
  boundary: [
    {
      name: 'boundary_keyword',
      re: /\b(?:length|lineStart|lineEnd|index|indices|slice|splice|substring|substr|split|parseInt|parseFloat|Math\.(?:min|max|floor|ceil|round)|limit|max|min|bounds?|range|offset|cursor|page|size|count|first|last|empty|zero|inclusive|exclusive)\b/i,
    },
    { name: 'boundary_operator', re: /(<=|>=|<|>|===|!==|==|!=)/ },
    { name: 'numeric_literal', re: /\b\d+\b/ },
  ],
};

function detectSignals(text: string): PassSignals {
  const out: PassSignals = {
    compatibility: [],
    persistence_lifecycle: [],
    async_ordering: [],
    boundary: [],
  };
  for (const kind of Object.keys(SIGNAL_PATTERNS) as Array<keyof PassSignals>) {
    for (const pattern of SIGNAL_PATTERNS[kind]) {
      if (pattern.re.test(text) && !out[kind].includes(pattern.name)) {
        out[kind].push(pattern.name);
      }
    }
  }
  return out;
}

export interface DeepPassRoutingEntry {
  kind: DeepPassKind;
  active: boolean;
  reason: string;
  signals: string[];
}

export interface DeepRoutingResult {
  changeKind: DeepChangeKind;
  active: DeepPassKind[];
  skipped: Array<{ kind: DeepPassKind; reason: string }>;
  passes: DeepPassRoutingEntry[];
  /** Stable keys of units scoped to each pass (fast path: functional/test passes cover all units). */
  unitKeysByPass: Record<DeepPassKind, string[]>;
}

/** Stable unit identity for deterministic pass scoping and matching. */
export function deepUnitKey(unit: SymbolDiffUnit): string {
  if (unit.coverageId && unit.coverageId.trim() !== '') return unit.coverageId;
  return [
    normalizeRel(unit.file),
    unit.symbol,
    unit.changeType,
    unit.part ?? 1,
    unit.oldPath ?? '',
    unit.newPath ?? '',
  ].join('::');
}

export interface RouteDeepPassesInput {
  units: SymbolDiffUnit[];
  snapshot?: ReviewSnapshot;
  includeFile?: (relFile: string) => boolean;
}

/**
 * Deterministically route deep passes from changed paths, changed diff lines
 * and signatures. Documentation-only changes skip every model pass.
 */
export function routeDeepPasses(input: RouteDeepPassesInput): DeepRoutingResult {
  const units = input.units.filter((unit) => (
    !input.includeFile || !filePathsOfUnit(unit).some((p) => !input.includeFile!(p))
  ));
  const allPaths = new Set<string>();
  for (const unit of units) {
    for (const relPath of filePathsOfUnit(unit)) allPaths.add(relPath);
  }
  if (input.snapshot) {
    for (const entry of input.snapshot.files) {
      for (const relPath of [entry.path, entry.oldPath]) {
        if (!relPath) continue;
        if (input.includeFile && !input.includeFile(relPath)) continue;
        allPaths.add(normalizeRel(relPath));
      }
    }
  }
  const paths = Array.from(allPaths);
  const docPaths = paths.filter(isDocumentationPath);
  const nonDocPaths = paths.filter((p) => !isDocumentationPath(p));
  const changeKind: DeepChangeKind = paths.length > 0 && nonDocPaths.length === 0
    ? 'documentation_only'
    : docPaths.length > 0 && nonDocPaths.length > 0
      ? 'mixed'
      : 'code';

  if (changeKind === 'documentation_only') {
    const passes: DeepPassRoutingEntry[] = DEEP_PASS_KINDS.map((kind) => ({
      kind,
      active: false,
      reason: 'documentation_only change: model review passes are not relevant',
      signals: [],
    }));
    const emptyUnitKeys = (): Record<DeepPassKind, string[]> => ({
      functional_correctness: [],
      compatibility: [],
      persistence_lifecycle: [],
      async_ordering: [],
      boundary: [],
      test_adequacy: [],
    });
    return {
      changeKind,
      active: [],
      skipped: DEEP_PASS_KINDS.map((kind) => ({ kind, reason: 'documentation_only' })),
      passes,
      unitKeysByPass: emptyUnitKeys(),
    };
  }

  const texts: string[] = [];
  const pathSignals = paths.join('\n');
  const perUnitSignals = new Map<SymbolDiffUnit, PassSignals>();
  for (const unit of units) {
    const unitTexts: string[] = [];
    for (const value of [unit.file, unit.oldPath, unit.newPath, unit.oldSignature, unit.newSignature]) {
      if (typeof value === 'string' && value.trim() !== '') unitTexts.push(value);
    }
    unitTexts.push(...changedLinesOf(unit));
    texts.push(...unitTexts);
    const unitSignals = detectSignals(unitTexts.join('\n'));
    if (
      typeof unit.oldSignature === 'string'
      && typeof unit.newSignature === 'string'
      && unit.oldSignature !== unit.newSignature
      && !unitSignals.compatibility.includes('signature_changed')
    ) {
      unitSignals.compatibility.push('signature_changed');
    }
    perUnitSignals.set(unit, unitSignals);
  }
  const combinedText = `${pathSignals}\n${texts.join('\n')}`;
  const signals = detectSignals(combinedText);

  const signatureChanged = units.some(
    (unit) => typeof unit.oldSignature === 'string'
      && typeof unit.newSignature === 'string'
      && unit.oldSignature !== unit.newSignature,
  );
  if (signatureChanged && !signals.compatibility.includes('signature_changed')) {
    signals.compatibility.push('signature_changed');
  }

  const passes: DeepPassRoutingEntry[] = [];
  const active: DeepPassKind[] = [];
  const skipped: Array<{ kind: DeepPassKind; reason: string }> = [];
  const unitKeysByPass: Record<DeepPassKind, string[]> = {
    functional_correctness: [],
    compatibility: [],
    persistence_lifecycle: [],
    async_ordering: [],
    boundary: [],
    test_adequacy: [],
  };

  for (const kind of DEEP_PASS_KINDS) {
    if (kind === 'functional_correctness') {
      active.push(kind);
      unitKeysByPass[kind] = units.map(deepUnitKey);
      passes.push({
        kind,
        active: true,
        reason: 'changed code requires functional correctness review',
        signals: ['code_change'],
      });
      continue;
    }
    if (kind === 'test_adequacy') {
      active.push(kind);
      unitKeysByPass[kind] = units.map(deepUnitKey);
      passes.push({
        kind,
        active: true,
        reason: 'changed behaviour requires test adequacy review',
        signals: nonDocPaths.some((p) => /(^|\/)(tests?|__tests__|spec)\//i.test(p) || /\.(test|spec)\./i.test(p))
          ? ['test_change', 'code_change']
          : ['code_change'],
      });
      continue;
    }
    const kindSignals = signals[kind];
    if (kindSignals.length > 0) {
      active.push(kind);
      const scopedUnits = units.filter((unit) => (perUnitSignals.get(unit)?.[kind].length ?? 0) > 0);
      unitKeysByPass[kind] = scopedUnits.map(deepUnitKey);
      passes.push({
        kind,
        active: true,
        reason: `relevant change signal(s): ${kindSignals.join(', ')}`,
        signals: kindSignals,
      });
    } else {
      const reason = 'no relevant change signal for this bounded pass';
      skipped.push({ kind, reason });
      passes.push({ kind, active: false, reason, signals: [] });
    }
  }

  return { changeKind, active, skipped, passes, unitKeysByPass };
}

export const DEEP_PASS_STATUSES = [
  'completed',
  'partial',
  'skipped',
  'timed_out',
  'budget_exhausted',
  'failed',
  'not_run',
] as const;

export type DeepPassStatus = typeof DEEP_PASS_STATUSES[number];

export const DeepPassStatusSchema = z.enum(DEEP_PASS_STATUSES);

export const DeepPassReportSchema = z.object({
  kind: DeepPassKindSchema,
  status: DeepPassStatusSchema,
  reason: z.string().min(1).optional(),
  batchesPlanned: z.number().int().nonnegative(),
  batchesCompleted: z.number().int().nonnegative(),
  requests: z.number().int().nonnegative(),
  estimatedInputTokens: z.number().int().nonnegative(),
  unitsPlanned: z.number().int().nonnegative(),
  unitsReviewed: z.number().int().nonnegative(),
  candidates: z.number().int().nonnegative(),
  rejected: z.number().int().nonnegative(),
  error: z.string().optional(),
}).strict();

export type DeepPassReport = z.infer<typeof DeepPassReportSchema>;

export const DeepTerminationReasonSchema = z.enum([
  'complete',
  'documentation_only',
  'no_active_passes',
  'request_budget',
  'token_budget',
  'time_budget',
  'aborted',
  'model_error',
]);

export type DeepTerminationReason = z.infer<typeof DeepTerminationReasonSchema>;

export const DeepSecondModelMetadataSchema = z.object({
  model: z.string().min(1),
  purpose: z.literal('semantic_verification'),
  used: z.boolean(),
  fallback: z.literal('none'),
}).strict();

export const DeepReportMetadataSchema = z.object({
  version: z.literal(DEEP_REVIEW_VERSION),
  mode: z.literal('deep'),
  changeKind: z.enum(['code', 'mixed', 'documentation_only']),
  routing: z.object({
    active: z.array(DeepPassKindSchema),
    skipped: z.array(z.object({
      kind: DeepPassKindSchema,
      reason: z.string().min(1),
    }).strict()),
    passes: z.array(z.object({
      kind: DeepPassKindSchema,
      active: z.boolean(),
      reason: z.string().min(1),
      signals: z.array(z.string()),
    }).strict()),
  }).strict(),
  passes: z.array(DeepPassReportSchema),
  coverage: z.object({
    unitsPlanned: z.number().int().nonnegative(),
    unitsReviewed: z.number().int().nonnegative(),
    passesPlanned: z.number().int().nonnegative(),
    passesActive: z.number().int().nonnegative(),
    passesCompleted: z.number().int().nonnegative(),
    passesSkipped: z.number().int().nonnegative(),
    batchesPlanned: z.number().int().nonnegative(),
    batchesCompleted: z.number().int().nonnegative(),
  }).strict(),
  termination: z.object({
    reason: DeepTerminationReasonSchema,
    detail: z.string().min(1),
  }).strict(),
  secondModel: DeepSecondModelMetadataSchema.optional(),
  limitations: z.array(z.string()),
}).strict();

export type DeepReportMetadata = z.infer<typeof DeepReportMetadataSchema>;
