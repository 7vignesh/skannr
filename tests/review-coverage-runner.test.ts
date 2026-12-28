/**
 * R2.b (#123) runner coverage: snapshot reviews deliver file-level fallback
 * units, preserve full diffs, report budgeted/incomplete inputs and never call
 * a provider for explicitly excluded files.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

jest.mock('../src/guard/provider');
jest.mock('../src/guard/scanners');
jest.mock('../src/guard/rules-loader', () => ({
  ...jest.requireActual('../src/guard/rules-loader'),
  loadGuardConfig: () => ({ provider: 'ollama', model: 'x' }),
}));

import { runGuardReview } from '../src/guard/review-runner';
import { runLlmReview } from '../src/guard/provider';
import { runScanners } from '../src/guard/scanners';
import { formatGuardJson, formatGuardText } from '../src/guard/index';
import type { Violation } from '../src/guard/types';

const mockedLlm = runLlmReview as jest.MockedFunction<typeof runLlmReview>;
const mockedScan = runScanners as jest.MockedFunction<typeof runScanners>;

function git(root: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function initRepo(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 't@t.local']);
  git(root, ['config', 'user.name', 't']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  git(root, ['config', 'core.autocrlf', 'false']);
  return root;
}

function write(root: string, rel: string, content: string): void {
  const full = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function commitAll(root: string, message: string): void {
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', message]);
}

const pass = { violations: [], status: 'pass' as const, summary: 'ok' };

describe('snapshot review coverage (#123)', () => {
  beforeEach(() => {
    mockedLlm.mockReset();
    mockedScan.mockReset();
    mockedScan.mockReturnValue({ violations: [], report: { ran: [], skipped: [] } });
  });

  it('reviews a config-only change through a file-level unit with full diff', async () => {
    const repo = initRepo('skannr-cov-config-');
    try {
      write(repo, 'config/app.json', '{"port": 3000}\n');
      commitAll(repo, 'base');
      write(repo, 'config/app.json', '{"port": 4000}\n');
      git(repo, ['add', '-A']);
      mockedLlm.mockResolvedValue(pass);

      const result = await runGuardReview({ root: repo });
      expect(mockedLlm).toHaveBeenCalled();
      const units = mockedLlm.mock.calls[0][2];
      expect(units).toHaveLength(1);
      expect(units[0]).toMatchObject({
        file: 'config/app.json',
        symbol: '<file>',
        unitKind: 'file',
      });
      expect(units[0].diffText).toContain('+{"port": 4000}');
      expect(mockedLlm.mock.calls[0][3]).toEqual({ fullDiff: true });
      expect(result.coverage?.complete).toBe(true);
      expect(result.coverage?.counts.reviewedHunks).toBe(1);
      expect(result.coverage?.counts.reviewedUnits).toBe(1);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('marks budget-skipped units incomplete and exposes coverage in text/JSON output', async () => {
    const repo = initRepo('skannr-cov-budget-');
    try {
      write(repo, 'config/a.json', '{"a": 1}\n');
      write(repo, 'config/b.json', '{"b": 1}\n');
      commitAll(repo, 'base');
      write(repo, 'config/a.json', '{"a": 2}\n');
      write(repo, 'config/b.json', '{"b": 2}\n');
      git(repo, ['add', '-A']);
      mockedLlm.mockResolvedValue(pass);

      const result = await runGuardReview({ root: repo, maxUnits: 1 });
      expect(mockedLlm).toHaveBeenCalledTimes(1);
      expect(mockedLlm.mock.calls[0][2]).toHaveLength(1);
      expect(result.coverage?.complete).toBe(false);
      expect(result.coverage?.counts.totalUnits).toBe(2);
      expect(result.coverage?.counts.reviewedUnits).toBe(1);
      expect(result.coverage?.counts.incompleteHunks).toBe(1);
      expect(result.coverage?.incomplete[0].reason).toContain('budget');
      expect(result.response.summary).toContain('Review incomplete');
      expect(result.symbolsReviewed).toBe(1);

      const text = formatGuardText(result);
      expect(text).toContain('Coverage:');
      expect(text).toContain('Incomplete:');
      const json = JSON.parse(formatGuardJson(result));
      expect(json.coverage.complete).toBe(false);
      expect(json.coverage.counts.incompleteHunks).toBe(1);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('marks delivered units incomplete when the LLM fails but a blocking scanner finding survives', async () => {
    const repo = initRepo('skannr-cov-fail-');
    try {
      write(repo, 'src/a.ts', 'export function f() {\n  return 1;\n}\n');
      commitAll(repo, 'base');
      write(repo, 'src/a.ts', 'export function f() {\n  return 2;\n}\n');
      git(repo, ['add', '-A']);

      const secret: Violation = {
        rule_id: 'gitleaks:test',
        file: 'src/a.ts',
        symbol: '',
        line_start: 2,
        line_end: 2,
        severity: 'critical',
        confidence: 0.9,
        fixable: false,
        message: 'secret',
        source: 'gitleaks',
      };
      mockedScan.mockReturnValue({ violations: [secret], report: { ran: ['gitleaks'], skipped: [] } });
      mockedLlm.mockRejectedValue(new Error('Provider call failed (ollama): fetch failed'));

      const result = await runGuardReview({ root: repo });
      expect(result.response.status).toBe('fail');
      expect(result.coverage?.complete).toBe(false);
      expect(result.coverage?.counts.incompleteHunks).toBeGreaterThan(0);
      expect(result.coverage?.incomplete.some((i) => i.reason.includes('did not complete'))).toBe(true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('exports a late changed line through split units without silent prompt truncation', async () => {
    const repo = initRepo('skannr-cov-late-');
    try {
      const body = (offset: number) =>
        Array.from({ length: 130 }, (_, i) => `  const v${i} = ${i + offset};`).join('\n');
      write(
        repo,
        'src/late.ts',
        `export function late(): number {\n${body(0)}\n  return 0;\n}\n`,
      );
      commitAll(repo, 'base');
      write(
        repo,
        'src/late.ts',
        `export function late(): number {\n${body(1000)}\n  return 0;\n}\n`,
      );
      git(repo, ['add', '-A']);
      mockedLlm.mockResolvedValue(pass);

      const result = await runGuardReview({ root: repo });
      const sent = mockedLlm.mock.calls.flatMap((call) => call[2]);
      expect(sent.length).toBeGreaterThan(1);
      expect(sent.every((u) => u.symbol === 'late')).toBe(true);
      expect(sent.map((u) => u.diffText).join('\n')).toContain('+  const v129 = 1129;');
      expect(result.coverage?.complete).toBe(true);
      expect(result.coverage?.counts.reviewedHunks).toBe(result.coverage?.counts.totalHunks);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('preserves the legacy no-symbol pass for explicitly excluded docs with coverage reasons', async () => {
    const repo = initRepo('skannr-cov-docs-');
    try {
      write(repo, 'README.md', '# hi\n');
      commitAll(repo, 'base');
      write(repo, 'README.md', '# changed\n');
      git(repo, ['add', '-A']);

      const result = await runGuardReview({ root: repo });
      expect(mockedLlm).not.toHaveBeenCalled();
      expect(result.response.summary).toBe('No staged changes with identifiable symbols to review.');
      expect(result.coverage?.excluded).toEqual([
        { file: 'README.md', reason: 'documentation', hunks: 1 },
      ]);
      expect(result.coverage?.complete).toBe(true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
