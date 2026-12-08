/**
 * PR-mode symbol diffs (buildSymbolDiffsFromDiff): the model must see the
 * changed lines, not just the hunk header, and only symbols the change touches.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';
import { buildSymbolDiffsFromDiff } from '../src/guard/symbol-diff';

function repoWithBranch(base: string, feature: string): { root: string; diff: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-prdiff-'));
  const git = (args: string) => execSync(`git ${args}`, { cwd: root, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
  git('init -b main');
  git('config user.email t@t.local');
  git('config user.name t');
  git('config commit.gpgsign false');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), base);
  git('add -A');
  git('commit -m base');
  git('checkout -b feature');
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), feature);
  git('commit -am feature');
  return { root, diff: git('diff main...feature') };
}

describe('buildSymbolDiffsFromDiff', () => {
  it('puts the added lines in diffText, not only the hunk header', () => {
    const { root, diff } = repoWithBranch(
      'export function keep(): number {\n  return 1;\n}\n',
      'export function keep(): number {\n  return 1;\n}\n\nexport function parse(input: any): any {\n  console.log(input);\n  return input;\n}\n',
    );
    const units = buildSymbolDiffsFromDiff(root, diff);
    const parse = units.find((u) => u.symbol === 'parse');
    expect(parse).toBeDefined();
    expect(parse!.diffText).toContain('@@');
    expect(parse!.diffText).toContain('+export function parse(input: any): any {');
    expect(parse!.diffText).toContain('+  console.log(input);');
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('shows removed lines with a - prefix and context lines with a space', () => {
    const { root, diff } = repoWithBranch(
      'export function first(): number {\n  const a = 1;\n  return a;\n}\n',
      'export function first(): number {\n  const a = 2;\n  return a;\n}\n',
    );
    const [unit] = buildSymbolDiffsFromDiff(root, diff);
    expect(unit.diffText).toContain('-  const a = 1;');
    expect(unit.diffText).toContain('+  const a = 2;');
    expect(unit.diffText).toContain(' export function first(): number {');
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('does not flag an untouched symbol when a deletion above it reuses its line number (#88)', () => {
    const { root, diff } = repoWithBranch(
      'export function first(): number {\n  const a = 1;\n  const b = 2;\n  const c = 3;\n  const d = 4;\n  return a + b + c + d;\n}\n\nexport function second(): number {\n  return 2;\n}\n',
      'export function first(): number {\n  return 1;\n}\n\nexport function second(): number {\n  return 2;\n}\n',
    );
    const symbols = buildSymbolDiffsFromDiff(root, diff).map((u) => u.symbol);
    expect(symbols).toEqual(['first']);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('still flags a symbol whose body only lost lines', () => {
    const { root, diff } = repoWithBranch(
      'export function guarded(x: number): number {\n  if (x < 0) throw new Error("neg");\n  return x;\n}\n\nexport function other(): number {\n  return 2;\n}\n',
      'export function guarded(x: number): number {\n  return x;\n}\n\nexport function other(): number {\n  return 2;\n}\n',
    );
    const symbols = buildSymbolDiffsFromDiff(root, diff).map((u) => u.symbol);
    expect(symbols).toEqual(['guarded']);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('flags neither neighbour when a whole symbol between them is deleted', () => {
    const { root, diff } = repoWithBranch(
      'export function a(): number {\n  return 1;\n}\n\nexport function gone(): number {\n  return 9;\n}\n\nexport function c(): number {\n  return 3;\n}\n',
      'export function a(): number {\n  return 1;\n}\n\nexport function c(): number {\n  return 3;\n}\n',
    );
    expect(buildSymbolDiffsFromDiff(root, diff)).toEqual([]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('flags nothing when the last symbol of a file is deleted', () => {
    const { root, diff } = repoWithBranch(
      'export function a(): number {\n  return 1;\n}\n\nexport function gone(): number {\n  return 9;\n}\n',
      'export function a(): number {\n  return 1;\n}\n',
    );
    expect(buildSymbolDiffsFromDiff(root, diff)).toEqual([]);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
