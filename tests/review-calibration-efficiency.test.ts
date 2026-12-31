/**
 * Deterministic offline regression tests against the archived calibration
 * workloads. No provider calls or live inference are performed.
 */

import { loadAllCases, loadBaseline } from '../src/review-benchmark/corpus';
import { materializeFixture } from '../src/review-benchmark/runner';
import { captureRangeSnapshot, type ReviewSnapshot } from '../src/guard/review/snapshot';
import { buildReviewInventory } from '../src/guard/review/inventory';
import { enrichWithCallContextFromSnapshot } from '../src/guard/call-context';
import {
  planReviewContext,
  selectUnitScopedContextForUnits,
  type ContextPlanResult,
  type ContextSpan,
} from '../src/guard/review/context-plan';
import {
  buildCorrectnessSystemPrompt,
  buildCorrectnessUserPrompt,
} from '../src/guard/review/correctness';
import {
  buildDeepPassSystemPrompt,
  deepUnitKey,
  routeDeepPasses,
} from '../src/guard/review/deep';
import { estimateCallInputTokens } from '../src/guard/budgets';
import { batchCorrectnessUnitsByBudget } from '../src/guard/review-runner';
import {
  DEFAULT_CORRECTNESS_BATCHING,
  DEFAULT_DEEP_BATCHING,
} from '../src/guard/review-config';
import type { SymbolDiffUnit } from '../src/guard/types';

const baseline = loadBaseline();
const cases = new Map(loadAllCases().map((loaded) => [loaded.manifest.id, loaded]));
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function loadArchivedWorkload(caseId: string): {
  snapshot: ReviewSnapshot;
  units: SymbolDiffUnit[];
  plan: ContextPlanResult;
} {
  const loaded = cases.get(caseId);
  if (!loaded) throw new Error(`missing workload ${caseId}`);
  const materialized = materializeFixture(loaded, baseline);
  cleanups.push(materialized.cleanup);
  const snapshot = captureRangeSnapshot(materialized.dir, 'HEAD~1');
  const units = enrichWithCallContextFromSnapshot(buildReviewInventory(snapshot).units, snapshot);
  const plan = planReviewContext(snapshot, units);
  return { snapshot, units, plan };
}

function spanKeySet(batchSpans: ContextSpan[] | undefined): string[] {
  return (batchSpans ?? []).map((span) =>
    `${span.kind}|${span.side}|${span.path}:${span.lineStart}-${span.lineEnd}`,
  );
}

