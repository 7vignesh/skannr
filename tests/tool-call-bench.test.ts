/**
 * Tool-call benchmark logic, with stubbed tools so routes, fallbacks, coverage
 * and token sums are checked exactly. One test runs the real tools against the
 * real question set.
 */

import * as path from 'path';

import {
  lineOf,
  loadBaseline,
  mcpText,
  parseArgs,
  realTools,
  renderMarkdown,
  renderTimingComparison,
  runQuestion,
  runRaw,
  runSkannr,
  smallestCovering,
  type Tools,
} from '../benchmarks/tool-call-bench';
import { loadQueries, type Query } from '../benchmarks/accuracy-eval';
import type { FileSkeleton } from '../src/skeleton-store';

const SOURCE = ['import x', 'class A {', '  run() {', '    return SECRET_BODY;', '  }', '}', 'const LOOSE = 1;'].join('\n');

function skeleton(file: string): FileSkeleton {
  return {
    path: file,
    adapter: 'typescript',
    adapterVersion: 'ts-1',
    skeleton: 'class A {\n  run() { /* trimmed */ }\n}',
    lineRanges: [
      { symbol: 'class A', start: 2, end: 6 },
      { symbol: 'A.run', start: 3, end: 5 },
    ],
    totalLines: 7,
    originalTokenCount: 0,
    skeletonTokenCount: 0,
    cached: true,
    degraded: false,
  };
}

function stubTools(): Tools & { slices: string[] } {
  const slices: string[] = [];
  return {
    slices,
    read: () => SOURCE,
    skeleton: async (_r, f) => skeleton(f),
    slice: async (_r, f, symbol) => {
      slices.push(symbol);
      const r = skeleton(f).lineRanges.find((x) => x.symbol === symbol)!;
      return { path: f, symbol, startLine: r.start, endLine: r.end, text: SOURCE.split('\n').slice(r.start - 1, r.end).join('\n') };
    },
  };
}

const chars = (t: string): number => t.length;

function query(evidence: string[]): Query {
  return {
    id: 'q',
    category: 'edge-case',
    question: 'What does run return?',
    requires: { files: ['a.ts'], symbols: ['run'], terms: [] },
    evidence: evidence.map((quote) => ({ file: 'a.ts', quote })),
    groundTruth: 'x',
  };
}

