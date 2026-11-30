/**
 * #29: skeletons print the type the source wrote. Imported unions and
 * intersections no longer collapse to `any`, and `| null` / `| undefined` are kept.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Project } from 'ts-morph';

import { buildSkeletonForFile } from '../src/skeletonizer';
import { buildSkeletonWithMapping } from '../src/mapper';
import { declaredType, oneLine, returnType } from '../src/languages/type-text';

let root: string;
const SOURCE = [
  "import type { Options, Result } from './types';",
  "import { Thing } from './thing';",
  '',
  'export interface Local { a: number }',
  'export type Mode = "a" | "b";',
  '',
  'export function load(options?: Options & { skipCache?: boolean; retries?: number }): Promise<Result | null> {',
  '  return Promise.resolve(null);',
  '}',
  '',
  'export function find(id: string, fallback: Thing | undefined): Thing | null {',
  '  return fallback ?? null;',
  '}',
  '',
  'export function local(x: Local, m: Mode): Local[] {',
  '  return [x];',
  '}',
  '',
  'export function inferred(a: number) {',
  '  return a * 2;',
  '}',
  '',
  'export class Store {',
  '  current: Result | null = null;',
  '  private items = new Map<string, Thing>();',
  '  constructor(private readonly opts: Options | undefined) {}',
  '  get(key: string): Thing | undefined {',
  '    return this.items.get(key);',
  '  }',
  '}',
  '',
  'export const handler: ((r: Result) => void) | null = null;',
  'export const count = 3;',
  '',
  'export function multi(',
  '  status:',
  '    | { kind: "ok"; value: Result }',
  '    | { kind: "error"; reason: string },',
  "  label: 'two  spaces',",
  '): void {}',
].join('\n');

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-types-')));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'store.ts'), SOURCE);
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const skeleton = (): string => buildSkeletonForFile(path.join(root, 'src', 'store.ts'), root).skeleton;
const mapped = (): string => buildSkeletonWithMapping(path.join(root, 'src', 'store.ts'), root).skeleton;

describe('written types are printed as written (#29)', () => {
  it('an imported intersection with an inline object prints as written, not any', () => {
    expect(skeleton()).toContain(
      'function load(options?: Options & { skipCache?: boolean; retries?: number }): Promise<Result | null> {',
    );
  });

  it('an imported T | null / T | undefined keeps the null and undefined', () => {
    const sk = skeleton();
    expect(sk).toContain('function find(id: string, fallback: Thing | undefined): Thing | null {');
    expect(sk).toContain('get(key: string): Thing | undefined {');
    expect(sk).toContain('current: Result | null;');
    expect(sk).toContain('constructor(private readonly opts: Options | undefined)');
    expect(sk).toContain('const handler: ((r: Result) => void) | null = null;');
  });

  it('types declared in the same file are unchanged', () => {
    expect(skeleton()).toContain('function local(x: Local, m: Mode): Local[] {');
  });

  it('positions with no annotation still use the type checker', () => {
    const sk = skeleton();
    expect(sk).toContain('function inferred(a: number): number {');
    expect(sk).toContain('const count: 3 = 3;');
  });

  it('multi-line written types are collapsed to one line, string literals untouched', () => {
    expect(skeleton()).toContain(
      `function multi(status: { kind: "ok"; value: Result } | { kind: "error"; reason: string }, label: 'two  spaces'): void {`,
    );
  });

  it('no signature or field in the skeleton collapses to a bare any', () => {
    const lines = skeleton().split('\n').filter((l) => /\(|:/.test(l) && !l.trim().startsWith('//') && !l.trim().startsWith('import'));
    expect(lines.filter((l) => /\bany\b/.test(l))).toEqual([]);
    expect(skeleton()).toContain('private items: Map<string, Thing>;');
  });

  it('the --with-mapping skeleton prints the same written types', () => {
    const sk = mapped();
    expect(sk).toContain('load(options?: Options & { skipCache?: boolean; retries?: number }): Promise<Result | null> {');
    expect(sk).toContain('find(id: string, fallback: Thing | undefined): Thing | null {');
    expect(sk).toContain('get(key: string): Thing | undefined {');
  });
});

describe('type-text helpers', () => {
  it('oneLine collapses whitespace outside string literals only', () => {
    expect(oneLine('A & {\r\n    b?: string;\r\n  }')).toBe('A & { b?: string; }');
    expect(oneLine('| { a: 1 }\n  | { b: 2 }')).toBe('{ a: 1 } | { b: 2 }');
    expect(oneLine("'a  b' | `x  ${string}` | \"c  d\"")).toBe("'a  b' | `x  ${string}` | \"c  d\"");
    expect(oneLine('Map<string,   number>')).toBe('Map<string, number>');
  });

  it('declaredType / returnType prefer the annotation and fall back to the checker', () => {
    const p = new Project({ useInMemoryFileSystem: true });
    const sf = p.createSourceFile('/a.ts', 'import { T } from "./t";\nfunction f(a: T | null, b = 1) { return b; }');
    const fn = sf.getFunctionOrThrow('f');
    const [a, b] = fn.getParameters();
    expect(declaredType(a)).toBe('T | null');
    expect(declaredType(b)).toBe('number');
    expect(returnType(fn)).toBe('number');
  });

  it('an unannotated `new ImportedClass()` prints the class, not any; resolvable types still come from the checker', () => {
    const p = new Project({ useInMemoryFileSystem: true });
    const sf = p.createSourceFile(
      '/b.ts',
      [
        'import { Command } from "commander";',
        'import * as ns from "./ns";',
        'class Local {}',
        'const program = new Command();',
        'const grouped = new ns.Thing<string,   number>(1);',
        'const local = new Local();',
        'const counts = new Map<string, number>();',
        'const dynamic = new (pick())();',
      ].join('\n'),
    );
    const t = (n: string): string => declaredType(sf.getVariableDeclarationOrThrow(n));
    expect(t('program')).toBe('Command');
    expect(t('grouped')).toBe('ns.Thing<string, number>');
    expect(t('local')).toBe('Local');
    expect(t('counts')).toBe('Map<string, number>');
    expect(t('dynamic')).toBe('any');
  });
});

describe('this repository (#29 regression over real source)', () => {
  it('the cases listed in the issue print as the source wrote them', () => {
    const repo = path.resolve(__dirname, '..');
    const sk = (rel: string): string => buildSkeletonForFile(path.join(repo, rel), repo).skeleton;
    expect(sk('src/index.ts')).toMatch(
      /function analyzeProject\(options\?: AnalyzeOptions & \{ skipCache\?: boolean; cacheConfig\?: Partial<CacheConfig>; \}\): Promise<AnalysisResult>/,
    );
    const cache = sk('src/cache.ts');
    expect(cache).toContain('private hashFile(filePath: string): string | null {');
    expect(cache).toContain('private loadFromDisk(key: string): CacheEntry | null {');
    expect(cache).toMatch(/\n {2}get\(.*\): AnalysisResult \| null \{/);
    expect(sk('src/watcher.ts')).toContain('options: WatchAnalyzeOptions');
    expect(sk('src/scanner.ts')).toContain('ReturnType<typeof ignore>');
    expect(sk('src/languages/TreeSitterAdapter.ts')).toContain('private ensureReady(ext: string): LangConfig | null {');
    expect(sk('src/agent.ts')).toContain('SymbolMapping | null');
  }, 60_000);
});
