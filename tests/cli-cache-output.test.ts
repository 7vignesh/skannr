import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CacheEntry } from '../src/cache';
import { formatMarkdown, withCliMetrics } from '../src/formatter';

const CLI = path.join(__dirname, '..', 'src', 'cli.ts');
const FIXTURE_ROOT = path.join(__dirname, 'fixtures');

interface Sandbox {
  base: string;
  home: string;
  cwd: string;
}

function runCli(sb: Sandbox, format: string) {
  const result = spawnSync(
    process.execPath,
    [require.resolve('tsx/cli'), CLI, 'permission', '--root', FIXTURE_ROOT, format],
    {
      cwd: sb.cwd,
      encoding: 'utf-8',
      env: { ...process.env, HOME: sb.home, USERPROFILE: sb.home },
      timeout: 120_000,
    },
  );
  if (result.error) throw result.error;
  expect(result.signal).toBeNull();
  expect(result.status).toBe(0);
  return result.stdout;
}

function snapshotQueryCache(sb: Sandbox) {
  const cacheDir = path.join(sb.cwd, '.skannr', 'cache');
  return fs.readdirSync(cacheDir).sort()
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      const file = path.join(cacheDir, name);
      const bytes = fs.readFileSync(file);
      const entry = JSON.parse(bytes.toString('utf-8')) as CacheEntry;
      return { file, bytes, mtimeNs: fs.statSync(file, { bigint: true }).mtimeNs, entry };
    })
    .filter(({ entry }) => entry.result &&
      typeof entry.createdAt === 'number' && typeof entry.expiresAt === 'number');
}

describe('CLI report output with the query cache', () => {
  let sb: Sandbox;

  beforeEach(() => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-cli-cache-'));
    sb = { base, home: path.join(base, 'home'), cwd: path.join(base, 'cwd') };
    fs.mkdirSync(sb.cwd);
    fs.mkdirSync(path.join(sb.home, '.skannr'), { recursive: true });
    fs.writeFileSync(
      path.join(sb.home, '.skannr', 'config.json'),
      JSON.stringify({
        enabled: false,
        explicitOptOut: true,
        askedAt: new Date().toISOString(),
        anonymousId: 'test',
      }),
    );
  });

  afterEach(() => {
    if (sb) fs.rmSync(sb.base, { recursive: true, force: true });
  });

  it.each(['--json', '--format=json', '--format=markdown'])(
    '%s emits only its report on cold and cached runs',
    (format) => {
      expect(fs.existsSync(path.join(sb.cwd, '.skannr', 'cache'))).toBe(false);
      const cold = runCli(sb, format);
      const coldCache = snapshotQueryCache(sb);
      expect(coldCache).toHaveLength(1);
      for (const { entry } of coldCache) {
        expect(entry.result.question).toBe('permission');
        expect(entry.result.files.length).toBeGreaterThan(0);
        expect(entry.expiresAt).toBeGreaterThan(entry.createdAt);
      }

      const warm = runCli(sb, format);
      const warmCache = snapshotQueryCache(sb);
      expect(warmCache.map(({ file }) => file)).toEqual(coldCache.map(({ file }) => file));
      for (let i = 0; i < coldCache.length; i++) {
        expect(warmCache[i].bytes).toEqual(coldCache[i].bytes);
        expect(warmCache[i].mtimeNs).toBe(coldCache[i].mtimeNs);
      }

      for (const stdout of [cold, warm]) {
        expect(stdout).not.toContain('Cache hit!');
        if (format === '--format=markdown') {
          expect(stdout.replace(/ · \d+ms\n/, ' · 0ms\n')).toBe(
            formatMarkdown(withCliMetrics(coldCache[0].entry.result, 0)),
          );
        } else {
          const report = JSON.parse(stdout);
          expect(report.question).toBe('permission');
          expect(report.files.length).toBeGreaterThan(0);
        }
      }
    },
    250_000,
  );
});
