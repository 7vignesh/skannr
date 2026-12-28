/**
 * R2.a (#117): the review runner builds units, call context, scanner inputs and
 * evidence checks from the captured snapshot; dirty worktree changes never leak
 * into a staged or committed review.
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

function finding(rule: string, evidence: string): Violation {
  return {
    rule_id: rule,
    file: 'src/a.ts',
    symbol: 'f',
    line_start: 2,
    line_end: 2,
    severity: 'high',
    confidence: 0.9,
    fixable: false,
    message: 'msg',
    evidence,
  };
}

describe('snapshot-backed review runner (#117)', () => {
  beforeEach(() => {
    mockedLlm.mockReset();
    mockedScan.mockReset();
    mockedScan.mockReturnValue({ violations: [], report: { ran: [], skipped: [] } });
  });

  it('staged review uses the index snapshot for units, context, scanners and evidence', async () => {
    const repo = initRepo('skannr-runsnap-staged-');
    try {
      write(repo, 'src/a.ts', "export function f() {\n  return 'base';\n}\n");
      write(repo, 'src/caller.ts', "import { f } from './a';\nexport function useF() {\n  return f();\n}\n");
      commitAll(repo, 'base');

      write(repo, 'src/a.ts', "export function f() {\n  return 'staged';\n}\n");
      git(repo, ['add', 'src/a.ts']);
      // Dirty working tree after staging must not be reviewed.
      write(repo, 'src/a.ts', "export function f() {\n  return 'worktree';\n}\n");
      write(repo, 'src/caller.ts', 'export function useF() {\n  return 1;\n}\n');
      write(repo, 'src/untracked.ts', 'export function extra() {\n  return 2;\n}\n');

      mockedLlm.mockResolvedValue({
        violations: [
          finding('staged-evidence', "return 'staged';"),
          finding('worktree-evidence', "return 'worktree';"),
        ],
        status: 'pass',
        summary: 's',
      });

      const result = await runGuardReview({ root: repo });

      expect(result.response.violations.map((v) => v.rule_id)).toEqual(['staged-evidence']);
      expect(result.response.violations[0].evidence_verified).toBe(true);

      const units = mockedLlm.mock.calls[0][2];
      const unit = units.find((u) => u.symbol === 'f')!;
      expect(unit).toBeDefined();
      expect(unit.diffText).toContain("return 'staged';");
      expect(unit.diffText).not.toContain('worktree');
      expect(unit.callers.some((c) => c.startsWith('src/caller.ts'))).toBe(true);
      expect(units.some((u) => u.file === 'src/untracked.ts' || u.file === 'src/caller.ts')).toBe(false);

      const scanOptions = mockedScan.mock.calls[0][0];
      expect(scanOptions.mode).toBe('staged');
      expect(scanOptions.snapshot?.diffText).toContain("return 'staged';");
      expect(scanOptions.snapshot?.diffText).not.toContain('worktree');
      expect(scanOptions.snapshot?.readChanged('src/a.ts')).toContain("return 'staged';");
      expect(scanOptions.snapshot?.readChanged('src/a.ts')).not.toContain('worktree');
      expect(scanOptions.snapshot?.readBase?.('src/a.ts')).toContain("return 'base';");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('range review pins committed HEAD/merge-base and ignores a dirty checkout', async () => {
    const repo = initRepo('skannr-runsnap-range-');
    try {
      write(repo, 'src/a.ts', "export function f() {\n  return 'base';\n}\n");
      write(repo, 'src/caller.ts', "import { f } from './a';\nexport function useF() {\n  return f();\n}\n");
      commitAll(repo, 'base');
      git(repo, ['checkout', '-b', 'feature']);
      write(repo, 'src/a.ts', "export function f() {\n  return 'commit';\n}\n");
      commitAll(repo, 'feature');

      // Dirty checkout after commit: must be ignored by a committed review.
      write(repo, 'src/a.ts', "export function f() {\n  return 'dirty';\n}\n");
      write(repo, 'src/caller.ts', 'export function useF() {\n  return 1;\n}\n');
      write(repo, 'src/untracked.ts', 'export const untracked = true;\n');

      mockedLlm.mockResolvedValue({
        violations: [
          finding('commit-evidence', "return 'commit';"),
          finding('dirty-evidence', "return 'dirty';"),
        ],
        status: 'pass',
        summary: 's',
      });

      const result = await runGuardReview({ root: repo, baseRef: 'main' });

      expect(result.response.violations.map((v) => v.rule_id)).toEqual(['commit-evidence']);

      const units = mockedLlm.mock.calls[0][2];
      const unit = units.find((u) => u.symbol === 'f')!;
      expect(unit.diffText).toContain("return 'commit';");
      expect(unit.diffText).not.toContain('dirty');
      expect(unit.callers.some((c) => c.startsWith('src/caller.ts'))).toBe(true);
      expect(JSON.stringify(units)).not.toContain('untracked');

      const scanOptions = mockedScan.mock.calls[0][0];
      expect(scanOptions.mode).toBe('range');
      expect(scanOptions.snapshot?.diffText).toContain("return 'commit';");
      expect(scanOptions.snapshot?.diffText).not.toContain('dirty');
      expect(scanOptions.snapshot?.readChanged('src/a.ts')).toContain("return 'commit';");
      expect(scanOptions.snapshot?.readChanged('src/a.ts')).not.toContain('dirty');
      expect(scanOptions.snapshot?.readBase?.('src/a.ts')).toContain("return 'base';");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('verifies evidence for a deleted symbol against the old snapshot side', async () => {
    const repo = initRepo('skannr-runsnap-delete-');
    try {
      write(repo, 'src/old.ts', "export function gone() {\n  return 'gone';\n}\n");
      commitAll(repo, 'base');
      fs.rmSync(path.join(repo, 'src', 'old.ts'));
      git(repo, ['add', '-A']);

      mockedLlm.mockResolvedValue({
        violations: [{
          ...finding('deleted-evidence', "return 'gone';"),
          file: 'src/old.ts',
          symbol: 'gone',
        }],
        status: 'pass',
        summary: 's',
      });

      const result = await runGuardReview({ root: repo, noScanners: true });
      expect(result.response.violations.map((v) => v.rule_id)).toEqual(['deleted-evidence']);
      const units = mockedLlm.mock.calls[0][2];
      expect(units.some((u) => u.file === 'src/old.ts' && u.symbol === 'gone' && u.changeType === 'deleted')).toBe(true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
