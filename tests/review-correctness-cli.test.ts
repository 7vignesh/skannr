/**
 * R3.b-2 (#119): CLI surface for --mode correctness, --staged, --report/JSON,
 * flag conflicts and conservative exit codes. Deterministic pipeline tests only;
 * no live model/provider is used.
 */

import { spawnSync, execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const CLI = path.join(__dirname, '..', 'src', 'cli.ts');

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('SKANNR_REVIEW_') || key.startsWith('SKANNR_GUARD_')) delete env[key];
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

function makeRepo(dir: string): void {
  const { execFileSync } = require('child_process') as typeof import('child_process');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd: dir,
    stdio: 'ignore',
    windowsHide: true,
  });
  git('init');
  git('config', 'user.email', 't@t.local');
  git('config', 'user.name', 't');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export function f() {\n  return 1;\n}\n');
  git('add', '-A');
  git('commit', '-m', 'base');
  fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export function f() {\n  return 2;\n}\n');
  git('add', '-A');
}

function writeReviewConfig(dir: string, config: unknown): void {
  fs.mkdirSync(path.join(dir, '.skannr'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.skannr', 'review.json'), JSON.stringify(config));
}

describe('skannr guard correctness CLI (R3.b-2)', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-correct-cli-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('lists --mode, --staged and --report in guard --help', () => {
    const r = runCli(['guard', '--help'], dir);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('--mode');
    expect(r.stdout).toContain('--staged');
    expect(r.stdout).toContain('--report');
    expect(r.stdout).toContain('--second-model');
    expect(r.stdout).toMatch(/deep/i);
  });

  it('keeps correctness-only report options out of unrelated commands', () => {
    for (const args of [['skeleton', '--help'], ['hooks', 'refresh', '--help']]) {
      const r = runCli(args, dir);
      expect(r.status).toBe(0);
      expect(r.stdout).not.toContain('--report');
      expect(r.stdout).not.toContain('ReviewReportV1');
    }
  });

  it('rejects incompatible flags and fixes with clear errors (exit 2)', () => {
    const cases: Array<[string[], RegExp]> = [
      [['guard', '--mode', 'correctness', '--fix', '--no-scanners'], /--fix\/--dry-run are not supported/],
      [['guard', '--mode', 'correctness', '--scanners-only'], /Incompatible flags: --mode correctness conflicts with --scanners-only/],
      [['guard', '--mode', 'deep', '--scanners-only'], /Incompatible flags: --mode deep conflicts with --scanners-only/],
      [['guard', '--mode', 'deep', '--fix', '--no-scanners'], /--fix\/--dry-run are not supported/],
      [['guard', '--staged', '--base', 'main', '--mode', 'correctness'], /--staged conflicts with --base\/--pr-mode/],
      [['guard', '--report'], /--report requires --mode correctness/],
      [['guard', '--mode', 'nonsense'], /Unsupported --mode/],
    ];
    for (const [args, pattern] of cases) {
      const r = runCli(args, dir);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(pattern);
    }
  });

  it('emits ReviewReportV1 JSON and exits 2 conservatively when the model is unavailable', () => {
    makeRepo(dir);
    writeReviewConfig(dir, {
      provider: 'claude-cli',
      privacy: 'standard',
      budgets: { timeoutMs: 5000 },
    });
    const r = runCli(['guard', '--root', dir, '--mode', 'correctness', '--staged', '--no-scanners', '--report'], dir);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('Remote source transfer');
    const report = JSON.parse(r.stdout);
    expect(report.schemaVersion).toBe(1);
    expect(report.kind).toBe('staged');
    expect(report.base.treeSha).toBeTruthy();
    expect(report.head.kind).toBe('index');
    expect(report.head.treeSha).toBeTruthy();
    expect(report.manifestDigest).toBeTruthy();
    expect(report.completeness).toBe('unavailable');
    expect(report.verdict).toBe('needs_review');
    expect(report.model.status).toBe('unavailable');
    expect(report.verification).toMatchObject({
      evidence: 'snapshot_validated',
      semantic: 'not_performed',
    });
    expect(report.hunkDispositions[0].status).toBe('incomplete');
    expect(report.requests).toBe(0);
    expect(typeof report.durationMs).toBe('number');
  });

  it('accepts --json for the same versioned report without changing legacy JSON', () => {
    makeRepo(dir);
    writeReviewConfig(dir, {
      provider: 'claude-cli',
      privacy: 'standard',
      budgets: { timeoutMs: 5000 },
    });
    const r = runCli(['guard', '--root', dir, '--mode', 'correctness', '--staged', '--no-scanners', '--json'], dir);
    expect(r.status).toBe(2);
    const report = JSON.parse(r.stdout);
    expect(report.schemaVersion).toBe(1);
    expect(report.verdict).toBe('needs_review');

    // Legacy scanner-only JSON shape is preserved when correctness mode is not requested.
    const legacy = runCli(['guard', '--root', dir, '--scanners-only', '--json'], dir);
    expect(legacy.status).toBe(0);
    const legacyJson = JSON.parse(legacy.stdout);
    expect(legacyJson.reviewMode).toBe('scanners-only');
    expect(legacyJson).not.toHaveProperty('report');
    expect(legacyJson).not.toHaveProperty('schemaVersion');
  });

  it('routes deep mode deterministically, requires a snapshot and emits deep report metadata', () => {
    // A non-git directory cannot capture the required immutable snapshot.
    writeReviewConfig(dir, { provider: 'ollama', privacy: 'offline' });
    const noSnapshot = runCli(['guard', '--root', dir, '--mode', 'deep', '--no-scanners', '--report'], dir);
    expect(noSnapshot.status).toBe(2);
    expect(noSnapshot.stderr).toMatch(/not a git repository|Deep mode requires an immutable git snapshot/i);

    // Documentation-only change skips every model pass, so no provider call is made.
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
      cwd: repo,
      stdio: 'ignore',
      windowsHide: true,
    });
    git('init');
    git('config', 'user.email', 't@t.local');
    git('config', 'user.name', 't');
    fs.writeFileSync(path.join(repo, 'README.md'), '# Docs\n\nOld.\n');
    git('add', '-A');
    git('commit', '-m', 'base');
    fs.writeFileSync(path.join(repo, 'README.md'), '# Docs\n\nNew.\n');
    git('add', '-A');
    writeReviewConfig(repo, { provider: 'ollama', privacy: 'offline', model: 'fake' });

    const r = runCli(['guard', '--root', repo, '--mode', 'deep', '--staged', '--no-scanners', '--report'], repo);
    expect(r.status).toBe(0);
    const report = JSON.parse(r.stdout);
    expect(report.schemaVersion).toBe(1);
    expect(report.completeness).toBe('complete');
    expect(report.verdict).toBe('pass');
    expect(report.requests).toBe(0);
    expect(report.deep).toMatchObject({
      version: 'r6-deep-v1',
      mode: 'deep',
      changeKind: 'documentation_only',
      termination: { reason: 'documentation_only' },
    });
    expect(report.deep.passes).toHaveLength(6);
    expect(report.deep.passes.every((p: { status: string }) => p.status === 'skipped')).toBe(true);
    expect(report).not.toHaveProperty('contextBroker');
  });

  it('requires a snapshot for correctness mode instead of reviewing a raw diff string', () => {
    // A non-git directory cannot capture the required immutable snapshot.
    writeReviewConfig(dir, { provider: 'ollama', privacy: 'offline' });
    const r = runCli(['guard', '--root', dir, '--mode', 'correctness', '--no-scanners', '--report'], dir);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/not a git repository|snapshot/i);
  });
});
