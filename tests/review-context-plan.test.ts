/**
 * R4.b (#124): snapshot-only selective context planning, contract grouping,
 * changed-code budget priority, explicit unresolved/heuristic labels, and
 * deterministic retrieval-size / paired recall/precision regression tests
 * (T05, T06, T23, T25). Offline and deterministic; no live model inference.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { captureStagedSnapshot } from '../src/guard/review/snapshot';
import { buildReviewInventory } from '../src/guard/review/inventory';
import {
  clearSymbolReferenceCache,
  resolveSymbolReferences,
} from '../src/guard/review/symbol-references';
import {
  CONTEXT_PLAN_VERSION,
  planReviewContext,
  selectContextForUnits,
  toRetrievalMetadata,
} from '../src/guard/review/context-plan';
import {
  buildCorrectnessSystemPrompt,
  buildCorrectnessUserPrompt,
} from '../src/guard/review/correctness';
import { ReviewReportV1Schema } from '../src/guard/review/report';
import { estimateCallInputTokens, estimateTokens } from '../src/guard/budgets';
import { runGuardReview } from '../src/guard/review-runner';
import type {
  ProviderAdapter,
  ProviderCallRequest,
  ProviderCallResult,
  ProviderCapabilities,
  ProviderName,
  ProviderTransport,
} from '../src/guard/providers';

function git(repo: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd: repo,
    stdio: 'ignore',
    windowsHide: true,
  });
}

function makeRepo(baseFiles: Record<string, string>, staged: Record<string, string>): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-context-plan-'));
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

function writeReviewConfig(repo: string, config: unknown): void {
  fs.mkdirSync(path.join(repo, '.skannr'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.skannr', 'review.json'), JSON.stringify(config));
}

function sha256(bytes: Buffer | string): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

const DEFAULT_CAPS: ProviderCapabilities = {
  review: true,
  verification: true,
  structuredJson: true,
  freshSession: true,
  readOnly: true,
  reportsUsage: true,
};

function createFakeAdapter() {
  const name: ProviderName = 'ollama';
  const transport: ProviderTransport = 'local';
  const calls: ProviderCallRequest[] = [];
  const adapter: ProviderAdapter = {
    name,
    transport,
    capabilities: DEFAULT_CAPS,
    authHint: 'test-only',
    discover: jest.fn(async () => ({
      provider: name,
      available: true,
      version: '1.0.0',
      capabilities: DEFAULT_CAPS,
      transport,
    })),
    checkCapability: jest.fn(),
    call: jest.fn(async (request: ProviderCallRequest): Promise<ProviderCallResult> => {
      calls.push(request);
      return {
        text: JSON.stringify({ candidates: [] }),
        usage: { available: true, source: 'provider', inputTokens: 40, outputTokens: 10 },
      };
    }),
  };
  return { adapter, calls };
}

const CONTEXT_FIXTURE_BASE: Record<string, string> = {
  'tsconfig.json': JSON.stringify({
    compilerOptions: {
      target: 'es2022',
      module: 'commonjs',
      moduleResolution: 'node',
      esModuleInterop: true,
      resolveJsonModule: true,
    },
  }),
  'src/contracts.ts': [
    'export interface ReturnShape {',
    '  value: number;',
    '}',
    'export function calc(x: number): ReturnShape {',
    '  return { value: x };',
    '}',
    'export function other(x: number): ReturnShape {',
    '  return { value: x + 1 };',
    '}',
    '',
  ].join('\n'),
  'src/consumer.ts': [
    "import { calc, ReturnShape } from './contracts';",
    "import config from './config';",
    "import schema from './schema.json';",
    'export function useCalc(x: number): ReturnShape {',
    '  void schema;',
    '  return calc(x + config.limit);',
    '}',
    '',
  ].join('\n'),
  'src/config.ts': [
    'const config = { limit: 10 };',
    'export default config;',
    '',
  ].join('\n'),
  'src/schema.json': JSON.stringify({
    type: 'object',
    properties: { value: { type: 'number' } },
  }),
  'src/service.ts': [
    "import { calc } from './contracts';",
    'export function readCalc() {',
    '  const result = calc(5);',
    '  return result.value;',
    '}',
    '',
  ].join('\n'),
  'tests/contracts.test.ts': [
    "import { calc } from '../src/contracts';",
    'export function testCalc() {',
    '  return calc(1);',
    '}',
    '',
  ].join('\n'),
  'src/dynamic.ts': [
    "const name = './contracts';",
    'export function load() {',
    '  return require(name);',
    '}',
    '',
  ].join('\n'),
};

const CONTEXT_FIXTURE_STAGED: Record<string, string> = {
  'src/contracts.ts': [
    'export interface ReturnShape {',
    '  value: number;',
    '  detail: string;',
    '}',
    'export function calc(x: number): ReturnShape {',
    "  return { value: x, detail: 'new' };",
    '}',
    'export function other(x: number): ReturnShape {',
    "  return { value: x + 1, detail: 'other' };",
    '}',
    '',
  ].join('\n'),
  'src/consumer.ts': [
    "import { calc, ReturnShape } from './contracts';",
    "import config from './config';",
    "import schema from './schema.json';",
    'export function useCalc(x: number): ReturnShape | null {',
    '  void schema;',
    '  return calc(x + config.limit + 1);',
    '}',
    '',
  ].join('\n'),
};

describe('selective snapshot code context (R4.b #124)', () => {
  const repos: string[] = [];
  afterEach(() => {
    for (const repo of repos.splice(0)) fs.rmSync(repo, { recursive: true, force: true });
    clearSymbolReferenceCache();
  });
  const track = (repo: string): string => {
    repos.push(repo);
    return repo;
  };

  it('T05 selects old/new implementation, definitions, call sites, tests, config/schema, public contracts and groups shared contracts', () => {
    const repo = track(makeRepo(CONTEXT_FIXTURE_BASE, CONTEXT_FIXTURE_STAGED));
    const snapshot = captureStagedSnapshot(repo);
    const inventory = buildReviewInventory(snapshot);
    const plan = planReviewContext(snapshot, inventory.units, { maxTokens: 20000 });

    expect(plan.version).toBe(CONTEXT_PLAN_VERSION);
    expect(plan.index.length).toBe(2);
    expect(plan.index.every((item) => item.cache.parserVersion.length > 0)).toBe(true);
    expect(plan.budget.maxTokens).toBe(20000);
    expect(plan.budget.usedTokens).toBeGreaterThan(0);
    expect(plan.budget.changedTokens).toBeGreaterThan(0);
    expect(plan.budget.spansRetrieved).toBe(plan.spans.length);

    const kinds = new Set(plan.spans.map((span) => span.kind));
    expect(kinds.has('changed_implementation')).toBe(true);
    expect(kinds.has('definition')).toBe(true);
    expect(kinds.has('public_contract')).toBe(true);
    expect(kinds.has('call_site')).toBe(true);
    expect(kinds.has('test')).toBe(true);
    expect(kinds.has('schema')).toBe(true);
    expect(kinds.has('config')).toBe(true);

    const oldImpl = plan.spans.find((span) => span.kind === 'changed_implementation' && span.side === 'old')!;
    const newImpl = plan.spans.find((span) => span.kind === 'changed_implementation' && span.side === 'new')!;
    expect(oldImpl).toBeDefined();
    expect(newImpl).toBeDefined();
    expect(oldImpl.excerpt).not.toBe(newImpl.excerpt);

    const callSite = plan.spans.find((span) => span.kind === 'call_site' && span.path === 'src/service.ts')!;
    expect(callSite).toBeDefined();
    expect(callSite.provenance).toBe('resolved');
    expect(callSite.excerpt).toContain('calc(5)');
    expect(callSite.side).toBe('new');
    expect(callSite.digest).toBe(sha256(snapshot.readBytes('src/service.ts', 'new')!));

    const testSpan = plan.spans.find((span) => span.kind === 'test' && span.path === 'tests/contracts.test.ts')!;
    expect(testSpan).toBeDefined();
    expect(testSpan.excerpt).toContain('calc(1)');

    const schemaSpan = plan.spans.find((span) => span.kind === 'schema' && span.path === 'src/schema.json')!;
    expect(schemaSpan).toBeDefined();
    expect(schemaSpan.excerpt).toContain('"properties"');
    const configSpan = plan.spans.find((span) => span.kind === 'config' && span.path === 'src/config.ts')!;
    expect(configSpan).toBeDefined();
    expect(configSpan.excerpt).toContain('limit: 10');

    const publicContracts = plan.spans.filter((span) => span.kind === 'public_contract');
    expect(publicContracts.some((span) => span.side === 'old')).toBe(true);
    expect(publicContracts.some((span) => span.side === 'new')).toBe(true);
    expect(publicContracts.some((span) => span.path === 'src/contracts.ts' && span.excerpt.includes('ReturnShape'))).toBe(true);

    // Dynamic/require and heuristic test-scan evidence are explicitly labeled.
    expect(plan.unresolved.some((item) => item.kind === 'symbol_reference' && item.reason === 'dynamic' && item.file === 'src/dynamic.ts')).toBe(true);
    expect(plan.unresolved.some((item) => item.kind === 'context_source' && item.reason === 'heuristic_fallback' && item.provenance === 'heuristic')).toBe(true);
    expect(plan.spans.filter((span) => span.kind === 'test').some((span) => span.provenance === 'heuristic')).toBe(true);

    // Changes sharing ReturnShape contract are grouped together.
    const shapeUnit = inventory.units.find((unit) => unit.symbol === 'ReturnShape')!;
    const useCalcUnit = inventory.units.find((unit) => unit.symbol === 'useCalc')!;
    expect(shapeUnit).toBeDefined();
    expect(useCalcUnit).toBeDefined();
    const groupFor = (unitKey: string) => plan.unitGroups.find((entry) => entry.unitKey === unitKey)?.groupId;
    const shapeGroup = groupFor(shapeUnit.coverageId!);
    const useCalcGroup = groupFor(useCalcUnit.coverageId!);
    expect(shapeGroup).toBeDefined();
    expect(useCalcGroup).toBe(shapeGroup);
    const shared = plan.groups.find((group) => group.id === shapeGroup)!;
    expect(shared.unitKeys).toEqual(expect.arrayContaining([shapeUnit.coverageId!, useCalcUnit.coverageId!]));
    expect(shared.contractIds.length).toBeGreaterThan(0);
    expect(shared.spanIds.length).toBeGreaterThan(0);

    // Snapshot-only: mutate the working tree after capture; retrieved excerpts
    // must still match the captured snapshot bytes and never the worktree.
    for (const rel of ['src/contracts.ts', 'src/consumer.ts', 'src/service.ts']) {
      fs.writeFileSync(path.join(repo, rel), '// POISON_WORKTREE\n');
    }
    clearSymbolReferenceCache();
    const pinned = planReviewContext(snapshot, inventory.units, { maxTokens: 20000 });
    expect(JSON.stringify(pinned.spans)).not.toContain('POISON_WORKTREE');
    for (const span of pinned.spans) {
      expect(span.digest).toBe(sha256(snapshot.readBytes(span.path, span.side)!));
    }
  });

  it('T06 retrieves old and new downstream caller spans for a changed return contract', () => {
    const repo = track(makeRepo(
      {
        'src/api.ts': [
          'export function parse(input: string): { count: number } {',
          '  return { count: input.length };',
          '}',
          '',
        ].join('\n'),
        'src/use.ts': [
          "import { parse } from './api';",
          'export function run() {',
          "  const out = parse('a');",
          '  return out.count;',
          '}',
          '',
        ].join('\n'),
      },
      {
        'src/api.ts': [
          'export function parse(input: string): { count: number; ok: boolean } {',
          '  return { count: input.length, ok: input.length > 0 };',
          '}',
          '',
        ].join('\n'),
      },
    ));
    const snapshot = captureStagedSnapshot(repo);
    const inventory = buildReviewInventory(snapshot);
    const plan = planReviewContext(snapshot, inventory.units, { maxTokens: 12000 });

    const resolved = resolveSymbolReferences(snapshot, [{ file: 'src/api.ts', symbol: 'parse' }], {
      side: 'new',
      priorityFiles: ['src/api.ts'],
    });
    expect(resolved.references.some((ref) => ref.file === 'src/use.ts' && ref.kind === 'call_site')).toBe(true);

    const callerNew = plan.spans.filter((span) => span.kind === 'call_site' && span.path === 'src/use.ts');
    expect(callerNew.some((span) => span.side === 'new' && span.excerpt.includes("parse('a')"))).toBe(true);
    expect(callerNew.some((span) => span.side === 'old' && span.excerpt.includes("parse('a')"))).toBe(true);
    for (const span of callerNew) {
      expect(span.provenance).toBe('resolved');
      expect(span.digest).toBe(sha256(snapshot.readBytes('src/use.ts', span.side)!));
    }

    const contractsOld = plan.spans.filter((span) => span.kind === 'public_contract' && span.path === 'src/api.ts' && span.side === 'old');
    const contractsNew = plan.spans.filter((span) => span.kind === 'public_contract' && span.path === 'src/api.ts' && span.side === 'new');
    expect(contractsOld.some((span) => span.excerpt.includes('count: number'))).toBe(true);
    expect(contractsNew.some((span) => span.excerpt.includes('ok: boolean'))).toBe(true);
  });

  it('T23 enforces changed-code budget priority, bounded indexing/graph, no arbitrary noise files and explicit budget labels', () => {
    const base: Record<string, string> = {
      ...CONTEXT_FIXTURE_BASE,
      'docs/notes.md': 'not source\n',
    };
    for (let i = 0; i < 40; i++) {
      const n = String(i).padStart(2, '0');
      base[`src/noise/module${n}.ts`] = `export const noise${n} = ${i};\n`;
    }
    const repo = track(makeRepo(base, CONTEXT_FIXTURE_STAGED));
    const snapshot = captureStagedSnapshot(repo);
    const inventory = buildReviewInventory(snapshot);

    const bounded = planReviewContext(snapshot, inventory.units, {
      maxTokens: 260,
      maxIndexFiles: 8,
      maxGraphFiles: 8,
      maxReferences: 20,
    });
    expect(bounded.budget.maxTokens).toBe(260);
    expect(bounded.budget.usedTokens).toBeLessThanOrEqual(260);
    expect(bounded.budget.droppedSpans).toBeGreaterThan(0);
    expect(bounded.budget.truncated).toBe(true);
    expect(bounded.budget.dropped.every((item) => item.reason === 'budget')).toBe(true);
    expect(bounded.unresolved.some((item) => item.kind === 'budget' && item.reason === 'budget')).toBe(true);
    expect(bounded.index.every((item) => item.indexedFiles <= 8)).toBe(true);
    expect(bounded.index.some((item) => item.truncated || item.skippedCount > 0) || bounded.fileGraph.truncated).toBe(true);
    expect(bounded.fileGraph.files).toBeLessThanOrEqual(16);
    expect(bounded.spans.some((span) => span.path.startsWith('src/noise/'))).toBe(false);

    // Changed-code spans win budget priority over lower-priority context.
    const keptMinPriority = Math.min(...bounded.spans.map((span) => span.priority));
    expect(keptMinPriority).toBe(0);
    expect(bounded.budget.changedTokens).toBeGreaterThan(0);
    if (bounded.budget.dropped.length > 0) {
      const maxKeptPriority = Math.max(...bounded.spans.map((span) => span.priority));
      const minDroppedPriority = Math.min(...bounded.budget.dropped.map((item) => (
        item.kind === 'changed_implementation' ? 0 : item.kind === 'public_contract' ? 1 : item.kind === 'definition' ? 2 : item.kind === 'call_site' ? 3 : item.kind === 'test' ? 4 : 5
      )));
      expect(maxKeptPriority).toBeLessThanOrEqual(minDroppedPriority);
    }

    // No entire-module context: long source files are capped to bounded spans.
    const largeFile = Array.from({ length: 300 }, (_, i) => `export const line${i} = ${i};`).join('\n');
    const largeRepo = track(makeRepo(
      { 'src/large.ts': largeFile, 'src/u.ts': "import { line0 } from './large';\nexport const x = line0;\n" },
      { 'src/large.ts': `${largeFile}\nexport const changed = 1;\n` },
    ));
    const largeSnapshot = captureStagedSnapshot(largeRepo);
    const largeInventory = buildReviewInventory(largeSnapshot);
    const largePlan = planReviewContext(largeSnapshot, largeInventory.units, { maxTokens: 12000 });
    expect(largePlan.spans.every((span) => span.lineEnd - span.lineStart + 1 <= 120)).toBe(true);
  });

  it('applies per-group span caps fairly so later changed groups are not starved', () => {
    const base: Record<string, string> = {
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'es2022', module: 'commonjs', moduleResolution: 'node' },
      }),
    };
    const staged: Record<string, string> = {};
    for (let i = 0; i < 35; i++) {
      const n = String(i).padStart(2, '0');
      base[`src/m${n}.ts`] = `export function run${n}(v: number): number {\n  return v + ${i};\n}\n`;
      staged[`src/m${n}.ts`] = `export function run${n}(v: number): number {\n  return v + ${i + 1};\n}\n`;
    }
    const repo = track(makeRepo(base, staged));
    const snapshot = captureStagedSnapshot(repo);
    const inventory = buildReviewInventory(snapshot);
    expect(inventory.units.length).toBe(35);

    const plan = planReviewContext(snapshot, inventory.units, { maxTokens: 20000 });
    expect(plan.groups.length).toBe(35);
    expect(plan.budget.usedTokens).toBeLessThanOrEqual(20000);
    expect(plan.spans.length).toBeGreaterThan(60);
    for (const group of plan.groups) {
      const spans = plan.spans.filter((span) => span.groupId === group.id);
      expect(spans.some((span) => span.kind === 'changed_implementation' && span.side === 'old')).toBe(true);
      expect(spans.some((span) => span.kind === 'changed_implementation' && span.side === 'new')).toBe(true);
    }
    const lastUnit = inventory.units[inventory.units.length - 1];
    const selection = selectContextForUnits(plan, [lastUnit], 20000);
    expect(selection.spans.some((span) => span.kind === 'changed_implementation')).toBe(true);
  });

  it('centers long changed-symbol spans on changed hunks instead of truncating from symbol start', () => {
    const body = Array.from({ length: 200 }, (_, i) => `  total += ${i % 7};`);
    const oldBig = [
      'export function big(v: number): number {',
      '  let total = v;',
      ...body,
      '  return total;',
      '}',
      '',
    ].join('\n');
    const newBig = oldBig.replace('  return total;', '  return total + 1;');
    const repo = track(makeRepo(
      {
        'tsconfig.json': JSON.stringify({
          compilerOptions: { target: 'es2022', module: 'commonjs', moduleResolution: 'node' },
        }),
        'src/big.ts': oldBig,
      },
      { 'src/big.ts': newBig },
    ));
    const snapshot = captureStagedSnapshot(repo);
    const inventory = buildReviewInventory(snapshot);
    const bigUnit = inventory.units.find((unit) => unit.symbol === 'big')!;
    expect(bigUnit).toBeDefined();
    expect((bigUnit.oldLineRange?.[1] ?? 0) - (bigUnit.oldLineRange?.[0] ?? 0) + 1).toBeGreaterThan(120);

    const plan = planReviewContext(snapshot, inventory.units, { maxTokens: 20000 });
    const changed = plan.spans.filter((span) => span.kind === 'changed_implementation' && span.path === 'src/big.ts');
    const oldChanged = changed.filter((span) => span.side === 'old');
    const newChanged = changed.filter((span) => span.side === 'new');
    expect(oldChanged.some((span) => span.excerpt.includes('return total;'))).toBe(true);
    expect(newChanged.some((span) => span.excerpt.includes('return total + 1;'))).toBe(true);
    expect(oldChanged.some((span) => span.lineStart > 120)).toBe(true);
    expect(changed.every((span) => span.lineEnd - span.lineStart + 1 <= 120)).toBe(true);
  });

  it('keeps multi-line parameter public contract signatures intact', () => {
    const baseFunc = [
      'export function combine(',
      '  { alpha, beta }: {',
      '    alpha: number;',
      '  },',
      '): number {',
      '  return alpha + beta;',
      '}',
      '',
    ].join('\n');
    const stagedFunc = baseFunc.replace('  return alpha + beta;', '  return alpha + beta + 1;');
    const repo = track(makeRepo(
      {
        'tsconfig.json': JSON.stringify({
          compilerOptions: { target: 'es2022', module: 'commonjs', moduleResolution: 'node' },
        }),
        'src/combine.ts': baseFunc,
      },
      { 'src/combine.ts': stagedFunc },
    ));
    const snapshot = captureStagedSnapshot(repo);
    const inventory = buildReviewInventory(snapshot);
    const plan = planReviewContext(snapshot, inventory.units, { maxTokens: 20000 });
    const contracts = plan.spans.filter((span) => span.kind === 'public_contract' && span.path === 'src/combine.ts');
    expect(contracts.some((span) => span.side === 'old' && span.excerpt.includes('): number {'))).toBe(true);
    expect(contracts.some((span) => span.side === 'new' && span.excerpt.includes('): number {'))).toBe(true);
    expect(contracts.every((span) => !span.excerpt.includes('return alpha'))).toBe(true);
  });

  it('T25 measures context size and paired recall/precision against R3 deterministically', () => {
    const repo = track(makeRepo(CONTEXT_FIXTURE_BASE, CONTEXT_FIXTURE_STAGED));
    const snapshot = captureStagedSnapshot(repo);
    const inventory = buildReviewInventory(snapshot);
    const plan = planReviewContext(snapshot, inventory.units, { maxTokens: 20000 });
    const selection = selectContextForUnits(plan, inventory.units, 20000);

    const systemPrompt = buildCorrectnessSystemPrompt();
    const r3Prompt = buildCorrectnessUserPrompt(inventory.units, snapshot);
    const r4Prompt = buildCorrectnessUserPrompt(inventory.units, snapshot, {
      spans: selection.spans,
      unresolved: selection.unresolved,
    });
    const r3Tokens = estimateCallInputTokens(systemPrompt, r3Prompt);
    const r4Tokens = estimateCallInputTokens(systemPrompt, r4Prompt);
    expect(r4Tokens).toBeGreaterThan(r3Tokens);
    expect(estimateTokens(r3Prompt)).toBe(Math.ceil(r3Prompt.length / 4));
    expect(r4Tokens - r3Tokens).toBeGreaterThan(0);

    const expectedEvidence = [
      { label: 'downstream call site', needle: 'calc(5)' },
      { label: 'related test', needle: 'calc(1)' },
      { label: 'schema', needle: '"properties"' },
      { label: 'config', needle: 'limit: 10' },
    ];
    const relevantPaths = new Set([
      'src/contracts.ts',
      'src/consumer.ts',
      'src/service.ts',
      'tests/contracts.test.ts',
      'src/schema.json',
      'src/config.ts',
    ]);
    const evaluate = (prompt: string, spans: typeof plan.spans) => {
      const recall = expectedEvidence.filter((item) => prompt.includes(item.needle)).length / expectedEvidence.length;
      const precision = spans.length === 0
        ? 0
        : spans.filter((span) => relevantPaths.has(span.path)).length / spans.length;
      return { recall, precision, spans: spans.length };
    };
    const r3Metrics = evaluate(r3Prompt, []);
    const r4Metrics = evaluate(r4Prompt, selection.spans);
    expect(r3Metrics.recall).toBe(0);
    expect(r4Metrics.recall).toBe(1);
    expect(r4Metrics.precision).toBe(1);
    expect(r4Metrics.spans).toBeGreaterThan(0);
    expect(r4Metrics.recall).toBeGreaterThan(r3Metrics.recall);
    expect(r4Metrics.precision).toBeGreaterThanOrEqual(r3Metrics.precision);

    // Paired metrics are deterministic and recorded in retrieval metadata.
    const metadata = toRetrievalMetadata(plan, {
      batches: 1,
      spansDelivered: selection.spans.length,
      tokensDelivered: selection.usedTokens,
      maxTokensPerBatch: selection.usedTokens,
    });
    expect(metadata.version).toBe(CONTEXT_PLAN_VERSION);
    expect(metadata.spans).toHaveLength(plan.spans.length);
    expect(metadata.budget.usedTokens).toBe(plan.budget.usedTokens);
    expect(metadata.prompt).toMatchObject({ batches: 1, spansDelivered: selection.spans.length });
    // Useful size/coverage numbers for documentation: context adds bounded spans
    // (~tens of tokens) on top of the mandatory changed-code prompt.
    expect(r3Tokens).toBeGreaterThan(0);
    expect(r4Tokens - r3Tokens).toBeLessThan(10000);
  });

  it('bounds planning work deterministically on a larger snapshot and reuses the snapshot index cache', () => {
    const base: Record<string, string> = {
      'tsconfig.json': CONTEXT_FIXTURE_BASE['tsconfig.json'],
      'src/contracts.ts': CONTEXT_FIXTURE_BASE['src/contracts.ts'],
      'src/consumer.ts': CONTEXT_FIXTURE_BASE['src/consumer.ts'],
      'src/config.ts': CONTEXT_FIXTURE_BASE['src/config.ts'],
      'src/schema.json': CONTEXT_FIXTURE_BASE['src/schema.json'],
      'src/service.ts': CONTEXT_FIXTURE_BASE['src/service.ts'],
      'tests/contracts.test.ts': CONTEXT_FIXTURE_BASE['tests/contracts.test.ts'],
    };
    for (let i = 0; i < 60; i++) {
      const n = String(i).padStart(2, '0');
      base[`src/generated/file${n}.ts`] = `import { calc } from '../contracts';\nexport function wrap${n}(v: number) { return calc(v + ${i}); }\n`;
    }
    const repo = track(makeRepo(base, CONTEXT_FIXTURE_STAGED));
    const snapshot = captureStagedSnapshot(repo);
    const inventory = buildReviewInventory(snapshot);

    const started = Date.now();
    const options = { maxTokens: 4000, maxIndexFiles: 16, maxGraphFiles: 16, maxReferences: 30 };
    const first = planReviewContext(snapshot, inventory.units, options);
    const firstElapsed = Date.now() - started;
    const second = planReviewContext(snapshot, inventory.units, options);
    expect(firstElapsed).toBeLessThan(15000);

    expect(first.index.every((item) => item.indexedFiles <= 16)).toBe(true);
    expect(first.fileGraph.files).toBeLessThanOrEqual(32);
    expect(first.spans.length).toBeLessThanOrEqual(60);
    expect(first.budget.usedTokens).toBeLessThanOrEqual(4000);
    expect(first.unresolved.some((item) => item.kind === 'file_graph' || item.kind === 'budget' || item.reason === 'budget')).toBe(true);
    expect(second.version).toBe(first.version);
    expect(second.groups).toEqual(first.groups);
    expect(second.spans).toEqual(first.spans);
    expect(second.unresolved).toEqual(first.unresolved);
    expect(second.budget).toEqual(first.budget);
    expect(second.fileGraph).toEqual(first.fileGraph);
    // Identical snapshot+options are served from the in-process symbol index cache.
    expect(second.index.every((item) => item.cache.hit)).toBe(true);
  });

  it('wires selective context into correctness prompt and ReviewReportV1 retrieval metadata', async () => {
    const repo = track(makeRepo(CONTEXT_FIXTURE_BASE, CONTEXT_FIXTURE_STAGED));
    writeReviewConfig(repo, {
      provider: 'ollama',
      privacy: 'offline',
      budgets: { maxInputTokensPerCall: 24000, maxTotalInputTokens: 100000, maxRequests: 10, maxParallel: 1 },
    });
    const fake = createFakeAdapter();
    const result = await runGuardReview({
      root: repo,
      mode: 'correctness',
      noScanners: true,
      adapter: fake.adapter,
      env: {},
    });
    expect(fake.calls).toHaveLength(1);
    const prompt = fake.calls[0].userPrompt;
    expect(prompt).toContain('Retrieved snapshot context');
    expect(prompt).toContain('src/service.ts');
    expect(prompt).toContain("calc(5)");
    expect(prompt).toContain('tests/contracts.test.ts');
    expect(prompt).toContain('src/schema.json');
    expect(prompt).toContain('Unresolved / unretrieved sources');

    const report = result.report!;
    expect(ReviewReportV1Schema.safeParse(report).success).toBe(true);
    const retrieval = report.retrieval!;
    expect(retrieval).toBeDefined();
    expect(retrieval.version).toBe(CONTEXT_PLAN_VERSION);
    expect(retrieval.spans.length).toBeGreaterThan(0);
    expect(retrieval.budget.usedTokens).toBeGreaterThan(0);
    expect(retrieval.budget.changedTokens).toBeGreaterThan(0);
    expect(retrieval.prompt!.batches).toBe(1);
    expect(retrieval.prompt!.spansDelivered).toBeGreaterThan(0);
    expect(retrieval.index).toHaveLength(2);
    expect(retrieval.unresolved.some((item) => item.reason === 'dynamic')).toBe(true);

    const snapshot = captureStagedSnapshot(repo);
    for (const span of retrieval.spans) {
      expect(span.digest).toBe(sha256(snapshot.readBytes(span.path, span.side)!));
    }

    // diffOnly preserves R3 behavior: no retrieval plan or context section.
    const fakeDiffOnly = createFakeAdapter();
    const diffOnly = await runGuardReview({
      root: repo,
      mode: 'correctness',
      noScanners: true,
      diffOnly: true,
      adapter: fakeDiffOnly.adapter,
      env: {},
    });
    expect(fakeDiffOnly.calls[0].userPrompt).not.toContain('Retrieved snapshot context');
    expect(diffOnly.report!.retrieval).toBeUndefined();
    expect(ReviewReportV1Schema.safeParse(diffOnly.report!).success).toBe(true);
  });
});
