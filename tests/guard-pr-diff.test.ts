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
});
