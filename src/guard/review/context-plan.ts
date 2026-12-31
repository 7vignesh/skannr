/**
 * R4.b (#124): select a bounded, snapshot-only review context plan from the
 * R4.a symbol reference index, the captured file dependency graph and changed
 * review units. Every span is read from the immutable snapshot (never the
 * working tree); related tests, definitions, call sites, configs/schema and
 * public contracts are retrieved by explicit graph/reference relations, not by
 * an arbitrary top-N file list. Changes that share a resolved contract are
 * grouped. Unresolved or heuristic evidence is labeled, and retrieved spans and
 * budget consumption are recorded deterministically.
 */

import * as crypto from 'crypto';
import * as path from 'path';
import { estimateTokens } from '../budgets';
import { analyzeDependencyGraph } from '../../ranker-enhanced';
import { buildReverseGraph } from '../../blast-radius';
import type { SymbolDiffUnit } from '../types';
import type { ReviewSnapshot } from './snapshot';
import {
  DEFAULT_MAX_REFERENCES,
  DEFAULT_SYMBOL_INDEX_MAX_BYTES,
  DEFAULT_SYMBOL_INDEX_MAX_FILES,
  resolveSymbolReferences,
  type SymbolDefinition,
  type SymbolReferenceResult,
  type SymbolReferenceTarget,
  type UnresolvedReference,
} from './symbol-references';

export const CONTEXT_PLAN_VERSION = 'r4-context-plan-v1' as const;
export const DEFAULT_CONTEXT_MAX_TOKENS = 12000;

const MAX_SPAN_LINES = 120;
const MAX_DEPENDENCY_LINES = 60;
const MAX_CONTRACT_SIGNATURE_LINES = 6;
const MAX_DROPPED_REPORT = 50;
const MAX_UNRESOLVED = 200;
const MAX_TEST_MATCH_LINES = 3;
const DEFAULT_MAX_GRAPH_FILES = 400;
const MAX_SPANS_PER_GROUP = 60;
const MAX_TOTAL_SPANS = 600;

const SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

const TEXT_GRAPH_EXTENSIONS = new Set([
  ...Array.from(SOURCE_EXTENSIONS),
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.graphql',
  '.gql',
  '.proto',
  '.sql',
]);

const IGNORED_SEGMENTS = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.cache',
  '__pycache__',
  'vendor',
  'target',
  '.git',
]);

export type ContextSpanKind =
  | 'changed_implementation'
  | 'definition'
  | 'call_site'
  | 'test'
  | 'config'
  | 'schema'
  | 'public_contract';

export type ContextSpanProvenance = 'resolved' | 'heuristic' | 'snapshot';

export interface ContextSpan {
  id: string;
  groupId: string;
  unitKeys: string[];
  kind: ContextSpanKind;
  side: 'old' | 'new';
  path: string;
  digest: string;
  lineStart: number;
  lineEnd: number;
  excerpt: string;
  symbol?: string;
  definitionId?: string;
  provenance: ContextSpanProvenance;
  priority: number;
  reason: string;
  estimatedTokens: number;
  truncated?: boolean;
}

export interface ContextGroup {
  id: string;
  unitKeys: string[];
  contractIds: string[];
  symbols: string[];
  changedFiles: string[];
  spanIds: string[];
}

export interface ContextUnresolved {
  kind: 'symbol_reference' | 'file_graph' | 'context_source' | 'budget';
  target: { file: string; symbol?: string };
  reason: string;
  detail: string;
  file?: string;
  line?: number;
  provenance?: ContextSpanProvenance;
  groupId?: string;
  unitKeys?: string[];
}

export interface DroppedContextSpan {
  path: string;
  side: 'old' | 'new';
  lineStart: number;
  lineEnd: number;
  kind: ContextSpanKind;
  provenance: ContextSpanProvenance;
  estimatedTokens: number;
  reason: 'budget';
}

export interface ContextBudgetUsage {
  maxTokens: number;
  usedTokens: number;
  changedTokens: number;
  spansRequested: number;
  spansRetrieved: number;
  droppedSpans: number;
  droppedTokens: number;
  truncated: boolean;
  dropped: DroppedContextSpan[];
}

export interface ContextIndexUsage {
  side: 'old' | 'new';
  indexedFiles: number;
  indexedBytes: number;
  skippedFiles: string[];
  skippedCount: number;
  truncated: boolean;
  configPath?: string;
  configError?: string;
  cache: SymbolReferenceResult['cache'];
}

export interface ContextFileGraphUsage {
  files: number;
  edges: number;
  truncated: boolean;
  skipped: number;
}

export interface ContextUnitGroup {
  unitKey: string;
  groupId: string;
}

export interface ContextPlanResult {
  version: typeof CONTEXT_PLAN_VERSION;
  maxTokens: number;
  groups: ContextGroup[];
  spans: ContextSpan[];
  unresolved: ContextUnresolved[];
  budget: ContextBudgetUsage;
  index: ContextIndexUsage[];
  fileGraph: ContextFileGraphUsage;
  unitGroups: ContextUnitGroup[];
  truncated: boolean;
}

export interface ContextPlanOptions {
  maxTokens?: number;
  includeFile?: (relFile: string) => boolean;
  maxIndexFiles?: number;
  maxIndexBytes?: number;
  maxReferences?: number;
  maxGraphFiles?: number;
  maxSpans?: number;
}

export interface ContextPromptSelection {
  groupIds: string[];
  spans: ContextSpan[];
  unresolved: ContextUnresolved[];
  maxTokens: number;
  usedTokens: number;
  changedTokens: number;
  droppedSpans: number;
}

export interface RetrievalPromptUsage {
  batches: number;
  spansDelivered: number;
  tokensDelivered: number;
  maxTokensPerBatch: number;
}

export interface ContextRetrievalMetadata {
  version: typeof CONTEXT_PLAN_VERSION;
  groups: ContextGroup[];
  spans: ContextSpan[];
  unresolved: ContextUnresolved[];
  budget: ContextBudgetUsage;
  index: ContextIndexUsage[];
  fileGraph: ContextFileGraphUsage;
  prompt?: RetrievalPromptUsage;
}

interface SnapshotText {
  text: string | null;
  digest: string;
  lines: string[];
}

class SnapshotTextReader {
  private readonly cache = new Map<string, SnapshotText>();

  constructor(private readonly snapshot: ReviewSnapshot) {}

