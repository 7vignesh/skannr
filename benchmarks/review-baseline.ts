/**
 * Offline review-benchmark runner, scorer and baseline report (R0.b).
 *
 * Reconstructs every case from its fixture and runs the pinned legacy Guard
 * scanners-only reviewer (no provider, no model, no paid API call), or loads
 * previously recorded reviewer raw records, matches findings to oracle
 * defects, aggregates metrics and writes the JSON and Markdown baseline report.
 *
 * Usage: npm run bench:review [-- --report-only] [--root <dir>]
 */

import * as fs from 'fs';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import {
  DEFAULT_REVIEW_ROOT,
  loadBaseline,
  validateCorpus,
} from '../src/review-benchmark/corpus';
import {
  LEGACY_GUARD_REVIEWER_ID,
  writeCaseRecord,
} from '../src/review-benchmark/runner';
import {
  ExperimentBudgetLedger,
  runEvaluationCase,
  verifyDeterministicReplay,
} from '../src/review-benchmark/evaluation';
import { loadEvaluationProtocol, type LoadedEvaluationProtocol } from '../src/review-benchmark/protocol';
import {
  isSemanticEvaluationMode,
  isSubscriptionBenchmarkProvider,
  runSubscriptionBenchmark,
  SEMANTIC_EVALUATION_MODES,
  SUBSCRIPTION_BENCHMARK_PROVIDERS,
  type SemanticEvaluationMode,
  type SubscriptionBenchmarkProvider,
} from '../src/review-benchmark/subscription';
import {
  loadAdjudications,
  loadRawRecords,
  type ReviewerDescriptor,
} from '../src/review-benchmark/records';
import {
  buildReport,
  recordsIndicatePaidInference,
  type BaselineReport,
  type ReviewerDataset,
} from '../src/review-benchmark/scoring';
import { renderReportMarkdown } from '../src/review-benchmark/report';
import type { GuardResult } from '../src/guard/types';
import type { RunOptions } from '../src/guard/review-runner';

const USAGE =
  'Usage: npm run bench:review [-- --report-only] [--replay] [--root <dir>]\n' +
  '       npm run bench:review -- --provider <kiro-cli|codex-cli|qoder-cli> --model <id> [--mode <mode>] [--case <id>]... [--root <dir>]\n' +
  '  Runs the pinned legacy Guard scanners-only reviewer on every corpus case\n' +
  '  (no model, no paid call), writes raw records under records/ and writes\n' +
  '  reports/baseline.json and reports/baseline.md.\n' +
  '  --report-only  Skip the runner and score existing raw records only.\n' +
  '  --replay       Verify committed raw records against the frozen protocol,\n' +
  '                 corpus fixtures and blinded reviewer inputs without running.\n' +
  '  --root <dir>   Review benchmark root (default benchmarks/review).\n' +
  '  --provider <name>  Prepare a subscription CLI benchmark arm (no fallback).\n' +
  '                 Refuses before discovery/calls unless the protocol authorizes\n' +
  '                 live model runs; frozen Gate 0 does not authorize them.\n' +
  '  --model <id>   Model id recorded and passed to the selected CLI.\n' +
  '  --mode <mode>  rules | correctness | deep (default: rules).\n' +
  '  --case <id>    Run only this corpus case (repeatable; requires --provider).\n';

export interface CliArgs {
  root?: string;
  reportOnly: boolean;
  replay: boolean;
  help: boolean;
  provider?: SubscriptionBenchmarkProvider;
  model?: string;
  mode?: SemanticEvaluationMode;
  caseIds?: string[];
}

