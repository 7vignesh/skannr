/**
 * R2.b (#123): every textual hunk is inventoried and assigned to a symbol or
 * file-level fallback unit; large hunks split with overlapping context;
 * coverage reports reviewed/excluded/incomplete deterministically.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import {
  buildReviewInventory,
  finalizeReviewCoverage,
  parseUnifiedPatch,
} from '../src/guard/review/inventory';
import { buildSymbolDiffsFromSnapshot } from '../src/guard/review/snapshot-diff';
import { captureStagedSnapshot } from '../src/guard/review/snapshot';
import type { ReviewSnapshot } from '../src/guard/review/snapshot';
import { buildUserPrompt } from '../src/guard/provider';
import type { SymbolDiffUnit } from '../src/guard/types';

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

function write(root: string, rel: string, content: string | Buffer): void {
  const full = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function commitAll(root: string, message: string): void {
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', message]);
}

function deliverAll(snapshot: ReturnType<typeof captureStagedSnapshot>) {
  const inventory = buildReviewInventory(snapshot);
  const delivered = new Set(inventory.units.map((u) => u.coverageId!));
  return { inventory, coverage: finalizeReviewCoverage(inventory, { delivered }) };
}

describe('snapshot hunk inventory (#123)', () => {
  it('parses hunks with old/new row mappings and recomputable headers', () => {
    const patch = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,3 +1,3 @@',
      ' export function f() {',
      '-  return 1;',
      '+  return 2;',
      ' }',
    ].join('\n');
    const parsed = parseUnifiedPatch('src/a.ts', patch);
    expect(parsed.headerLines[0]).toContain('diff --git');
    expect(parsed.hunks).toHaveLength(1);
    const [hunk] = parsed.hunks;
    expect(hunk.id).toBe('src/a.ts#hunk-1');
    expect(hunk.rows.map((r) => r.kind)).toEqual(['context', 'del', 'add', 'context']);
    expect(hunk.rows[1].oldLine).toBe(2);
    expect(hunk.rows[2].newLine).toBe(2);
  });

  it('maps zero-count hunk headers without off-by-one line drift', () => {
    const patch = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -2,0 +3,2 @@ line2',
      '+ins1',
      '+ins2',
      '@@ -4 +5,0 @@ line3',
      '-line4',
    ].join('\n');
    const parsed = parseUnifiedPatch('src/a.ts', patch);
    const [insert, remove] = parsed.hunks;
    expect(insert.rows.map((r) => [r.kind, r.oldBefore, r.newBefore, r.newLine])).toEqual([
      ['add', 3, 3, 3],
      ['add', 3, 4, 4],
    ]);
    expect(remove.rows.map((r) => [r.kind, r.oldBefore, r.oldLine, r.newBefore])).toEqual([
      ['del', 4, 4, 6],
    ]);

    const snapshot = {
      root: '/tmp/skannr-zero-count',
      files: [{
        path: 'src/a.ts',
        status: 'modified',
        rawStatus: 'M',
        old: { exists: true, binary: false, text: 'line1\nline2\nline3\nline4\n' },
        new: { exists: true, binary: false, text: 'line1\nline2\nins1\nins2\nline3\n' },
        patch,
        binary: false,
      }],
      readFile: () => null,
    } as unknown as ReviewSnapshot;
    const inventory = buildReviewInventory(snapshot);
    const unit = inventory.units.find((u) => u.file === 'src/a.ts')!;
    expect(unit.diffText).toContain('@@ -2,0 +3,2 @@');
    expect(unit.diffText).toContain('@@ -4,1 +5,0 @@');
  });

  it('assigns config, migration and top-level changes to file-level fallback units', () => {
    const repo = initRepo('skannr-inv-config-');
    try {
      write(repo, 'config/app.json', '{\n  "port": 3000\n}\n');
      write(repo, 'src/top.ts', 'export function f() {\n  return 1;\n}\n');
      commitAll(repo, 'base');

      write(repo, 'config/app.json', '{\n  "port": 4000\n}\n');
      write(repo, 'migrations/001_users.sql', 'CREATE TABLE users (id INT);\n');
      write(repo, 'src/top.ts', "// top level change\nexport function f() {\n  return 1;\n}\n");
      git(repo, ['add', '-A']);

      const snapshot = captureStagedSnapshot(repo);
      const { inventory, coverage } = deliverAll(snapshot);

      const config = inventory.units.find((u) => u.file === 'config/app.json')!;
      expect(config).toMatchObject({ symbol: '<file>', unitKind: 'file', changeType: 'modified' });
      expect(config.diffText).toContain('+  "port": 4000');

      const migration = inventory.units.find((u) => u.file === 'migrations/001_users.sql')!;
      expect(migration).toMatchObject({ symbol: '<file>', unitKind: 'file', changeType: 'added' });
      expect(migration.diffText).toContain('CREATE TABLE users');

      const top = inventory.units.find((u) => u.file === 'src/top.ts')!;
      expect(top).toMatchObject({ symbol: '<file>', unitKind: 'file', changeType: 'modified' });
      expect(top.diffText).toContain('+// top level change');

      expect(coverage.complete).toBe(true);
      expect(coverage.counts.totalHunks).toBeGreaterThanOrEqual(3);
      expect(coverage.counts.reviewedHunks).toBe(coverage.counts.totalHunks);
      expect(coverage.counts.incompleteHunks).toBe(0);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('does not mark coverage complete when units have not been delivered', () => {
    const repo = initRepo('skannr-inv-pending-');
    try {
      write(repo, 'config/app.json', '{"a": 1}\n');
      commitAll(repo, 'base');
      write(repo, 'config/app.json', '{"a": 2}\n');
      git(repo, ['add', '-A']);

      const inventory = buildReviewInventory(captureStagedSnapshot(repo));
      expect(inventory.units.length).toBeGreaterThan(0);
      const pending = finalizeReviewCoverage(inventory, { delivered: new Set() });
      expect(pending.complete).toBe(false);
      expect(pending.counts.incompleteHunks).toBe(pending.counts.totalHunks);
      expect(pending.incomplete.length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('reviews an important late change in a long symbol beyond the legacy +50 line window', () => {
    const repo = initRepo('skannr-inv-late-');
    try {
      const body = Array.from({ length: 120 }, (_, i) => `  const v${i} = ${i};`);
      const base = `export function huge(): number {\n${body.join('\n')}\n  return 1;\n}\n`;
      write(repo, 'src/a.ts', base);
      commitAll(repo, 'base');

      const changedBody = [...body];
      changedBody[100] = '  const v100 = 999;';
      write(
        repo,
        'src/a.ts',
        `export function huge(): number {\n${changedBody.join('\n')}\n  return 1;\n}\n`,
      );
      git(repo, ['add', '-A']);

      const units = buildSymbolDiffsFromSnapshot(captureStagedSnapshot(repo));
      const huge = units.find((u) => u.symbol === 'huge')!;
      expect(huge).toBeDefined();
      expect(huge.newLineRange).toEqual([1, 123]);
      expect(huge.diffText).toContain('+  const v100 = 999;');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('keeps deleted symbol units with old-side mapping and old-side lines', () => {
    const repo = initRepo('skannr-inv-del-');
    try {
      write(
        repo,
        'src/a.ts',
        'export function keep(): number {\n  return 1;\n}\n\nexport function gone(): number {\n  return 9;\n}\n',
      );
      commitAll(repo, 'base');
      write(repo, 'src/a.ts', 'export function keep(): number {\n  return 1;\n}\n');
      git(repo, ['add', '-A']);

      const snapshot = captureStagedSnapshot(repo);
      const { inventory, coverage } = deliverAll(snapshot);
      const gone = inventory.units.find((u) => u.symbol === 'gone')!;
      expect(gone).toMatchObject({
        file: 'src/a.ts',
        changeType: 'deleted',
        oldPath: 'src/a.ts',
      });
      expect(gone.newPath).toBeUndefined();
      expect(gone.oldLineRange).toEqual([5, 7]);
      expect(gone.diffText).toContain('-export function gone(): number {');
      expect(gone.diffText).toContain('-  return 9;');
      expect(coverage.complete).toBe(true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('keeps old/new path mapping for renames with spaces and Unicode', () => {
    const repo = initRepo('skannr-inv-rename-');
    try {
      write(repo, 'src/old name.ts', 'export function f() {\n  return 1;\n}\n');
      commitAll(repo, 'base');
      git(repo, ['mv', 'src/old name.ts', 'src/新 name.ts']);
      write(repo, 'src/新 name.ts', 'export function f() {\n  return 2;\n}\n');
      git(repo, ['add', '-A']);

      const snapshot = captureStagedSnapshot(repo);
      const entry = snapshot.files[0];
      expect(entry.oldPath).toBe('src/old name.ts');
      expect(entry.path).toBe('src/新 name.ts');
      const { inventory, coverage } = deliverAll(snapshot);
      const unit = inventory.units.find((u) => u.symbol === 'f')!;
      expect(unit.file).toBe('src/新 name.ts');
      expect(unit.oldPath).toBe('src/old name.ts');
      expect(unit.newPath).toBe('src/新 name.ts');
      expect(unit.diffText).toContain('+  return 2;');
      expect(coverage.complete).toBe(true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('handles CRLF changes without dropping the changed line', () => {
    const repo = initRepo('skannr-inv-crlf-');
    try {
      write(repo, 'src/a.ts', 'export function f() {\r\n  return 1;\r\n}\r\n');
      commitAll(repo, 'base');
      write(repo, 'src/a.ts', 'export function f() {\r\n  return 2;\r\n}\r\n');
      git(repo, ['add', '-A']);

      const { inventory, coverage } = deliverAll(captureStagedSnapshot(repo));
      const f = inventory.units.find((u) => u.symbol === 'f')!;
      expect(f.diffText).toContain('+  return 2;');
      expect(coverage.complete).toBe(true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('splits oversized hunks into overlapping parts and covers every changed line', () => {
    const repo = initRepo('skannr-inv-big-');
    try {
      const baseBody = Array.from({ length: 140 }, (_, i) => `  const x${i} = ${i};`);
      write(repo, 'src/big.ts', `export function big(): number {\n${baseBody.join('\n')}\n  return 0;\n}\n`);
      commitAll(repo, 'base');
      const newBody = Array.from({ length: 140 }, (_, i) => `  const x${i} = ${i + 1000};`);
      write(repo, 'src/big.ts', `export function big(): number {\n${newBody.join('\n')}\n  return 0;\n}\n`);
      git(repo, ['add', '-A']);

      const snapshot = captureStagedSnapshot(repo);
      const { inventory, coverage } = deliverAll(snapshot);
      const parts = inventory.units.filter((u) => u.symbol === 'big');
      expect(parts.length).toBeGreaterThan(1);
      expect(parts.map((p) => p.part)).toEqual(parts.map((_, i) => i + 1));
      expect(parts.every((p) => p.parts === parts.length)).toBe(true);
      expect(parts.every((p) => p.diffText.split('\n').length <= 90)).toBe(true);

      const lineSets = parts.map((p) => new Set(p.diffText.split('\n')));
      for (let i = 1; i < lineSets.length; i++) {
        const overlap = [...lineSets[i]].filter((line) => lineSets[i - 1].has(line) && /^[ +-]/.test(line) && !line.startsWith('+++') && !line.startsWith('---'));
        expect(overlap.length).toBeGreaterThan(0);
      }
      const combined = parts.map((p) => p.diffText).join('\n');
      expect(combined).toContain('+  const x0 = 1000;');
      expect(combined).toContain('+  const x139 = 1139;');
      expect(coverage.complete).toBe(true);
      expect(coverage.counts.reviewedHunks).toBe(coverage.counts.totalHunks);

      // Delivering only one part leaves the shared hunk incomplete.
      const firstOnly = finalizeReviewCoverage(inventory, {
        delivered: new Set([parts[0].coverageId!]),
      });
      expect(firstOnly.complete).toBe(false);
      expect(firstOnly.counts.incompleteHunks).toBe(firstOnly.counts.totalHunks);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('never truncates fullDiff prompts; legacy prompts retain the first 100 lines', () => {
    const lines = ['--- a.ts', '@@ -1,150 +1,150 @@'];
    for (let i = 1; i <= 150; i++) lines.push(`+line ${i}`);
    const unit: SymbolDiffUnit = {
      file: 'a.ts',
      symbol: 's',
      changeType: 'modified',
      callers: [],
      callees: [],
      diffText: lines.join('\n'),
    };
    expect(buildUserPrompt([unit], { fullDiff: true })).toContain('+line 150');
    expect(buildUserPrompt([unit])).not.toContain('+line 150');
  });

  it('records explicit exclusion reasons for binary, docs, env, gitignore and config excludes', () => {
    const repo = initRepo('skannr-inv-excl-');
    try {
      write(repo, '.gitignore', 'ignored/**\n');
      write(repo, 'code-analyzer.config.json', JSON.stringify({ exclude: ['custom/**'] }));
      write(repo, 'README.md', '# hi\n');
      write(repo, 'src/a.ts', 'export function f() {\n  return 1;\n}\n');
      commitAll(repo, 'base');

      write(repo, 'README.md', '# changed\n');
      write(repo, '.env', 'SECRET=abc\n');
      write(repo, 'assets/blob.bin', Buffer.from([0, 1, 2, 3, 0, 4]));
      write(repo, 'ignored/x.ts', 'export function ignored() {\n  return 2;\n}\n');
      write(repo, 'custom/y.ts', 'export function custom() {\n  return 3;\n}\n');
      // Custom config.exclude replaces default excludes, matching scanner #40/#45 scope.
      write(repo, 'dist/out.ts', 'export function built() {\n  return 5;\n}\n');
      write(repo, 'src/a.ts', 'export function f() {\n  return 4;\n}\n');
      git(repo, ['add', '-A', '-f']);

      const snapshot = captureStagedSnapshot(repo);
      const inventory = buildReviewInventory(snapshot);
      const reasons = Object.fromEntries(inventory.excluded.map((e) => [e.file, e.reason]));
      expect(reasons['README.md']).toBe('documentation');
      expect(reasons['.env']).toBe('environment-file');
      expect(reasons['assets/blob.bin']).toBe('binary');
      expect(reasons['ignored/x.ts']).toBe('excluded-by-gitignore');
      expect(reasons['custom/y.ts']).toBe('excluded-by-config-exclude');

      // Only the real source change produces a review unit.
      expect(inventory.units.some((u) => u.file === 'src/a.ts' && u.symbol === 'f')).toBe(true);
      expect(inventory.units.some((u) => u.file === 'dist/out.ts')).toBe(true);
      expect(reasons['dist/out.ts']).toBeUndefined();
      expect(inventory.units.some((u) => u.file === 'README.md')).toBe(false);
      expect(inventory.units.some((u) => u.file === '.env')).toBe(false);

      const coverage = finalizeReviewCoverage(inventory, {
        delivered: new Set(inventory.units.map((u) => u.coverageId!)),
      });
      expect(coverage.complete).toBe(true);
      expect(coverage.counts.excludedFiles).toBe(5);
      expect(coverage.counts.excludedHunks).toBe(4);
      expect(coverage.hunks.find((h) => h.file === 'README.md')?.status).toBe('excluded');
      expect(coverage.hunks.find((h) => h.file === 'README.md')?.reason).toBe('documentation');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
