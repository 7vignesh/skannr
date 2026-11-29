/**
 * Real (unmocked) tree-sitter tests: load each bundled grammar and check the
 * exact symbol line ranges for Python, Go, Rust and Java fixtures, plus the
 * skannr skeleton store / read_symbol_range path on top of them.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { initializeAdapters, getAdapter } from '../src/languages/registry';
import { getFileSkeleton, readSymbolRange } from '../src/skeleton-store';
import type { SymbolLineRange } from '../src/types';

const FIXTURES = path.join(__dirname, 'fixtures', 'langs');

function rangesOf(file: string): { ranges: SymbolLineRange[]; lines: string[]; degraded?: boolean; skeleton: string } {
  const abs = path.join(FIXTURES, file);
  const content = fs.readFileSync(abs, 'utf-8');
  const r = getAdapter(abs).generateSkeleton(content, abs, FIXTURES);
  return { ranges: r.lineRanges ?? [], lines: content.split(/\r?\n/), degraded: r.degraded, skeleton: r.skeleton };
}

function asText(ranges: SymbolLineRange[]): string[] {
  return ranges.map((r) => `${r.start}-${r.end} ${r.symbol}`);
}

beforeAll(async () => {
  await initializeAdapters();
});

describe('bundled grammars load for real', () => {
  it.each(['sample.py', 'sample.go', 'sample.rs', 'Sample.java'])('%s is parsed (not the 50-line fallback)', (file) => {
    const r = rangesOf(file);
    expect(r.degraded).toBeUndefined();
    expect(r.skeleton.startsWith(`/* Skeleton of ${file} */`)).toBe(true);
    expect(r.ranges.length).toBeGreaterThan(0);
  });
});

describe('TreeSitterAdapter lineRanges', () => {
  it('Python: decorators included, methods and nested classes qualified', () => {
    expect(asText(rangesOf('sample.py').ranges)).toEqual([
      '5-8 function top',
      '11-27 class Foo',
      '14-15 Foo.__init__',
      '17-20 Foo.bar',
      '22-23 Foo.baz',
      '25-27 class Foo.Inner',
      '26-27 Foo.Inner.deep',
      '30-31 function fetch',
    ]);
  });

  it('Go: struct/interface/grouped types, value, pointer and generic receivers', () => {
    expect(asText(rangesOf('sample.go').ranges)).toEqual([
      '5-8 struct Point',
      '10-12 interface Shape',
      '15-15 type ID',
      '16-16 struct Pair',
      '19-21 Point.Dist',
      '23-25 Point.Move',
      '27-29 Stack.Push',
      '31-34 function Add',
    ]);
  });

  it('Rust: items, impl blocks, trait impls, trait methods and module paths', () => {
    expect(asText(rangesOf('sample.rs').ranges)).toEqual([
      '4-6 struct Point',
      '8-11 enum Color',
      '13-18 trait Shape',
      '14-14 Shape.area',
      '15-17 Shape.name',
      '20-24 impl Point',
      '21-23 Point.new',
      '26-30 impl Display for Point',
      '27-29 Point.fmt',
      '32-34 function add',
      '36-40 mod inner',
      '37-39 function inner::helper',
    ]);
  });

  it('Java: constructors, overloads, annotations, nested types, interfaces and enums', () => {
    expect(asText(rangesOf('Sample.java').ranges)).toEqual([
      '5-29 class Sample',
      '8-10 Sample.Sample',
      '12-15 Sample.toString',
      '17-19 Sample.get',
      '21-23 Sample.get',
      '25-28 class Sample.Inner',
      '26-27 Sample.Inner.run',
      '31-33 interface Shape',
      '32-32 Shape.area',
      '35-41 enum Level',
      '38-40 Level.weight',
    ]);
  });

  it.each(['sample.py', 'sample.go', 'sample.rs', 'Sample.java'])(
    '%s: every range is inside the file, ordered, and starts on a non-blank line',
    (file) => {
      const { ranges, lines } = rangesOf(file);
      for (const r of ranges) {
        expect(r.start).toBeGreaterThanOrEqual(1);
        expect(r.end).toBeGreaterThanOrEqual(r.start);
        expect(r.end).toBeLessThanOrEqual(lines.length);
        expect(lines[r.start - 1].trim()).not.toBe('');
        expect(lines[r.end - 1].trim()).not.toBe('');
      }
    },
  );

  it('CRLF sources give the same ranges as LF', () => {
    const abs = path.join(FIXTURES, 'sample.py');
    const lf = fs.readFileSync(abs, 'utf-8').replace(/\r\n/g, '\n');
    const adapter = getAdapter(abs);
    const a = adapter.generateSkeleton(lf, abs, FIXTURES).lineRanges;
    const b = adapter.generateSkeleton(lf.replace(/\n/g, '\r\n'), abs, FIXTURES).lineRanges;
    expect(b).toEqual(a);
  });

  it('a file with a syntax error still yields ranges for the valid declarations', () => {
    const abs = path.join(FIXTURES, 'broken.py');
    const r = getAdapter(abs).generateSkeleton('def ok():\n    return 1\n\ndef broken(:\n', abs, FIXTURES);
    expect(r.lineRanges).toEqual(expect.arrayContaining([{ symbol: 'function ok', start: 1, end: 2 }]));
  });
});

describe('get_file_skeleton / read_symbol_range for non-TS languages', () => {
  let root: string;

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-langs-')));
    for (const f of fs.readdirSync(FIXTURES)) fs.copyFileSync(path.join(FIXTURES, f), path.join(root, f));
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const cases: Array<[string, string, string, string]> = [
    ['sample.py', 'Foo.bar', '    @staticmethod', '        return z'],
    ['sample.go', 'Point.Move', 'func (p *Point) Move(dx int) {', '}'],
    ['sample.rs', 'Point.fmt', '    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {', '    }'],
    ['Sample.java', 'Level.weight', '    int weight() {', '    }'],
  ];

  it.each(cases)('%s: %s is returned exactly', async (file, symbol, first, last) => {
    const sk = await getFileSkeleton(root, file);
    expect(sk.adapter).toBe('tree-sitter');
    expect(sk.degraded).toBe(false);
    expect(sk.lineRanges.some((r) => r.symbol === symbol)).toBe(true);

    const slice = await readSymbolRange(root, file, { symbol });
    const lines = slice.text.split('\n');
    expect(lines[0]).toBe(first);
    expect(lines[lines.length - 1]).toBe(last);
  });

  it('is cached after the first build', async () => {
    await getFileSkeleton(root, 'sample.go');
    expect((await getFileSkeleton(root, 'sample.go')).cached).toBe(true);
  });

  it('overloaded Java methods are reported as ambiguous by bare name', async () => {
    await expect(readSymbolRange(root, 'Sample.java', { symbol: 'Sample.get' })).rejects.toThrow(/ambiguous/);
  });
});
