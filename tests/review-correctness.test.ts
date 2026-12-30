/**
 * R3.a-1 (#126): correctness candidate schema, snapshot-only validation,
 * deterministic deduplication and rubric prompt regression tests. These are
 * deterministic pipeline tests, not a model-quality benchmark.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import {
  CorrectnessEnvelopeSchema,
  buildCorrectnessSystemPrompt,
  finalizeCorrectnessFindings,
  parseCorrectnessCandidates,
  validateCorrectnessCandidates,
  type CorrectnessCandidate,
  type ValidatedCorrectnessCandidate,
} from '../src/guard/review/correctness';
import { captureStagedSnapshot } from '../src/guard/review/snapshot';

function git(repo: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd: repo,
    stdio: 'ignore',
    windowsHide: true,
  });
}

function makeRepo(baseFiles: Record<string, string>, staged: Record<string, string>): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-correctness-'));
  git(repo, 'init');
  git(repo, 'config', 'user.email', 't@t.local');
  git(repo, 'config', 'user.name', 't');
  for (const [name, body] of Object.entries(baseFiles)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), body);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'base', '--allow-empty');
  for (const [name, body] of Object.entries(staged)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), body);
  }
  git(repo, 'add', '-A');
  return repo;
}

function candidate(overrides: Partial<CorrectnessCandidate> = {}): CorrectnessCandidate {
  return {
    title: 'Division by one too many elements',
    category: 'wrong_calculation',
    severity: 'high',
    trigger: 'average([1, 2])',
    expected: '1.5',
    actual: '1',
    impact: 'All averages are understated.',
    snapshot: {
      path: 'src/calc.ts',
      digest: '0'.repeat(64),
      lineStart: 2,
      lineEnd: 2,
      excerpt: 'return values.reduce((a, b) => a + b, 0) / (values.length + 1);',
    },
    ...overrides,
  };
}

describe('correctness candidate schema and rubric (R3.a-1)', () => {
  const repos: string[] = [];
  const track = (repo: string): string => {
    repos.push(repo);
    return repo;
  };
  afterEach(() => {
    for (const repo of repos.splice(0)) fs.rmSync(repo, { recursive: true, force: true });
  });

  it('keeps strict runner-owned fields out of the model contract', () => {
    const withStatus = { candidates: [], status: 'pass' };
    expect(CorrectnessEnvelopeSchema.safeParse(withStatus).success).toBe(false);

    const withRunnerFields = candidate({ ...( { id: 'correctness-1', source: 'model' } as object) });
    const parsed = parseCorrectnessCandidates([withRunnerFields, candidate()]);
    expect(parsed.valid).toHaveLength(1);
    expect(parsed.rejected).toHaveLength(1);
    expect(parsed.rejected[0]).toMatchObject({
      index: 0,
      stage: 'schema',
      code: 'invalid_schema',
    });
    expect(parsed.rejected[0].reason).toMatch(/Unrecognized key|invalid/i);
  });

  it('validates candidates against the staged snapshot only and never the dirty worktree', () => {
    const repo = track(makeRepo(
      { 'src/calc.ts': 'function average(values: number[]) {\n  return values.reduce((a, b) => a + b, 0) / values.length;\n}\n' },
      { 'src/calc.ts': 'function average(values: number[]) {\n  return values.reduce((a, b) => a + b, 0) / (values.length + 1);\n}\n' },
    ));
    const snapshot = captureStagedSnapshot(repo);
    const digest = snapshot.files[0].new.digest!;

    // Dirty worktree after capture must not become valid snapshot evidence.
    fs.writeFileSync(
      path.join(repo, 'src/calc.ts'),
      'function average(values: number[]) {\n  return "worktree-only";\n}\n',
    );

    const parsed = parseCorrectnessCandidates([
      candidate({ snapshot: { ...candidate().snapshot, digest } }),
      candidate({ snapshot: { ...candidate().snapshot, digest, excerpt: 'return "worktree-only";' } }),
      candidate({ snapshot: { ...candidate().snapshot, digest: 'f'.repeat(64) } }),
      candidate({ snapshot: { ...candidate().snapshot, path: 'src/other.ts', digest } }),
      candidate({ snapshot: { ...candidate().snapshot, digest, lineStart: 99, lineEnd: 100 } }),
    ]);
    const result = validateCorrectnessCandidates(snapshot, parsed.valid);

    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0].side).toBe('new');
    expect(result.rejected.map((r) => r.code)).toEqual([
      'excerpt_mismatch',
      'digest_mismatch',
      'path_not_changed',
      'line_range_invalid',
    ]);
    expect(result.rejected.every((r) => r.reason.length > 0 && r.stage === 'snapshot')).toBe(true);
  });

  it('validates deleted-file evidence against the old snapshot side', () => {
    const repo = track(makeRepo(
      { 'src/gone.ts': 'export function gone() {\n  return "gone";\n}\n' },
      {},
    ));
    // Stage deletion via git rm.
    execFileSync('git', ['rm', 'src/gone.ts'], { cwd: repo, stdio: 'ignore' });
    const snapshot = captureStagedSnapshot(repo);
    const oldDigest = snapshot.files[0].old.digest!;

    const parsed = parseCorrectnessCandidates([
      candidate({
        snapshot: {
          path: 'src/gone.ts',
          digest: oldDigest,
          lineStart: 2,
          lineEnd: 2,
          excerpt: 'return "gone";',
        },
      }),
    ]);
    const result = validateCorrectnessCandidates(snapshot, parsed.valid);
    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0].side).toBe('old');
  });

  it('deduplicates exact and overlapping same-cause findings while preserving distinct ones', () => {
    const repo = track(makeRepo(
      { 'src/calc.ts': 'function f(x: number) {\n  return x;\n}\n' },
      { 'src/calc.ts': 'function f(x: number) {\n  return x + 1;\n}\n' },
    ));
    const snapshot = captureStagedSnapshot(repo);
    const digest = snapshot.files[0].new.digest!;
    const base = candidate({
      snapshot: {
        path: 'src/calc.ts',
        digest,
        lineStart: 2,
        lineEnd: 2,
        excerpt: 'return x + 1;',
      },
      title: 'Off by one',
      category: 'wrong_calculation',
      trigger: 'f(1)',
      expected: '1',
      actual: '2',
    });
    const duplicate = { ...base };
    const overlappingSameCause = { ...base, title: 'Off-by-one result', snapshot: { ...base.snapshot, lineStart: 1, lineEnd: 2 } };
    const distinct = {
      ...base,
      title: 'Boundary overflow',
      category: 'boundary' as const,
      trigger: 'f(Number.MAX_SAFE_INTEGER)',
      expected: 'safe result',
      actual: 'overflow',
    };
    const parsed = parseCorrectnessCandidates([base, duplicate, overlappingSameCause, distinct]);
    const validation = validateCorrectnessCandidates(snapshot, parsed.valid);
    const finalized = finalizeCorrectnessFindings(validation.accepted);

    expect(finalized.findings).toHaveLength(2);
    expect(finalized.deduplicated).toBe(2);
    expect(finalized.findings.map((f) => f.id)).toEqual(['correctness-1', 'correctness-2']);
    expect(finalized.findings.every((f) => f.evidenceStatus === 'snapshot_validated')).toBe(true);
    expect(finalized.findings.every((f) => f.semanticConfirmation === 'not_performed')).toBe(true);
  });

  it('collapses paraphrased cross-pass duplicates only when causal behavior is equivalent', () => {
    const digest = 'a'.repeat(64);
    const make = (
      index: number,
      lineStart: number,
      lineEnd: number,
      title: string,
      actual: string,
      category: CorrectnessCandidate['category'] = 'boundary',
      excerpt = 'const value = compute();',
    ): ValidatedCorrectnessCandidate => ({
      index,
      side: 'new',
      candidate: candidate({
        title,
        category,
        actual,
        trigger: `trigger-${index}`,
        expected: `expected-${index}`,
        snapshot: {
          path: 'benchmarks/accuracy-eval.ts',
          digest,
          lineStart,
          lineEnd,
          excerpt,
        },
      }),
    });
    const accepted: ValidatedCorrectnessCandidate[] = [
      make(0, 168, 168, 'File scoring accepts different paths containing the required path',
        'The matcher accepts the period after .ts as a word boundary, so the incorrect filename satisfies the requirement.'),
      make(1, 168, 168, 'Required file paths match different files with additional path components or extensions',
        'The file matcher accepts src/index.ts inside src/index.ts.bak because the following period is not a word character.'),
      make(2, 168, 168, 'File scoring accepts different paths containing the required path',
        'The word-boundary matcher accepts the slash before `src/index.ts` and the period after `src/skeletonizer.ts`, so both file requirements pass.', 'contract_violation'),
      make(3, 307, 307, 'Base URLs with query parameters produce an incorrect chat completion endpoint',
        'String concatenation produces /v1?tenant=test/chat/completions, leaving the request pathname at /v1 and changing the query parameter value.'),
      make(4, 307, 307, 'Chat endpoint construction appends the route inside URL query parameters',
        'String concatenation targets /v1 with tenant=demo/chat/completions as the query parameter.', 'contract_violation'),
      make(5, 307, 307, 'Custom base URLs with query parameters produce malformed completion requests',
        'String concatenation produces `/v1?api-version=2024-10-21/chat/completions`, leaving the request pathname at `/v1` and changing the parameter value.', 'contract_violation'),
      make(6, 648, 650, 'Results are reported as stored before the results file is written',
        'The CLI emits the complete report, including the statement that answers are stored in the results file, before attempting directory creation and file writing.', 'state_transition'),
      make(7, 648, 651, 'Results are reported as stored before the output file is written',
        'renderResults prints that answers are stored before mkdirSync and writeFileSync execute. A subsequent filesystem failure leaves that statement false.', 'state_transition'),
      make(8, 700, 700, 'Null input crashes the formatter',
        'The formatter dereferences a null pointer when input is missing and throws a TypeError.', 'boundary', 'const value = compute();'),
      make(9, 700, 700, 'Integer overflow wraps the total',
        'Integer addition overflows the maximum safe value and returns a negative total.', 'wrong_calculation', 'const value = compute();'),
      make(10, 710, 710, 'Boundary condition bug',
        'The function returns null at the end of the loop.', 'boundary', 'const value = compute();'),
      make(11, 710, 710, 'Boundary condition bug',
        'The function returns a negative value when the input is empty.', 'boundary', 'const value = compute();'),
    ];

    const finalized = finalizeCorrectnessFindings(accepted);
    expect(finalized.findings).toHaveLength(7);
    expect(finalized.deduplicated).toBe(5);
    expect(finalized.findings.some((f) => f.actual.includes('null pointer'))).toBe(true);
    expect(finalized.findings.some((f) => f.actual.includes('Integer addition'))).toBe(true);
    expect(finalized.findings.some((f) => f.actual.includes('null at the end'))).toBe(true);
    expect(finalized.findings.some((f) => f.actual.includes('negative value'))).toBe(true);
  });

  it('defines an independent rubric with untrusted-content and clean-change rules', () => {
    const prompt = buildCorrectnessSystemPrompt();
    expect(prompt).toContain('wrong calculations');
    expect(prompt).toContain('boundary');
    expect(prompt).toContain('state-transition');
    expect(prompt).toContain('UNTRUSTED DATA');
    expect(prompt).toContain('clean change MUST return an empty candidates array');
    expect(prompt).toContain('"candidates"');
    expect(prompt).not.toContain('"status"');
  });
});
