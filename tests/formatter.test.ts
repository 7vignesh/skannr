import { formatHuman, formatMarkdown, withCliMetrics } from '../src/formatter';
import { DEFAULT_CACHE_CONFIG } from '../src/cache';
import type { AnalysisResult, FileAnalysis } from '../src/types';
import * as path from 'path';

function file(orig: number, skel: number): FileAnalysis {
  return { path: 'a.ts', skeleton: 'x', originalTokenCount: orig, skeletonTokenCount: skel } as FileAnalysis;
}

function result(files: FileAnalysis[]): AnalysisResult {
  return { question: 'q', root: '/r', limit: 5, files } as AnalysisResult;
}

describe('withCliMetrics', () => {
  it('reports a percent computed from the measured token counts', () => {
    const r = withCliMetrics(result([file(1000, 250), file(1000, 250)]), 5);
    expect(r.tokenReduction).toBe(75);
  });

  it('keeps a negative reduction when skeletons are larger than the source', () => {
    const r = withCliMetrics(result([file(100, 150)]), 5);
    expect(r.tokenReduction).toBe(-50);
  });

  it('leaves the reduction undefined when there is nothing to measure', () => {
    expect(withCliMetrics(result([]), 5).tokenReduction).toBeUndefined();
  });
});

describe('formatters never invent a reduction figure', () => {
  const empty = withCliMetrics(result([]), 7);

  it('human output omits the claim without a measurement', () => {
    const out = formatHuman(empty);
    expect(out).not.toContain('96.5');
    expect(out).not.toContain('token reduction');
  });

  it('markdown output omits the claim without a measurement', () => {
    const out = formatMarkdown(empty);
    expect(out).not.toContain('96.5');
    expect(out).not.toContain('NaN');
  });

  it('states measured savings and measured increases', () => {
    expect(formatMarkdown(withCliMetrics(result([file(1000, 400)]), 1))).toContain('60% fewer tokens than the raw files');
    expect(formatMarkdown(withCliMetrics(result([file(100, 150)]), 1))).toContain('50% more tokens than the raw files');
  });
});

describe('default cache location', () => {
  it('is .skannr/cache under the working directory', () => {
    expect(DEFAULT_CACHE_CONFIG.cacheDir).toBe(path.join(process.cwd(), '.skannr', 'cache'));
  });
});
