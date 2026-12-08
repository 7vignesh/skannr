/**
 * Guard prompt scope (#89): each symbol gets the hunks that touch it, and its
 * "callees" are the imports its own text uses, not the whole file's imports.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execSync } from 'child_process';
import { buildSymbolDiffs, buildSymbolDiffsFromDiff } from '../src/guard/symbol-diff';
import { enrichWithCallContext } from '../src/guard/call-context';

function git(root: string, args: string): string {
  return execSync(`git ${args}`, { cwd: root, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function newRepo(base: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-scope-'));
  git(root, 'init -b main');
  git(root, 'config user.email t@t.local');
  git(root, 'config user.name t');
  git(root, 'config commit.gpgsign false');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), base);
  git(root, 'add -A');
  git(root, 'commit -m base');
  return root;
}

/** A function with `pad` filler statements so two functions sit more than a hunk apart. */
function fn(name: string, marker: string, pad = 12): string {
  const body = Array.from({ length: pad }, (_, i) => `  const ${name}${i} = ${i};`).join('\n');
  return `export function ${name}(): string {\n${body}\n  return '${marker}';\n}\n`;
}

const BASE = `${fn('alpha', 'alpha-old')}\n${fn('beta', 'beta-old')}`;
const EDITED = `${fn('alpha', 'alpha-new')}\n${fn('beta', 'beta-new')}`;

describe('per-symbol diff scope', () => {
  it('PR mode: each symbol gets only its own hunk', () => {
    const root = newRepo(BASE);
    git(root, 'checkout -b feature');
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), EDITED);
    git(root, 'commit -am feature');
    const units = buildSymbolDiffsFromDiff(root, git(root, 'diff main...feature'));
    const alpha = units.find((u) => u.symbol === 'alpha')!;
    const beta = units.find((u) => u.symbol === 'beta')!;
    expect(alpha.diffText).toContain("+  return 'alpha-new';");
    expect(alpha.diffText).not.toContain('beta-new');
    expect(beta.diffText).toContain("+  return 'beta-new';");
    expect(beta.diffText).not.toContain('alpha-new');
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('staged mode: each symbol gets only its own hunk, and keeps the file header', () => {
    const root = newRepo(BASE);
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), EDITED);
    git(root, 'add -A');
    const units = buildSymbolDiffs(root);
    const alpha = units.find((u) => u.symbol === 'alpha')!;
    const beta = units.find((u) => u.symbol === 'beta')!;
    expect(alpha.diffText).toContain('diff --git a/src/a.ts b/src/a.ts');
    expect(alpha.diffText).toContain('alpha-new');
    expect(alpha.diffText).not.toContain('beta-new');
    expect(beta.diffText).toContain('beta-new');
    expect(beta.diffText).not.toContain('alpha-new');
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('a newly added file: a symbol does not receive its neighbours\' added lines', () => {
    const root = newRepo('export const x = 1;\n');
    git(root, 'checkout -b feature');
    fs.writeFileSync(
      path.join(root, 'src', 'b.ts'),
      "export const ONE = 'one-line';\n\nexport const TWO = 'two-line';\n\nexport function three(): string {\n  return 'three-line';\n}\n",
    );
    git(root, 'add -A');
    git(root, 'commit -m add');
    const units = buildSymbolDiffsFromDiff(root, git(root, 'diff main...feature'));
    const two = units.find((u) => u.symbol === 'TWO')!;
    expect(two.diffText).toContain("two-line");
    expect(two.diffText).not.toContain('one-line');
    expect(two.diffText).not.toContain('three-line');
    expect(two.diffText).toMatch(/^@@ -0,0 \+3,2 @@/m);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('a symbol whose change is past the first 100 diff lines still shows it', () => {
    const big = fn('huge', 'huge-old', 150);
    const root = newRepo(`${big}\n${fn('tail', 'tail-old')}`);
    git(root, 'checkout -b feature');
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), `${big.replace(/const huge(\d+) = /g, 'let huge$1 = ').replace(/huge-old/g, 'huge-new')}\n${fn('tail', 'tail-new')}`);
    git(root, 'commit -am feature');
    const units = buildSymbolDiffsFromDiff(root, git(root, 'diff main...feature'));
    const tail = units.find((u) => u.symbol === 'tail')!;
    expect(tail.diffText.split('\n').length).toBeLessThan(40);
    expect(tail.diffText).toContain("+  return 'tail-new';");
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('callees', () => {
  const SRC = `import * as fs from 'fs';
import { join as joinPath } from 'path';
import os from 'os';
import type { Thing } from './types';

export function reads(p: string): string {
  return fs.readFileSync(joinPath(p, 'x'), 'utf-8');
}

export function pure(a: number): number {
  return a + 1;
}

export function usesType(t: Thing): string {
  return String(t) + os.EOL;
}
`;

  it('lists only the imports the symbol itself uses, by module', () => {
    const root = newRepo('export const x = 1;\n');
    git(root, 'checkout -b feature');
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), SRC);
    git(root, 'commit -am feature');
    const units = enrichWithCallContext(buildSymbolDiffsFromDiff(root, git(root, 'diff main...feature')), root);
    const by = Object.fromEntries(units.map((u) => [u.symbol, u.callees]));
    expect(by.reads.sort()).toEqual(['fs', 'path']);
    expect(by.pure).toEqual([]);
    expect(by.usesType.sort()).toEqual(['os', 'src/types']);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
