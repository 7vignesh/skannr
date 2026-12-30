/**
 * Gate 0 regression tests: opaque reviewer ids, frozen protocol identity,
 * mode-aware evaluation records, deterministic replay, output/experiment
 * budgets and the pending human adjudication queue. All tests are offline and
 * make no live or paid model call.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  DEFAULT_REVIEW_ROOT,
  buildReviewerInput,
  loadAllCases,
  loadBaseline,
  loadCaseManifest,
  validateCase,
  validateCorpus,
} from '../src/review-benchmark/corpus';
import {
  CaseManifestSchema,
  OpaqueReviewerIdSchema,
  type EvaluationMode,
} from '../src/review-benchmark/schema';
import {
  evaluationMetadataFor,
  loadEvaluationProtocol,
  protocolMode,
} from '../src/review-benchmark/protocol';
import {
  ExperimentBudgetError,
  ExperimentBudgetLedger,
  runEvaluationCase,
  usageRecordFromGuardResult,
  validateEvaluationRecord,
  verifyDeterministicReplay,
} from '../src/review-benchmark/evaluation';
import {
  loadRawRecords,
  PendingAdjudicationQueueSchema,
  type PendingAdjudicationQueue,
  type RawReviewRecord,
  type ReviewerDescriptor,
} from '../src/review-benchmark/records';
import {
  buildPendingAdjudicationQueue,
  loadPendingAdjudicationQueueForRoot,
  validatePendingAdjudicationQueue,
} from '../src/review-benchmark/adjudication';
import { LEGACY_GUARD_REVIEWER_ID } from '../src/review-benchmark/runner';
import { ReviewBudgetTracker, estimateTokens } from '../src/guard/budgets';
import type { GuardResult } from '../src/guard/types';
import type { RunOptions } from '../src/guard/review-runner';

function copyCorpus(): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-review-gate0-'));
  fs.cpSync(DEFAULT_REVIEW_ROOT, tmp, { recursive: true });
  return tmp;
}

const protocol = loadEvaluationProtocol();
const cases = loadAllCases();
const baseline = loadBaseline();

const fixtureReviewer: ReviewerDescriptor = {
  id: 'fixture-gate0-reviewer',
  name: 'Fixture Gate 0 Reviewer',
  kind: 'fixture',
  toolVersion: '1.0.0',
  model: null,
  modelVersion: null,
  effort: 'scripted',
  allowances: { maxRequests: 10, maxTokens: null, timeoutMs: 60000, notes: ['offline test fixture'] },
  promptAccess: ['requirements, base files and candidate.patch'],
  toolAccess: ['none'],
};

describe('opaque reviewer ids', () => {
  it('derives stable opaque ids that do not expose internal case identities', () => {
    const ids = new Set<string>();
    for (const loaded of cases) {
      const { manifest } = loaded;
      expect(manifest.reviewerId).toMatch(/^rv-[a-f0-9]{12}$/);
      expect(manifest.reviewerId).not.toBe(manifest.id);
      expect(manifest.reviewerId).not.toContain(manifest.id);
      expect(manifest.reviewerId).toBe(
        `rv-${crypto.createHash('sha256').update(`skannr-reviewer-v1:${manifest.id}`).digest('hex').slice(0, 12)}`,
      );
      expect(ids.has(manifest.reviewerId)).toBe(false);
      ids.add(manifest.reviewerId);
    }
    expect(ids.size).toBe(11);
  });

  it('never exposes internal case ids or oracle fields in reviewer input', () => {
    for (const loaded of cases) {
      const input = buildReviewerInput(loaded);
      const serialized = JSON.stringify(input);
      expect(input.reviewerId).toBe(loaded.manifest.reviewerId);
      expect('caseId' in input).toBe(false);
      expect(serialized).not.toContain('"caseId"');
      expect(serialized).not.toContain('"id"');
      expect(serialized).not.toContain(loaded.manifest.id);
      expect(serialized).not.toContain(loaded.manifest.split);
      expect(serialized).not.toContain(loaded.oracle.verdict);
      for (const defect of loaded.oracle.defects) {
        expect(serialized).not.toContain(defect.id);
        expect(serialized).not.toContain(defect.title);
        expect(serialized).not.toContain(defect.fixCommit);
      }
    }
  });

  it('rejects equal/embedded reviewer ids and duplicate reviewer ids across the corpus', () => {
    const manifest = loadCaseManifest('agent-cli-forwarding');
    expect(OpaqueReviewerIdSchema.safeParse('agent-cli-forwarding').success).toBe(false);
    expect(CaseManifestSchema.safeParse({ ...manifest, reviewerId: manifest.id }).success).toBe(false);
    expect(CaseManifestSchema.safeParse({
      ...manifest,
      reviewerId: `rv-${manifest.id}`,
    }).success).toBe(false);
    expect(CaseManifestSchema.safeParse({
      ...manifest,
      reviewerId: 'rv-000000000000',
    }).success).toBe(true);

    const tmp = copyCorpus();
    try {
      const file = path.join(tmp, 'cases', 'cache-stdout.json');
      const target = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
      const other = loadCaseManifest('agent-cli-forwarding');
      fs.writeFileSync(file, JSON.stringify({ ...target, reviewerId: other.reviewerId }, null, 2));
      const result = validateCorpus(tmp, { verifyPatches: false });
      expect(result.problems.join('\n')).toMatch(/duplicate opaque reviewerId|duplicate reviewerId/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    const embedded = copyCorpus();
    try {
      const file = path.join(embedded, 'cases', 'cache-stdout.json');
      const target = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
      fs.writeFileSync(file, JSON.stringify({ ...target, reviewerId: `rv-${String(target.id)}000000` }, null, 2));
      const loaded = {
        manifest: target as never,
        oracle: undefined,
      } as never;
      void loaded;
      const parsed = CaseManifestSchema.safeParse({ ...target, reviewerId: `rv-${String(target.id)}000000` });
      expect(parsed.success).toBe(false);
    } finally {
      fs.rmSync(embedded, { recursive: true, force: true });
    }
  });
});

describe('frozen evaluation protocol', () => {
  it('pins protocol identity, status, authorization and all mode budgets', () => {
    expect(protocol.protocol.protocolId).toBe('skannr-review-evaluation-gate0-v1');
    expect(protocol.protocol.status).toBe('frozen');
    expect(protocol.protocol.liveModelRunsAuthorized).toBe(false);
    expect(protocol.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(protocol.sha256).toBe(
      crypto.createHash('sha256').update(fs.readFileSync(path.join(DEFAULT_REVIEW_ROOT, 'protocol.json'))).digest('hex'),
    );
    expect(protocol.protocol.modes.map((m) => m.mode)).toEqual([
      'scanners-only',
      'rules',
      'correctness',
      'deep',
    ]);
    const scanners = protocolMode(protocol.protocol, 'scanners-only');
    expect(scanners.budgets).toMatchObject({
      maxInputTokensPerCall: 0,
      maxTotalInputTokens: 0,
      maxOutputTokensPerCall: 0,
      maxTotalOutputTokens: 0,
      maxRequests: 0,
    });
    for (const load of ['rules', 'correctness', 'deep'] as EvaluationMode[]) {
      const mode = protocolMode(protocol.protocol, load);
      expect(mode.budgets.maxOutputTokensPerCall).toBe(4096);
      expect(mode.budgets.maxTotalOutputTokens).toBeGreaterThanOrEqual(mode.budgets.maxOutputTokensPerCall);
    }
    expect(protocol.protocol.experimentBudget).toEqual({
      maxCases: 50,
      maxRequests: 2200,
      maxInputTokens: 22500000,
      maxOutputTokens: 9011200,
    });
  });

  it('refuses live-provider evaluation while the protocol is not authorized', () => {
    expect(() => evaluationMetadataFor(protocol, 'rules', 'live-provider'))
      .toThrow(/not authorized/);
    expect(() => evaluationMetadataFor(protocol, 'scanners-only', 'live-provider'))
      .toThrow(/not authorized/);
    const metadata = evaluationMetadataFor(protocol, 'deep', 'deterministic-replay');
    expect(metadata).toMatchObject({
      mode: 'deep',
      protocolId: protocol.protocol.protocolId,
      protocolSha256: protocol.sha256,
      execution: 'deterministic-replay',
      liveInference: false,
    });
    expect(metadata.budgets).toEqual(protocolMode(protocol.protocol, 'deep').budgets);
    expect(metadata.settings).toEqual(protocolMode(protocol.protocol, 'deep').settings);
  });

  it('detects protocol hash drift and invalid record metadata during replay', () => {
    const clean = verifyDeterministicReplay(DEFAULT_REVIEW_ROOT);
    expect(clean.problems).toEqual([]);
    expect(clean.records).toHaveLength(11);
    expect(clean.protocol?.protocol.protocolId).toBe('skannr-review-evaluation-gate0-v1');

    const tmp = copyCorpus();
    try {
      const protocolFile = path.join(tmp, 'protocol.json');
      const raw = JSON.parse(fs.readFileSync(protocolFile, 'utf-8')) as Record<string, unknown>;
      fs.writeFileSync(protocolFile, JSON.stringify({ ...raw, frozenAt: '2026-12-30' }, null, 2));
      const drifted = verifyDeterministicReplay(tmp);
      expect(drifted.problems.join('\n')).toMatch(/protocolSha256 does not match frozen protocol/);

      const rawBudget = JSON.parse(fs.readFileSync(protocolFile, 'utf-8')) as {
        modes: Array<{ mode: string; budgets: Record<string, unknown> }>;
      };
      const scanners = rawBudget.modes.find((mode) => mode.mode === 'scanners-only')!;
      scanners.budgets.timeoutMs = 300000;
      fs.writeFileSync(protocolFile, JSON.stringify(rawBudget, null, 2));
      const budgetDrift = verifyDeterministicReplay(tmp);
      expect(budgetDrift.problems.join('\n')).toMatch(/evaluation budgets do not match the frozen protocol/);

      fs.copyFileSync(path.join(DEFAULT_REVIEW_ROOT, 'protocol.json'), protocolFile);
      const recordFile = path.join(tmp, 'records', LEGACY_GUARD_REVIEWER_ID, 'agent-cli-forwarding.json');
      const record = JSON.parse(fs.readFileSync(recordFile, 'utf-8')) as RawReviewRecord;
      fs.writeFileSync(recordFile, JSON.stringify({
        ...record,
        snapshot: { ...record.snapshot, fixtureSha256: '0'.repeat(64) },
      }, null, 2));
      const tampered = verifyDeterministicReplay(tmp);
      expect(tampered.problems.join('\n')).toMatch(/snapshot does not match the replay fixture/);

      fs.writeFileSync(recordFile, JSON.stringify({
        ...record,
        snapshot: { ...record.snapshot, baseTreeSha256: '0'.repeat(64) },
      }, null, 2));
      expect(verifyDeterministicReplay(tmp).problems.join('\n'))
        .toMatch(/snapshot does not match the replay fixture/);

      fs.writeFileSync(recordFile, JSON.stringify({
        ...record,
        snapshot: { ...record.snapshot, requirements: ['tampered requirement'] },
      }, null, 2));
      expect(verifyDeterministicReplay(tmp).problems.join('\n'))
        .toMatch(/snapshot does not match the replay fixture/);

      fs.writeFileSync(recordFile, JSON.stringify({
        ...record,
        caseId: 'cache-stdout',
      }, null, 2));
      const misnamed = verifyDeterministicReplay(tmp).problems.join('\n');
      expect(misnamed).toMatch(/must be named cache-stdout.json/);
      expect(misnamed).toMatch(/duplicate raw record/);

      fs.unlinkSync(recordFile);
      expect(verifyDeterministicReplay(tmp).problems.join('\n'))
        .toMatch(/no raw record for case agent-cli-forwarding/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('replay validates the pending adjudication queue and rejects label drift or human confirmation', () => {
    const tmp = copyCorpus();
    try {
      const pendingFile = path.join(tmp, 'adjudication', 'pending.json');
      const queue = loadPendingAdjudicationQueueForRoot(tmp);
      const refunded = {
        ...queue,
        items: queue.items.map((item, index) => index === 0
          ? { ...item, humanConfirmed: true }
          : item),
      };
      fs.writeFileSync(pendingFile, JSON.stringify(refunded, null, 2));
      expect(verifyDeterministicReplay(tmp).problems.join('\n'))
        .toMatch(/humanConfirmed|pending|invalid/i);

      fs.writeFileSync(pendingFile, JSON.stringify(queue, null, 2));
      const driftedDefects = {
        ...queue,
        items: queue.items.map((item) => {
          if (item.defects.length === 0) return item;
          return {
            ...item,
            defects: item.defects.map((defect, index) => index === 0
              ? { ...defect, severity: defect.severity === 'low' ? 'high' : 'low' }
              : defect),
          };
        }),
      };
      fs.writeFileSync(pendingFile, JSON.stringify(driftedDefects, null, 2));
      expect(verifyDeterministicReplay(tmp).problems.join('\n'))
        .toMatch(/defect details do not match the provisional oracle/);

      const driftedSplit = {
        ...queue,
        items: queue.items.map((item, index) => index === 0
          ? { ...item, split: item.split === 'holdout' ? 'development' : 'holdout' }
          : item),
      };
      fs.writeFileSync(pendingFile, JSON.stringify(driftedSplit, null, 2));
      expect(verifyDeterministicReplay(tmp).problems.join('\n'))
        .toMatch(/split does not match the manifest/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('mode-aware evaluation and deterministic replay', () => {
  it('committed raw records carry mode-aware protocol metadata and replay deterministically', () => {
    const records = loadRawRecords(path.join(DEFAULT_REVIEW_ROOT, 'records', LEGACY_GUARD_REVIEWER_ID));
    expect(records).toHaveLength(11);
    for (const record of records) {
      expect(record.evaluation).toEqual({
        mode: 'scanners-only',
        protocolId: protocol.protocol.protocolId,
        protocolSha256: protocol.sha256,
        execution: 'deterministic-replay',
        liveInference: false,
        budgets: protocolMode(protocol.protocol, 'scanners-only').budgets,
        settings: protocolMode(protocol.protocol, 'scanners-only').settings,
      });
      expect(record.reviewer.kind).toBe('legacy-guard-scanners-only');
      expect(validateEvaluationRecord(record, {
        loaded: cases.find((loaded) => loaded.manifest.id === record.caseId)!,
        baseline,
        protocol,
        root: DEFAULT_REVIEW_ROOT,
      })).toEqual([]);
    }
    expect(verifyDeterministicReplay(DEFAULT_REVIEW_ROOT).problems).toEqual([]);
  });

  it('refuses semantic modes without an explicit runner/adapter and refuses live execution', async () => {
    const loaded = cases.find((item) => item.manifest.id === 'clean-accuracy-harness')!;
    await expect(runEvaluationCase(loaded, {
      baseline,
      protocol,
      mode: 'rules',
      execution: 'deterministic-replay',
      reviewer: fixtureReviewer,
    })).rejects.toThrow(/requires an explicit deterministic runner or adapter/);

    let called = 0;
    await expect(runEvaluationCase(loaded, {
      baseline,
      protocol,
      mode: 'rules',
      execution: 'live-provider',
      reviewer: fixtureReviewer,
      runReview: async () => {
        called += 1;
        throw new Error('must not run');
      },
    })).rejects.toThrow(/live-provider evaluation is not authorized/);
    expect(called).toBe(0);
  });

  it('runs a semantic mode with an explicit fake runner and records protocol metadata', async () => {
    const loaded = cases.find((item) => item.manifest.id === 'clean-accuracy-harness')!;
    const calls: RunOptions[] = [];
    const fakeResult: GuardResult = {
      response: { violations: [], status: 'pass', summary: 'fake rules review' },
      rulesUsed: [],
      symbolsReviewed: 0,
      durationMs: 2,
      reviewMode: 'llm',
    };
    const ledger = new ExperimentBudgetLedger(protocol.protocol.experimentBudget);
    const record = await runEvaluationCase(loaded, {
      baseline,
      protocol,
      mode: 'rules',
      execution: 'deterministic-replay',
      reviewer: fixtureReviewer,
      ledger,
      now: (() => {
        let tick = Date.parse('2026-03-01T00:00:00.000Z');
        return () => {
          tick += 10;
          return tick;
        };
      })(),
      runReview: async (options) => {
        calls.push(options);
        return fakeResult;
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      profile: 'standard',
      mode: 'rules',
      maxInputTokensPerCall: 24000,
      maxTotalInputTokens: 100000,
      maxOutputTokensPerCall: 4096,
      maxTotalOutputTokens: 40960,
      maxRequests: 10,
      timeoutMs: 180000,
      maxParallel: 2,
    });
    expect(record.status).toBe('completed');
    expect(record.evaluation).toEqual(evaluationMetadataFor(protocol, 'rules', 'deterministic-replay'));
    expect(record.reviewer).toEqual(fixtureReviewer);
    expect(record.findings).toEqual([]);
    expect(record.usage.requests).toMatchObject({ status: 'unavailable' });
    expect(ledger.snapshot()).toMatchObject({
      used: { cases: 1 },
    });
    expect(ledger.snapshot().reserved).toEqual({ cases: 0, requests: 0, inputTokens: 0, outputTokens: 0 });

    const replayProblems = validateEvaluationRecord(record, {
      loaded,
      baseline,
      protocol,
      root: DEFAULT_REVIEW_ROOT,
    });
    expect(replayProblems).toEqual([]);
  });

  it('maps provider-reported and estimated output usage explicitly', () => {
    const reported = usageRecordFromGuardResult({
      response: { violations: [], status: 'pass', summary: 'ok' },
      rulesUsed: [],
      symbolsReviewed: 0,
      durationMs: 1,
      reviewMode: 'llm',
      review: {
        usage: {
          requests: 1,
          estimatedInputTokens: 10,
          providerUsageAvailable: true,
          providerUsageComplete: true,
          providerInputTokens: 11,
          providerOutputTokens: 7,
          source: 'provider',
          note: 'ok',
        },
      },
    } as unknown as GuardResult);
    expect(reported.requests).toMatchObject({ status: 'reported', value: 1 });
    expect(reported.inputTokens).toMatchObject({ status: 'reported', value: 11 });
    expect(reported.outputTokens).toMatchObject({ status: 'reported', value: 7 });
    expect(reported.totalTokens).toMatchObject({ status: 'reported', value: 18 });

    const estimated = usageRecordFromGuardResult({
      response: { violations: [], status: 'pass', summary: 'ok' },
      rulesUsed: [],
      symbolsReviewed: 0,
      durationMs: 1,
      reviewMode: 'llm',
      review: {
        usage: {
          requests: 1,
          estimatedInputTokens: 10,
          providerUsageAvailable: false,
          providerUsageComplete: false,
          estimatedOutputTokens: 5,
          source: 'estimated',
          note: 'estimated',
        },
      },
    } as unknown as GuardResult);
    expect(estimated.inputTokens).toMatchObject({ status: 'estimated', value: 10 });
    expect(estimated.outputTokens).toMatchObject({ status: 'estimated', value: 5 });
    expect(estimated.totalTokens).toMatchObject({ status: 'estimated', value: 15 });

    const mixed = usageRecordFromGuardResult({
      response: { violations: [], status: 'pass', summary: 'ok' },
      rulesUsed: [],
      symbolsReviewed: 0,
      durationMs: 1,
      reviewMode: 'llm',
      review: {
        usage: {
          requests: 2,
          estimatedInputTokens: 100,
          providerUsageAvailable: true,
          providerUsageComplete: false,
          providerInputTokens: 80,
          providerOutputTokens: 7,
          estimatedOutputTokens: 5,
          source: 'mixed',
          note: 'mixed',
        },
      },
    } as unknown as GuardResult);
    expect(mixed.outputTokens).toMatchObject({ status: 'estimated', value: 12, unit: 'tokens' });
    expect(mixed.totalTokens).toMatchObject({ status: 'estimated', value: 112 });
  });
});

describe('experiment budget ledger', () => {
  it('refuses reservations before calls when any experiment cap would be exceeded', async () => {
    const loaded = cases.find((item) => item.manifest.id === 'clean-accuracy-harness')!;
    let calls = 0;
    const runReview = async (): Promise<GuardResult> => {
      calls += 1;
      throw new Error('must not run');
    };

    for (const limits of [
      { maxCases: 0, maxRequests: 100, maxInputTokens: 1000000, maxOutputTokens: 1000000 },
      { maxCases: 10, maxRequests: 0, maxInputTokens: 1000000, maxOutputTokens: 1000000 },
      { maxCases: 10, maxRequests: 100, maxInputTokens: 1, maxOutputTokens: 1000000 },
      { maxCases: 10, maxRequests: 100, maxInputTokens: 1000000, maxOutputTokens: 1 },
    ]) {
      const ledger = new ExperimentBudgetLedger(limits);
      await expect(runEvaluationCase(loaded, {
        baseline,
        protocol,
        mode: 'rules',
        execution: 'deterministic-replay',
        reviewer: fixtureReviewer,
        ledger,
        runReview,
      })).rejects.toBeInstanceOf(ExperimentBudgetError);
    }
    expect(calls).toBe(0);

    const ledger = new ExperimentBudgetLedger({
      maxCases: 2,
      maxRequests: 20,
      maxInputTokens: 200000,
      maxOutputTokens: 81920,
    });
    const reserved = ledger.reserveCase({
      maxRequests: 10,
      maxTotalInputTokens: 100000,
      maxTotalOutputTokens: 40960,
    });
    expect(ledger.snapshot().reserved).toEqual(reserved);
    expect(() => ledger.reserveCase({
      maxRequests: 10,
      maxTotalInputTokens: 100000,
      maxTotalOutputTokens: 40960,
    })).not.toThrow();
    expect(() => ledger.reserveCase({
      maxRequests: 10,
      maxTotalInputTokens: 100000,
      maxTotalOutputTokens: 40960,
    })).toThrow(/maxCases/);
  });

  it('settles reported usage and conservatively settles unavailable/failed usage', async () => {
    const ledger = new ExperimentBudgetLedger(protocol.protocol.experimentBudget);
    const reservation = ledger.reserveCase({
      maxRequests: 10,
      maxTotalInputTokens: 100000,
      maxTotalOutputTokens: 40960,
    });
    ledger.settle(reservation, {
      inputTokens: { status: 'reported', value: 10, unit: 'tokens', source: 'test' },
      outputTokens: { status: 'reported', value: 5, unit: 'tokens', source: 'test' },
      totalTokens: { status: 'reported', value: 15, unit: 'tokens', source: 'test' },
      requests: { status: 'reported', value: 1, unit: 'requests', source: 'test' },
      costUsd: { status: 'unavailable', reason: 'no price' },
    });
    expect(ledger.snapshot().used).toEqual({
      cases: 1,
      requests: 1,
      inputTokens: 10,
      outputTokens: 5,
    });
    expect(ledger.snapshot().reserved).toEqual({ cases: 0, requests: 0, inputTokens: 0, outputTokens: 0 });

    const conservative = ledger.reserveCase({
      maxRequests: 10,
      maxTotalInputTokens: 100000,
      maxTotalOutputTokens: 40960,
    });
    const unavailable = { status: 'unavailable' as const, reason: 'not reported' };
    ledger.settle(conservative, {
      inputTokens: unavailable,
      outputTokens: unavailable,
      totalTokens: unavailable,
      requests: unavailable,
      costUsd: unavailable,
    });
    expect(ledger.snapshot().used).toEqual({
      cases: 2,
      requests: 11,
      inputTokens: 100010,
      outputTokens: 40965,
    });

    const failing = cases.find((item) => item.manifest.id === 'clean-accuracy-harness')!;
    const failureLedger = new ExperimentBudgetLedger(protocol.protocol.experimentBudget);
    const failedRecord = await runEvaluationCase(failing, {
      baseline,
      protocol,
      mode: 'rules',
      execution: 'deterministic-replay',
      reviewer: fixtureReviewer,
      ledger: failureLedger,
      runReview: async () => {
        throw new Error('runner failed before usage');
      },
    });
    expect(failedRecord.status).toBe('failed');
    expect(failedRecord.failure).toEqual({ stage: 'review', reason: 'runner failed before usage' });
    expect(failureLedger.snapshot().used).toEqual({
      cases: 1,
      requests: 10,
      inputTokens: 100000,
      outputTokens: 40960,
    });
  });

  it('records actual usage before throwing when a case exceeds its reserved cap', () => {
    const ledger = new ExperimentBudgetLedger({
      maxCases: 5,
      maxRequests: 50,
      maxInputTokens: 10000,
      maxOutputTokens: 10000,
    });
    const reservation = ledger.reserveCase({
      maxRequests: 10,
      maxTotalInputTokens: 100,
      maxTotalOutputTokens: 100,
    });
    expect(() => ledger.settle(reservation, {
      inputTokens: { status: 'reported', value: 150, unit: 'tokens', source: 'provider' },
      outputTokens: { status: 'reported', value: 5, unit: 'tokens', source: 'provider' },
      totalTokens: { status: 'reported', value: 155, unit: 'tokens', source: 'provider' },
      requests: { status: 'reported', value: 1, unit: 'requests', source: 'harness' },
      costUsd: { status: 'unavailable', reason: 'no price' },
    })).toThrow(/case inputTokens/);
    expect(ledger.snapshot().used).toEqual({
      cases: 1,
      requests: 1,
      inputTokens: 150,
      outputTokens: 5,
    });
    expect(ledger.snapshot().reserved).toEqual({ cases: 0, requests: 0, inputTokens: 0, outputTokens: 0 });
  });
});

describe('enforceable output budgets', () => {
  const budgets = {
    maxInputTokensPerCall: 1000,
    maxTotalInputTokens: 100000,
    maxOutputTokensPerCall: 100,
    maxTotalOutputTokens: 150,
    maxRequests: 10,
    timeoutMs: 60000,
    maxParallel: 2,
  };
  const call = { provider: 'ollama' as const, attempt: 1, systemPrompt: 's', userPrompt: 'u' };

  it('reserves per-call output against the total and releases it after usage or failure', () => {
    const tracker = new ReviewBudgetTracker(budgets);
    expect(tracker.beforeCall(call)).toEqual({ maxOutputTokens: 100 });
    tracker.releaseCall();
    expect(tracker.beforeCall(call)).toEqual({ maxOutputTokens: 100 });
    tracker.recordUsage(
      { available: false, source: 'unavailable' },
      'x'.repeat(40),
    );
    expect(tracker.outputTokensUsed()).toBe(estimateTokens('x'.repeat(40)));
    expect(tracker.snapshot()).toMatchObject({
      requests: 2,
      estimatedOutputTokens: estimateTokens('x'.repeat(40)),
    });

    const second = tracker.beforeCall(call);
    expect(second.maxOutputTokens).toBe(100);
    tracker.recordUsage(
      { available: false, source: 'unavailable' },
      'x'.repeat(40),
    );
    expect(tracker.outputTokensUsed()).toBe(2 * estimateTokens('x'.repeat(40)));
  });

  it('rejects per-call and total output overages after a provider response', () => {
    const perCall = new ReviewBudgetTracker({ ...budgets, maxTotalOutputTokens: 1000 });
    perCall.beforeCall(call);
    expect(() => perCall.recordUsage(
      { available: true, source: 'provider', outputTokens: 101 },
    )).toThrow(/maxOutputTokensPerCall/);

    const total = new ReviewBudgetTracker(budgets);
    total.beforeCall(call);
    total.recordUsage({ available: true, source: 'provider', outputTokens: 80 });
    const capped = total.beforeCall(call);
    expect(capped.maxOutputTokens).toBe(70);
    expect(() => total.recordUsage(
      { available: true, source: 'provider', outputTokens: 71 },
    )).toThrow(/maxTotalOutputTokens/);

    const exhausted = new ReviewBudgetTracker(budgets);
    exhausted.beforeCall(call);
    exhausted.recordUsage({ available: true, source: 'provider', outputTokens: 75 });
    expect(exhausted.beforeCall(call)).toEqual({ maxOutputTokens: 75 });
    exhausted.recordUsage({ available: true, source: 'provider', outputTokens: 75 });
    expect(() => exhausted.beforeCall(call)).toThrow(/no output token allowance remains/);
  });

  it('releases the reservation for the completing call when concurrent calls finish out of order', () => {
    const tracker = new ReviewBudgetTracker(budgets);
    expect(tracker.beforeCall(call)).toEqual({ maxOutputTokens: 100 });
    expect(tracker.beforeCall(call)).toEqual({ maxOutputTokens: 50 });
    // The second call (50-token reservation) completes first.
    tracker.recordUsage({ available: true, source: 'provider', outputTokens: 40 }, undefined, 50);
    // The first call's 100-token reservation must still be held.
    expect(tracker.beforeCall(call)).toEqual({ maxOutputTokens: 10 });
  });

  it('reserves output, input and request budget for verification while allowing verification calls to use it', () => {
    const outputTracker = new ReviewBudgetTracker({ ...budgets, maxRequests: 5, maxTotalOutputTokens: 300 });
    outputTracker.setVerificationReserve({ inputTokens: 0, outputTokens: 150, requests: 0 });
    expect(outputTracker.beforeCall(call)).toEqual({ maxOutputTokens: 100 });
    outputTracker.recordUsage({ available: true, source: 'provider', outputTokens: 100 });
    expect(outputTracker.beforeCall(call)).toEqual({ maxOutputTokens: 50 });
    outputTracker.releaseCall(50);
    expect(outputTracker.beforeCall({ ...call, purpose: 'verification' })).toEqual({ maxOutputTokens: 100 });

    const inputTracker = new ReviewBudgetTracker({ ...budgets, maxTotalInputTokens: 100, maxInputTokensPerCall: 100, maxRequests: 5 });
    inputTracker.setVerificationReserve({ inputTokens: 40, outputTokens: 0, requests: 0 });
    const promptCall = { ...call, userPrompt: 'x'.repeat(190) };
    inputTracker.beforeCall(promptCall);
    expect(() => inputTracker.beforeCall(promptCall)).toThrow(/maxTotalInputTokens.*reserved for verification/);

    const requestTracker = new ReviewBudgetTracker({ ...budgets, maxRequests: 3 });
    requestTracker.setVerificationReserve({ inputTokens: 0, outputTokens: 0, requests: 1 });
    requestTracker.beforeCall(call);
    requestTracker.beforeCall(call);
    expect(() => requestTracker.beforeCall(call)).toThrow(/maxRequests.*reserved for verification/);
    requestTracker.releaseCall(100);
    requestTracker.releaseCall(50);
    expect(requestTracker.beforeCall({ ...call, purpose: 'verification' })).toBeTruthy();

    const overshootTracker = new ReviewBudgetTracker({ ...budgets, maxRequests: 5, maxTotalOutputTokens: 300 });
    overshootTracker.setVerificationReserve({ inputTokens: 0, outputTokens: 150, requests: 0 });
    overshootTracker.beforeCall(call);
    overshootTracker.recordUsage({ available: true, source: 'provider', outputTokens: 100 });
    const reviewAllowance = overshootTracker.beforeCall(call);
    expect(reviewAllowance).toEqual({ maxOutputTokens: 50 });
    expect(() => overshootTracker.recordUsage(
      { available: true, source: 'provider', outputTokens: 60 },
      undefined,
      reviewAllowance.maxOutputTokens,
    )).toThrow(/reserved review allowance|maxTotalOutputTokens/);
  });
});

describe('pending human adjudication queue', () => {
  it('queues all 11 cases as pending/provisional without human confirmation', () => {
    const queue = loadPendingAdjudicationQueueForRoot();
    expect(queue.status).toBe('pending-human-adjudication');
    expect(queue.humanConfirmationRequired).toBe(true);
    expect(queue.agentLabelsProvisional).toBe(true);
    expect(queue.protocolId).toBe(protocol.protocol.protocolId);
    expect(queue.protocolSha256).toBe(protocol.sha256);
    expect(queue.items).toHaveLength(11);
    expect(queue.items.map((item) => item.caseId).sort()).toEqual(
      cases.map((loaded) => loaded.manifest.id).sort(),
    );
    for (const item of queue.items) {
      const loaded = cases.find((candidate) => candidate.manifest.id === item.caseId)!;
      expect(item.reviewerId).toBe(loaded.manifest.reviewerId);
      expect(item.humanConfirmed).toBe(false);
      expect(item.curation.humanConfirmed).toBe(false);
      expect(item.status).toBe('pending-human-confirmation');
      expect(item.independentReview).toEqual({
        reviewer: null,
        reviewedAt: null,
        decision: null,
        notes: null,
      });
    }
    expect(validatePendingAdjudicationQueue(DEFAULT_REVIEW_ROOT, { queue, protocol })).toEqual([]);
    const readme = fs.readFileSync(path.join(DEFAULT_REVIEW_ROOT, 'adjudication', 'README.md'), 'utf-8');
    expect(readme).toContain('humanConfirmed');
    expect(readme).toContain('pending');
  });

  it('rejects any attempt to mark queued labels human-confirmed', () => {
    const queue = buildPendingAdjudicationQueue(DEFAULT_REVIEW_ROOT, {
      protocol,
      generatedAt: '2026-12-29T00:00:00.000Z',
    });
    const confirmed = {
      ...queue,
      items: queue.items.map((item, index) => index === 0
        ? { ...item, humanConfirmed: true }
        : item),
    };
    expect(PendingAdjudicationQueueSchema.safeParse(confirmed).success).toBe(false);
    const confirmedCuration = {
      ...queue,
      items: queue.items.map((item, index) => index === 0
        ? { ...item, curation: { ...item.curation, humanConfirmed: true } }
        : item),
    };
    expect(PendingAdjudicationQueueSchema.safeParse(confirmedCuration).success).toBe(false);
    expect(validatePendingAdjudicationQueue(DEFAULT_REVIEW_ROOT, {
      queue: confirmed as unknown as PendingAdjudicationQueue,
      protocol,
    }).join('\n')).toMatch(/must not claim human confirmation/);
  });

  it('rejects mismatches against the provisional oracle and missing cases', () => {
    const queue = loadPendingAdjudicationQueueForRoot();
    const mismatched: PendingAdjudicationQueue = {
      ...queue,
      items: queue.items.map((item, index) => index === 0
        ? { ...item, verdict: item.verdict === 'defect' ? 'clean' : 'defect' }
        : item),
    };
    expect(validatePendingAdjudicationQueue(DEFAULT_REVIEW_ROOT, {
      queue: mismatched,
      protocol,
    }).join('\n')).toMatch(/verdict does not match the provisional oracle/);

    const missing: PendingAdjudicationQueue = {
      ...queue,
      items: queue.items.slice(1),
    };
    expect(validatePendingAdjudicationQueue(DEFAULT_REVIEW_ROOT, {
      queue: missing,
      protocol,
    }).join('\n')).toMatch(/missing case/);

    const driftedDetails: PendingAdjudicationQueue = {
      ...queue,
      items: queue.items.map((item) => {
        if (item.defects.length === 0) return item;
        return {
          ...item,
          defects: item.defects.map((defect, index) => index === 0
            ? { ...defect, severity: defect.severity === 'low' ? 'high' : 'low' }
            : defect),
        };
      }),
    };
    expect(validatePendingAdjudicationQueue(DEFAULT_REVIEW_ROOT, {
      queue: driftedDetails,
      protocol,
    }).join('\n')).toMatch(/defect details do not match the provisional oracle/);

    const driftedSplit: PendingAdjudicationQueue = {
      ...queue,
      items: queue.items.map((item, index) => index === 0
        ? { ...item, split: item.split === 'holdout' ? 'development' : 'holdout' }
        : item),
    };
    expect(validatePendingAdjudicationQueue(DEFAULT_REVIEW_ROOT, {
      queue: driftedSplit,
      protocol,
    }).join('\n')).toMatch(/split does not match the manifest/);
  });
});
