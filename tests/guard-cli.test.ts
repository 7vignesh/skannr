/**
 * `skannr guard` options as the CLI parses them: a flag that is listed must do
 * something, and a removed flag must be rejected rather than silently ignored.
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const CLI = path.join(__dirname, '..', 'src', 'cli.ts');

function runCli(args: string[], cwd: string) {
  return spawnSync(process.execPath, [require.resolve('tsx/cli'), CLI, ...args], {
    cwd,
    encoding: 'utf-8',
    timeout: 120_000,
  });
}

describe('skannr guard options', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-guard-cli-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not list --no-cache in guard --help (there is no guard cache)', () => {
    const r = runCli(['guard', '--help'], dir);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('--no-scanners');
    expect(r.stdout).not.toContain('--no-cache');
  });

  it('rejects guard --no-cache instead of accepting and ignoring it', () => {
    const r = runCli(['guard', '--no-cache'], dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("unknown option '--no-cache'");
  });

  it('lists --scanners-only and rejects it together with --no-scanners (#97)', () => {
    expect(runCli(['guard', '--help'], dir).stdout).toContain('--scanners-only');
    const r = runCli(['guard', '--scanners-only', '--no-scanners'], dir);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/nothing would run/i);
  });
});

describe('skannr report --changed-from (#99)', () => {
  const { execSync } = require('child_process') as typeof import('child_process');
  let repo: string;
  const git = (a: string) => execSync(`git ${a}`, { cwd: repo, stdio: 'ignore' });
  const fn = (name: string) =>
    `export function ${name}(a: number): number {\n` +
    Array.from({ length: 25 }, (_, i) => `  const v${i} = a * ${i};`).join('\n') +
    `\n  return a;\n}\n`;

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-changed-'));
    git('init -b main');
    git('config user.email t@t.local');
    git('config user.name t');
    git('config commit.gpgsign false');
    fs.mkdirSync(path.join(repo, 'src'));
    fs.writeFileSync(path.join(repo, 'src', 'old.ts'), fn('old'));
    fs.writeFileSync(path.join(repo, 'src', 'gone.ts'), fn('gone'));
    git('add -A');
    git('commit -m base');
    git('checkout -b feature');
    fs.writeFileSync(path.join(repo, 'src', 'new.ts'), fn('added'));
    fs.writeFileSync(path.join(repo, 'NOTES.md'), '# notes\n');
    fs.rmSync(path.join(repo, 'src', 'gone.ts'));
    git('add -A');
    git('commit -m change');
  });

  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  it('measures only the files the branch changed, ignores deleted ones, and exits 0', () => {
    const r = runCli(['report', '--root', repo, '--format', 'md', '--changed-from', 'main', '-o', '-'], repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('<!-- skannr-token-impact -->');
    expect(r.stdout).toContain('1 changed file(s)');
    expect(r.stdout).toContain('src/new.ts');
    expect(r.stdout).not.toContain('src/old.ts');
    expect(r.stdout).not.toContain('src/gone.ts');
    expect(r.stdout).toMatch(/not measured|languages skannr does not parse/i);
  });

  it('rejects a ref that looks like an option', () => {
    const r = runCli(['report', '--root', repo, '--format', 'md', '--changed-from=--output=x'], repo);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('Invalid --changed-from ref');
  });

  it('needs --format md', () => {
    const r = runCli(['report', '--root', repo, '--changed-from', 'main'], repo);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('--changed-from');
  });

  it('exits 0 and says so when nothing measurable changed', () => {
    git('checkout -b docsonly main');
    fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
    git('add -A');
    git('commit -m docs');
    const r = runCli(['report', '--root', repo, '--format', 'md', '--changed-from', 'main', '-o', '-'], repo);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/no changed file skannr can measure/i);
  });
});
