/**
 * Tool-call benchmark: a scripted, zero-LLM comparison of two ways an agent can
 * gather the code it needs to answer a question.
 *
 *   raw     Read every file the question needs, in full.
 *   skannr  get_file_skeleton for each of those files, then read_symbol_range for
 *           every answer line the skeleton does not already contain (the smallest
 *           symbol range that covers it). A line outside every symbol range falls
 *           back to a full Read of that file.
 *
 * The questions and their answer lines ("evidence") come from
 * benchmarks/queries.json, so both routes are checked against the same ground
 * truth. The skannr route is scripted with that ground truth: it always opens
 * the right symbol. It is an upper bound on a skeleton-first agent, not a
 * measurement of one. No model is called.
 *
 * Tokens are counted on the exact text each tool returns: the file for Read, the
 * JSON the skannr MCP server sends for the other two (o200k_base). Latency is
 * in-process wall time of the same functions the MCP server calls, median of
 * several runs; it excludes Node startup, MCP transport and the model.
 *
 * Usage: npm run bench:tools [-- --runs <n>]
 */

import * as fs from 'fs';
import * as path from 'path';
import { getFileSkeleton, readSymbolRange, type FileSkeleton } from '../src/skeleton-store';
import { loadQueries, validateQueries, type Query } from './accuracy-eval';
import { countSourceTokens, median, normalizeEol } from './token-bench';

const REPO_ROOT = path.resolve(__dirname, '..');
const QUERIES_FILE = path.join(__dirname, 'queries.json');
const RESULTS_FILE = path.join(__dirname, 'results', 'tool-call-bench.json');
export const DEFAULT_RUNS = 5;

const USAGE =
  'Usage: npm run bench:tools [-- --runs <n>] [--baseline <previous tool-call-bench.json> [--baseline-label <name>]]\n';

export type ToolName = 'Read' | 'get_file_skeleton' | 'read_symbol_range';

export interface ToolCall {
  tool: ToolName;
  file: string;
  /** For read_symbol_range: the symbol from lineRanges. */
  symbol?: string;
  /** Tokens of the text the tool returns to the agent. */
  tokens: number;
}

export interface RouteResult {
  calls: ToolCall[];
  tokens: number;
  /** Evidence lines found verbatim in what the route returned. */
  evidenceCovered: number;
  evidenceTotal: number;
}

export interface QuestionResult {
  id: string;
  files: number;
  raw: RouteResult;
  skannr: RouteResult;
  /** Skannr calls that had to fall back to a full Read (answer line outside every symbol). */
  fallbacks: number;
}

export interface Tools {
  read: (root: string, file: string) => string;
  skeleton: (root: string, file: string) => Promise<FileSkeleton>;
  slice: (root: string, file: string, symbol: string) => Promise<unknown>;
}

/** What the MCP server returns: `JSON.stringify(payload, null, 2)` (see src/mcp-server.ts). */
export const mcpText = (payload: unknown): string => JSON.stringify(payload, null, 2);

export const realTools = (useCache: boolean): Tools => ({
  read: (root, file) => normalizeEol(fs.readFileSync(path.join(root, file), 'utf-8')),
  skeleton: (root, file) => getFileSkeleton(root, file, { useCache }),
  slice: (root, file, symbol) => readSymbolRange(root, file, { symbol }, { useCache }),
});

/** 1-based line of the first occurrence of `quote` in `text`, or null. */
export function lineOf(text: string, quote: string): number | null {
  const at = text.indexOf(quote);
  return at < 0 ? null : text.slice(0, at).split('\n').length;
}

/** The smallest range containing `line` (ties: the first one). */
export function smallestCovering(ranges: FileSkeleton['lineRanges'], line: number): FileSkeleton['lineRanges'][number] | null {
  let best: FileSkeleton['lineRanges'][number] | null = null;
  for (const r of ranges) {
    if (r.start <= line && line <= r.end && (!best || r.end - r.start < best.end - best.start)) best = r;
  }
  return best;
}

function covered(query: Query, returned: Map<string, string[]>): number {
  return query.evidence.filter((e) => (returned.get(e.file) ?? []).some((t) => t.includes(e.quote))).length;
}

export async function runRaw(query: Query, root: string, tools: Tools, count: (t: string) => number): Promise<RouteResult> {
  const calls: ToolCall[] = [];
  const returned = new Map<string, string[]>();
  for (const file of query.requires.files) {
    const text = tools.read(root, file);
    calls.push({ tool: 'Read', file, tokens: count(text) });
    returned.set(file, [text]);
  }
  return {
    calls,
    tokens: calls.reduce((s, c) => s + c.tokens, 0),
    evidenceCovered: covered(query, returned),
    evidenceTotal: query.evidence.length,
  };
}

