/**
 * CLI providers: a reply that is not the review schema must fail with a message
 * that names the provider and says what to do (#91). The `blocked` / `needs_input`
 * replies below are what kiro-cli 3.9.0 really printed when its tools were on.
 *
 * CLI invocations use an argv array and stdin (no shell/cat/command substitution),
 * so they work on native Windows (#47).
 */

import { runLlmReview, runLlmReviewWithDetails } from '../src/guard/provider';
import type { ProcessRunOptions, ProcessRunResult } from '../src/guard/providers';
import type { GuardConfig, GuardRule, SymbolDiffUnit } from '../src/guard/types';

const rules: GuardRule[] = [
  { id: 'no-any-type', description: 'no any', severity: 'high', fixable: true, category: 'type-safety' },
];
const units: SymbolDiffUnit[] = [
  {
    file: 'src/a.ts',
    symbol: 'parse',
    changeType: 'added',
    callers: [],
    callees: [],
    diffText: '@@ -0,0 +1,1 @@\n+export function parse(x: any) {}',
  },
];
const kiro: GuardConfig = { provider: 'kiro-cli', model: '' };

const KIRO_BLOCKED = '```json\n{\n  "status": "blocked",\n  "review": null,\n  "findings": [],\n  "reason": "The request names nothing to review."\n}\n```';
const KIRO_NEEDS_INPUT = '{"status":"needs_input","review":null,"reason":"Name the files to review."}';
const GOOD = JSON.stringify({ violations: [], status: 'pass', summary: 'All 1 symbol(s) pass review.' });

type MockRunner = jest.Mock<Promise<ProcessRunResult>, [string, string[], ProcessRunOptions?]>;

function fakeRunner(stdout: string): MockRunner {
  return jest.fn(async () => ({ status: 0, stdout, stderr: '' })) as unknown as MockRunner;
}

describe('CLI provider replies', () => {
  it('rejects a kiro "blocked" reply and names the provider and the way out', async () => {
    const runner = fakeRunner(KIRO_BLOCKED);
    const err = await runLlmReview(kiro, rules, units, { runner }).then(() => null, (e: Error) => e);
    expect(err).not.toBeNull();
    expect(err!.message).toContain('provider kiro-cli');
    expect(err!.message).toContain('SKANNR_GUARD_PROVIDER');
    expect(err!.message).toContain("received 'blocked'");
    expect(runner).toHaveBeenCalledTimes(2); // original try + one retry
  });

  it('rejects a kiro "needs_input" reply the same way', async () => {
    const runner = fakeRunner(KIRO_NEEDS_INPUT);
    await expect(runLlmReview(kiro, rules, units, { runner })).rejects.toThrow(/provider kiro-cli/);
  });

  it('accepts a correct reply, with or without text around the JSON', async () => {
    const runner = fakeRunner(`Here is the review:\n${GOOD}\n`);
    await expect(runLlmReview(kiro, rules, units, { runner })).resolves.toMatchObject({ status: 'pass' });
  });

  it('runs kiro with no tools trusted and the prompt on stdin, without a shell', async () => {
    const runner = fakeRunner(GOOD);
    const details = await runLlmReviewWithDetails(kiro, rules, units, { runner });
    const [command, args, options] = runner.mock.calls[0];
    expect(command).toBe('kiro-cli');
    expect(args).toEqual(['chat', '--no-interactive', '--trust-tools=']);
    expect(options!.input).toContain('You are a code review tool.');
    expect(options!.input).toContain('Review these symbol-level changes:');
    expect(JSON.stringify(args)).not.toContain('cat ');
    expect(JSON.stringify(args)).not.toContain('$(');
    expect(details.calls[0].usage.available).toBe(false);
  });
});
