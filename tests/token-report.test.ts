/**
 * Token Diet Report: data, redaction and the two renderers. Uses a fixed
 * tokenizer (one token per word) so the numbers are exact and stable.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  buildTokenReport,
  isTestFile,
  reductionPct,
  renderHtml,
  renderMarkdown,
  type Tokenizer,
  type TokenReport,
} from '../src/token-report';

const WORDS: Tokenizer = {
  name: 'approximate',
  exact: false,
  count: (t) => t.split(/\s+/).filter(Boolean).length,
};

let root: string;

function write(rel: string, body: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
}

const BIG_FN = (name: string) =>
  `export function ${name}(a: number): number {\n` +
  Array.from({ length: 30 }, (_, i) => `  const v${i} = a * ${i} + Math.round(a / ${i + 1});`).join('\n') +
  `\n  return a;\n}\n`;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-report-')));
  write('src/core/util.ts', BIG_FN('helper'));
  write('src/core/main.ts', `import { helper } from './util';\n` + BIG_FN('run'));
  write('src/api/routes.ts', `import { helper } from '../core/util';\nimport { run } from '../core/main';\n` + BIG_FN('route'));
  // declaration-only file: the skeleton adds a header and range comments, so it grows
  write('src/types.ts', 'export type A = string;\n');
  write('src/core/util.test.ts', BIG_FN('testHelper'));
  write('README.md', '# readme\n');
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('isTestFile', () => {
  it.each([
    'tests/a.ts', 'src/__tests__/a.ts', 'test/x.py', 'src/a.test.ts', 'src/a.spec.tsx',
    'pkg/test_a.py', 'pkg/a_test.py', 'pkg/a_test.go', 'src/main/java/FooTest.java', 'FooTests.java',
  ])('%s is a test file', (p) => expect(isTestFile(p)).toBe(true));

  it.each(['src/a.ts', 'src/contest.ts', 'src/testing.py', 'src/attest/a.go', 'src/Testimony.java', 'latest/x.ts'])(
    '%s is not a test file',
    (p) => expect(isTestFile(p)).toBe(false),
  );
});

describe('buildTokenReport', () => {
  let report: TokenReport;
  beforeEach(async () => {
    report = await buildTokenReport(root, { tokenizer: WORDS });
  });

  it('measures supported non-test files and accounts for everything it skipped', () => {
    expect(report.totals.files).toBe(4);
    expect(report.skipped).toEqual({ tests: 1, unsupported: 1, parserFallback: 0, unreadable: 0 });
    expect(report.tokenizer).toEqual({ name: 'approximate', exact: false });
    expect(report.includesTests).toBe(false);
  });

  it('groups by directory, sorted by raw size, with sums that match the totals', () => {
    expect(report.directories.map((d) => d.dir)).toEqual(['src/core', 'src/api', 'src']);
    const sum = (k: 'rawTokens' | 'skeletonTokens' | 'files') => report.directories.reduce((s, d) => s + d[k], 0);
    expect(sum('rawTokens')).toBe(report.totals.rawTokens);
    expect(sum('skeletonTokens')).toBe(report.totals.skeletonTokens);
    expect(sum('files')).toBe(report.totals.files);
    for (const d of report.directories) expect(d.reductionPct).toBe(reductionPct(d.rawTokens, d.skeletonTokens));
    expect(report.totals.reductionPct!).toBeGreaterThan(50);
  });

  it('keeps negative-compression files visible', () => {
    expect(report.larger.map((f) => f.path)).toEqual(['src/types.ts']);
    expect(report.larger[0].skeletonTokens).toBeGreaterThan(report.larger[0].rawTokens);
    const src = report.directories.find((d) => d.dir === 'src')!;
    expect(src.reductionPct!).toBeLessThan(0);
  });

  it('counts relative-import coupling and ranks hotspots by fan-in', () => {
    expect(report.hotspots.map((f) => [f.path, f.fanIn, f.fanOut])).toEqual([
      ['src/core/util.ts', 2, 0],
      ['src/core/main.ts', 1, 1],
    ]);
  });

  it('--include-tests measures test files', async () => {
    const withTests = await buildTokenReport(root, { tokenizer: WORDS, includeTests: true });
    expect(withTests.totals.files).toBe(5);
    expect(withTests.skipped.tests).toBe(0);
    expect(withTests.includesTests).toBe(true);
  });

  it('uses the per-file skeleton cache', async () => {
    const entries = fs.readdirSync(path.join(root, '.skannr', 'cache')).filter((f) => f.endsWith('.json'));
    expect(entries).toHaveLength(4);
  });

  it('is deterministic', async () => {
    expect(await buildTokenReport(root, { tokenizer: WORDS })).toEqual(report);
  });

  it('uses exact o200k_base counts by default when gpt-tokenizer is available', async () => {
    const r = await buildTokenReport(root);
    expect(r.tokenizer).toEqual({ name: 'o200k_base', exact: true });
  });
});

describe('--redact', () => {
  it('replaces project name, directories and file paths with stable pseudonyms; numbers are unchanged', async () => {
    const plain = await buildTokenReport(root, { tokenizer: WORDS });
    const red = await buildTokenReport(root, { tokenizer: WORDS, redact: true });
    expect(red.redacted).toBe(true);
    expect(red.project).toBe('(redacted)');
    expect(red.totals).toEqual(plain.totals);
    expect(red.directories.map((d) => d.rawTokens)).toEqual(plain.directories.map((d) => d.rawTokens));
    for (const d of red.directories) expect(d.dir).toMatch(/^dir-\d+$/);
    for (const f of [...red.hotspots, ...red.larger]) expect(f.path).toMatch(/^file-\d+\.ts$/);
    expect(await buildTokenReport(root, { tokenizer: WORDS, redact: true })).toEqual(red);
  });

  it('rendered output contains no real path, project or symbol name', async () => {
    const red = await buildTokenReport(root, { tokenizer: WORDS, redact: true });
    for (const out of [renderHtml(red), renderMarkdown(red)]) {
      for (const secret of ['src/', 'core', 'util', 'routes', 'types.ts', 'helper', path.basename(root), root]) {
        expect(out).not.toContain(secret);
      }
    }
  });
});

describe('renderers', () => {
  it('HTML is self-contained: no scripts, no external URLs, no resource attributes', async () => {
    const html = renderHtml(await buildTokenReport(root, { tokenizer: WORDS }));
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).not.toMatch(/<script|<link|<img|<iframe|\bsrc=|\bhref=|url\(|@import|https?:\/\//i);
    expect(html).toContain('<style>');
  });

  it('HTML escapes file names', () => {
    const r: TokenReport = {
      project: '<proj>', redacted: false, includesTests: false,
      tokenizer: { name: 'approximate', exact: false },
      totals: { files: 1, lines: 1, rawTokens: 10, skeletonTokens: 12, reductionPct: -20 },
      directories: [{ dir: 'a<b>&"c', files: 1, rawTokens: 10, skeletonTokens: 12, reductionPct: -20 }],
      hotspots: [],
      larger: [{ path: "a<b>&\"c/x'y.ts", lines: 1, rawTokens: 10, skeletonTokens: 12, fanIn: 0, fanOut: 0 }],
      skipped: { tests: 0, unsupported: 0, parserFallback: 0, unreadable: 0 },
    };
    const html = renderHtml(r);
    expect(html).not.toContain('a<b>&');
    expect(html).not.toContain('<proj>');
    expect(html).toContain('a&lt;b&gt;&amp;&quot;c');
    expect(html).toContain('x&#39;y.ts');
  });

  it('Markdown states the tokenizer, what was skipped, and the negative rows', async () => {
    const md = renderMarkdown(await buildTokenReport(root, { tokenizer: WORDS }));
    expect(md).toContain('Token counts are approximate');
    expect(md).toContain('1 test file(s)');
    expect(md).toContain('| `src/types.ts` |');
    expect(md).toMatch(/\| `src` \| 1 \| \d+ \| \d+ \| -\d/);
  });

  it('exact tokenizer is labelled exact', () => {
    const r: TokenReport = {
      project: 'p', redacted: false, includesTests: false,
      tokenizer: { name: 'o200k_base', exact: true },
      totals: { files: 0, lines: 0, rawTokens: 0, skeletonTokens: 0, reductionPct: null },
      directories: [], hotspots: [], larger: [],
      skipped: { tests: 0, unsupported: 0, parserFallback: 0, unreadable: 0 },
    };
    expect(renderMarkdown(r)).toContain('exact for the o200k_base encoding');
    expect(renderHtml(r)).toContain('o200k_base, exact');
    expect(renderMarkdown(r)).toContain('n/a');
  });
});