export async function runSkannr(
  query: Query,
  root: string,
  tools: Tools,
  count: (t: string) => number,
): Promise<RouteResult & { fallbacks: number }> {
  const calls: ToolCall[] = [];
  const returned = new Map<string, string[]>();
  let fallbacks = 0;

  for (const file of query.requires.files) {
    const sk = await tools.skeleton(root, file);
    calls.push({ tool: 'get_file_skeleton', file, tokens: count(mcpText(sk)) });
    const got = [normalizeEol(sk.skeleton)];
    returned.set(file, got);

    const source = tools.read(root, file);
    const opened = new Set<string>();
    let fullRead = false;
    for (const e of query.evidence.filter((ev) => ev.file === file)) {
      if (fullRead || got.some((t) => t.includes(e.quote))) continue;
      const line = lineOf(source, e.quote);
      const range = line === null ? null : smallestCovering(sk.lineRanges, line);
      if (!range) {
        calls.push({ tool: 'Read', file, tokens: count(source) });
        got.push(source);
        fallbacks++;
        fullRead = true;
        continue;
      }
      if (opened.has(range.symbol)) continue;
      opened.add(range.symbol);
      const slice = await tools.slice(root, file, range.symbol);
      calls.push({ tool: 'read_symbol_range', file, symbol: range.symbol, tokens: count(mcpText(slice)) });
      got.push((slice as { text: string }).text);
    }
  }

  return {
    calls,
    tokens: calls.reduce((s, c) => s + c.tokens, 0),
    evidenceCovered: covered(query, returned),
    evidenceTotal: query.evidence.length,
    fallbacks,
  };
}

export async function runQuestion(query: Query, root: string, tools: Tools, count: (t: string) => number): Promise<QuestionResult> {
  const raw = await runRaw(query, root, tools, count);
  const { fallbacks, ...skannr } = await runSkannr(query, root, tools, count);
  return { id: query.id, files: query.requires.files.length, raw, skannr, fallbacks };
}

export interface Timing {
  rawMs: number;
  skannrColdMs: number;
  skannrWarmMs: number;
  runs: number;
}

/** Timings from an earlier results file, to show before/after in the same report. */
export interface Baseline {
  label: string;
  timing: Timing;
}

const ratio = (before: number, after: number): string => (after > 0 ? `${(before / after).toFixed(1)}x` : 'n/a');

/** A before/after table for the in-process times. */
export function renderTimingComparison(baseline: Baseline, now: Timing, nowLabel = 'this run'): string {
  const row = (name: string, b: number, a: number): string => `| ${name} | ${b} | ${a} | ${ratio(b, a)} |`;
  return [
    `| Route (all questions, median) | ${baseline.label} (ms) | ${nowLabel} (ms) | Speed-up |`,
    '|---|---:|---:|---:|',
    row('raw', baseline.timing.rawMs, now.rawMs),
    row('skannr, cold', baseline.timing.skannrColdMs, now.skannrColdMs),
    row('skannr, warm (.skannr/cache)', baseline.timing.skannrWarmMs, now.skannrWarmMs),
  ].join('\n');
}

/** Read a previous tool-call-bench.json for --baseline. */
export function loadBaseline(file: string, label?: string): Baseline {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { timing?: Timing; generatedAt?: string };
  const t = parsed.timing;
  if (!t || typeof t.skannrColdMs !== 'number' || typeof t.skannrWarmMs !== 'number' || typeof t.rawMs !== 'number') {
    throw new Error(`${file} has no timing block`);
  }
  return { label: label ?? `baseline${parsed.generatedAt ? ` (${parsed.generatedAt.slice(0, 10)})` : ''}`, timing: t };
}

/** Median wall time of replaying each route's calls, in-process. */
export async function timeRoutes(queries: Query[], root: string, runs: number, now: () => number = () => performance.now()): Promise<Timing> {
  const count = (): number => 0;
  const pass = async (route: 'raw' | 'cold' | 'warm'): Promise<number> => {
    const t0 = now();
    for (const q of queries) {
      if (route === 'raw') await runRaw(q, root, realTools(true), count);
      else await runSkannr(q, root, realTools(route === 'warm'), count);
    }
    return now() - t0;
  };
  // One untimed pass of each to load modules and grammars and fill the cache.
  await pass('raw');
  await pass('cold');
  await pass('warm');
  const sample = async (route: 'raw' | 'cold' | 'warm'): Promise<number> => {
    const out: number[] = [];
    for (let i = 0; i < runs; i++) out.push(await pass(route));
    return Math.round(median(out) * 10) / 10;
  };
  return { rawMs: await sample('raw'), skannrColdMs: await sample('cold'), skannrWarmMs: await sample('warm'), runs };
}

const nf = new Intl.NumberFormat('en-US');