export function parseArgs(argv: string[]): CliArgs {
  let root: string | undefined;
  let reportOnly = false;
  let replay = false;
  let help = false;
  let provider: SubscriptionBenchmarkProvider | undefined;
  let model: string | undefined;
  let mode: SemanticEvaluationMode | undefined;
  const caseIds: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--report-only') {
      reportOnly = true;
    } else if (arg === '--replay') {
      replay = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--root') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('--root requires a directory');
      root = value;
      i += 1;
    } else if (arg === '--provider') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('--provider requires one of: ' + SUBSCRIPTION_BENCHMARK_PROVIDERS.join(', '));
      }
      if (!isSubscriptionBenchmarkProvider(value)) {
        throw new Error(
          `Unsupported subscription provider: ${value}. Supported: ${SUBSCRIPTION_BENCHMARK_PROVIDERS.join(', ')}`,
        );
      }
      provider = value;
      i += 1;
    } else if (arg === '--model') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('--model requires a model id');
      model = value;
      i += 1;
    } else if (arg === '--mode') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('--mode requires one of: ' + SEMANTIC_EVALUATION_MODES.join(', '));
      }
      if (!isSemanticEvaluationMode(value)) {
        throw new Error(
          `Unsupported subscription benchmark mode: ${value}. Supported: ${SEMANTIC_EVALUATION_MODES.join(', ')}`,
        );
      }
      mode = value;
      i += 1;
    } else if (arg === '--case') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--') || !value.trim()) {
        throw new Error('--case requires a case id');
      }
      caseIds.push(value.trim());
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (replay && reportOnly) {
    throw new Error('--replay cannot be combined with --report-only');
  }
  const subscriptionRequested =
    provider !== undefined || model !== undefined || mode !== undefined || caseIds.length > 0;
  if (subscriptionRequested) {
    if (replay || reportOnly) {
      throw new Error('--provider/--model/--mode/--case cannot be combined with --replay or --report-only');
    }
    if (provider && !model) {
      throw new Error('--provider requires --model so the reviewer model is explicit');
    }
    if (model && !provider) {
      throw new Error('--model requires --provider');
    }
    if (mode && !provider) {
      throw new Error('--mode requires --provider');
    }
    if (caseIds.length > 0 && !provider) {
      throw new Error('--case requires --provider');
    }
  }
  return {
    root,
    reportOnly,
    replay,
    help,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(mode ? { mode } : {}),
    ...(caseIds.length > 0 ? { caseIds } : {}),
  };
}

/**
 * Load every reviewer record directory under `<root>/records/<reviewer-id>/`
 * and any matching adjudications file under `<root>/adjudications/`.
 */