describe('helpers', () => {
  it('lineOf finds the 1-based line of a quote', () => {
    expect(lineOf(SOURCE, 'return SECRET_BODY')).toBe(4);
    expect(lineOf(SOURCE, 'import x')).toBe(1);
    expect(lineOf(SOURCE, 'nope')).toBeNull();
  });

  it('smallestCovering picks the tightest symbol', () => {
    const { lineRanges } = skeleton('a.ts');
    expect(smallestCovering(lineRanges, 4)!.symbol).toBe('A.run');
    expect(smallestCovering(lineRanges, 2)!.symbol).toBe('class A');
    expect(smallestCovering(lineRanges, 7)).toBeNull();
  });

  it('parseArgs', () => {
    expect(parseArgs([])).toEqual({ runs: 5, help: false });
    expect(parseArgs(['--runs', '3'])).toEqual({ runs: 3, help: false });
    expect(parseArgs(['--baseline', 'old.json', '--baseline-label', 'v0.3.0'])).toEqual({
      runs: 5,
      help: false,
      baseline: 'old.json',
      baselineLabel: 'v0.3.0',
    });
    expect(() => parseArgs(['--runs', '0'])).toThrow(/positive integer/);
    expect(() => parseArgs(['--baseline'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--x'])).toThrow(/Unknown/);
  });

  it('renders a before/after timing table and loads a baseline file', () => {
    const md = renderTimingComparison(
      { label: 'v0.3.0', timing: { rawMs: 2, skannrColdMs: 2652.1, skannrWarmMs: 11.1, runs: 5 } },
      { rawMs: 2, skannrColdMs: 154.3, skannrWarmMs: 12.9, runs: 5 },
    );
    expect(md).toContain('| skannr, cold | 2652.1 | 154.3 | 17.2x |');
    expect(md).toContain('| skannr, warm (.skannr/cache) | 11.1 | 12.9 | 0.9x |');
    const fs = require('fs') as typeof import('fs');
    const os = require('os') as typeof import('os');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-bl-')), 'b.json');
    fs.writeFileSync(file, JSON.stringify({ generatedAt: '2026-11-29T00:00:00Z', timing: { rawMs: 1, skannrColdMs: 2, skannrWarmMs: 3, runs: 5 } }));
    expect(loadBaseline(file)).toEqual({ label: 'baseline (2026-11-29)', timing: { rawMs: 1, skannrColdMs: 2, skannrWarmMs: 3, runs: 5 } });
    fs.writeFileSync(file, '{}');
    expect(() => loadBaseline(file)).toThrow(/no timing block/);
  });
});

describe('routes', () => {
  it('raw reads every file once and counts the file text', async () => {
    const r = await runRaw(query(['return SECRET_BODY']), '/r', stubTools(), chars);
    expect(r.calls).toEqual([{ tool: 'Read', file: 'a.ts', tokens: SOURCE.length }]);
    expect(r.evidenceCovered).toBe(1);
  });

  it('skannr: skeleton only when the answer is in the skeleton', async () => {
    const tools = stubTools();
    const r = await runSkannr(query(['class A {']), '/r', tools, chars);
    expect(r.calls.map((c) => c.tool)).toEqual(['get_file_skeleton']);
    expect(r.calls[0].tokens).toBe(mcpText(skeleton('a.ts')).length);
    expect(r.evidenceCovered).toBe(1);
    expect(r.fallbacks).toBe(0);
  });

  it('skannr: opens the tightest symbol for a body line, once per symbol', async () => {
    const tools = stubTools();
    const r = await runSkannr(query(['return SECRET_BODY', '    return']), '/r', tools, chars);
    expect(r.calls.map((c) => c.tool)).toEqual(['get_file_skeleton', 'read_symbol_range']);
    expect(tools.slices).toEqual(['A.run']);
    expect(r.evidenceCovered).toBe(2);
    expect(r.tokens).toBe(r.calls.reduce((s, c) => s + c.tokens, 0));
  });

  it('skannr: falls back to a full Read when the line is outside every symbol', async () => {
    const r = await runSkannr(query(['const LOOSE = 1;']), '/r', stubTools(), chars);
    expect(r.calls.map((c) => c.tool)).toEqual(['get_file_skeleton', 'Read']);
    expect(r.fallbacks).toBe(1);
    expect(r.evidenceCovered).toBe(1);
  });

  it('coverage is measured on what was returned, not assumed', async () => {
    const tools = stubTools();
    tools.slice = async () => ({ text: 'something else' });
    const r = await runSkannr(query(['return SECRET_BODY']), '/r', tools, chars);
    expect(r.evidenceCovered).toBe(0);
  });

  it('renderMarkdown totals the rows', async () => {
    const q = await runQuestion(query(['return SECRET_BODY']), '/r', stubTools(), chars);
    const md = renderMarkdown([q, q], { rawMs: 1, skannrColdMs: 2, skannrWarmMs: 3, runs: 4 });
    expect(md).toContain('| **All 2** | 2 | 2 |');
    expect(md).toContain('median of 4');
  });
});

describe('real question set', () => {
  it('both routes cover every answer line of every question', async () => {
    const root = path.resolve(__dirname, '..');
    const queries = loadQueries(path.join(root, 'benchmarks', 'queries.json'));
    for (const q of queries) {
      const r = await runQuestion(q, root, realTools(true), chars);
      expect([q.id, r.raw.evidenceCovered]).toEqual([q.id, r.raw.evidenceTotal]);
      expect([q.id, r.skannr.evidenceCovered]).toEqual([q.id, r.skannr.evidenceTotal]);
    }
  });
});
