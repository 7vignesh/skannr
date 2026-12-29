/**
 * R6.a (#128): snapshot-scoped read-only context broker. Deterministic
 * snapshot-only tests (no shell execution, no live model inference) covering
 * typed multi-step retrieval, manifest path/range validation, explicit
 * unresolved outcomes, hops/requests/bytes/time limits, exact incomplete
 * inventory with retained completed results and repeated-request detection.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { captureStagedSnapshot } from '../src/guard/review/snapshot';
import {
  CONTEXT_BROKER_VERSION,
  ContextBroker,
  ContextBrokerInventorySchema,
  ContextBrokerRequestSchema,
} from '../src/guard/review/context-broker';

function git(repo: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd: repo,
    stdio: 'ignore',
    windowsHide: true,
  });
}

function makeRepo(baseFiles: Record<string, string>, staged: Record<string, string>): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-context-broker-'));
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

const TS_CONFIG = JSON.stringify({
  compilerOptions: {
    target: 'es2022',
    module: 'commonjs',
    moduleResolution: 'node',
    esModuleInterop: true,
    resolveJsonModule: true,
  },
});

const BASE_FILES: Record<string, string> = {
  'tsconfig.json': TS_CONFIG,
  'src/calc.ts': 'export function calc(x: number) {\n  return x;\n}\n',
  'src/use.ts': "import { calc } from './calc';\nexport function useCalc(n: number) {\n  return calc(n);\n}\n",
  'tests/calc.test.ts': "import { calc } from '../src/calc';\nexport function testCalc() {\n  return calc(2);\n}\n",
  'secret/private.ts': 'export const secret = 1;\n',
  'docs/README.md': '# Docs\n',
};

const STAGED_FILES: Record<string, string> = {
  'src/calc.ts': 'export function calc(x: number) {\n  return x + 1;\n}\n',
  'src/new.ts': 'export function fresh() {\n  return true;\n}\n',
};

describe('snapshot-scoped read-only context broker (R6.a #128)', () => {
  const repos: string[] = [];
  afterEach(() => {
    for (const repo of repos.splice(0)) fs.rmSync(repo, { recursive: true, force: true });
  });

  function fixture(): { repo: string; snapshot: ReturnType<typeof captureStagedSnapshot> } {
    const repo = makeRepo(BASE_FILES, STAGED_FILES);
    repos.push(repo);
    return { repo, snapshot: captureStagedSnapshot(repo) };
  }

  it('executes mocked multi-step range/symbol/references/counterpart/related_tests retrieval from the snapshot manifest', () => {
    const { repo, snapshot } = fixture();
    const broker = new ContextBroker(snapshot, {
      maxRequests: 16,
      maxHops: 2,
      maxBytes: 1024 * 1024,
      timeoutMs: 5000,
      includeFile: (rel) => !rel.startsWith('secret/'),
    });

    // Step 0: changed implementation range.
    const range = broker.request({
      kind: 'range',
      path: 'src/calc.ts',
      side: 'new',
      lineStart: 1,
      lineEnd: 3,
    }, { hop: 0 });
    expect(range.status).toBe('resolved');
    expect(range.span).toMatchObject({
      path: 'src/calc.ts',
      side: 'new',
      lineStart: 1,
      lineEnd: 3,
    });
    expect(range.span!.excerpt).toBe('export function calc(x: number) {\n  return x + 1;\n}');
    expect(range.span!.digest).toBe(
      crypto.createHash('sha256').update(snapshot.readBytes('src/calc.ts', 'new')!).digest('hex'),
    );

    // Step 1: resolved symbol definition and downstream references.
    const symbol = broker.request({
      kind: 'symbol',
      path: 'src/calc.ts',
      symbol: 'calc',
      side: 'new',
    }, { hop: 1 });
    expect(symbol.status).toBe('resolved');
    expect(symbol.definitions && symbol.definitions.length).toBeGreaterThan(0);
    expect(symbol.definitions![0].symbol).toBe('calc');
    expect(symbol.definitions![0].declarations[0]).toMatchObject({
      path: 'src/calc.ts',
      side: 'new',
      lineStart: 1,
    });
    expect(symbol.definitions![0].declarations[0].excerpt).toContain('calc');

    const references = broker.request({
      kind: 'references',
      path: 'src/calc.ts',
      symbol: 'calc',
      side: 'new',
    }, { hop: 1 });
    expect(references.status).toBe('resolved');
    expect(references.references!.some((ref) => ref.path === 'src/use.ts')).toBe(true);
    expect(references.references!.some((ref) => ref.path === 'tests/calc.test.ts')).toBe(true);

    // Step 2: old/new counterpart and related tests.
    const counterpart = broker.request({
      kind: 'counterpart',
      path: 'src/calc.ts',
      side: 'new',
    }, { hop: 2 });
    expect(counterpart.status).toBe('resolved');
    expect(counterpart.counterpart).toMatchObject({
      fromSide: 'new',
      side: 'old',
      path: 'src/calc.ts',
      exists: true,
    });
    expect(counterpart.counterpart!.excerpt).toContain('return x;');
    expect(counterpart.counterpart!.excerpt).not.toContain('return x + 1;');

    const tests = broker.request({
      kind: 'related_tests',
      path: 'src/calc.ts',
      symbol: 'calc',
      side: 'new',
    }, { hop: 2 });
    expect(tests.status).toBe('resolved');
    expect(tests.tests!.some((test) => test.path === 'tests/calc.test.ts')).toBe(true);

    const inventory = broker.inventory();
    expect(ContextBrokerInventorySchema.safeParse(inventory).success).toBe(true);
    expect(inventory.version).toBe(CONTEXT_BROKER_VERSION);
    expect(inventory.snapshot).toEqual({
      manifestDigest: snapshot.identity.manifestDigest,
      mode: 'staged',
    });
    expect(inventory.limits).toEqual({
      maxRequests: 16,
      maxHops: 2,
      maxBytes: 1024 * 1024,
      timeoutMs: 5000,
    });
    expect(inventory.requests).toHaveLength(5);
    expect(inventory.requests.every((record) => record.status === 'resolved')).toBe(true);
    expect(inventory.results).toHaveLength(5);
    expect(inventory.unresolved).toEqual([]);
    expect(inventory.usage).toMatchObject({ requests: 5, maxHopObserved: 2 });
    expect(inventory.usage.bytes).toBeGreaterThan(0);
    expect(inventory.termination.reason).toBe('complete');

    // Snapshot-only: changing the working tree after capture cannot leak in.
    fs.writeFileSync(path.join(repo, 'src', 'calc.ts'), 'export function calc() { return 999; }\n');
    const again = new ContextBroker(snapshot, { includeFile: (rel) => !rel.startsWith('secret/') });
    const afterEdit = again.request({
      kind: 'range',
      path: 'src/calc.ts',
      side: 'new',
      lineStart: 2,
      lineEnd: 2,
    });
    expect(afterEdit.span!.excerpt).toBe('  return x + 1;');
  });

  it('rejects invalid requests, unsafe/out-of-scope/missing paths and invalid ranges explicitly', () => {
    const { snapshot } = fixture();
    const broker = new ContextBroker(snapshot, {
      maxRequests: 32,
      maxHops: 2,
      maxBytes: 1024 * 1024,
      timeoutMs: 5000,
      includeFile: (rel) => !rel.startsWith('secret/'),
    });

    const cases: Array<{ raw: unknown; reason: string }> = [
      { raw: { kind: 'range', path: '../outside.ts', lineStart: 1, lineEnd: 1 }, reason: 'path_invalid' },
      { raw: { kind: 'range', path: '/etc/passwd', lineStart: 1, lineEnd: 1 }, reason: 'path_invalid' },
      { raw: { kind: 'range', path: 'secret/private.ts', lineStart: 1, lineEnd: 1 }, reason: 'path_out_of_scope' },
      { raw: { kind: 'range', path: 'src/missing.ts', lineStart: 1, lineEnd: 1 }, reason: 'path_not_in_manifest' },
      { raw: { kind: 'range', path: 'src/calc.ts', lineStart: 1, lineEnd: 999 }, reason: 'line_range_invalid' },
      { raw: { kind: 'range', path: 'src/calc.ts', lineStart: 3, lineEnd: 1 }, reason: 'line_range_invalid' },
      { raw: { kind: 'counterpart', path: 'src/new.ts', side: 'new' }, reason: 'counterpart_unavailable' },
      { raw: { kind: 'shell', command: 'cat /etc/passwd' }, reason: 'invalid_request' },
      { raw: { kind: 'range', path: 'src/calc.ts', lineStart: 1, lineEnd: 1, extra: true }, reason: 'invalid_request' },
      { raw: { kind: 'references', path: 'src/calc.ts', symbol: 'missingSymbol' }, reason: 'references_unresolved' },
    ];

    for (const item of cases) {
      const result = broker.request(item.raw);
      expect(result.status).toBe('unresolved');
      expect(result.reason).toBe(item.reason);
      expect(result.detail).toBeTruthy();
    }

    const inventory = broker.inventory();
    expect(ContextBrokerInventorySchema.safeParse(inventory).success).toBe(true);
    expect(inventory.results).toEqual([]);
    expect(inventory.unresolved).toHaveLength(cases.length);
    expect(inventory.unresolved.map((item) => item.reason)).toEqual(cases.map((item) => item.reason));
    expect(inventory.termination.reason).toBe('complete');
    expect(ContextBrokerRequestSchema.safeParse({ kind: 'shell', command: 'x' }).success).toBe(false);
  });

  it('preserves completed results and exact incomplete inventory on request, byte, hop and time budget exhaustion', () => {
    const { snapshot } = fixture();

    // Request budget: 2 allowed, 2 more recorded as unresolved, first two retained.
    const reqBroker = new ContextBroker(snapshot, { maxRequests: 2, maxHops: 5, maxBytes: 1024 * 1024, timeoutMs: 5000 });
    const range = (lineStart: number, lineEnd = lineStart) => ({
      kind: 'range', path: 'src/calc.ts', side: 'new', lineStart, lineEnd,
    });
    const reqResults = reqBroker.requestBatch([range(1), range(2), range(3), range(1, 3)]);
    expect(reqResults.map((r) => r.status)).toEqual(['resolved', 'resolved', 'unresolved', 'unresolved']);
    expect(reqResults[2]).toMatchObject({ reason: 'request_budget' });
    expect(reqResults[3]).toMatchObject({ reason: 'request_budget' });
    const reqInventory = reqBroker.inventory();
    expect(ContextBrokerInventorySchema.safeParse(reqInventory).success).toBe(true);
    expect(reqInventory.results).toHaveLength(2);
    expect(reqInventory.unresolved).toHaveLength(2);
    expect(reqInventory.requests).toHaveLength(4);
    expect(reqInventory.usage.requests).toBe(2);
    expect(reqInventory.termination.reason).toBe('request_budget');
    expect(reqInventory.termination.detail).toContain('maxRequests 2');

    // Byte budget: first range fits exactly; second needs more than remaining.
    const firstLine = 'export function calc(x: number) {';
    const firstBytes = Buffer.byteLength(firstLine, 'utf8');
    const byteBroker = new ContextBroker(snapshot, {
      maxRequests: 5,
      maxHops: 5,
      maxBytes: firstBytes + 1,
      timeoutMs: 5000,
    });
    const byteResults = byteBroker.requestBatch([range(1), range(1, 3)]);
    expect(byteResults[0].status).toBe('resolved');
    expect(byteResults[1]).toMatchObject({ status: 'unresolved', reason: 'byte_budget' });
    const byteInventory = byteBroker.inventory();
    expect(byteInventory.results).toHaveLength(1);
    expect(byteInventory.unresolved).toHaveLength(1);
    expect(byteInventory.usage.bytes).toBe(firstBytes);
    expect(byteInventory.termination.reason).toBe('byte_budget');

    // Hop budget: hop 2 exceeds maxHops 1 and preserves hop-0 result.
    const hopBroker = new ContextBroker(snapshot, { maxHops: 1, maxBytes: 1024 * 1024, timeoutMs: 5000 });
    expect(hopBroker.request(range(1), { hop: 0 }).status).toBe('resolved');
    expect(hopBroker.request(range(2), { hop: 2 })).toMatchObject({
      status: 'unresolved',
      reason: 'hop_budget',
    });
    const hopInventory = hopBroker.inventory();
    expect(hopInventory.results).toHaveLength(1);
    expect(hopInventory.termination.reason).toBe('hop_budget');

    // Time budget with an injected deterministic clock.
    let clock = 0;
    const timeBroker = new ContextBroker(snapshot, {
      maxRequests: 5,
      maxHops: 5,
      maxBytes: 1024 * 1024,
      timeoutMs: 100,
      now: () => clock,
    });
    expect(timeBroker.request(range(1)).status).toBe('resolved');
    clock = 150;
    expect(timeBroker.request(range(2))).toMatchObject({
      status: 'unresolved',
      reason: 'time_budget',
    });
    const timeInventory = timeBroker.inventory();
    expect(timeInventory.results).toHaveLength(1);
    expect(timeInventory.unresolved).toHaveLength(1);
    expect(timeInventory.termination.reason).toBe('time_budget');
  });

  it('detects repeated requests without re-reading or double-charging, including normalized paths', () => {
    const { snapshot } = fixture();
    const broker = new ContextBroker(snapshot, {
      maxRequests: 1,
      maxHops: 2,
      maxBytes: 1024 * 1024,
      timeoutMs: 5000,
    });
    const first = broker.request({
      kind: 'range', path: 'src/calc.ts', side: 'new', lineStart: 1, lineEnd: 2,
    });
    expect(first.status).toBe('resolved');
    expect(first.repeated).toBe(false);
    const bytesAfterFirst = broker.inventory().usage.bytes;

    const duplicate = broker.request({
      kind: 'range', path: './src/calc.ts', side: 'new', lineStart: 1, lineEnd: 2,
    });
    expect(duplicate.status).toBe('resolved');
    expect(duplicate.repeated).toBe(true);
    expect(duplicate.span).toEqual(first.span);

    const inventory = broker.inventory();
    expect(ContextBrokerInventorySchema.safeParse(inventory).success).toBe(true);
    expect(inventory.requests).toHaveLength(2);
    expect(inventory.requests[1]).toMatchObject({ repeated: true, bytes: 0 });
    expect(inventory.results).toHaveLength(1);
    expect(inventory.usage.requests).toBe(1);
    expect(inventory.usage.bytes).toBe(bytesAfterFirst);
    expect(inventory.repeatedRequests).toEqual([
      {
        index: 1,
        firstIndex: 0,
        requestId: inventory.requests[0].requestId,
        kind: 'range',
        target: 'src/calc.ts:1-2 (new)',
      },
    ]);
    expect(inventory.termination.reason).toBe('complete');
  });
});