  get(side: 'old' | 'new', relPath: string): SnapshotText {
    const clean = normalizeRel(relPath);
    const key = `${side}:${clean}`;
    const cached = this.cache.get(key);
    if (cached) return cached;
    const bytes = this.snapshot.readBytes(clean, side);
    if (!bytes) {
      const missing: SnapshotText = { text: null, digest: '', lines: [] };
      this.cache.set(key, missing);
      return missing;
    }
    const digest = sha256(bytes);
    const text = this.snapshot.readFile(clean, side);
    const lines = text === null ? [] : text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
    const entry: SnapshotText = { text, digest, lines };
    this.cache.set(key, entry);
    return entry;
  }
}

interface SpanDraft {
  ownerUnitKeys: string[];
  kind: ContextSpanKind;
  side: 'old' | 'new';
  path: string;
  digest: string;
  lineStart: number;
  lineEnd: number;
  excerpt: string;
  symbol?: string;
  definitionId?: string;
  provenance: ContextSpanProvenance;
  priority: number;
  reason: string;
  estimatedTokens: number;
  truncated?: boolean;
}

interface UnresolvedDraft extends ContextUnresolved {
  ownerUnitKeys?: string[];
}

interface UnitInfo {
  unit: SymbolDiffUnit;
  key: string;
  oldPath?: string;
  newPath?: string;
  symbols: string[];
}

interface FileGraph {
  forward: Map<string, string[]>;
  reverse: Map<string, string[]>;
  files: number;
  edges: number;
  truncated: boolean;
  skipped: number;
}

