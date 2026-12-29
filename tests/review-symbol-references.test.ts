/**
 * R4.a (#125): snapshot-only symbol reference resolution over aliases,
 * re-exports, overloads, methods and relative imports; dynamic/unresolved
 * reporting; bounded indexing and cache invalidation. Deterministic and offline.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { captureStagedSnapshot, type ReviewSnapshot } from '../src/guard/review/snapshot';
import {
  clearSymbolReferenceCache,
  resolveSymbolReferences,
  SYMBOL_REFERENCE_PARSER_VERSION,
  makeStableSymbolId,
} from '../src/guard/review/symbol-references';

function git(repo: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd: repo,
    stdio: 'ignore',
    windowsHide: true,
  });
}

function makeRepo(baseFiles: Record<string, string>, staged: Record<string, string>): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-symbol-refs-'));
  git(repo, 'init');
  git(repo, 'config', 'user.email', 't@t.local');
  git(repo, 'config', 'user.name', 't');
  for (const [name, body] of Object.entries(baseFiles)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), body);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'base', '--allow-empty');
  for (const [name, body] of Object.entries(staged)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), body);
  }
  git(repo, 'add', '-A');
  return repo;
}

const r = (...repos: string[]): string[] => repos;

describe('project-aware symbol references (R4.a #125)', () => {
  const repos: string[] = [];
  afterEach(() => {
    for (const repo of repos.splice(0)) fs.rmSync(repo, { recursive: true, force: true });
    clearSymbolReferenceCache();
  });
  const track = (repo: string): string => {
    repos.push(repo);
    return repo;
  };

  it('resolves aliases, re-exports, overloads, methods and relative imports with snapshot spans', () => {
    const baseMath = [
      'export function compute(x: number): number;',
      'export function compute(x: string): string;',
      'export function compute(x: number | string): number | string {',
      '  return x;',
      '}',
      'export class Box {',
      '  read(value: number): number { return value; }',
      '}',
      '',
    ].join('\n');
    const stagedMath = [
      'export function compute(x: number): number;',
      'export function compute(x: string): string;',
      'export function compute(x: number | string): number | string {',
      '  return String(x);',
      '}',
      'export class Box {',
      '  read(value: number): number { return value + 1; }',
      '}',
      '',
    ].join('\n');
    const repo = track(makeRepo(
      {
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            baseUrl: '.',
            paths: { '@/*': ['src/*'] },
            moduleResolution: 'node',
            module: 'commonjs',
            target: 'es2022',
          },
        }),
        'src/math.ts': baseMath,
        'src/reexport.ts': "export { compute as calc } from './math';\n",
        'src/alias.ts': "import { calc } from '@/reexport';\nexport function runAlias() { return calc(1); }\n",
        'src/relative.ts': "import { compute } from './math';\nexport function runRelative() { return compute(3); }\n",
        'src/method.ts': "import { Box } from './math';\nexport function runBox(box: Box) { return box.read(2); }\n",
      },
      { 'src/math.ts': stagedMath },
    ));
    const snapshot = captureStagedSnapshot(repo);
    const result = resolveSymbolReferences(snapshot, [
      { file: 'src/math.ts', symbol: 'compute' },
      { file: 'src/math.ts', symbol: 'Box.read' },
    ], { priorityFiles: ['src/math.ts', 'src/reexport.ts'] });

    expect(result.side).toBe('new');
    expect(result.indexedFiles).toBeGreaterThanOrEqual(4);
    expect(result.cache.hit).toBe(false);
    expect(result.cache.parserVersion).toBe(SYMBOL_REFERENCE_PARSER_VERSION);
    expect(result.cache.snapshotId).toContain(snapshot.identity.newTreeSha);

    const computeDef = result.definitions.find((d) => d.symbol === 'compute' && d.file === 'src/math.ts')!;
    expect(computeDef).toBeDefined();
    expect(computeDef.qualifiedName).toBe('compute');
    expect(computeDef.id).toBe(makeStableSymbolId(snapshot, 'new', 'src/math.ts', 'compute'));
    expect(computeDef.declarations.length).toBeGreaterThanOrEqual(2);
    expect(computeDef.declarations.every((s) => s.path === 'src/math.ts' && s.side === 'new')).toBe(true);

    const aliasRef = result.references.find((ref) => ref.file === 'src/alias.ts' && ref.kind === 'call_site')!;
    expect(aliasRef).toBeDefined();
    expect(aliasRef.provenance).toBe('resolved');
    expect(aliasRef.callerSymbol).toBe('runAlias');
    expect(aliasRef.snapshot.path).toBe('src/alias.ts');
    expect(aliasRef.snapshot.side).toBe('new');
    expect(aliasRef.snapshot.excerpt).toContain('calc(1)');
    const aliasDigest = crypto.createHash('sha256').update(snapshot.readBytes('src/alias.ts', 'new')!).digest('hex');
    expect(aliasRef.snapshot.digest).toBe(aliasDigest);
    expect(aliasRef.targetId).toBe(computeDef.id);
    expect(aliasRef.id.startsWith(`${computeDef.id}:`)).toBe(true);

    expect(result.references.some((ref) => ref.file === 'src/relative.ts' && ref.kind === 'call_site')).toBe(true);
    expect(result.references.some((ref) => ref.file === 'src/reexport.ts' && ref.kind === 'export')).toBe(true);

    const methodRef = result.references.find((ref) => ref.file === 'src/method.ts')!;
    expect(methodRef).toBeDefined();
    expect(methodRef.kind).toBe('call_site');
    expect(methodRef.snapshot.excerpt).toContain('box.read(2)');
    expect(methodRef.callerSymbol).toBe('runBox');
    expect(result.unresolved.filter((u) => u.reason === 'not-found')).toHaveLength(0);
  });

  it('retrieves old and new downstream caller spans when a return contract changes (T06)', () => {
    const repo = track(makeRepo(
      {
        'src/api.ts': "export function parse(input: string): { count: number } {\n  return { count: input.length };\n}\n",
        'src/use.ts': "import { parse } from './api';\nexport function run() {\n  const out = parse('a');\n  return out.count;\n}\n",
      },
      {
        'src/api.ts': "export function parse(input: string): { count: number; ok: boolean } {\n  return { count: input.length, ok: input.length > 0 };\n}\n",
      },
    ));
    const snapshot = captureStagedSnapshot(repo);
    const oldSide = resolveSymbolReferences(snapshot, [{ file: 'src/api.ts', symbol: 'parse' }], {
      side: 'old',
      priorityFiles: ['src/api.ts'],
    });
    const newSide = resolveSymbolReferences(snapshot, [{ file: 'src/api.ts', symbol: 'parse' }], {
      side: 'new',
      priorityFiles: ['src/api.ts'],
    });
    const oldCaller = oldSide.references.find((ref) => ref.file === 'src/use.ts' && ref.kind === 'call_site')!;
    const newCaller = newSide.references.find((ref) => ref.file === 'src/use.ts' && ref.kind === 'call_site')!;
    expect(oldCaller).toBeDefined();
    expect(newCaller).toBeDefined();
    expect(oldCaller.provenance).toBe('resolved');
    expect(newCaller.provenance).toBe('resolved');
    expect(oldCaller.snapshot.side).toBe('old');
    expect(newCaller.snapshot.side).toBe('new');
    expect(oldCaller.snapshot.excerpt).toContain("parse('a')");
    expect(newCaller.snapshot.excerpt).toContain("parse('a')");
    for (const ref of [oldCaller, newCaller]) {
      const expectedDigest = crypto.createHash('sha256')
        .update(snapshot.readBytes('src/use.ts', ref.snapshot.side)!)
        .digest('hex');
      expect(ref.snapshot.digest).toBe(expectedDigest);
    }
    const oldDef = oldSide.definitions.find((def) => def.symbol === 'parse')!;
    const newDef = newSide.definitions.find((def) => def.symbol === 'parse')!;
    expect(oldDef.declarations[0].excerpt).toContain('{ count: number }');
    expect(newDef.declarations[0].excerpt).toContain('ok: boolean');
  });

  it('uses the canonical definition ID for re-exported/aliased target references', () => {
    const repo = track(makeRepo(
      {
        'tsconfig.json': JSON.stringify({
          compilerOptions: { baseUrl: '.', moduleResolution: 'node', module: 'commonjs', target: 'es2022' },
        }),
        'src/math.ts': 'export function compute(x: number): number {\n  return x;\n}\n',
        'src/reexport.ts': "export { compute as calc } from './math';\n",
        'src/use.ts': "import { calc } from './reexport';\nexport function run() { return calc(2); }\n",
      },
      { 'src/math.ts': 'export function compute(x: number): number {\n  return x + 1;\n}\n' },
    ));
    const snapshot = captureStagedSnapshot(repo);
    const result = resolveSymbolReferences(snapshot, [{ file: 'src/reexport.ts', symbol: 'calc' }], {
      priorityFiles: ['src/reexport.ts', 'src/math.ts'],
    });
    const canonicalId = makeStableSymbolId(snapshot, 'new', 'src/math.ts', 'compute');
    expect(result.definitions).toHaveLength(1);
    expect(result.definitions[0].id).toBe(canonicalId);
    expect(result.definitions[0].file).toBe('src/math.ts');
    const resolution = result.targetResolutions.find((item) => item.file === 'src/reexport.ts' && item.symbol === 'calc')!;
    expect(resolution.resolved).toBe(true);
    expect(resolution.definitionIds).toEqual([canonicalId]);
    const refs = result.references.filter((ref) => ref.provenance === 'resolved');
    expect(refs.some((ref) => ref.file === 'src/use.ts' && ref.kind === 'call_site')).toBe(true);
    for (const ref of refs) {
      expect(ref.targetId).toBe(canonicalId);
      expect(ref.id.startsWith(`${canonicalId}:`)).toBe(true);
    }
  });

  it('reports dynamic imports and unresolved symbols, and labels heuristic fallback references', () => {
    const repo = track(makeRepo(
      {
        'src/ghost.ts': 'export const present = 1;\n',
        'src/consumer.ts': "import { ghost } from './ghost';\nexport const value = ghost + present;\n",
        'src/dynamic.ts': 'const mod = require(moduleName);\nexport const loaded = mod;\n',
      },
      { 'src/ghost.ts': 'export const present = 2;\n' },
    ));
    const snapshot = captureStagedSnapshot(repo);
    const result = resolveSymbolReferences(snapshot, [
      { file: 'src/ghost.ts', symbol: 'ghost' },
    ], { priorityFiles: ['src/ghost.ts'] });

    expect(result.definitions).toHaveLength(0);
    expect(result.unresolved.some((u) => u.reason === 'not-found' && u.file === 'src/ghost.ts')).toBe(true);
    expect(result.unresolved.some((u) => u.reason === 'dynamic' && u.file === 'src/dynamic.ts')).toBe(true);
    const heuristic = result.references.filter((ref) => ref.provenance === 'heuristic');
    expect(heuristic.length).toBeGreaterThan(0);
    expect(heuristic.every((ref) => ref.file === 'src/consumer.ts')).toBe(true);
    expect(result.unresolved.some((u) => u.provenance === 'heuristic' && u.reason === 'unresolved')).toBe(true);
  });

  it('keeps cache results tied to snapshot content and invalidates on dependency/config changes', () => {
    const repo = track(makeRepo(
      {
        'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
        'src/a.ts': 'export function f() { return 1; }\n',
        'src/dep.ts': "import { f } from '@/a';\nexport const x = f();\n",
      },
      { 'src/a.ts': 'export function f() { return 2; }\n' },
    ));
    const snapshot1 = captureStagedSnapshot(repo);
    const first = resolveSymbolReferences(snapshot1, [{ file: 'src/a.ts', symbol: 'f' }], { priorityFiles: ['src/a.ts'] });
    expect(first.cache.hit).toBe(false);
    const depCall = first.references.find((ref) => ref.file === 'src/dep.ts' && ref.kind === 'call_site')!;
    expect(depCall).toBeDefined();
    expect(depCall.snapshot.excerpt).toContain('f()');

    // A working-tree edit after capture must not affect the pinned snapshot or cache.
    fs.writeFileSync(path.join(repo, 'src/a.ts'), 'export function f() { return 999; }\n');
    const second = resolveSymbolReferences(snapshot1, [{ file: 'src/a.ts', symbol: 'f' }], { priorityFiles: ['src/a.ts'] });
    expect(second.cache.hit).toBe(true);
    expect(second.cache.key).toBe(first.cache.key);
    expect(second.references.some((ref) => ref.file === 'src/dep.ts' && ref.kind === 'call_site')).toBe(true);

    // Changing an unchanged dependency invalidates the dependency digest/key.
    git(repo, 'add', 'src/a.ts');
    fs.writeFileSync(path.join(repo, 'src/dep.ts'), "import { f } from '@/a';\nexport const x = f() + 1;\n");
    git(repo, 'add', 'src/dep.ts');
    const snapshot2 = captureStagedSnapshot(repo);
    const third = resolveSymbolReferences(snapshot2, [{ file: 'src/a.ts', symbol: 'f' }], { priorityFiles: ['src/a.ts'] });
    expect(third.cache.hit).toBe(false);
    expect(third.cache.key).not.toBe(first.cache.key);
    expect(third.cache.dependencyDigest).not.toBe(first.cache.dependencyDigest);

    // Changing compiler config invalidates the config digest/key.
    fs.writeFileSync(
      path.join(repo, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'], '~/*': ['src/*'] } } }),
    );
    git(repo, 'add', 'tsconfig.json');
    const snapshot3 = captureStagedSnapshot(repo);
    const fourth = resolveSymbolReferences(snapshot3, [{ file: 'src/a.ts', symbol: 'f' }], { priorityFiles: ['src/a.ts'] });
    expect(fourth.cache.hit).toBe(false);
    expect(fourth.cache.key).not.toBe(third.cache.key);
    expect(fourth.cache.configDigest).not.toBe(third.cache.configDigest);
  });

  it('enforces bounded indexing with changed-file priority and reports skipped references', () => {
    const baseFiles: Record<string, string> = {
      'src/a.ts': 'export function f() { return 1; }\n',
      'src/z.ts': "import { f } from './a';\nexport const x = f();\n",
      'src/b.ts': 'export function g() { return 2; }\n',
      'src/c.ts': 'export function h() { return 3; }\n',
    };
    const repo = track(makeRepo(baseFiles, { 'src/a.ts': 'export function f() { return 10; }\n' }));
    const snapshot = captureStagedSnapshot(repo);
    const options = {
      priorityFiles: ['src/a.ts', 'src/z.ts'],
      maxFiles: 2,
    };
    const first = resolveSymbolReferences(snapshot, [
      { file: 'src/a.ts', symbol: 'f' },
      { file: 'src/b.ts', symbol: 'g' },
    ], options);

    expect(first.indexedFiles).toBe(2);
    expect(first.truncated).toBe(true);
    expect(first.skippedCount).toBeGreaterThan(0);
    expect(first.skippedFiles).toContain('src/b.ts');
    expect(first.references.some((ref) => ref.file === 'src/z.ts')).toBe(true);
    expect(first.unresolved.some((u) => u.reason === 'budget' && u.target.file === 'src/b.ts')).toBe(true);

    // Repeated identical index build is served from cache (performance regression guard).
    const second = resolveSymbolReferences(snapshot, [{ file: 'src/a.ts', symbol: 'f' }], options);
    expect(second.cache.hit).toBe(true);
    expect(second.indexedFiles).toBe(first.indexedFiles);
    expect(second.indexedBytes).toBe(first.indexedBytes);
  });

  it('digests inherited tsconfig base configs and invalidates the config digest on base changes', () => {
    const repo = track(makeRepo(
      {
        'tsconfig.base.json': JSON.stringify({
          compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] }, moduleResolution: 'node', module: 'commonjs', target: 'es2022' },
        }),
        'tsconfig.json': JSON.stringify({ extends: './tsconfig.base.json' }),
        'src/a.ts': 'export function f() { return 1; }\n',
        'src/dep.ts': "import { f } from '@/a';\nexport const x = f();\n",
      },
      { 'src/a.ts': 'export function f() { return 2; }\n' },
    ));
    const snapshot1 = captureStagedSnapshot(repo);
    const first = resolveSymbolReferences(snapshot1, [{ file: 'src/a.ts', symbol: 'f' }], { priorityFiles: ['src/a.ts'] });
    expect(first.cache.hit).toBe(false);
    expect(first.references.some((ref) => ref.file === 'src/dep.ts' && ref.kind === 'call_site')).toBe(true);

    // Change only the extended base config; root tsconfig.json bytes stay identical.
    fs.writeFileSync(
      path.join(repo, 'tsconfig.base.json'),
      JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { '@/*': ['src/*'], '~/*': ['src/*'] },
          moduleResolution: 'node',
          module: 'commonjs',
          target: 'es2022',
        },
      }),
    );
    git(repo, 'add', 'tsconfig.base.json');
    const snapshot2 = captureStagedSnapshot(repo);
    const second = resolveSymbolReferences(snapshot2, [{ file: 'src/a.ts', symbol: 'f' }], { priorityFiles: ['src/a.ts'] });
    expect(second.cache.hit).toBe(false);
    expect(second.cache.key).not.toBe(first.cache.key);
    expect(second.cache.configDigest).not.toBe(first.cache.configDigest);
  });

  it('labels files skipped beyond the reporting window as budget-skipped, not unindexed', () => {
    const baseFiles: Record<string, string> = {
      'src/a.ts': 'export function f() { return 1; }\n',
    };
    for (let i = 0; i < 110; i++) {
      const n = String(i).padStart(3, '0');
      baseFiles[`src/m${n}.ts`] = `export const m${n} = ${i};\n`;
    }
    baseFiles['src/z.ts'] = 'export function tail() { return 9; }\n';
    const repo = track(makeRepo(baseFiles, { 'src/a.ts': 'export function f() { return 2; }\n' }));
    const snapshot = captureStagedSnapshot(repo);
    const result = resolveSymbolReferences(snapshot, [{ file: 'src/z.ts', symbol: 'tail' }], {
      priorityFiles: ['src/a.ts'],
      maxFiles: 1,
    });
    expect(result.skippedCount).toBeGreaterThan(100);
    expect(result.skippedFiles).not.toContain('src/z.ts');
    const unresolved = result.unresolved.find((item) => item.target.file === 'src/z.ts')!;
    expect(unresolved).toBeDefined();
    expect(unresolved.reason).toBe('budget');
  });

  it('bounds reference output and reports a budget truncation explicitly', () => {
    const callers = Array.from({ length: 8 }, (_, i) =>
      `import { f } from './a';\nexport const c${i} = f() + ${i};\n`).join('');
    const files: Record<string, string> = {
      'src/a.ts': 'export function f() { return 1; }\n',
      'src/calls.ts': callers,
    };
    const repo = track(makeRepo(files, { 'src/a.ts': 'export function f() { return 2; }\n' }));
    const snapshot = captureStagedSnapshot(repo);
    const result = resolveSymbolReferences(snapshot, [{ file: 'src/a.ts', symbol: 'f' }], {
      priorityFiles: ['src/a.ts'],
      maxReferences: 3,
    });
    expect(result.references.length).toBeLessThanOrEqual(3);
    expect(result.truncated).toBe(true);
    expect(result.unresolved.some((u) => u.reason === 'budget' && /Reference cap/.test(u.detail))).toBe(true);
  });
});
