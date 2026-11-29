import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { getFileSkeleton, readSymbolRange, skeletonCacheDir, clearSkeletonCache, SkeletonError, MAX_SLICE_LINES } from '../src/skeleton-store';
import { getAdapter } from '../src/languages/registry';

const SOURCE = [
  'export class Greeter {',
  '  greet(name: string): string {',
  '    return `hi ${name}`;',
  '  }',
  '}',
  '',
  'export function add(a: number, b: number): number {',
  '  return a + b;',
  '}',
  '',
].join('\n');

let root: string;
let outside: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-store-')));
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-outside-')));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), SOURCE);
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

function entries(): string[] {
  const dir = skeletonCacheDir(root);
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')) : [];
}

describe('getFileSkeleton cache', () => {
  it('builds on a miss, writes <sha256>+<adapter_version>.json, and serves the next call from cache', async () => {
    const adapter = getAdapter(path.join(root, 'src', 'a.ts'));
    const spy = jest.spyOn(adapter, 'generateSkeleton');

    const first = await getFileSkeleton(root, 'src/a.ts');
    expect(first.cached).toBe(false);
    expect(first.path).toBe('src/a.ts');
    expect(first.adapter).toBe('typescript');
    expect(first.skeleton).toContain('class Greeter');
    expect(first.lineRanges.map((r) => r.symbol)).toEqual(
      expect.arrayContaining(['class Greeter', 'Greeter.greet', 'function add']),
    );
    expect(spy).toHaveBeenCalledTimes(1);

    const files = entries();
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(new RegExp('^[0-9a-f]{64}\\+' + adapter.version + '\\.json$'));

    const second = await getFileSkeleton(root, 'src/a.ts');
    expect(second.cached).toBe(true);
    expect(second.skeleton).toBe(first.skeleton);
    expect(second.lineRanges).toEqual(first.lineRanges);
    expect(spy).toHaveBeenCalledTimes(1); // no re-parse
  });

  it('misses after the file is edited', async () => {
    const adapter = getAdapter(path.join(root, 'src', 'a.ts'));
    const spy = jest.spyOn(adapter, 'generateSkeleton');
    await getFileSkeleton(root, 'src/a.ts');

    fs.writeFileSync(path.join(root, 'src', 'a.ts'), SOURCE + 'export const extra = 1;\n');
    const after = await getFileSkeleton(root, 'src/a.ts');
    expect(after.cached).toBe(false);
    expect(after.skeleton).toContain('extra');
    expect(spy).toHaveBeenCalledTimes(2);
    expect(entries()).toHaveLength(2);

    // Reverting the edit is a hit on the original entry again.
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), SOURCE);
    expect((await getFileSkeleton(root, 'src/a.ts')).cached).toBe(true);
  });

  it('misses when the adapter version changes', async () => {
    const adapter = getAdapter(path.join(root, 'src', 'a.ts'));
    const original = adapter.version;
    await getFileSkeleton(root, 'src/a.ts');
    try {
      adapter.version = 'ts-test-bump';
      const bumped = await getFileSkeleton(root, 'src/a.ts');
      expect(bumped.cached).toBe(false);
      expect(bumped.adapterVersion).toBe('ts-test-bump');
      expect(entries().some((f) => f.endsWith('+ts-test-bump.json'))).toBe(true);
    } finally {
      adapter.version = original;
    }
  });

  it('does not share entries between identical files at different paths', async () => {
    fs.writeFileSync(path.join(root, 'src', 'b.ts'), SOURCE);
    const a = await getFileSkeleton(root, 'src/a.ts');
    const b = await getFileSkeleton(root, 'src/b.ts');
    expect(b.cached).toBe(false);
    expect(b.path).toBe('src/b.ts');
    expect(a.skeleton).toContain('src/a.ts');
    expect(b.skeleton).toContain('src/b.ts');
  });

  it('treats a corrupt entry as a miss and repairs it', async () => {
    await getFileSkeleton(root, 'src/a.ts');
    const file = path.join(skeletonCacheDir(root), entries()[0]);
    fs.writeFileSync(file, '{ not json');
    const again = await getFileSkeleton(root, 'src/a.ts');
    expect(again.cached).toBe(false);
    expect((await getFileSkeleton(root, 'src/a.ts')).cached).toBe(true);
  });

  it('useCache:false rebuilds without reading the store', async () => {
    await getFileSkeleton(root, 'src/a.ts');
    expect((await getFileSkeleton(root, 'src/a.ts', { useCache: false })).cached).toBe(false);
  });

  it('never caches a degraded (fallback) result', async () => {
    const adapter = getAdapter(path.join(root, 'src', 'a.ts'));
    jest.spyOn(adapter, 'generateSkeleton').mockReturnValue({ skeleton: 'raw excerpt', degraded: true });
    const r = await getFileSkeleton(root, 'src/a.ts');
    expect(r.degraded).toBe(true);
    expect(entries()).toHaveLength(0);
  });
});

