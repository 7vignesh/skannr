import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { calculateEnhancedScore, rankFilesEnhanced } from '../src/ranker-enhanced';

describe('rankFilesEnhanced hybrid retrieval', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ranker-enhanced-'));
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('prioritizes files aligned with auth intent', () => {
    const authFile = path.join(tempDir, 'auth-permissions.ts');
    const genericFile = path.join(tempDir, 'utility.ts');

    fs.writeFileSync(
      authFile,
      [
        'export class AuthorizationService {',
        '  checkPermission(user: string, action: string): boolean {',
        '    return !!user && !!action;',
        '  }',
        '}',
      ].join('\n'),
      'utf-8'
    );

    fs.writeFileSync(
      genericFile,
      [
        'export function sum(a: number, b: number): number {',
        '  return a + b;',
        '}',
      ].join('\n'),
      'utf-8'
    );

    const ranked = rankFilesEnhanced(
      [authFile, genericFile],
      'how are permissions validated for users?',
      2,
      tempDir
    );

    expect(ranked.length).toBe(2);
    expect(path.basename(ranked[0].path)).toBe('auth-permissions.ts');
    expect(ranked[0].why.length).toBeGreaterThan(0);
    expect(ranked[1].why.length).toBeGreaterThan(0);
  });

  it('returns deterministic ordering for equal scores', () => {
    const aFile = path.join(tempDir, 'a.ts');
    const bFile = path.join(tempDir, 'b.ts');

    fs.writeFileSync(aFile, 'export const a = 1;', 'utf-8');
    fs.writeFileSync(bFile, 'export const b = 2;', 'utf-8');

    const ranked = rankFilesEnhanced([bFile, aFile], 'zzzz-unmatched-term', 2, tempDir);

    expect(ranked.length).toBe(2);
    expect(ranked[0].path <= ranked[1].path).toBe(true);
  });
});

describe('enhanced ranker with regular-expression characters in the question', () => {
  const METACHARS = ['[', '(', ')', '{', '}', '*', '+', '?', '.', '^', '$', '|', '\\'];

  it.each(METACHARS)('calculateEnhancedScore does not throw on %s', (ch) => {
    expect(() =>
      calculateEnhancedScore('/src/foo.ts', 'export function foo() {}', `what does foo${ch} do`),
    ).not.toThrow();
  });

  it.each(METACHARS)('rankFilesEnhanced does not throw on %s', (ch) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ranker-meta-'));
    try {
      const file = path.join(dir, 'foo.ts');
      fs.writeFileSync(file, 'export function foo() { return 1; }\n', 'utf-8');
      const ranked = rankFilesEnhanced([file], `what does foo${ch} do`, 5, dir);
      expect(ranked.map((r) => r.path)).toEqual([file]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(METACHARS)('calculateEnhancedScore matches %s literally inside a word', (ch) => {
    const question = `what does foo${ch}bar do`;
    const literal = calculateEnhancedScore('/src/x.ts', `x foo${ch}bar y`, question);
    const other = calculateEnhancedScore('/src/x.ts', 'x fooXbar y', question);
    expect(literal.score).toBeGreaterThan(other.score);
  });

  it('ignores sentence punctuation at the end of a word', () => {
    const content = 'export function work() {}\n// the cache will work';
    expect(calculateEnhancedScore('/src/cache.ts', content, 'how does the cache work?').score).toBe(
      calculateEnhancedScore('/src/cache.ts', content, 'how does the cache work').score,
    );
  });

  it('counts a term ending in a symbol, such as foo(, as a literal match', () => {
    const withCall = calculateEnhancedScore('/src/x.ts', 'foo(); foo(); foo();', 'call foo(');
    const without = calculateEnhancedScore('/src/x.ts', 'food; foobar;', 'call foo(');
    expect(withCall.reasons.some((r) => r.includes('"foo("'))).toBe(true);
    expect(without.reasons.some((r) => r.includes('"foo("'))).toBe(false);
  });
});
