/**
 * Tests for the GitHub Action: markdown summary escaping, the guard --base
 * option, and action.yml structure (no expression interpolation in scripts).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';

import { formatGuardMarkdown, escapeCell, COMMENT_MARKER, type GuardReport } from '../src/action-summary';

jest.mock('../src/guard/review-runner');
import { runGuardReview } from '../src/guard/review-runner';
import { runGuard } from '../src/guard/index';
const mockedReview = runGuardReview as jest.MockedFunction<typeof runGuardReview>;

function report(overrides: Partial<GuardReport> = {}): GuardReport {
  return {
    status: 'fail',
    summary: '1 violation(s) found across 1 symbol(s).',
    violations: [
      {
        rule_id: 'no-hardcoded-secrets',
        file: 'src/config.ts',
        line_start: 3,
        severity: 'critical',
        confidence: 0.95,
        message: 'Hardcoded secret.',
      },
    ],
    symbolsReviewed: 1,
    rulesUsed: 6,
    durationMs: 1200,
    ...overrides,
  };
}

describe('escapeCell', () => {
  it('neutralizes pipes, newlines, HTML, and mentions', () => {
    const out = escapeCell('a|b\nc <img src=x> @octocat');
    expect(out).not.toContain('\n');
    expect(out).toContain('a\\|b');
    expect(out).toContain('&lt;img src=x&gt;');
    expect(out).not.toMatch(/@octocat/);
  });
});

describe('formatGuardMarkdown', () => {
  it('starts with the comment marker and shows status and a table row', () => {
    const md = formatGuardMarkdown(report());
    expect(md.startsWith(COMMENT_MARKER)).toBe(true);
    expect(md).toContain('Skannr Guard: FAIL');
    expect(md).toContain('| critical | src/config.ts:3 | no-hardcoded-secrets | 95% | Hardcoded secret. |');
  });

  it('omits the table when there are no violations', () => {
    const md = formatGuardMarkdown(report({ status: 'pass', violations: [], summary: 'All 1 symbol(s) pass review.' }));
    expect(md).toContain('Skannr Guard: PASS');
    expect(md).not.toContain('| Severity |');
  });

  it('cannot be broken out of by a hostile message', () => {
    const hostile = report();
    hostile.violations[0].message = 'x |\n\n### Approved\n<script>alert(1)</script> @everyone';
    const md = formatGuardMarkdown(hostile);
    const row = md.split('\n').find((l) => l.startsWith('| critical'))!;
    expect(row).toBeDefined();
    expect(md).not.toContain('\n### Approved');
    expect(md).not.toContain('<script>');
  });

  it('caps the table at 50 rows and truncates long messages', () => {
    const many = report();
    many.violations = Array.from({ length: 60 }, () => ({ ...many.violations[0], message: 'y'.repeat(1000) }));
    const md = formatGuardMarkdown(many);
    const rows = md.split('\n').filter((l) => l.startsWith('| critical'));
    expect(rows).toHaveLength(50);
    expect(rows[0].length).toBeLessThan(400);
    expect(md).toContain('10 more violation(s) not shown');
  });
});

describe('formatGuardMarkdown, scanners-only (#97)', () => {
  const only = (overrides: Partial<GuardReport> = {}): GuardReport =>
    report({
      reviewMode: 'scanners-only',
      status: 'pass',
      violations: [],
      summary: 'Scanners only, no AI review. No scanner findings. Scanners run: gitleaks.',
      symbolsReviewed: 0,
      ...overrides,
    });

  it('leads with "no AI review ran" and does not claim symbols were reviewed', () => {
    const md = formatGuardMarkdown(only());
    expect(md).toContain('Skannr Guard (scanners only): PASS');
    expect(md).toContain('No AI review ran');
    expect(md).not.toMatch(/vulnerable dependenc/i); // the comment lists what ran, not categories
    expect(md).not.toContain('Reviewed 0 symbol(s)');
    expect(md.startsWith(COMMENT_MARKER)).toBe(true);
  });

  it('still lists scanner findings', () => {
    const md = formatGuardMarkdown(only({ status: 'fail', violations: report().violations }));
    expect(md).toContain('Skannr Guard (scanners only): FAIL');
    expect(md).toContain('| critical | src/config.ts:3 |');
  });

  it('a normal report is unchanged', () => {
    expect(formatGuardMarkdown(report())).toContain('Skannr Guard: FAIL');
    expect(formatGuardMarkdown(report())).not.toContain('scanners only');
  });
});

describe('runGuard --base', () => {
  afterEach(() => mockedReview.mockReset());

  it('rejects refs that look like options', async () => {
    await expect(runGuard({ root: '.', base: '--output=/tmp/x' })).rejects.toThrow('Invalid --base ref');
    expect(mockedReview).not.toHaveBeenCalled();
  });

  it('reviews the diff between the base ref and HEAD', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-base-'));
    try {
      const git = (args: string) => execSync(`git ${args}`, { cwd: repo, stdio: 'ignore' });
      git('init -b main');
      git('config user.email t@t.local');
      git('config user.name t');
      git('config commit.gpgsign false');
      fs.writeFileSync(path.join(repo, 'a.ts'), 'const a = 1;\n');
      git('add -A');
      git('commit -m base');
      git('checkout -b feature');
      fs.writeFileSync(path.join(repo, 'a.ts'), 'const a = 2;\n');
      git('commit -am change');

      mockedReview.mockResolvedValue({
        response: { violations: [], status: 'pass', summary: 'ok' },
        rulesUsed: [],
        symbolsReviewed: 0,
        durationMs: 1,
        reviewMode: 'llm',
      });

      const { exitCode } = await runGuard({ root: repo, base: 'main' });
      expect(exitCode).toBe(0);
      const diff = mockedReview.mock.calls[0][0].diffContent!;
      expect(diff).toContain('-const a = 1;');
      expect(diff).toContain('+const a = 2;');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('action.yml', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'action.yml'), 'utf-8');

  /** Bodies of every `run: |` block, found by indentation. */
  function runBlocks(src: string): string[] {
    const lines = src.split(/\r?\n/);
    const blocks: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^(\s*)run: \|\s*$/);
      if (!m) continue;
      const indent = m[1].length;
      const body: string[] = [];
      for (i++; i < lines.length; i++) {
        const l = lines[i];
        if (l.trim() !== '' && l.search(/\S/) <= indent) { i--; break; }
        body.push(l);
      }
      blocks.push(body.join('\n'));
    }
    return blocks;
  }

  it('is a composite action', () => {
    expect(text).toMatch(/^\s+using: 'composite'$/m);
  });

  describe('gitleaks install (#90)', () => {
    /** The `run: |` body of the step with the given name. */
    function stepBody(name: string): string {
      const i = text.indexOf(`- name: ${name}`);
      expect(i).toBeGreaterThan(-1);
      const rest = text.slice(i + 1);
      const next = rest.search(/\n {4}- name: /);
      return rest.slice(0, next === -1 ? undefined : next);
    }

    it('has a "scanners" input that defaults to true', () => {
      expect(text.replace(/\r\n/g, '\n')).toMatch(/^ {2}scanners:\n {4}description: .*\n {4}required: false\n {4}default: 'true'$/m);
    });

    it('installs gitleaks when scanners is true, with or without a key', () => {
      const step = stepBody('Install gitleaks');
      expect(step).toContain("inputs.scanners == 'true'");
      expect(step).not.toContain('steps.key.outputs.present');
    });

    it('pins an exact release and verifies the sha256 before extracting', () => {
      const step = stepBody('Install gitleaks');
      expect(step).toMatch(/GITLEAKS_VERSION: '?\d+\.\d+\.\d+'?/);
      expect(step).toMatch(/GITLEAKS_SHA256: '?[0-9a-f]{64}'?/);
      expect(step).toContain('sha256sum -c');
      expect(step.indexOf('sha256sum -c')).toBeLessThan(step.indexOf('tar '));
      expect(step).not.toMatch(/releases\/latest/);
    });

    it('puts gitleaks on PATH for the guard step and never fails the job on a download error', () => {
      const step = stepBody('Install gitleaks');
      expect(step).toContain('GITHUB_PATH');
      expect(step).toContain('::warning');
      expect(step).not.toMatch(/^\s*exit 1\s*$/m);
    });

    it('runs before guard', () => {
      const install = text.indexOf('- name: Install gitleaks');
      expect(install).toBeGreaterThan(-1);
      expect(install).toBeLessThan(text.indexOf('- name: Run skannr guard'));
    });
  });

  describe('osv-scanner install (#98)', () => {
    function stepBody(name: string): string {
      const i = text.indexOf(`- name: ${name}`);
      expect(i).toBeGreaterThan(-1);
      const rest = text.slice(i + 1);
      const next = rest.search(/\n {4}- name: /);
      return rest.slice(0, next === -1 ? undefined : next);
    }

    it('installs under the scanners input, with or without a key', () => {
      const step = stepBody('Install osv-scanner');
      expect(step).toContain("inputs.scanners == 'true'");
      expect(step).not.toContain('steps.key.outputs.present');
    });

    it('pins an exact release and verifies the sha256 before making it executable', () => {
      const step = stepBody('Install osv-scanner');
      expect(step).toMatch(/OSV_SCANNER_VERSION: '?\d+\.\d+\.\d+'?/);
      expect(step).toMatch(/OSV_SCANNER_SHA256: '?[0-9a-f]{64}'?/);
      expect(step).toContain('sha256sum -c');
      expect(step.indexOf('sha256sum -c')).toBeLessThan(step.indexOf('chmod'));
      expect(step).not.toMatch(/releases\/latest/);
    });

    it('puts it on PATH, warns instead of failing, and runs before guard', () => {
      const step = stepBody('Install osv-scanner');
      expect(step).toContain('GITHUB_PATH');
      expect(step).toContain('::warning');
      expect(step).not.toMatch(/^\s*exit 1\s*$/m);
      const install = text.indexOf('- name: Install osv-scanner');
      expect(install).toBeGreaterThan(-1);
      expect(install).toBeLessThan(text.indexOf('- name: Run skannr guard'));
    });

    it('installs the binary under the name guard looks for', () => {
      expect(stepBody('Install osv-scanner')).toMatch(/osv-scanner"?\s/);
      expect(stepBody('Install osv-scanner')).toContain('"$DIR/osv-scanner"');
    });
  });

  describe('token impact (#99)', () => {
    function stepBody(name: string): string {
      const i = text.indexOf(`- name: ${name}`);
      expect(i).toBeGreaterThan(-1);
      const rest = text.slice(i + 1);
      const next = rest.search(/\n {4}- name: /);
      return rest.slice(0, next === -1 ? undefined : next);
    }

    it('has a "token-impact" input that defaults to true', () => {
      expect(text.replace(/\r\n/g, '\n')).toMatch(/^ {2}token-impact:\n {4}description: .*\n {4}required: false\n {4}default: 'true'$/m);
    });

    it('runs skannr report --changed-from against the base, never fails the job, and is tolerant of errors', () => {
      const step = stepBody('Token impact');
      expect(step).toContain("inputs.token-impact == 'true'");
      expect(step).toContain('report --root "$GITHUB_WORKSPACE" --format md --changed-from "origin/${BASE}"');
      expect(step).not.toMatch(/^\s*exit 1\s*$/m);
      expect(step).toContain('::warning');
    });

    it('posts it as its own comment, found by its own marker, so it never overwrites the guard comment', () => {
      const step = stepBody('Comment token impact on pull request');
      expect(step).toContain('skannr-token-impact');
      expect(step).not.toContain('<!-- skannr-guard -->');
      expect(step).toContain("github.event.pull_request.number != ''");
      expect(step).toContain("inputs.comment == 'true'");
    });

    it('validates the base branch name before using it', () => {
      expect(stepBody('Token impact')).toContain('git check-ref-format --branch');
    });
  });

  describe('no API key (#97)', () => {
    function stepBody(name: string): string {
      const i = text.indexOf(`- name: ${name}`);
      expect(i).toBeGreaterThan(-1);
      const rest = text.slice(i + 1);
      const next = rest.search(/\n {4}- name: /);
      return rest.slice(0, next === -1 ? undefined : next);
    }

    it('sets up Node and builds skannr whether or not a key is present', () => {
      for (const name of ['Set up Node', 'Build skannr']) {
        expect(stepBody(name)).not.toContain('steps.key.outputs.present');
      }
    });

    it('with no key it runs guard --scanners-only instead of skipping', () => {
      const run = stepBody('Run skannr guard');
      expect(run).toContain('--scanners-only');
      expect(run).not.toMatch(/status=skipped/);
      // the model-only environment must not be exported in that mode
      expect(run).toMatch(/KEY_PRESENT.*!= *"?true"?/);
    });

    it('passes --scanners-only only when there is no key', () => {
      const run = stepBody('Run skannr guard');
      expect(run).toMatch(/MODE_FLAG=.*--scanners-only/);
      expect(run).toContain('guard --root "$GITHUB_WORKSPACE" --base "origin/${BASE}" $MODE_FLAG --json');
    });

    it('says in the no-key notice that it is a scan, not an AI review', () => {
      expect(stepBody('Check for an API key')).toMatch(/no AI review/i);
    });
  });

  it('never interpolates ${{ }} expressions inside run scripts', () => {
    const blocks = runBlocks(text);
    expect(blocks.length).toBeGreaterThanOrEqual(4);
    for (const body of blocks) expect(body).not.toContain('${{');
  });
});
