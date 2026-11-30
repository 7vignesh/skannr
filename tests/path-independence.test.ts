/**
 * #28: skeletons must not embed the checkout's absolute path, and their size must
 * not depend on where the project is checked out.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { buildSkeletonForFile } from '../src/skeletonizer';
import { buildSkeletonWithMapping } from '../src/mapper';
import { countTokens } from '../src/tokenizer';

/**
 * Types used across params, returns, properties, constructor params and variables.
 * ts-morph prints a type declared in the same file as import("<absolute path>/file").Name
 * when it is not given the enclosing node, which is what #28 is about.
 */
const FILES: Record<string, string> = {
  'src/report.ts': [
    'export interface Report { title: string }',
    'export type Level = "low" | "high";',
    '',
    'export function render(report: Report, level?: Level): Report {',
    '  return report;',
    '}',
    '',
    'export class Renderer {',
    '  last: Report = { title: "" };',
    '  constructor(private readonly initial: Report) {}',
    '  draw(report: Report): Report[] {',
    '    return [report, this.initial];',
    '  }',
    '}',
    '',
    'export const empty: Report = { title: "" };',
    'export const pick = (r: Report): Level => "low";',
  ].join('\n'),
};

function checkout(parent: string): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'skannr-checkout-')));
  for (const [rel, body] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  return root;
}

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

function pathForms(root: string): string[] {
  return [root, root.split(path.sep).join('/'), root.split('\\').join('/').toLowerCase()];
}

describe('skeletons are independent of the checkout location (#28)', () => {
  const short = checkout(os.tmpdir());
  // A much longer parent path, as in the issue (57 vs 125 characters).
  const deepParent = path.join(os.tmpdir(), 'a-much-longer-parent-directory-name', 'nested', 'deeper', 'still-deeper');
  fs.mkdirSync(deepParent, { recursive: true });
  const long = checkout(deepParent);
  roots.push(short, long, path.join(os.tmpdir(), 'a-much-longer-parent-directory-name'));

  const build = (root: string): string => buildSkeletonForFile(path.join(root, 'src', 'report.ts'), root).skeleton;

  it('a skeleton built from an absolute path contains no absolute path and no import("...") type', () => {
    for (const root of [short, long]) {
      const sk = build(root);
      expect(sk).not.toContain('import("');
      for (const form of pathForms(root)) expect(sk.toLowerCase()).not.toContain(form.toLowerCase());
      expect(sk).toContain('function render(report: Report, level?: Level): Report');
      expect(sk).toContain('draw(report: Report): Report[]');
      expect(sk).toContain('constructor(private readonly initial: Report)');
      expect(sk).toContain('last: Report;');
      expect(sk).toContain('const empty: Report');
    }
  });

  it('the same files give identical skeleton text and token counts from two locations', () => {
    expect(build(long)).toBe(build(short));
    expect(countTokens(build(long))).toBe(countTokens(build(short)));
  });

  it('the --with-mapping skeleton is path-independent too', () => {
    const a = buildSkeletonWithMapping(path.join(short, 'src', 'report.ts'), short).skeleton;
    const b = buildSkeletonWithMapping(path.join(long, 'src', 'report.ts'), long).skeleton;
    for (const [sk, root] of [[a, short], [b, long]] as const) {
      expect(sk).not.toContain('import("');
      for (const form of pathForms(root)) expect(sk.toLowerCase()).not.toContain(form.toLowerCase());
    }
    expect(b).toBe(a);
  });
});

describe('this repository (#28 regression over real source)', () => {
  it('no skeleton of src/ contains the checkout path or an import("...") type', () => {
    const repo = path.resolve(__dirname, '..');
    const files = (fs.readdirSync(path.join(repo, 'src'), { recursive: true }) as string[])
      .map(String)
      .filter((f) => f.endsWith('.ts'))
      .map((f) => path.join(repo, 'src', f));
    expect(files.length).toBeGreaterThan(40);
    const offenders: string[] = [];
    for (const f of files) {
      const sk = buildSkeletonForFile(f, repo).skeleton;
      if (sk.includes('import("') || pathForms(repo).some((p) => sk.toLowerCase().includes(p.toLowerCase()))) {
        offenders.push(path.relative(repo, f));
      }
    }
    expect(offenders).toEqual([]);
  }, 120_000);
});