describe('path and file validation', () => {
  it('rejects traversal outside the root', async () => {
    fs.writeFileSync(path.join(outside, 'secret.ts'), 'export const s = 1;');
    await expect(getFileSkeleton(root, '../' + path.basename(outside) + '/secret.ts')).rejects.toThrow(SkeletonError);
    await expect(getFileSkeleton(root, path.join(outside, 'secret.ts'))).rejects.toThrow(/outside root/);
  });

  it('rejects a symlink that points outside the root', async () => {
    fs.writeFileSync(path.join(outside, 'secret.ts'), 'export const s = 1;');
    try {
      fs.symlinkSync(path.join(outside, 'secret.ts'), path.join(root, 'link.ts'));
    } catch {
      return; // symlinks need privileges on some Windows setups
    }
    await expect(getFileSkeleton(root, 'link.ts')).rejects.toThrow(/outside root/);
  });

  it('rejects missing files, directories, binary files and bad roots', async () => {
    await expect(getFileSkeleton(root, 'nope.ts')).rejects.toThrow(/not found/);
    await expect(getFileSkeleton(root, 'src')).rejects.toThrow(/not a file/);
    fs.writeFileSync(path.join(root, 'bin.dat'), Buffer.from([1, 2, 0, 3]));
    await expect(getFileSkeleton(root, 'bin.dat')).rejects.toThrow(/binary/);
    await expect(getFileSkeleton(path.join(root, 'missing'), 'a.ts')).rejects.toThrow(/root does not exist/);
    await expect(getFileSkeleton('', 'a.ts')).rejects.toThrow(/root is required/);
  });
});

describe('clearSkeletonCache', () => {
  it('removes all skeleton entries (any version, leftover temp files) and nothing else', async () => {
    await getFileSkeleton(root, 'src/a.ts');
    const dir = skeletonCacheDir(root);
    const stale = 'a'.repeat(64) + '+ts-0.json';
    const tmp = 'b'.repeat(64) + '+ts-1.json.123.abcd1234.tmp';
    fs.writeFileSync(path.join(dir, stale), '{}');
    fs.writeFileSync(path.join(dir, tmp), '{}');
    fs.writeFileSync(path.join(dir, 'keep-me.json'), '{}');
    fs.writeFileSync(path.join(dir, '0123456789abcdef0123456789abcdef.json'), '{}'); // query-cache style name

    expect(clearSkeletonCache(root)).toBe(3);
    expect(fs.readdirSync(dir).sort()).toEqual(['0123456789abcdef0123456789abcdef.json', 'keep-me.json']);
    expect((await getFileSkeleton(root, 'src/a.ts')).cached).toBe(false);
  });

  it('returns 0 when there is no cache directory', () => {
    expect(clearSkeletonCache(root)).toBe(0);
  });
});