export function renderMarkdown(results: QuestionResult[], timing?: Timing): string {
  const lines: string[] = [];
  lines.push(
    '| Question | Files | Raw: calls | Raw: tokens | Skannr: calls | Skannr: tokens | Saved | Answer lines covered (raw / skannr) |',
    '|---|---:|---:|---:|---:|---:|---:|---|',
  );
  for (const r of results) {
    const saved = r.raw.tokens > 0 ? `${Math.round(1000 * (1 - r.skannr.tokens / r.raw.tokens)) / 10}%` : 'n/a';
    lines.push(
      `| ${r.id} | ${r.files} | ${r.raw.calls.length} | ${nf.format(r.raw.tokens)} | ${r.skannr.calls.length}${r.fallbacks ? ` (${r.fallbacks} full read)` : ''} | ${nf.format(r.skannr.tokens)} | ${saved} | ${r.raw.evidenceCovered}/${r.raw.evidenceTotal} / ${r.skannr.evidenceCovered}/${r.skannr.evidenceTotal} |`,
    );
  }
  const sum = (f: (r: QuestionResult) => number): number => results.reduce((s, r) => s + f(r), 0);
  const rawTok = sum((r) => r.raw.tokens);
  const skTok = sum((r) => r.skannr.tokens);
  lines.push(
    `| **All ${results.length}** | ${sum((r) => r.files)} | ${sum((r) => r.raw.calls.length)} | ${nf.format(rawTok)} | ${sum((r) => r.skannr.calls.length)} | ${nf.format(skTok)} | ${rawTok > 0 ? `${Math.round(1000 * (1 - skTok / rawTok)) / 10}%` : 'n/a'} | ${sum((r) => r.raw.evidenceCovered)}/${sum((r) => r.raw.evidenceTotal)} / ${sum((r) => r.skannr.evidenceCovered)}/${sum((r) => r.skannr.evidenceTotal)} |`,
  );
  if (timing) {
    lines.push(
      '',
      `In-process time for all ${results.length} questions (median of ${timing.runs}): raw ${timing.rawMs} ms, skannr cold ${timing.skannrColdMs} ms, skannr warm (from .skannr/cache) ${timing.skannrWarmMs} ms.`,
    );
  }
  return lines.join('\n');
}

export interface CliArgs {
  runs: number;
  help: boolean;
  /** A previous tool-call-bench.json whose timings are shown next to this run's. */
  baseline?: string;
  baselineLabel?: string;
}

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { runs: DEFAULT_RUNS, help: false };
  const value = (i: number, flag: string): string => {
    const v = argv[i];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--runs' || a.startsWith('--runs=')) {
      const v = a === '--runs' ? argv[++i] : a.slice('--runs='.length);
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new Error('--runs needs a positive integer');
      args.runs = n;
    } else if (a === '--baseline') args.baseline = value(++i, a);
    else if (a === '--baseline-label') args.baselineLabel = value(++i, a);
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : e}\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  // Read the baseline before this run overwrites the results file it may point at.
  let baseline: Baseline | undefined;
  if (args.baseline) {
    try {
      baseline = loadBaseline(args.baseline, args.baselineLabel);
    } catch (e) {
      process.stderr.write(`${e instanceof Error ? e.message : e}\n`);
      return 2;
    }
  }

  const queries = loadQueries(QUERIES_FILE);
  const invalid = validateQueries(queries, REPO_ROOT);
  if (invalid.length > 0) {
    process.stderr.write(`The question set does not match the source:\n  ${invalid.join('\n  ')}\n`);
    return 1;
  }

  const results: QuestionResult[] = [];
  for (const q of queries) results.push(await runQuestion(q, REPO_ROOT, realTools(true), countSourceTokens));
  const timing = await timeRoutes(queries, REPO_ROOT, args.runs);

  process.stdout.write(renderMarkdown(results, timing) + '\n');
  if (baseline) process.stdout.write('\n' + renderTimingComparison(baseline, timing) + '\n');
  fs.mkdirSync(path.dirname(RESULTS_FILE), { recursive: true });
  fs.writeFileSync(
    RESULTS_FILE,
    JSON.stringify(
      {
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        tokenizer: { package: 'gpt-tokenizer', version: require('gpt-tokenizer/package.json').version, encoding: 'o200k_base' },
        node: process.version,
        platform: `${process.platform} ${process.arch}`,
        model: 'none (scripted)',
        timing,
        ...(baseline ? { baseline } : {}),
        results,
      },
      null,
      2,
    ) + '\n',
  );
  process.stderr.write(`Wrote ${path.relative(REPO_ROOT, RESULTS_FILE).split(path.sep).join('/')}\n`);
  return 0;
}

if (require.main === module) {
  main().then(
    (code) => void (process.exitCode = code),
    (e) => {
      process.stderr.write(`${e instanceof Error ? e.stack ?? e.message : e}\n`);
      process.exitCode = 1;
    },
  );
}