describe('archived workload batching and unit-scoped context efficiency', () => {
  const correctnessTargets = [
    {
      caseId: 'clean-accuracy-harness',
      units: 123,
      maxBatches: 9,
      maxInput: 50000,
      maxContext: 10000,
    },
    {
      caseId: 'clean-update-cli',
      units: 18,
      maxBatches: 1,
      maxInput: 13000,
      maxContext: 7000,
    },
    {
      caseId: 'guard-core-symbol-review',
      units: 70,
      maxBatches: 9,
      maxInput: 45000,
      maxContext: 9500,
    },
  ];

  it.each(correctnessTargets)(
    'meets correctness batching/context targets for archived $caseId',
    (target) => {
      const { snapshot, units, plan } = loadArchivedWorkload(target.caseId);
      expect(units.length).toBe(target.units);
      const batches = batchCorrectnessUnitsByBudget(
        units,
        snapshot,
        24000,
        plan,
        undefined,
        {
          maxUnitsPerBatch: DEFAULT_CORRECTNESS_BATCHING.maxUnitsPerBatch,
          targetInputTokensPerBatch: DEFAULT_CORRECTNESS_BATCHING.targetInputTokensPerBatch,
          contextTokensPerBatch: DEFAULT_CORRECTNESS_BATCHING.contextTokensPerBatch,
          availableReviewRequests: 9,
        },
      );
      const systemPrompt = buildCorrectnessSystemPrompt();
      const plannedInput = batches.reduce(
        (sum, batch) => sum + estimateCallInputTokens(
          systemPrompt,
          buildCorrectnessUserPrompt(batch.units, snapshot, batch.context, undefined),
        ),
        0,
      );
      const contextTokens = batches.reduce((sum, batch) => sum + batch.contextTokens, 0);
      const coveredUnits = batches.reduce((sum, batch) => sum + batch.units.length, 0);
      const seen = new Map<string, number>();
      for (const batch of batches) {
        const keys = spanKeySet(batch.context?.spans);
        expect(new Set(keys).size).toBe(keys.length);
        for (const key of keys) seen.set(key, (seen.get(key) ?? 0) + 1);
      }
      const repeatedSpans = [...seen.values()].filter((count) => count > 1).length;

      expect(coveredUnits).toBe(target.units);
      expect(batches.length).toBeLessThanOrEqual(target.maxBatches);
      expect(plannedInput).toBeLessThanOrEqual(target.maxInput);
      expect(contextTokens).toBeLessThanOrEqual(target.maxContext);
      expect(repeatedSpans).toBe(0);

      if (target.caseId === 'clean-accuracy-harness') {
        const adaptive = batchCorrectnessUnitsByBudget(
          units,
          snapshot,
          24000,
          plan,
          undefined,
          {
            maxUnitsPerBatch: 8,
            targetInputTokensPerBatch: 24000,
            contextTokensPerBatch: 2500,
            availableReviewRequests: 9,
          },
        );
        expect(adaptive.length).toBeLessThanOrEqual(9);
        expect(adaptive.every((batch) => batch.units.length > 0)).toBe(true);
        expect(adaptive.reduce((sum, batch) => sum + batch.units.length, 0)).toBe(target.units);
        expect(adaptive.some((batch) => batch.units.length > 8)).toBe(true);
      }
    },
    30000,
  );

  it('meets deep pass batching/context targets for archived clean-accuracy-harness', () => {
    const { snapshot, units, plan } = loadArchivedWorkload('clean-accuracy-harness');
    const routing = routeDeepPasses({ units, snapshot });
    let totalBatches = 0;
    let plannedInput = 0;
    let contextTokens = 0;
    let scopedUnitsTotal = 0;
    let functionalUnits = 0;
    const seen = new Map<string, number>();

    for (const entry of routing.passes) {
      if (!entry.active) continue;
      const scopedKeys = new Set(routing.unitKeysByPass[entry.kind]);
      const scoped = units.filter((unit) => scopedKeys.has(deepUnitKey(unit)));
      if (entry.kind === 'functional_correctness') functionalUnits = scoped.length;
      scopedUnitsTotal += scoped.length;
      const systemPrompt = buildDeepPassSystemPrompt(entry.kind);
      const batches = batchCorrectnessUnitsByBudget(
        scoped,
        snapshot,
        24000,
        plan,
        undefined,
        {
          systemPrompt,
          maxUnitsPerBatch: DEFAULT_DEEP_BATCHING.maxUnitsPerBatch,
          targetInputTokensPerBatch: DEFAULT_DEEP_BATCHING.targetInputTokensPerBatch,
          contextTokensPerBatch: DEFAULT_DEEP_BATCHING.contextTokensPerBatch,
        },
      );
      totalBatches += batches.length;
      for (const batch of batches) {
        plannedInput += estimateCallInputTokens(
          systemPrompt,
          buildCorrectnessUserPrompt(batch.units, snapshot, batch.context, undefined),
        );
        contextTokens += batch.contextTokens;
        const keys = spanKeySet(batch.context?.spans);
        expect(new Set(keys).size).toBe(keys.length);
        for (const key of keys) seen.set(key, (seen.get(key) ?? 0) + 1);
      }
    }

    expect(functionalUnits).toBe(123);
    expect(scopedUnitsTotal).toBe(381);
    expect(totalBatches).toBeLessThanOrEqual(12);
    expect(plannedInput).toBeLessThanOrEqual(140000);
    expect(contextTokens).toBeLessThanOrEqual(10000);
    // Shared multi-unit spans may appear in multiple fresh requests; per-prompt duplicates are checked above.
    expect(seen.size).toBeGreaterThan(0);
  }, 30000);
});

describe('unit-scoped context selection preserves necessary shared context', () => {
  it('includes shared and global spans for each relevant unit while excluding unrelated group spans', () => {
    const unit = (key: string, file: string): SymbolDiffUnit => ({
      file,
      symbol: key,
      changeType: 'modified',
      callers: [],
      callees: [],
      diffText: '',
      coverageId: key,
    });
    const span = (
      id: string,
      unitKeys: string[],
      path: string,
      estimatedTokens: number,
    ): ContextSpan => ({
      id,
      groupId: 'shared-group',
      unitKeys,
      kind: 'definition',
      side: 'new',
      path,
      digest: 'a'.repeat(64),
      lineStart: 1,
      lineEnd: 2,
      excerpt: `export const ${id} = 1;`,
      provenance: 'resolved',
      priority: 2,
      reason: 'test',
      estimatedTokens,
    });
    const shared = span('shared', ['u1', 'u2'], 'src/shared.ts', 10);
    const globalSpan = span('global', [], 'src/global.ts', 10);
    const unrelated = span('unrelated', ['u3'], 'src/unrelated.ts', 10);
    const plan = {
      version: 'r4-context-plan-v1',
      maxTokens: 1000,
      groups: [],
      spans: [unrelated, shared, globalSpan],
      unresolved: [],
      budget: {},
      index: [],
      fileGraph: {},
      unitGroups: [
        { unitKey: 'u1', groupId: 'shared-group' },
        { unitKey: 'u2', groupId: 'shared-group' },
        { unitKey: 'u3', groupId: 'shared-group' },
      ],
      truncated: false,
    } as unknown as ContextPlanResult;

    const first = selectUnitScopedContextForUnits(plan, [unit('u1', 'src/a.ts')], 1000);
    const second = selectUnitScopedContextForUnits(plan, [unit('u2', 'src/b.ts')], 1000);
    const third = selectUnitScopedContextForUnits(plan, [unit('u3', 'src/c.ts')], 1000);

    expect(first.spans.map((item) => item.id).sort()).toEqual(['global', 'shared']);
    expect(second.spans.map((item) => item.id).sort()).toEqual(['global', 'shared']);
    expect(third.spans.map((item) => item.id).sort()).toEqual(['global', 'unrelated']);
  });
});