describe('readSymbolRange', () => {
  it('returns the exact lines of a symbol and agrees with the skeleton ranges', async () => {
    const sk = await getFileSkeleton(root, 'src/a.ts');
    const range = sk.lineRanges.find((r) => r.symbol === 'function add')!;
    const slice = await readSymbolRange(root, 'src/a.ts', { symbol: 'function add' });
    expect(slice.startLine).toBe(range.start);
    expect(slice.endLine).toBe(range.end);
    expect(slice.text).toBe(
      ['export function add(a: number, b: number): number {', '  return a + b;', '}'].join('\n'),
    );
    expect(slice.truncated).toBe(false);
  });

  it('accepts a bare member name when it is unambiguous', async () => {
    const slice = await readSymbolRange(root, 'src/a.ts', { symbol: 'greet' });
    expect(slice.symbol).toBe('Greeter.greet');
    expect(slice.text).toContain('return `hi ${name}`;');
  });

  it('reports ambiguous and unknown symbols with the available names', async () => {
    fs.writeFileSync(
      path.join(root, 'src', 'dup.ts'),
      'export class A { run(): void {} }\nexport class B { run(): void {} }\n',
    );
    await expect(readSymbolRange(root, 'src/dup.ts', { symbol: 'run' })).rejects.toThrow(/ambiguous.*A\.run.*B\.run/);
    await expect(readSymbolRange(root, 'src/a.ts', { symbol: 'missing' })).rejects.toThrow(/not found.*Greeter/);
  });

  it('slices an explicit 1-based inclusive range and clamps the end to the file', async () => {
    const s = await readSymbolRange(root, 'src/a.ts', { startLine: 7, endLine: 9 });
    expect(s.text.split('\n')).toHaveLength(3);
    expect(s.text.startsWith('export function add')).toBe(true);
    const clamped = await readSymbolRange(root, 'src/a.ts', { startLine: 7, endLine: 500 });
    expect(clamped.endLine).toBe(9);
    expect(clamped.totalLines).toBe(9);
  });

  it('validates the selector', async () => {
    await expect(readSymbolRange(root, 'src/a.ts', {})).rejects.toThrow(/symbol, or both/);
    await expect(readSymbolRange(root, 'src/a.ts', { startLine: 3 })).rejects.toThrow(/both start_line and end_line/);
    await expect(readSymbolRange(root, 'src/a.ts', { startLine: 0, endLine: 2 })).rejects.toThrow(/positive integer/);
    await expect(readSymbolRange(root, 'src/a.ts', { startLine: 5, endLine: 2 })).rejects.toThrow(/<=/);
    await expect(readSymbolRange(root, 'src/a.ts', { startLine: 99, endLine: 100 })).rejects.toThrow(/past the end/);
    await expect(readSymbolRange(root, 'src/a.ts', { symbol: 'add', startLine: 1, endLine: 2 })).rejects.toThrow(/not both/);
  });

  it('truncates very large slices and says so', async () => {
    const big = Array.from({ length: MAX_SLICE_LINES + 50 }, (_, i) => `// line ${i + 1}`).join('\n');
    fs.writeFileSync(path.join(root, 'big.ts'), big);
    const s = await readSymbolRange(root, 'big.ts', { startLine: 1, endLine: MAX_SLICE_LINES + 50 });
    expect(s.truncated).toBe(true);
    expect(s.endLine).toBe(MAX_SLICE_LINES);
    expect(s.text.split('\n')).toHaveLength(MAX_SLICE_LINES);
  });

  it('rejects traversal', async () => {
    await expect(readSymbolRange(root, '../../etc/passwd', { startLine: 1, endLine: 2 })).rejects.toThrow(SkeletonError);
  });

  it('says plainly when a language has no line ranges and a symbol was requested', async () => {
    const adapter = getAdapter(path.join(root, 'src', 'a.ts'));
    jest.spyOn(adapter, 'generateSkeleton').mockReturnValue({ skeleton: 'x', lineRanges: [] });
    await expect(readSymbolRange(root, 'src/a.ts', { symbol: 'add' })).rejects.toThrow(/no line ranges/);
  });
});
