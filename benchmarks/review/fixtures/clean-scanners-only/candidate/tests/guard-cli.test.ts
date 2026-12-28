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