function sha256(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function normalizeRel(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function isIgnoredPath(relPath: string): boolean {
  return normalizeRel(relPath).split('/').some((segment) => IGNORED_SEGMENTS.has(segment));
}

function isTestPath(relPath: string): boolean {
  const clean = normalizeRel(relPath);
  return /(^|\/)(__tests__|tests?|spec)\//i.test(clean)
    || /\.(test|spec)\.[cm]?[jt]sx?$/i.test(clean);
}

function fileRole(relPath: string): 'config' | 'schema' | 'public_contract' | undefined {
  const clean = normalizeRel(relPath);
  const base = path.posix.basename(clean).toLowerCase();
  if (/\.d\.[cm]?ts$/.test(base) || /(^|\/)(contracts?|public-api|public)(\/|\.)/i.test(clean)) {
    return 'public_contract';
  }
  if (
    /(^|\/)(schemas?|openapi|swagger|migrations?)(\/|\.)/i.test(clean)
    || /\.schema\.[^/]+$/i.test(base)
  ) {
    return 'schema';
  }
  if (
    ['tsconfig.json', 'jsconfig.json', 'package.json', '.eslintrc', '.eslintrc.json', 'eslint.config.js', 'eslint.config.mjs']
      .includes(base)
    || (/(^|\/)(config|configs)(\/|\.)/i.test(clean) && /\.(json|ya?ml|toml|[cm]?[jt]s)$/i.test(base) && !isTestPath(clean))
  ) {
    return 'config';
  }
  return undefined;
}

function unitKeyOf(unit: SymbolDiffUnit): string {
  if (unit.coverageId) return unit.coverageId;
  return `${normalizeRel(unit.file)}::${unit.symbol}${unit.part !== undefined ? `#part-${unit.part}` : ''}`;
}

function changedFilesOf(unit: SymbolDiffUnit): string[] {
  const out = [normalizeRel(unit.file)];
  if (unit.oldPath) out.push(normalizeRel(unit.oldPath));
  if (unit.newPath) out.push(normalizeRel(unit.newPath));
  return Array.from(new Set(out));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsWord(text: string, word: string): boolean {
  if (word.length < 2) return false;
  return new RegExp(`(^|[^\\w$])${escapeRegExp(word)}(?![\\w$])`).test(text);
}

function priorityFor(kind: ContextSpanKind): number {
  switch (kind) {
    case 'changed_implementation':
      return 0;
    case 'public_contract':
      return 1;
    case 'definition':
      return 2;
    case 'call_site':
      return 3;
    case 'test':
      return 4;
    case 'schema':
    case 'config':
      return 5;
  }
}

function spanTokenEstimate(span: Omit<ContextSpan, 'id' | 'groupId' | 'unitKeys' | 'estimatedTokens'>): number {
  return estimateTokens(
    `${span.kind} ${span.side} ${span.path}:${span.lineStart}-${span.lineEnd} ${span.provenance}\n${span.excerpt}`,
  );
}

function parseHunkRanges(diffText: string): Array<{
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}> {
  const out: Array<{ oldStart: number; oldCount: number; newStart: number; newCount: number }> = [];
  const regex = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(diffText)) !== null) {
    out.push({
      oldStart: Number(match[1]),
      oldCount: match[2] === undefined ? 1 : Number(match[2]),
      newStart: Number(match[3]),
      newCount: match[4] === undefined ? 1 : Number(match[4]),
    });
    if (out.length >= 20) break;
  }
  return out;
}

function contractSignatureEnd(
  lines: string[],
  lineStart: number,
  lineEnd: number,
): number {
  const maxEnd = Math.min(lineEnd, lineStart + MAX_CONTRACT_SIGNATURE_LINES - 1);
  let parenDepth = 0;
  for (let line = lineStart; line <= maxEnd; line++) {
    const text = lines[line - 1] ?? '';
    for (const char of text) {
      if (char === '(') parenDepth += 1;
      else if (char === ')') parenDepth = Math.max(0, parenDepth - 1);
    }
    if (parenDepth === 0 && (/[;{]/.test(text) || /=>/.test(text))) return line;
  }
  return maxEnd;
}

function changedHunkRanges(
  lineRange: [number, number],
  hunks: Array<{ start: number; end: number }>,
): Array<{ start: number; end: number }> {
  return hunks
    .map((hunk) => ({
      start: Math.max(lineRange[0], hunk.start),
      end: Math.min(lineRange[1], hunk.end),
    }))
    .filter((range) => range.start <= range.end);
}

function virtualGraphRoot(): string {
  const root = path.parse(process.cwd()).root || path.sep;
  return path.resolve(root, 'skannr-snapshot');
}

function toGraphAbsolute(root: string, relPath: string): string {
  return path.join(root, ...normalizeRel(relPath).split('/'));
}

function resolveGraphDep(
  dep: string,
  known: Set<string>,
): string | undefined {
  const clean = normalizeRel(dep);
  if (!clean || clean.startsWith('..')) return undefined;
  if (known.has(clean)) return clean;
  const exts = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];
  for (const ext of exts) {
    if (known.has(`${clean}${ext}`)) return `${clean}${ext}`;
  }
  for (const ext of exts) {
    const indexCandidate = `${clean}/index${ext}`;
    if (known.has(indexCandidate)) return indexCandidate;
  }
  return undefined;
}

function buildSnapshotFileGraph(
  snapshot: ReviewSnapshot,
  reader: SnapshotTextReader,
  side: 'old' | 'new',
  options: ContextPlanOptions,
  priorityFiles: string[],
): FileGraph {
  const maxGraphFiles = Math.max(1, options.maxGraphFiles ?? DEFAULT_MAX_GRAPH_FILES);
  const manifest = side === 'old' ? snapshot.manifests.old : snapshot.manifests.new;
  const priority = new Map<string, number>();
  priorityFiles.forEach((file, index) => {
    const clean = normalizeRel(file);
    if (!priority.has(clean)) priority.set(clean, index);
  });
  const eligible = manifest
    .filter((entry) => entry.type === 'blob')
    .map((entry) => normalizeRel(entry.path))
    .filter((relPath) => !isIgnoredPath(relPath))
    .filter((relPath) => TEXT_GRAPH_EXTENSIONS.has(path.posix.extname(relPath).toLowerCase()))
    .filter((relPath) => !options.includeFile || options.includeFile(relPath))
    .sort((a, b) => (priority.get(a) ?? Number.MAX_SAFE_INTEGER) - (priority.get(b) ?? Number.MAX_SAFE_INTEGER) || a.localeCompare(b));

  const graphFiles = eligible.slice(0, maxGraphFiles);
  const skipped = eligible.length - graphFiles.length;
  const root = virtualGraphRoot();
  const contents = new Map<string, string | null>();
  for (const relPath of graphFiles) {
    const abs = toGraphAbsolute(root, relPath);
    const text = reader.get(side, relPath).text;
    // Present key even for unreadable/binary files so the graph helper never
    // falls back to reading the working tree.
    contents.set(abs, text);
  }
  const absFiles = graphFiles.map((relPath) => toGraphAbsolute(root, relPath));
  const rawForward = analyzeDependencyGraph(absFiles, root, contents);
  const known = new Set(graphFiles);
  const forward = new Map<string, string[]>();
  let edges = 0;
  for (const [fileKey, deps] of rawForward.entries()) {
    const source = normalizeRel(fileKey);
    const resolved: string[] = [];
    for (const dep of deps) {
      const target = resolveGraphDep(dep, known);
      if (!target) continue;
      resolved.push(target);
    }
    const unique = Array.from(new Set(resolved)).sort();
    forward.set(source, unique);
    edges += unique.length;
  }
  const reverse = buildReverseGraph(forward);
  for (const [key, importers] of reverse.entries()) {
    reverse.set(key, Array.from(new Set(importers.map(normalizeRel))).sort());
  }
  // Record files with no imports so reverse lookups remain deterministic.
  for (const relPath of graphFiles) {
    if (!forward.has(relPath)) forward.set(relPath, []);
  }
  return {
    forward,
    reverse,
    files: graphFiles.length,
    edges,
    truncated: skipped > 0,
    skipped,
  };
}

function makeUnresolvedFromSymbolReference(
  item: UnresolvedReference,
  targetUnits: string[],
): UnresolvedDraft {
  return {
    kind: 'symbol_reference',
    target: { file: item.target.file, symbol: item.target.symbol },
    reason: item.reason,
    detail: item.detail,
    ...(item.file ? { file: item.file } : {}),
    ...(item.line !== undefined ? { line: item.line } : {}),
    ...(item.provenance ? { provenance: item.provenance } : {}),
    ...(targetUnits.length > 0 ? { ownerUnitKeys: targetUnits } : {}),
  };
}

function dedupeUnresolved(drafts: UnresolvedDraft[]): UnresolvedDraft[] {
  const map = new Map<string, UnresolvedDraft>();
  for (const draft of drafts) {
    const key = [
      draft.kind,
      draft.target.file,
      draft.target.symbol ?? '',
      draft.reason,
      draft.file ?? '',
      draft.line ?? '',
      draft.detail,
    ].join('|');
    const existing = map.get(key);
    if (existing) {
      const units = new Set([...(existing.ownerUnitKeys ?? []), ...(draft.ownerUnitKeys ?? [])]);
      existing.ownerUnitKeys = Array.from(units);
      continue;
    }
    map.set(key, { ...draft, ...(draft.ownerUnitKeys ? { ownerUnitKeys: [...draft.ownerUnitKeys] } : {}) });
  }
  return Array.from(map.values())
    .sort((a, b) => (
      a.kind.localeCompare(b.kind)
      || a.target.file.localeCompare(b.target.file)
      || (a.target.symbol ?? '').localeCompare(b.target.symbol ?? '')
      || a.reason.localeCompare(b.reason)
      || (a.file ?? '').localeCompare(b.file ?? '')
      || (a.line ?? 0) - (b.line ?? 0)
      || a.detail.localeCompare(b.detail)
    ));
}

function stripOwnerKeys(draft: UnresolvedDraft): ContextUnresolved {
  const { ownerUnitKeys: _owner, ...rest } = draft;
  void _owner;
  return rest;
}

export function selectContextForUnits(
  plan: ContextPlanResult,
  units: SymbolDiffUnit[],
  maxTokens: number,
): ContextPromptSelection {
  const keys = new Set(units.map(unitKeyOf));
  const groupIds = Array.from(new Set(
    plan.unitGroups
      .filter((entry) => keys.has(entry.unitKey))
      .map((entry) => entry.groupId),
  )).sort();
  const groupSet = new Set(groupIds);
  const candidates = plan.spans
    .filter((span) => groupSet.has(span.groupId))
    .sort(compareSpans);
  const limit = Math.max(0, maxTokens);
  const spans: ContextSpan[] = [];
  let usedTokens = 0;
  let changedTokens = 0;
  let droppedSpans = 0;
  for (const span of candidates) {
    if (usedTokens + span.estimatedTokens <= limit) {
      spans.push(span);
      usedTokens += span.estimatedTokens;
      if (span.priority === 0) changedTokens += span.estimatedTokens;
    } else {
      droppedSpans += 1;
    }
  }
  const unresolved = plan.unresolved.filter((item) => {
    if (item.groupId && groupSet.has(item.groupId)) return true;
    if (item.unitKeys && item.unitKeys.some((key) => keys.has(key))) return true;
    return !item.groupId && !item.unitKeys;
  });
  return {
    groupIds,
    spans,
    unresolved,
    maxTokens: limit,
    usedTokens,
    changedTokens,
    droppedSpans,
  };
}

/**
 * Unit-scoped context selection: include a span when it belongs to any unit in
 * the batch (shared spans are included in every batch that needs them), plus
 * global spans without unit ownership. Group membership alone never pulls
 * unrelated unit spans into a batch.
 */
export function selectUnitScopedContextForUnits(
  plan: ContextPlanResult,
  units: SymbolDiffUnit[],
  maxTokens: number,
): ContextPromptSelection {
  const keys = new Set(units.map(unitKeyOf));
  const groupIds = Array.from(new Set(
    plan.unitGroups
      .filter((entry) => keys.has(entry.unitKey))
      .map((entry) => entry.groupId),
  )).sort();
  const groupSet = new Set(groupIds);
  const candidates = plan.spans
    .filter((span) => {
      if (span.unitKeys.length > 0) return span.unitKeys.some((key) => keys.has(key));
      return true;
    })
    .sort(compareSpans);
  const limit = Math.max(0, maxTokens);
  const spans: ContextSpan[] = [];
  let usedTokens = 0;
  let changedTokens = 0;
  let droppedSpans = 0;
  for (const span of candidates) {
    if (usedTokens + span.estimatedTokens <= limit) {
      spans.push(span);
      usedTokens += span.estimatedTokens;
      if (span.priority === 0) changedTokens += span.estimatedTokens;
    } else {
      droppedSpans += 1;
    }
  }
  const unresolved = plan.unresolved.filter((item) => {
    if (item.unitKeys && item.unitKeys.length > 0) return item.unitKeys.some((key) => keys.has(key));
    if (item.groupId) return groupSet.has(item.groupId);
    return true;
  });
  return {
    groupIds,
    spans,
    unresolved,
    maxTokens: limit,
    usedTokens,
    changedTokens,
    droppedSpans,
  };
}

function compareSpans(a: ContextSpan, b: ContextSpan): number {
  return (
    a.priority - b.priority
    || a.groupId.localeCompare(b.groupId)
    || a.path.localeCompare(b.path)
    || a.side.localeCompare(b.side)
    || a.lineStart - b.lineStart
    || a.lineEnd - b.lineEnd
    || a.kind.localeCompare(b.kind)
    || a.provenance.localeCompare(b.provenance)
    || a.id.localeCompare(b.id)
  );
}

/** Build the bounded context plan for a set of snapshot review units. */
export function planReviewContext(
  snapshot: ReviewSnapshot,
  units: SymbolDiffUnit[],
  options: ContextPlanOptions = {},
): ContextPlanResult {
  const reader = new SnapshotTextReader(snapshot);
  const maxTokens = Math.max(0, options.maxTokens ?? DEFAULT_CONTEXT_MAX_TOKENS);
  const maxIndexFiles = Math.max(1, options.maxIndexFiles ?? DEFAULT_SYMBOL_INDEX_MAX_FILES);
  const maxIndexBytes = Math.max(1, options.maxIndexBytes ?? DEFAULT_SYMBOL_INDEX_MAX_BYTES);
  const maxReferences = Math.max(1, options.maxReferences ?? DEFAULT_MAX_REFERENCES);

  const unitInfos: UnitInfo[] = units.map((unit) => {
    const entry = snapshot.entryForPath(unit.file);
    const oldCandidate = unit.oldPath ?? (entry?.old.exists ? (entry.oldPath ?? entry.path) : undefined);
    const newCandidate = unit.newPath ?? (entry?.new.exists ? entry.path : undefined);
    const oldPath = oldCandidate && snapshot.hasFile(oldCandidate, 'old') ? normalizeRel(oldCandidate) : undefined;
    const newPath = newCandidate && snapshot.hasFile(newCandidate, 'new') ? normalizeRel(newCandidate) : undefined;
    return {
      unit,
      key: unitKeyOf(unit),
      ...(oldPath ? { oldPath } : {}),
      ...(newPath ? { newPath } : {}),
      symbols: unit.symbol && unit.symbol !== '<file>' ? [unit.symbol] : [],
    };
  });

  const changedPaths = Array.from(new Set(unitInfos.flatMap((info) => changedFilesOf(info.unit)))).sort();
  const includeFile = options.includeFile;

  const spanDrafts: SpanDraft[] = [];
  const unresolvedDrafts: UnresolvedDraft[] = [];

  const addSpan = (params: {
    ownerUnitKey: string;
    kind: ContextSpanKind;
    side: 'old' | 'new';
    path: string;
    digest?: string;
    lineStart: number;
    lineEnd: number;
    excerpt?: string;
    symbol?: string;
    definitionId?: string;
    provenance: ContextSpanProvenance;
    reason: string;
    priority?: number;
    maxLines?: number;
  }): void => {
    const relPath = normalizeRel(params.path);
    if (includeFile && !includeFile(relPath)) return;
    const snap = reader.get(params.side, relPath);
    if (snap.text === null || snap.lines.length === 0) {
      unresolvedDrafts.push({
        ownerUnitKeys: [params.ownerUnitKey],
        kind: 'context_source',
        target: { file: relPath, ...(params.symbol ? { symbol: params.symbol } : {}) },
        reason: 'unreadable',
        detail: `Snapshot ${params.side} side of ${relPath} is missing, binary or not readable text.`,
        file: relPath,
        provenance: params.provenance,
      });
      return;
    }
    const total = snap.lines.length;
    const start = Math.max(1, Math.min(params.lineStart, total));
    const maxLines = params.maxLines ?? MAX_SPAN_LINES;
    const requestedEnd = Math.max(start, Math.min(params.lineEnd, total));
    const end = Math.max(start, Math.min(requestedEnd, start + maxLines - 1));
    const truncated = end < requestedEnd;
    const excerpt = params.excerpt
      ? params.excerpt.replace(/\r\n/g, '\n').split('\n').slice(0, maxLines).join('\n')
      : snap.lines.slice(start - 1, end).join('\n');
    if (!excerpt.trim()) return;
    const kind = params.kind;
    const priority = params.priority ?? priorityFor(kind);
    const draft: Omit<ContextSpan, 'id' | 'groupId' | 'unitKeys' | 'estimatedTokens'> = {
      kind,
      side: params.side,
      path: relPath,
      digest: params.digest || snap.digest,
      lineStart: start,
      lineEnd: end,
      excerpt,
      ...(params.symbol ? { symbol: params.symbol } : {}),
      ...(params.definitionId ? { definitionId: params.definitionId } : {}),
      provenance: params.provenance,
      priority,
      reason: params.reason,
      ...(truncated ? { truncated: true } : {}),
    };
    spanDrafts.push({
      ownerUnitKeys: [params.ownerUnitKey],
      ...draft,
      estimatedTokens: spanTokenEstimate(draft),
    });
  };

  // 1. Changed implementation spans from captured old/new snapshot ranges.
  for (const info of unitInfos) {
    const { unit, key } = info;
    const symbol = unit.symbol && unit.symbol !== '<file>' ? unit.symbol : undefined;
    const hunkRanges = parseHunkRanges(unit.diffText);
    if (info.oldPath) {
      if (unit.oldLineRange) {
        const lineRange: [number, number] = [unit.oldLineRange[0], unit.oldLineRange[1]];
        const sideHunks = changedHunkRanges(
          lineRange,
          hunkRanges
            .filter((range) => range.oldCount > 0)
            .map((range) => ({ start: range.oldStart, end: range.oldStart + range.oldCount - 1 })),
        );
        if (lineRange[1] - lineRange[0] + 1 > MAX_SPAN_LINES && sideHunks.length > 0) {
          for (const range of sideHunks) {
            addSpan({
              ownerUnitKey: key,
              kind: 'changed_implementation',
              side: 'old',
              path: info.oldPath,
              lineStart: range.start,
              lineEnd: range.end,
              symbol,
              provenance: 'snapshot',
              reason: `changed hunk within long ${unit.changeType} implementation on old snapshot side`,
              maxLines: 80,
            });
          }
        } else {
          addSpan({
            ownerUnitKey: key,
            kind: 'changed_implementation',
            side: 'old',
            path: info.oldPath,
            lineStart: lineRange[0],
            lineEnd: lineRange[1],
            symbol,
            provenance: 'snapshot',
            reason: `changed ${unit.changeType} implementation on old snapshot side`,
          });
        }
      } else if (hunkRanges.length > 0) {
        for (const range of hunkRanges) {
          if (range.oldCount <= 0) continue;
          addSpan({
            ownerUnitKey: key,
            kind: 'changed_implementation',
            side: 'old',
            path: info.oldPath,
            lineStart: range.oldStart,
            lineEnd: range.oldStart + range.oldCount - 1,
            symbol,
            provenance: 'snapshot',
            reason: `changed hunk on old snapshot side`,
            maxLines: 80,
          });
        }
      } else {
        unresolvedDrafts.push({
          ownerUnitKeys: [key],
          kind: 'context_source',
          target: { file: info.oldPath, ...(symbol ? { symbol } : {}) },
          reason: 'missing_range',
          detail: `No old-side line range could be derived for ${unit.file}::${unit.symbol}.`,
          file: info.oldPath,
        });
      }
    }
    if (info.newPath) {
      if (unit.newLineRange) {
        const lineRange: [number, number] = [unit.newLineRange[0], unit.newLineRange[1]];
        const sideHunks = changedHunkRanges(
          lineRange,
          hunkRanges
            .filter((range) => range.newCount > 0)
            .map((range) => ({ start: range.newStart, end: range.newStart + range.newCount - 1 })),
        );
        if (lineRange[1] - lineRange[0] + 1 > MAX_SPAN_LINES && sideHunks.length > 0) {
          for (const range of sideHunks) {
            addSpan({
              ownerUnitKey: key,
              kind: 'changed_implementation',
              side: 'new',
              path: info.newPath,
              lineStart: range.start,
              lineEnd: range.end,
              symbol,
              provenance: 'snapshot',
              reason: `changed hunk within long ${unit.changeType} implementation on new snapshot side`,
              maxLines: 80,
            });
          }
        } else {
          addSpan({
            ownerUnitKey: key,
            kind: 'changed_implementation',
            side: 'new',
            path: info.newPath,
            lineStart: lineRange[0],
            lineEnd: lineRange[1],
            symbol,
            provenance: 'snapshot',
            reason: `changed ${unit.changeType} implementation on new snapshot side`,
          });
        }
      } else if (hunkRanges.length > 0) {
        for (const range of hunkRanges) {
          if (range.newCount <= 0) continue;
          addSpan({
            ownerUnitKey: key,
            kind: 'changed_implementation',
            side: 'new',
            path: info.newPath,
            lineStart: range.newStart,
            lineEnd: range.newStart + range.newCount - 1,
            symbol,
            provenance: 'snapshot',
            reason: `changed hunk on new snapshot side`,
            maxLines: 80,
          });
        }
      } else {
        unresolvedDrafts.push({
          ownerUnitKeys: [key],
          kind: 'context_source',
          target: { file: info.newPath, ...(symbol ? { symbol } : {}) },
          reason: 'missing_range',
          detail: `No new-side line range could be derived for ${unit.file}::${unit.symbol}.`,
          file: info.newPath,
        });
      }
    }
    // If the changed file is itself config/schema/public contract, record the
    // changed range with its role kind too (changed-code priority).
    for (const [side, relPath] of [['old', info.oldPath], ['new', info.newPath]] as const) {
      if (!relPath) continue;
      const role = fileRole(relPath);
      if (!role) continue;
      const spanRange = side === 'old' ? unit.oldLineRange : unit.newLineRange;
      const ranges = spanRange
        ? [{ start: spanRange[0], end: spanRange[1] }]
        : hunkRanges
          .map((range) => side === 'old'
            ? { start: range.oldStart, end: range.oldStart + range.oldCount - 1 }
            : { start: range.newStart, end: range.newStart + range.newCount - 1 })
          .filter((range) => range.end >= range.start);
      for (const range of ranges) {
        addSpan({
          ownerUnitKey: key,
          kind: role,
          side,
          path: relPath,
          lineStart: range.start,
          lineEnd: range.end,
          symbol,
          provenance: 'snapshot',
          reason: `changed ${role} file on ${side} snapshot side`,
          priority: 0,
          maxLines: 80,
        });
      }
    }
  }

  // 2. Resolve symbol references on both snapshot sides for changed symbols.
  const targetsBySide: Record<'old' | 'new', Map<string, SymbolReferenceTarget>> = {
    old: new Map(),
    new: new Map(),
  };
  const targetUnitsBySide: Record<'old' | 'new', Map<string, Set<string>>> = {
    old: new Map(),
    new: new Map(),
  };
  for (const info of unitInfos) {
    if (info.symbols.length === 0) continue;
    for (const symbol of info.symbols) {
      if (info.oldPath) {
        const key = `${info.oldPath}::${symbol}`;
        targetsBySide.old.set(key, { file: info.oldPath, symbol, side: 'old' });
        const set = targetUnitsBySide.old.get(key) ?? new Set<string>();
        set.add(info.key);
        targetUnitsBySide.old.set(key, set);
      }
      if (info.newPath) {
        const key = `${info.newPath}::${symbol}`;
        targetsBySide.new.set(key, { file: info.newPath, symbol, side: 'new' });
        const set = targetUnitsBySide.new.get(key) ?? new Set<string>();
        set.add(info.key);
        targetUnitsBySide.new.set(key, set);
      }
    }
  }

  const sideResults: Partial<Record<'old' | 'new', SymbolReferenceResult>> = {};
  const indexUsage: ContextIndexUsage[] = [];
  const allDefinitions = new Map<string, SymbolDefinition>();
  for (const side of ['old', 'new'] as const) {
    const targets = Array.from(targetsBySide[side].values()).sort((a, b) => a.file.localeCompare(b.file) || a.symbol.localeCompare(b.symbol));
    if (targets.length === 0) continue;
    const result = resolveSymbolReferences(snapshot, targets, {
      side,
      priorityFiles: changedPaths,
      ...(includeFile ? { includeFile } : {}),
      maxFiles: maxIndexFiles,
      maxBytes: maxIndexBytes,
      maxReferences,
    });
    sideResults[side] = result;
    indexUsage.push({
      side,
      indexedFiles: result.indexedFiles,
      indexedBytes: result.indexedBytes,
      skippedFiles: result.skippedFiles,
      skippedCount: result.skippedCount,
      truncated: result.truncated,
      ...(result.configPath ? { configPath: result.configPath } : {}),
      ...(result.configError ? { configError: result.configError } : {}),
      cache: result.cache,
    });
    for (const def of result.definitions) allDefinitions.set(def.id, def);

    for (const resolution of result.targetResolutions) {
      const targetKey = `${resolution.file}::${resolution.symbol}`;
      const owners = Array.from(targetUnitsBySide[side].get(targetKey) ?? []);
      if (owners.length === 0) continue;
      const defIds = new Set(resolution.definitionIds);
      const defs = result.definitions.filter((def) => defIds.has(def.id));
      for (const def of defs) {
        for (const declaration of def.declarations) {
          for (const owner of owners) {
            addSpan({
              ownerUnitKey: owner,
              kind: 'definition',
              side,
              path: declaration.path,
              digest: declaration.digest,
              lineStart: declaration.lineStart,
              lineEnd: declaration.lineEnd,
              excerpt: declaration.excerpt,
              symbol: def.symbol,
              definitionId: def.id,
              provenance: 'resolved',
              reason: `resolved ${def.kind} declaration for ${def.qualifiedName}`,
            });
            const exported = /^\s*export\b/m.test(declaration.excerpt);
            if (exported) {
              const snap = reader.get(side, declaration.path);
              const signatureEnd = def.kind === 'FunctionDeclaration' || def.kind === 'MethodDeclaration' || def.kind === 'VariableDeclaration'
                ? contractSignatureEnd(snap.lines, declaration.lineStart, declaration.lineEnd)
                : declaration.lineEnd;
              const signatureExcerpt = snap.lines
                .slice(declaration.lineStart - 1, signatureEnd)
                .join('\n');
              addSpan({
                ownerUnitKey: owner,
                kind: 'public_contract',
                side,
                path: declaration.path,
                digest: declaration.digest,
                lineStart: declaration.lineStart,
                lineEnd: signatureEnd,
                excerpt: signatureExcerpt,
                symbol: def.symbol,
                definitionId: def.id,
                provenance: 'resolved',
                reason: `exported ${def.kind} public contract for ${def.qualifiedName}`,
              });
            }
          }
        }
      }
    }

    for (const ref of result.references) {
      if (ref.kind === 'import' || ref.kind === 'export') continue;
      const targetKey = `${normalizeRel(ref.target.file)}::${ref.target.symbol}`;
      const owners = Array.from(targetUnitsBySide[side].get(targetKey) ?? []);
      if (owners.length === 0) continue;
      const test = isTestPath(ref.file);
      const kind: ContextSpanKind = test ? 'test' : 'call_site';
      for (const owner of owners) {
        addSpan({
          ownerUnitKey: owner,
          kind,
          side: ref.side,
          path: ref.snapshot.path,
          digest: ref.snapshot.digest,
          lineStart: ref.snapshot.lineStart,
          lineEnd: ref.snapshot.lineEnd,
          excerpt: ref.snapshot.excerpt,
          symbol: ref.target.symbol,
          definitionId: ref.targetId,
          provenance: ref.provenance,
          reason: `${test ? 'test' : 'downstream'} ${ref.kind} reference to ${ref.target.file}::${ref.target.symbol}${ref.callerSymbol ? ` from ${ref.callerSymbol}` : ''}`,
        });
      }
    }

    for (const unresolved of result.unresolved) {
      const targetKey = `${normalizeRel(unresolved.target.file)}::${unresolved.target.symbol}`;
      const owners = Array.from(targetUnitsBySide[side].get(targetKey) ?? []);
      unresolvedDrafts.push(makeUnresolvedFromSymbolReference(unresolved, owners));
    }
  }

  // 3. File dependency graph (both sides, snapshot contents only) as map/fallback.
  const graphOld = buildSnapshotFileGraph(snapshot, reader, 'old', options, changedPaths);
  const graphNew = buildSnapshotFileGraph(snapshot, reader, 'new', options, changedPaths);
  const graphs: Record<'old' | 'new', FileGraph> = { old: graphOld, new: graphNew };
  if (graphNew.truncated) {
    unresolvedDrafts.push({
      kind: 'file_graph',
      target: { file: '' },
      reason: 'budget',
      detail: `File graph indexed ${graphNew.files} file(s) and skipped ${graphNew.skipped} file(s) at maxGraphFiles=${options.maxGraphFiles ?? DEFAULT_MAX_GRAPH_FILES}.`,
      provenance: 'heuristic',
    });
  }
  if (graphOld.truncated) {
    unresolvedDrafts.push({
      kind: 'file_graph',
      target: { file: '' },
      reason: 'budget',
      detail: `Old-side file graph indexed ${graphOld.files} file(s) and skipped ${graphOld.skipped} file(s) at maxGraphFiles=${options.maxGraphFiles ?? DEFAULT_MAX_GRAPH_FILES}.`,
      provenance: 'heuristic',
    });
  }

  // 4. Related configs/schema/public-contract dependencies via the snapshot graph.
  for (const info of unitInfos) {
    const sides: Array<{ side: 'old' | 'new'; path?: string }> = [
      { side: 'old', ...(info.oldPath ? { path: info.oldPath } : {}) },
      { side: 'new', ...(info.newPath ? { path: info.newPath } : {}) },
    ];
    for (const { side, path: changedPath } of sides) {
      if (!changedPath) continue;
      const graph = graphs[side];
      const related = new Set<string>();
      for (const dep of graph.forward.get(changedPath) ?? []) related.add(dep);
      for (const importer of graph.reverse.get(changedPath) ?? []) related.add(importer);
      for (const relatedPath of Array.from(related).sort()) {
        const role = fileRole(relatedPath);
        if (!role) continue;
        if (isTestPath(relatedPath)) continue;
        if (role === 'public_contract' && relatedPath === changedPath) continue;
        const snap = reader.get(side, relatedPath);
        if (snap.text === null || snap.lines.length === 0) continue;
        const lineEnd = Math.min(snap.lines.length, MAX_DEPENDENCY_LINES);
        addSpan({
          ownerUnitKey: info.key,
          kind: role,
          side,
          path: relatedPath,
          lineStart: 1,
          lineEnd,
          symbol: info.symbols[0],
          provenance: 'snapshot',
          reason: `directly related ${role} file via snapshot dependency graph`,
        });
      }
    }
  }

  // 5. Heuristic test file scan through the snapshot reverse graph for tests
  // that are not discovered by symbol resolution (labeled heuristic).
  const scannedTestFiles = new Set<string>();
  for (const info of unitInfos) {
    const symbol = info.symbols[0];
    if (!symbol) continue;
    for (const side of ['old', 'new'] as const) {
      const changedPath = side === 'old' ? info.oldPath : info.newPath;
      if (!changedPath) continue;
      const graph = graphs[side];
      const importers = graph.reverse.get(changedPath) ?? [];
      for (const importer of importers) {
        if (!isTestPath(importer)) continue;
        if (includeFile && !includeFile(importer)) continue;
        const scanKey = `${side}:${importer}:${symbol}`;
        if (scannedTestFiles.has(scanKey)) continue;
        scannedTestFiles.add(scanKey);
        const snap = reader.get(side, importer);
        if (snap.text === null) continue;
        const matches = snap.lines
          .map((line, index) => ({ line, number: index + 1 }))
          .filter((entry) => !/^\s*(?:import|export)\b/.test(entry.line))
          .filter((entry) => containsWord(entry.line, symbol))
          .slice(0, MAX_TEST_MATCH_LINES);
        if (matches.length === 0) continue;
        for (const match of matches) {
          addSpan({
            ownerUnitKey: info.key,
            kind: 'test',
            side,
            path: importer,
            lineStart: match.number,
            lineEnd: match.number,
            symbol,
            provenance: 'heuristic',
            reason: `heuristic file-graph test reference to ${symbol}`,
          });
        }
        unresolvedDrafts.push({
          ownerUnitKeys: [info.key],
          kind: 'context_source',
          target: { file: changedPath, symbol },
          reason: 'heuristic_fallback',
          detail: `Test context in ${importer} was located via the heuristic snapshot file graph rather than symbol resolution.`,
          file: importer,
          provenance: 'heuristic',
        });
      }
    }
  }

  // Group units that share a resolved contract (including contract symbols
  // mentioned in their changed signatures/diffs).
  const unitKeys = unitInfos.map((info) => info.key).sort();
  const parent = new Map<string, string>();
  for (const key of unitKeys) parent.set(key, key);
  const find = (key: string): string => {
    let current = key;
    while (parent.get(current) !== current) {
      const next = parent.get(current)!;
      parent.set(current, parent.get(next) ?? next);
      current = next;
    }
    return current;
  };
  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    if (ra < rb) parent.set(rb, ra);
    else parent.set(ra, rb);
  };

  const unitContracts = new Map<string, Set<string>>();
  const contractUnits = new Map<string, Set<string>>();
  for (const info of unitInfos) {
    const contracts = new Set<string>();
    const sideForInfo: Array<{ side: 'old' | 'new'; path?: string }> = [
      { side: 'old', ...(info.oldPath ? { path: info.oldPath } : {}) },
      { side: 'new', ...(info.newPath ? { path: info.newPath } : {}) },
    ];
    for (const { side, path: filePath } of sideForInfo) {
      if (!filePath) continue;
      for (const symbol of info.symbols) {
        const targetKey = `${filePath}::${symbol}`;
        const result = sideResults[side];
        if (!result) continue;
        const resolution = result.targetResolutions.find(
          (item) => `${normalizeRel(item.file)}::${item.symbol}` === targetKey,
        );
        if (!resolution) continue;
        for (const id of resolution.definitionIds) contracts.add(id);
      }
    }
    const unitText = [info.unit.oldSignature, info.unit.newSignature, info.unit.diffText]
      .filter((value): value is string => typeof value === 'string' && value.length > 0)
      .join('\n');
    for (const def of allDefinitions.values()) {
      if (containsWord(unitText, def.symbol)) contracts.add(def.id);
    }
    unitContracts.set(info.key, contracts);
    for (const contractId of contracts) {
      const set = contractUnits.get(contractId) ?? new Set<string>();
      set.add(info.key);
      contractUnits.set(contractId, set);
    }
  }
  for (const set of contractUnits.values()) {
    const list = Array.from(set).sort();
    for (let i = 1; i < list.length; i++) union(list[0], list[i]);
  }

  const clusters = new Map<string, string[]>();
  for (const key of unitKeys) {
    const root = find(key);
    const list = clusters.get(root) ?? [];
    list.push(key);
    clusters.set(root, list);
  }
  const unitGroupMap = new Map<string, string>();
  const clusterContracts = new Map<string, string[]>();
  for (const list of clusters.values()) {
    const contracts = Array.from(new Set(list.flatMap((key) => Array.from(unitContracts.get(key) ?? [])))).sort();
    const sortedUnits = [...list].sort();
    const groupId = contracts.length > 0 ? `contract:${contracts[0]}` : `unit:${sortedUnits[0]}`;
    for (const unitKey of sortedUnits) unitGroupMap.set(unitKey, groupId);
    clusterContracts.set(groupId, contracts);
  }

  // Finalize spans with stable group IDs and deterministic dedup/IDs.
  const groupsCount = Math.max(1, clusters.size);
  const finalizedSpanMap = new Map<string, ContextSpan>();
  for (const draft of spanDrafts) {
    const groupId = unitGroupMap.get(draft.ownerUnitKeys[0]) ?? `unit:${draft.ownerUnitKeys[0]}`;
    const key = [
      groupId,
      draft.kind,
      draft.side,
      draft.path,
      draft.lineStart,
      draft.lineEnd,
      draft.provenance,
    ].join('|');
    const id = `${groupId}:${draft.kind}:${draft.side}:${draft.path}:${draft.lineStart}-${draft.lineEnd}:${draft.provenance}`;
    const existing = finalizedSpanMap.get(key);
    if (existing) {
      const owners = Array.from(new Set([...existing.unitKeys, ...draft.ownerUnitKeys])).sort();
      existing.unitKeys = owners;
      continue;
    }
    finalizedSpanMap.set(key, {
      id,
      groupId,
      unitKeys: Array.from(new Set(draft.ownerUnitKeys)).sort(),
      kind: draft.kind,
      side: draft.side,
      path: draft.path,
      digest: draft.digest,
      lineStart: draft.lineStart,
      lineEnd: draft.lineEnd,
      excerpt: draft.excerpt,
      ...(draft.symbol ? { symbol: draft.symbol } : {}),
      ...(draft.definitionId ? { definitionId: draft.definitionId } : {}),
      provenance: draft.provenance,
      priority: draft.priority,
      reason: draft.reason,
      estimatedTokens: draft.estimatedTokens,
      ...(draft.truncated ? { truncated: true } : {}),
    });
  }

  const allSpans = Array.from(finalizedSpanMap.values()).sort(compareSpans);
  const maxSpans = Math.max(
    1,
    options.maxSpans ?? Math.min(MAX_TOTAL_SPANS, Math.max(MAX_SPANS_PER_GROUP, groupsCount * 8)),
  );
  const kept: ContextSpan[] = [];
  const spansPerGroup = new Map<string, number>();
  let usedTokens = 0;
  let changedTokens = 0;
  let droppedTokens = 0;
  const dropped: DroppedContextSpan[] = [];
  for (const span of allSpans) {
    const groupCount = spansPerGroup.get(span.groupId) ?? 0;
    if (
      kept.length < maxSpans
      && groupCount < MAX_SPANS_PER_GROUP
      && usedTokens + span.estimatedTokens <= maxTokens
    ) {
      kept.push(span);
      spansPerGroup.set(span.groupId, groupCount + 1);
      usedTokens += span.estimatedTokens;
      if (span.priority === 0) changedTokens += span.estimatedTokens;
    } else {
      droppedTokens += span.estimatedTokens;
      if (dropped.length < MAX_DROPPED_REPORT) {
        dropped.push({
          path: span.path,
          side: span.side,
          lineStart: span.lineStart,
          lineEnd: span.lineEnd,
          kind: span.kind,
          provenance: span.provenance,
          estimatedTokens: span.estimatedTokens,
          reason: 'budget',
        });
      }
    }
  }
  if (dropped.length > 0 || allSpans.length > kept.length) {
    const droppedCount = allSpans.length - kept.length;
    unresolvedDrafts.push({
      kind: 'budget',
      target: { file: '' },
      reason: 'budget',
      detail: `Context budget maxTokens=${maxTokens}, maxSpans=${maxSpans}, maxSpansPerGroup=${MAX_SPANS_PER_GROUP} retained ${kept.length} span(s) and dropped ${droppedCount} span(s).`,
    });
  }

  const groups: ContextGroup[] = Array.from(clusters.values()).map((list) => {
    const sortedUnits = [...list].sort();
    const groupId = unitGroupMap.get(sortedUnits[0])!;
    const groupSpans = kept.filter((span) => span.groupId === groupId);
    return {
      id: groupId,
      unitKeys: sortedUnits,
      contractIds: clusterContracts.get(groupId) ?? [],
      symbols: Array.from(new Set(
        unitInfos
          .filter((info) => sortedUnits.includes(info.key))
          .flatMap((info) => info.symbols),
      )).sort(),
      changedFiles: Array.from(new Set(
        unitInfos
          .filter((info) => sortedUnits.includes(info.key))
          .flatMap((info) => changedFilesOf(info.unit)),
      )).sort(),
      spanIds: groupSpans.map((span) => span.id).sort(),
    };
  }).sort((a, b) => a.id.localeCompare(b.id));

  // Finalize unresolved entries with group ids where known.
  const unresolvedFinal: ContextUnresolved[] = dedupeUnresolved(unresolvedDrafts).map((draft) => {
    const unitsForEntry = draft.ownerUnitKeys ?? [];
    const groupIds = Array.from(new Set(
      unitsForEntry
        .map((key) => unitGroupMap.get(key))
        .filter((value): value is string => Boolean(value)),
    )).sort();
    return {
      ...stripOwnerKeys(draft),
      ...(groupIds.length > 0 ? { groupId: groupIds[0] } : {}),
      ...(unitsForEntry.length > 0 ? { unitKeys: [...unitsForEntry].sort() } : {}),
    };
  });
  let unresolved = unresolvedFinal;
  if (unresolved.length > MAX_UNRESOLVED) {
    const omitted = unresolved.length - MAX_UNRESOLVED;
    unresolved = unresolved.slice(0, MAX_UNRESOLVED);
    unresolved.push({
      kind: 'budget',
      target: { file: '' },
      reason: 'budget',
      detail: `Unresolved report capped at ${MAX_UNRESOLVED} entries; ${omitted} omitted.`,
    });
  }

  const fileGraph: ContextFileGraphUsage = {
    files: graphNew.files + graphOld.files,
    edges: graphNew.edges + graphOld.edges,
    truncated: graphNew.truncated || graphOld.truncated,
    skipped: graphNew.skipped + graphOld.skipped,
  };

  return {
    version: CONTEXT_PLAN_VERSION,
    maxTokens,
    groups,
    spans: kept,
    unresolved,
    budget: {
      maxTokens,
      usedTokens,
      changedTokens,
      spansRequested: allSpans.length,
      spansRetrieved: kept.length,
      droppedSpans: allSpans.length - kept.length,
      droppedTokens,
      truncated: allSpans.length > kept.length,
      dropped,
    },
    index: indexUsage,
    fileGraph,
    unitGroups: unitKeys.map((unitKey) => ({ unitKey, groupId: unitGroupMap.get(unitKey)! })),
    truncated: allSpans.length > kept.length || (sideResults.old?.truncated ?? false) || (sideResults.new?.truncated ?? false),
  };
}

/** Build report metadata from a context plan and optional delivered prompt usage. */
export function toRetrievalMetadata(
  plan: ContextPlanResult,
  prompt?: RetrievalPromptUsage,
): ContextRetrievalMetadata {
  return {
    version: plan.version,
    groups: plan.groups,
    spans: plan.spans,
    unresolved: plan.unresolved,
    budget: plan.budget,
    index: plan.index,
    fileGraph: plan.fileGraph,
    ...(prompt ? { prompt } : {}),
  };
}
