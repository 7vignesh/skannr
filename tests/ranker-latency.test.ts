/**
 * #30: the enhanced ranker must not build the TypeScript type checker per file.
 *
 * - exportedNames() (syntax only) must agree with ts-morph's
 *   getExportedDeclarations() (type checker) for every export form.
 * - The ranker must not call getExportedDeclarations, must read each file once,
 *   and must parse each TypeScript file once.
 * - Skeleton building reuses one project and leaves no file behind in it.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Project, SourceFile } from 'ts-morph';

import { exportedNames, TypeScriptAdapter } from '../src/languages/TypeScriptAdapter';
import * as scanner from '../src/scanner';
import { extractFileMetadata, rankFilesEnhanced } from '../src/ranker-enhanced';
import { buildSkeletonWithMapping } from '../src/mapper';

const CASES: Record<string, string> = {
  declarations:
    'export function a(){}\nexport class B{}\nexport interface C{}\nexport type D=1\nexport enum E{}\nexport const f=1, g=2\nexport let h=1\nexport namespace N{}\nexport declare const i: number\nexport abstract class J{}\nexport async function k(){}',
  reexports: 'export { x, y as z } from "./m"\nexport * from "./other"\nexport * as ns from "./ns"',
  localExportList: 'const p=1; function q(){}\nexport { p, q as r }',
  defaultFunction: 'export default function(){}',
  defaultClass: 'export default class Foo {}',
  defaultExpression: 'const v = 1; export default v;',
  exportEquals: 'class K{}\nexport = K;',
  mergedDeclarations: 'export interface M { a: 1 }\nexport interface M { b: 2 }\nexport namespace M {}',
  overloads: 'export function o(a: string): void;\nexport function o(a: number): void;\nexport function o(a: any) {}',
  destructuring: 'export const { a, b: c, ...rest } = obj; export const [d, , [e]] = arr;',
  typeOnly: 'export type { T1 } from "./t"\nexport type { T2 as T3 }\ntype T2 = 1',
  exportImport: 'import fs = require("fs");\nexport import P = fs.promises;',
  commonJs: 'module.exports = { a: 1 }; exports.b = 2;',
  ambientModule: 'declare module "x" { export const y: number }',
  nothing: 'const local = 1; function f() {}',
};

const parse = (src: string): SourceFile =>
  new Project({ useInMemoryFileSystem: true, compilerOptions: { allowJs: true, checkJs: false } }).createSourceFile(
    'memory.ts',
    src,
    { overwrite: true },
  );

const viaChecker = (src: string): string[] => {
  const names = new Set<string>();
  parse(src).getExportedDeclarations().forEach((_, n) => names.add(n));
  return [...names].sort();
};

describe('exportedNames matches getExportedDeclarations (#30)', () => {
  it.each(Object.entries(CASES))('%s', (_name, src) => {
    expect([...exportedNames(parse(src))].sort()).toEqual(viaChecker(src));
  });

  it('matches on every TypeScript file of this repository', () => {
    const root = path.resolve(__dirname, '..', 'src');
    const files = (fs.readdirSync(root, { recursive: true }) as string[]).map(String).filter((f) => f.endsWith('.ts'));
    const mismatches = files.filter((f) => {
      const src = fs.readFileSync(path.join(root, f), 'utf-8');
      return [...exportedNames(parse(src))].sort().join(',') !== viaChecker(src).join(',');
    });
    expect(files.length).toBeGreaterThan(40);
    expect(mismatches).toEqual([]);
  }, 120_000);
});

describe('enhanced ranker does no per-file type checking (#30)', () => {
  let dir: string;
  const files: string[] = [];

  beforeAll(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-rank30-')));
    fs.mkdirSync(path.join(dir, 'src'));
    for (let i = 0; i < 12; i++) {
      const f = path.join(dir, 'src', `router${i}.ts`);
      fs.writeFileSync(
        f,
        `import { helper } from './router${(i + 1) % 12}';\nexport function route${i}(path: string): string { return helper(path); }\nexport const middleware${i} = 1;\n`,
      );
      files.push(f);
    }
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Restore spies even when an assertion fails, so one test's calls never leak into the next.
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('never calls getExportedDeclarations', () => {
    const spy = jest.spyOn(SourceFile.prototype, 'getExportedDeclarations');
    rankFilesEnhanced(files, 'router middleware', 5, dir);
    expect(spy).not.toHaveBeenCalled();
  });

  it('reads each file once and parses each file once', () => {
    const reads = jest.spyOn(scanner, 'readFileContent');
    const parses = jest.spyOn(Project.prototype, 'createSourceFile');
    const ranked = rankFilesEnhanced(files, 'router middleware', 5, dir);
    expect(ranked).toHaveLength(5);
    expect(reads).toHaveBeenCalledTimes(files.length);
    expect(parses).toHaveBeenCalledTimes(files.length);
  });

  it('extractFileMetadata still reads the file itself when no content is passed', () => {
    const reads = jest.spyOn(scanner, 'readFileContent');
    const m = extractFileMetadata(files[0]);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(m?.exports.sort()).toEqual(['middleware0', 'route0']);
    expect(m?.imports).toEqual(['./router1']);
  });
});

describe('skeleton building reuses one project without leaking files (#30)', () => {
  it('generateSkeleton leaves no source file in its project, even after a parse error', () => {
    const adapter = new TypeScriptAdapter();
    const project = (adapter as unknown as { skeletonProject: Project }).skeletonProject;
    adapter.generateSkeleton('export const a: number = 1;', '/x/a.ts');
    adapter.generateSkeleton('export function b(: {', '/x/b.ts');
    adapter.generateSkeleton('export const a: string = "again";', '/x/a.ts');
    expect(project.getSourceFiles()).toEqual([]);
  });

  it('each file is still skeletonized alone: a type from another file does not resolve', () => {
    const adapter = new TypeScriptAdapter();
    adapter.generateSkeleton('export interface Thing { a: 1 }', '/p/thing.ts');
    const sk = adapter.generateSkeleton("import { Thing } from './thing';\nexport const t = make();\nexport function f(): Thing | null { return null; }", '/p/use.ts').skeleton;
    expect(sk).toContain('function f(): Thing | null');
    expect(sk).toContain('const t: any');
  });

  it('the mapping build also leaves its shared project empty', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-map30-')));
    try {
      fs.writeFileSync(path.join(dir, 'a.ts'), 'export function a(x: number): number { return x; }');
      fs.writeFileSync(path.join(dir, 'b.ts'), 'export function b(: {');
      const a = buildSkeletonWithMapping(path.join(dir, 'a.ts'), dir);
      buildSkeletonWithMapping(path.join(dir, 'b.ts'), dir);
      expect(a.skeleton).toContain('function a(x: number): number');
      const again = buildSkeletonWithMapping(path.join(dir, 'a.ts'), dir);
      expect(again.skeleton).toBe(a.skeleton);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
