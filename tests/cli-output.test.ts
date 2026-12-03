/**
 * End-to-end runs of the CLI with an isolated home directory and working
 * directory, so telemetry config and the query cache start empty.
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const CLI = path.join(__dirname, '..', 'src', 'cli.ts');
const FIXTURE_ROOT = path.join(__dirname, 'fixtures');

interface Sandbox {
  home: string;
  cwd: string;
}

function makeSandbox(): Sandbox {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-cli-'));
  const home = path.join(base, 'home');
  const cwd = path.join(base, 'cwd');
  fs.mkdirSync(home);
  fs.mkdirSync(cwd);
  return { home, cwd };
}

function optOutOfTelemetry(sb: Sandbox): void {
  fs.mkdirSync(path.join(sb.home, '.skannr'), { recursive: true });
  fs.writeFileSync(
    path.join(sb.home, '.skannr', 'config.json'),
    JSON.stringify({ enabled: false, anonymousId: 'test', askedAt: new Date().toISOString(), explicitOptOut: true }),
  );
}

function runCli(sb: Sandbox, args: string[]) {
  const r = spawnSync(process.execPath, [require.resolve('tsx/cli'), CLI, ...args], {
    cwd: sb.cwd,
    encoding: 'utf-8',
    env: { ...process.env, HOME: sb.home, USERPROFILE: sb.home },
    timeout: 120_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe('skannr question flow (end to end)', () => {
  let sb: Sandbox;

  beforeEach(() => {
    sb = makeSandbox();
  });

  afterEach(() => {
    fs.rmSync(path.dirname(sb.home), { recursive: true, force: true });
  });

  it.each(['--json', '--format=json', '--format=markdown'])('keeps first-run %s output free of the telemetry banner', (format) => {
    const r = runCli(sb, ['permission', '--root', FIXTURE_ROOT, format, '--skip-cache']);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('Help improve Skannr?');
    expect(r.stdout).not.toContain('Help improve Skannr?');
    if (format.includes('markdown')) {
      expect(r.stdout.startsWith('## Skannr Analysis\n')).toBe(true);
    } else {
      expect(JSON.parse(r.stdout).files.length).toBeGreaterThan(0);
    }
    const config = JSON.parse(fs.readFileSync(path.join(sb.home, '.skannr', 'config.json'), 'utf-8'));
    expect(config.enabled).toBe(false);
  });

  it('only shows the first-run notice once', () => {
    const args = ['permission', '--root', FIXTURE_ROOT, '--json', '--skip-cache'];
    const first = runCli(sb, args);
    const second = runCli(sb, args);
    expect(first.status).toBe(0);
    expect(second.status).toBe(0);
    expect(first.stderr).toContain('Help improve Skannr?');
    expect(second.stderr).not.toContain('Help improve Skannr?');
    expect(JSON.parse(first.stdout).files.length).toBeGreaterThan(0);
    expect(JSON.parse(second.stdout).files.length).toBeGreaterThan(0);
  });

  it('answers a question containing regular-expression characters', () => {
    optOutOfTelemetry(sb);
    const r = runCli(sb, ['what does permission[ (do) $ +?', '--root', FIXTURE_ROOT, '--json', '--skip-cache']);
    expect(r.stderr).not.toContain('Invalid regular expression');
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).files.length).toBeGreaterThan(0);
  });
});
