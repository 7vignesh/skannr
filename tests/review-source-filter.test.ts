/**
 * R1.b source filtering (#121): ignored files, .env, home/credential data,
 * generated/unnecessary files and path traversal never enter model input.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createSourceFilter } from '../src/guard/source-filter';

describe('createSourceFilter', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-srcfilter-'));
    fs.mkdirSync(path.join(root, '.git', 'info'), { recursive: true });
    fs.writeFileSync(path.join(root, '.gitignore'), [
      'ignored.ts',
      'secret-dir/',
      '*.local.ts',
    ].join('\n'));
    fs.writeFileSync(path.join(root, '.git', 'info', 'exclude'), 'excluded-by-info.ts\n');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('allows ordinary project source files', () => {
    const filter = createSourceFilter(root);
    for (const file of ['src/app.ts', 'src/env.ts', 'src/config.ts', 'README.md', 'package.json']) {
      expect(filter.check(file)).toEqual({ excluded: false });
      expect(filter.isExcluded(file)).toBe(false);
    }
  });

  it('excludes .env files, home data, credentials and unsafe paths', () => {
    const filter = createSourceFilter(root);
    const cases: Array<[string, RegExp]> = [
      ['.env', /\.env/],
      ['.env.local', /\.env/],
      ['config/.env.production', /\.env/],
      ['~/.ssh/id_rsa', /home path/],
      ['../outside.ts', /escapes project root/],
      ['src/../../escape.ts', /escapes project root/],
      ['/etc/passwd', /absolute path/],
      ['C:\\Users\\me\\secret.txt', /absolute path/],
      ['.ssh/id_rsa', /credential\/home data/],
      ['.aws/credentials', /credential\/home data/],
      ['.config/gcloud/application_default_credentials.json', /credential\/home data/],
      ['.npmrc', /credential\/home data/],
      ['certs/server.pem', /credential\/home data/],
      ['keys/id_ed25519', /credential\/home data/],
    ];
    for (const [file, reason] of cases) {
      const decision = filter.check(file);
      expect(decision.excluded).toBe(true);
      expect(decision.reason).toMatch(reason);
    }
  });

  it('excludes ignored, generated, binary and unnecessary files', () => {
    const filter = createSourceFilter(root);
    const cases = [
      '.git/config',
      '.skannr/review.json',
      'node_modules/pkg/index.js',
      'dist/app.js',
      'build/app.js',
      'coverage/lcov.info',
      '__pycache__/x.pyc',
      'package-lock.json',
      'yarn.lock',
      'pnpm-lock.yaml',
      'Cargo.lock',
      'src/__snapshots__/a.snap',
      'assets/logo.png',
      'src/bundle.min.js',
      'src/app.js.map',
      'ignored.ts',
      'src/ignored.ts',
      'secret-dir/a.ts',
      'src/foo.local.ts',
      'excluded-by-info.ts',
    ];
    for (const file of cases) {
      const decision = filter.check(file);
      expect(decision.excluded).toBe(true);
      expect(decision.reason).toBeTruthy();
    }
  });

  it('applies extra exclude patterns from config/flags and normalizes separators', () => {
    const filter = createSourceFilter(root, { exclude: ['generated/**', 'src/private/**'] });
    expect(filter.isExcluded('generated/a.ts')).toBe(true);
    expect(filter.isExcluded('src/private/keys.ts')).toBe(true);
    expect(filter.isExcluded('src\\private\\keys.ts')).toBe(true);
    expect(filter.isExcluded('src/public/keys.ts')).toBe(false);
  });
});
