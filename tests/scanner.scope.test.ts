import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { discoverModules, scanFiles } from '../src/scanner';
import { analyzeProject } from '../src/index';
import { CacheManager } from '../src/cache';

const rootDir = path.join(__dirname, 'fixtures');

describe('generic scanner', () => {
  it('never returns files from the .skannr/cache skeleton store', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-scan-'));
    try {
      fs.mkdirSync(path.join(tmp, '.skannr', 'cache'), { recursive: true });
      fs.writeFileSync(path.join(tmp, '.skannr', 'cache', 'abc+ts-1.json'), '{}');
      fs.writeFileSync(path.join(tmp, '.skannr', 'rules.json'), '{}');
      fs.writeFileSync(path.join(tmp, 'a.ts'), 'export const a = 1;');
      const rel = scanFiles(tmp).map((f) => path.relative(tmp, f).split(path.sep).join('/')).sort();
      expect(rel).toEqual(['.skannr/rules.json', 'a.ts']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
  it('discovers modules from common source folders', () => {
    const modules = discoverModules(rootDir);
    expect(modules).toContain('auth');
    expect(modules).toContain('api');
  });

  it('scans only requested module keys', () => {
    const files = scanFiles(rootDir, {
      moduleKeys: ['auth'],
      moduleDefinitions: {
        auth: ['src/auth'],
      },
      extensions: ['.ts'],
    });
    expect(files.length).toBeGreaterThan(0);
    files.forEach((file) => {
      expect(file.startsWith(path.join(rootDir, 'src/auth'))).toBe(true);
    });
  });

  it('returns empty array on invalid root', () => {
    const invalidRoot = path.join(__dirname, 'missing-fixtures');
    const files = scanFiles(invalidRoot, { extensions: ['.ts'] });
    expect(files).toEqual([]);
  });

  it('excludes common ignored folders', () => {
    const files = scanFiles(rootDir, { extensions: ['.ts'] });
    const excludedDir = path.join(rootDir, 'node_modules');

    files.forEach((file) => {
      expect(file.startsWith(excludedDir)).toBe(false);
    });
  });

  it('scans files directly under src/ alongside subdirectories by default', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-source-root-'));
    try {
      fs.mkdirSync(path.join(tmp, 'src', 'sub'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'src', 'top.ts'), 'export const top = 1;\n');
      fs.writeFileSync(path.join(tmp, 'src', 'sub', 'nested.ts'), 'export const nested = 2;\n');

      const result = await analyzeProject({
        root: tmp,
        question: 'where are the exports defined',
        extensions: ['.ts'],
        skipCache: true,
      });
      const rel = result.files.map((f) => f.path.split(path.sep).join('/')).sort();
      expect(rel).toEqual(['src/sub/nested.ts', 'src/top.ts']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('removes files matching custom exclude globs from scanFiles and analyzeProject', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-exclude-'));
    try {
      fs.mkdirSync(path.join(tmp, 'src', 'generated'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'src', 'keep.ts'), 'export const keep = 1;\n');
      fs.writeFileSync(path.join(tmp, 'src', 'skip.skip.ts'), 'export const skip = 2;\n');
      fs.writeFileSync(path.join(tmp, 'src', 'generated', 'gen.ts'), 'export const gen = 3;\n');
      const exclude = ['**/generated/**', '**/*.skip.ts'];
      const rel = (abs: string) => path.relative(tmp, abs).split(path.sep).join('/');

      const scanned = scanFiles(tmp, { extensions: ['.ts'], exclude }).map(rel).sort();
      expect(scanned).toEqual(['src/keep.ts']);

      const result = await analyzeProject({
        root: tmp,
        question: 'where is keep defined',
        extensions: ['.ts'],
        exclude,
        skipCache: true,
      });
      expect(result.files.map((f) => f.path.split(path.sep).join('/')).sort()).toEqual(['src/keep.ts']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('disables cache reads and writes when cacheConfig.enabled is false', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-cache-off-'));
    const cacheDir = path.join(tmp, 'cache');
    const getSpy = jest.spyOn(CacheManager.prototype, 'get');
    const setSpy = jest.spyOn(CacheManager.prototype, 'set');
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'src', 'a.ts'), 'export const a = 1;\n');

      await analyzeProject({
        root: tmp,
        question: 'what is a',
        extensions: ['.ts'],
        cacheConfig: { enabled: false, onDisk: true, cacheDir },
      });

      expect(getSpy).not.toHaveBeenCalled();
      expect(setSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(cacheDir)).toBe(false);
    } finally {
      getSpy.mockRestore();
      setSpy.mockRestore();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('respects root .gitignore', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-gitignore-'));
    try {
      fs.writeFileSync(path.join(tmp, 'kept.ts'), 'export const kept = 1;\n');
      fs.writeFileSync(path.join(tmp, 'dropped.ts'), 'export const dropped = 2;\n');
      fs.writeFileSync(
        path.join(tmp, '.gitignore'),
        ['dropped.ts', 'ignored-dir/', ''].join('\n'),
        'utf-8',
      );
      fs.mkdirSync(path.join(tmp, 'ignored-dir'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'ignored-dir', 'nope.ts'), 'export const nope = 3;\n');

      const files = scanFiles(tmp, { extensions: ['.ts'] });
      const rel = (abs: string) => path.relative(tmp, abs).split(path.sep).join('/');

      expect(files.some((f) => rel(f) === 'kept.ts')).toBe(true);
      expect(files.some((f) => rel(f) === 'dropped.ts')).toBe(false);
      expect(files.some((f) => rel(f).startsWith('ignored-dir/'))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});