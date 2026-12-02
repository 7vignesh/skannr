/**
 * #41: a cache hit must not be printed on stdout. The CLI writes --json
 * and --format markdown there, so a notice on stdout makes the second run
 * unparseable.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as cache from '../src/cache';
import { formatJson, withCliMetrics } from '../src/formatter';
import { analyzeProject } from '../src/index';
import type { AnalysisResult } from '../src/types';

function cliStdout(logs: string[], result: AnalysisResult): string {
  const body = formatJson(withCliMetrics(result, 1));
  return logs.length === 0 ? body : `${logs.join('\n')}\n${body}`;
}

describe('analyzeProject cache hit output', () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let logSpy: jest.SpyInstance;
  let errSpy: jest.SpyInstance;
  let projectDir = '';
  let cacheDir = '';

  beforeAll(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-cache-hit-'));
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-cache-dir-'));
    fs.writeFileSync(
      path.join(projectDir, 'retry.ts'),
      'export function retryLink() {\n  return 1;\n}\n',
    );
    cache.initializeCacheManager({
      enabled: true,
      inMemory: true,
      onDisk: true,
      cacheDir,
    });
    logSpy = jest.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      stdout.push(args.map(String).join(' '));
    });
    errSpy = jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      stderr.push(args.map(String).join(' '));
    });
  });

  afterAll(() => {
    logSpy.mockRestore();
    errSpy.mockRestore();
    cache.initializeCacheManager();
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  function drain(): { out: string; err: string } {
    const out = stdout.splice(0).join('\n');
    const err = stderr.splice(0).join('\n');
    return { out, err };
  }

  it('keeps a cached run off stdout so --json still parses', async () => {
    const options = {
      root: projectDir,
      question: 'retry link options',
      limit: 3,
      extensions: ['.ts'],
    };

    const cold = await analyzeProject(options);
    const coldLogs = drain();
    expect(cold.files.length).toBeGreaterThan(0);
    expect(coldLogs.out).not.toContain('Cache hit');
    expect(coldLogs.err).not.toContain('Cache hit');
    expect(() => JSON.parse(cliStdout(coldLogs.out ? [coldLogs.out] : [], cold))).not.toThrow();

    const warm = await analyzeProject(options);
    const warmLogs = drain();
    expect(warm).toEqual(cold);
    expect(warmLogs.out).not.toContain('Cache hit');
    expect(warmLogs.err).toContain('Cache hit');
    expect(() => JSON.parse(cliStdout(warmLogs.out ? [warmLogs.out] : [], warm))).not.toThrow();

    const skipped = await analyzeProject({ ...options, skipCache: true });
    const skippedLogs = drain();
    expect(skipped.files.length).toBeGreaterThan(0);
    expect(skippedLogs.out).not.toContain('Cache hit');
    expect(skippedLogs.err).not.toContain('Cache hit');
  });
});