export function loadReviewerDatasets(root: string): ReviewerDataset[] {
  const recordsRoot = path.join(root, 'records');
  if (!fs.existsSync(recordsRoot)) return [];
  const reviewerIds = fs
    .readdirSync(recordsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  const datasets: ReviewerDataset[] = [];
  for (const reviewerId of reviewerIds) {
    const records = loadRawRecords(path.join(recordsRoot, reviewerId));
    if (records.length === 0) continue;
    const reviewer: ReviewerDescriptor = records[0].reviewer;
    for (const record of records) {
      if (record.reviewer.id !== reviewerId) {
        throw new Error(
          `records/${reviewerId}/${record.caseId}.json has reviewer id "${record.reviewer.id}", expected "${reviewerId}"`,
        );
      }
      if (!isDeepStrictEqual(record.reviewer, reviewer)) {
        throw new Error(
          `records/${reviewerId}/${record.caseId}.json has a reviewer descriptor that differs from its sibling records`,
        );
      }
    }

    const adjudicationsFile = path.join(root, 'adjudications', `${reviewerId}.json`);
    let adjudications: ReviewerDataset['adjudications'];
    if (fs.existsSync(adjudicationsFile)) {
      const file = loadAdjudications(adjudicationsFile);
      if (file.reviewerId !== reviewerId) {
        throw new Error(
          `adjudications/${reviewerId}.json declares reviewerId "${file.reviewerId}", expected "${reviewerId}"`,
        );
      }
      adjudications = file.adjudications;
    }

    datasets.push({ reviewer, records, ...(adjudications ? { adjudications } : {}) });
  }
  return datasets;
}

export interface BaselineRunOptions {
  root?: string;
  reportOnly?: boolean;
  generatedAt?: string;
  log?: (message: string) => void;
  runReview?: (options: RunOptions) => Promise<GuardResult>;
  now?: () => number;
  protocol?: LoadedEvaluationProtocol;
  ledger?: ExperimentBudgetLedger;
}

export interface BaselineRunResult {
  report: BaselineReport;
  jsonPath: string;
  markdownPath: string;
  recordsWritten: string[];
}

export async function runBaseline(options: BaselineRunOptions = {}): Promise<BaselineRunResult> {
  const root = path.resolve(options.root ?? DEFAULT_REVIEW_ROOT);
  const log = options.log ?? (() => undefined);
  const validation = validateCorpus(root, { verifyPatches: true });
  if (validation.problems.length > 0) {
    throw new Error(`Corpus validation failed:\n${validation.problems.map((p) => `  - ${p}`).join('\n')}`);
  }
  const baseline = loadBaseline(root);
  const protocol = options.protocol ?? loadEvaluationProtocol(root);
  const ledger = options.ledger ?? new ExperimentBudgetLedger(protocol.protocol.experimentBudget);
  const cases = validation.cases;
  const recordsWritten: string[] = [];

  if (!options.reportOnly) {
    const recordsDir = path.join(root, 'records', LEGACY_GUARD_REVIEWER_ID);
    for (const loaded of cases) {
      const record = await runEvaluationCase(loaded, {
        root,
        baseline,
        protocol,
        mode: 'scanners-only',
        execution: 'deterministic-replay',
        ledger,
        ...(options.runReview ? { runReview: options.runReview } : {}),
        ...(options.now ? { now: options.now } : {}),
      });
      const file = writeCaseRecord(recordsDir, record);
      recordsWritten.push(file);
      log(
        `${loaded.manifest.id}: ${record.status}, ${record.findings.length} finding(s), ` +
        `${record.durationMs} ms -> ${path.relative(root, file).split(path.sep).join('/')}`,
      );
    }
  }

  const datasets = loadReviewerDatasets(root);
  const report = buildReport({
    cases,
    baseline,
    datasets,
    protocol,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    root,
    liveModelRunsPerformed: datasets.some((dataset) => dataset.reviewer.kind === 'external-model'),
    paidInferencePerformed: datasets.some((dataset) => recordsIndicatePaidInference(dataset.records)),
  });

  const reportsDir = path.join(root, 'reports');
  fs.mkdirSync(reportsDir, { recursive: true });
  const jsonPath = path.join(reportsDir, 'baseline.json');
  const markdownPath = path.join(reportsDir, 'baseline.md');
  fs.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
  fs.writeFileSync(markdownPath, renderReportMarkdown(report));
  log(`Wrote ${path.relative(root, jsonPath).split(path.sep).join('/')} and ${path.relative(root, markdownPath).split(path.sep).join('/')}`);
  return { report, jsonPath, markdownPath, recordsWritten };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (args.replay) {
    const replay = verifyDeterministicReplay(path.resolve(args.root ?? DEFAULT_REVIEW_ROOT));
    for (const problem of replay.problems) process.stderr.write(`${problem}\n`);
    if (replay.problems.length > 0) return 1;
    process.stdout.write(
      `Deterministic replay verified: ${replay.records.length} record(s), ` +
      `protocol ${replay.protocol?.protocol.protocolId} (${replay.protocol?.sha256.slice(0, 12)})\n`,
    );
    return 0;
  }
  if (args.provider) {
    const result = await runSubscriptionBenchmark({
      root: args.root,
      provider: args.provider,
      model: args.model!,
      mode: args.mode ?? 'rules',
      ...(args.caseIds ? { caseIds: args.caseIds } : {}),
      log: (message) => process.stderr.write(`${message}\n`),
    });
    process.stdout.write(
      `Subscription benchmark: ${result.records.length} record(s), reviewer ${result.reviewer.id}, ` +
      `provider ${result.provider} ${result.discovery.version ?? 'unknown'}, mode ${result.mode}\n`,
    );
    return 0;
  }
  const result = await runBaseline({
    root: args.root,
    reportOnly: args.reportOnly,
    log: (message) => process.stderr.write(`${message}\n`),
  });
  const reviewers = result.report.reviewers.map((reviewer) => reviewer.reviewer.id).join(', ') || 'none';
  process.stdout.write(
    `Review baseline: ${result.report.corpus.caseCount} cases, ` +
    `${result.report.corpus.defectCount} defects, reviewers: ${reviewers}\n`,
  );
  return 0;
}

if (require.main === module) {
  main().then(
    (code) => void (process.exitCode = code),
    (error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
