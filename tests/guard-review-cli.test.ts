/**
 * R1.b CLI surface (#121): new review flags, validation errors, privacy
 * disclosure on stderr, config display with redacted secrets, and unchanged
 * legacy JSON shape.
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const CLI = path.join(__dirname, '..', 'src', 'cli.ts');

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('SKANNR_REVIEW_') || key.startsWith('SKANNR_GUARD_')) {
      delete env[key];
    }
  }
  delete env.OPENAI_API_KEY;
  delete env.GEMINI_API_KEY;
  delete env.OLLAMA_BASE_URL;
  delete env.OPENAI_BASE_URL;
  return env;
}

function runCli(args: string[], cwd: string) {
  return spawnSync(process.execPath, [require.resolve('tsx/cli'), CLI, ...args], {
    cwd,
    encoding: 'utf-8',
    timeout: 120_000,
    env: cleanEnv(),
  });
}

describe('skannr guard review profile CLI (#121)', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-review-cli-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('lists the new review flags in guard --help', () => {
    const r = runCli(['guard', '--help'], dir);
    expect(r.status).toBe(0);
    for (const flag of [
      '--profile',
      '--privacy',
      '--offline',
      '--provider',
      '--model',
      '--max-input-tokens-per-call',
      '--max-total-input-tokens',
      '--max-requests',
      '--timeout-seconds',
      '--max-parallel',
      '--exclude',
    ]) {
      expect(r.stdout).toContain(flag);
    }
  });

  it('rejects invalid numeric flags instead of silently ignoring them', () => {
    const r1 = runCli(['guard', '--max-requests', '0'], dir);
    expect(r1.status).toBe(1);
    expect(r1.stderr).toMatch(/positive integer/i);

    const r2 = runCli(['guard', '--timeout-seconds', '-5'], dir);
    expect(r2.status).toBe(1);
    expect(r2.stderr).toMatch(/positive number of seconds/i);
  });

  it('rejects --fix and incompatible privacy flags with clear errors (exit 2)', () => {
    const r1 = runCli(['guard', '--fix', '--offline', '--provider', 'ollama', '--no-scanners'], dir);
    expect(r1.status).toBe(2);
    expect(r1.stderr).toMatch(/--fix\/--dry-run are not supported with the review profile/);

    const r2 = runCli(['guard', '--offline', '--privacy', 'standard', '--provider', 'ollama', '--no-scanners'], dir);
    expect(r2.status).toBe(2);
    expect(r2.stderr).toMatch(/Incompatible flags/);
  });

  it('guard config validates and prints the review config with redacted secrets', () => {
    fs.mkdirSync(path.join(dir, '.skannr'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.skannr', 'review.json'), JSON.stringify({
      profile: 'standard',
      privacy: 'offline',
      provider: 'ollama',
      model: 'local-model',
      apiKey: 'sk-super-secret-key-1234',
      baseUrl: 'http://user:p@ss@localhost:11434/v1',
      budgets: { maxRequests: 4, timeoutSeconds: 20 },
      exclude: ['generated/**'],
    }));
    const r = runCli(['guard', 'config', '--root', dir], dir);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Review Config (.skannr/review.json)');
    expect(r.stdout).toContain('Privacy: offline');
    expect(r.stdout).toContain('Provider: ollama');
    expect(r.stdout).toContain('API Key: ***1234');
    expect(r.stdout).toContain('Base URL: http://***@localhost:11434/v1');
    expect(r.stdout).toContain('maxRequests=4');
    expect(r.stdout).toContain('timeoutMs=20000');
    expect(r.stdout).toContain('Exclude: generated/**');
    expect(r.stdout).not.toContain('sk-super-secret-key-1234');
    expect(r.stdout).not.toContain('user:pass');
    expect(r.stdout).not.toContain('ss@localhost');
  });

  it('guard config rejects malformed or schema-invalid review configs', () => {
    fs.mkdirSync(path.join(dir, '.skannr'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.skannr', 'review.json'), '{oops');
    const r1 = runCli(['guard', 'config', '--root', dir], dir);
    expect(r1.status).toBe(2);
    expect(r1.stderr).toMatch(/failed to parse JSON/);

    fs.writeFileSync(path.join(dir, '.skannr', 'review.json'), JSON.stringify({
      provider: 'ollama',
      unknownKey: true,
    }));
    const r2 = runCli(['guard', 'config', '--root', dir], dir);
    expect(r2.status).toBe(2);
    expect(r2.stderr).toMatch(/Invalid review config/);
  });

  it('prints offline disclosure on stderr and review metadata in JSON without calling a model', () => {
    const { execFileSync } = require('child_process') as typeof import('child_process');
    const git = (...args: string[]) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      stdio: 'ignore',
      windowsHide: true,
    });
    git('init');
    git('config', 'user.email', 't@t.local');
    git('config', 'user.name', 't');
    fs.writeFileSync(path.join(dir, 'README.md'), '# base\n');
    git('add', '-A');
    git('commit', '-m', 'base');
    fs.mkdirSync(path.join(dir, '.skannr'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.skannr', 'review.json'), JSON.stringify({
      provider: 'ollama',
      privacy: 'offline',
      budgets: { maxRequests: 2 },
    }));

    const r = runCli(['guard', '--root', dir, '--no-scanners', '--json'], dir);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('Offline privacy mode is active');
    const json = JSON.parse(r.stdout);
    expect(json.review).toMatchObject({
      profile: 'standard',
      privacy: 'offline',
      provider: 'ollama',
      remoteSourceTransfer: false,
      budgets: { maxRequests: 2 },
      usage: { requests: 0, source: 'none' },
    });
  });

  it('keeps legacy JSON free of review metadata when the review profile is not requested', () => {
    const r = runCli(['guard', '--root', dir, '--scanners-only', '--json'], dir);
    expect(r.status).toBe(0);
    const json = JSON.parse(r.stdout);
    expect(json).not.toHaveProperty('review');
    expect(json.reviewMode).toBe('scanners-only');
  });
});
