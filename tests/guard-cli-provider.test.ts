/**
 * CLI providers: a reply that is not the review schema must fail with a message
 * that names the provider and says what to do (#91). The `blocked` / `needs_input`
 * replies below are what kiro-cli 3.9.0 really printed when its tools were on.
 */

import * as childProcess from 'child_process';
import { runLlmReview } from '../src/guard/provider';
import type { GuardConfig, GuardRule, SymbolDiffUnit } from '../src/guard/types';

jest.mock('child_process', () => ({ ...jest.requireActual('child_process'), execSync: jest.fn() }));
const execSync = childProcess.execSync as unknown as jest.Mock;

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

describe('CLI provider replies', () => {
  beforeEach(() => execSync.mockReset());

  it('rejects a kiro "blocked" reply and names the provider and the way out', async () => {
    execSync.mockReturnValue(KIRO_BLOCKED);
    const err = await runLlmReview(kiro, rules, units).then(() => null, (e: Error) => e);
    expect(err).not.toBeNull();
    expect(err!.message).toContain('provider kiro-cli');
    expect(err!.message).toContain('SKANNR_GUARD_PROVIDER');
    expect(err!.message).toContain("received 'blocked'");
    expect(execSync).toHaveBeenCalledTimes(2); // original try + one retry
  });

  it('rejects a kiro "needs_input" reply the same way', async () => {
    execSync.mockReturnValue(KIRO_NEEDS_INPUT);
    await expect(runLlmReview(kiro, rules, units)).rejects.toThrow(/provider kiro-cli/);
  });

  it('accepts a correct reply, with or without text around the JSON', async () => {
    execSync.mockReturnValueOnce(`Here is the review:\n${GOOD}\n`);
    await expect(runLlmReview(kiro, rules, units)).resolves.toMatchObject({ status: 'pass' });
  });

  it('runs kiro with no tools trusted and the prompt on stdin', async () => {
    execSync.mockReturnValue(GOOD);
    await runLlmReview(kiro, rules, units);
    const command = String(execSync.mock.calls[0][0]);
    expect(command).toContain('kiro-cli chat --no-interactive --trust-tools=');
    expect(command).toMatch(/^cat ".*skannr-guard-.*\.txt" \| kiro-cli/);
    expect(command).not.toContain('Review and respond with JSON only');
  });
});
