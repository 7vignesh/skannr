/**
 * Complete snapshot diff inventory (#123).
 *
 * Every textual hunk in a review snapshot is parsed and assigned to either:
 * - one or more symbol units (using parsed symbol ranges and old/new mapping),
 * - a file-level fallback unit for config/migration/top-level/unparsed changes,
 * - or an explicit exclusion reason (binary, environment, documentation, scan
 *   exclusions from #40/#45).
 *
 * Large units are split into parts with overlapping rows so the provider never
 * silently truncates a late change. Coverage tracks reviewed, excluded(reason)
 * and incomplete inputs and counts delivered/completed units, not correctness.
 */

import * as path from 'path';
import ignore from 'ignore';
import { getAdapter } from '../../languages/registry';
import type { CodeSymbol, LanguageAdapter } from '../../languages/LanguageAdapter';
import { DEFAULT_EXCLUDES, createExcludeMatcher } from '../../scanner';
import { symbolSpans } from '../symbol-diff';
import type { SourceFilter } from '../source-filter';
import type {
  CoverageExcluded,
  CoverageHunk,
  CoverageIncomplete,
  CoverageReviewedUnit,
  ReviewCoverage,
  SymbolDiffUnit,
} from '../types';
import type { ReviewSnapshot, SnapshotFileEntry, SnapshotFileSide } from './snapshot';

const CONTEXT_ROWS = 3;
export const DEFAULT_MAX_UNIT_DIFF_LINES = 80;
export const DEFAULT_OVERLAP_LINES = 6;

const DOCUMENTATION_EXTENSIONS = new Set([
  '.md',
  '.markdown',
  '.mdx',
  '.rst',
  '.txt',
  '.adoc',
]);

const BUILTIN_IGNORES = [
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
  '*.min.js',
  '*.bundle.js',
  '*.pyc',
  '*.pyo',
  '.git',
];

export type HunkRowKind = 'context' | 'add' | 'del' | 'meta';

export interface DiffHunkRow {
  kind: HunkRowKind;
  /** Raw unified-diff row including its prefix. */
  text: string;
  oldBefore: number;
  newBefore: number;
  oldLine?: number;
  newLine?: number;
}

export interface DiffHunk {
  id: string;
  file: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  section: string;
  rows: DiffHunkRow[];
}

export interface ParsedPatch {
  headerLines: string[];
  hunks: DiffHunk[];
}

export interface InventoryOptions {
  /** Max rows in one rendered unit part before splitting (default 80). */
  maxDiffLines?: number;
  /** Overlapping rows between consecutive parts of a split hunk (default 6). */
  overlapLines?: number;
  /** Review-profile source filter; excluded files are recorded as coverage exclusions. */
  sourceFilter?: SourceFilter;
}

export interface InventoryHunk {
  id: string;
  file: string;
  oldPath?: string;
  excludedReason?: string;
  unitIds: string[];
}

export interface InventoryUnitRecord {
  unitId: string;
  unit: SymbolDiffUnit;
  hunkIds: string[];
  file: string;
  oldPath?: string;
  symbol: string;
  kind: 'symbol' | 'file';
  changeType: SymbolDiffUnit['changeType'];
  part: number;
  parts: number;
}

export interface ReviewInventory {
  units: SymbolDiffUnit[];
  hunks: InventoryHunk[];
  unitRecords: InventoryUnitRecord[];
  excluded: CoverageExcluded[];
}

export interface CoverageOutcome {
  delivered: Set<string>;
  /** Reason per unit id, or `*` as a default for every undelivered unit. */
  incompleteReasons?: Map<string, string>;
}

interface ResolvedSymbolSpan {
  name: string;
  kind: CodeSymbol['kind'];
  start: number;
  end: number;
}

interface SymbolBucket {
  name: string;
  kind: CodeSymbol['kind'];
  changeType: SymbolDiffUnit['changeType'];
  oldRange?: [number, number];
  newRange?: [number, number];
  refs: Array<{ hunkIndex: number; rowIndex: number }>;
}

interface RowRef {
  hunkIndex: number;
  rowIndex: number;
}

interface Fragment {
  hunkId: string;
  rows: DiffHunkRow[];
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/** Parse one file's unified patch into its header and line-numbered hunks. */
export function parseUnifiedPatch(file: string, patch: string): ParsedPatch {
  const lines = patch.replace(/\r?\n$/, '').split('\n');
  const headerLines: string[] = [];
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | undefined;
  let oldLine = 0;
  let newLine = 0;

  for (const line of lines) {
    const m = line.match(HUNK_RE);
    if (m) {
      const oldStart = parseInt(m[1], 10);
      const oldCount = m[2] === undefined ? 1 : parseInt(m[2], 10);
      const newStart = parseInt(m[3], 10);
      const newCount = m[4] === undefined ? 1 : parseInt(m[4], 10);
      current = {
        id: `${file}#hunk-${hunks.length + 1}`,
        file,
        oldStart,
        oldCount,
        newStart,
        newCount,
        section: m[5] ?? '',
        rows: [],
      };
      hunks.push(current);
      oldLine = oldCount === 0 ? oldStart + 1 : oldStart;
      newLine = newCount === 0 ? newStart + 1 : newStart;
      continue;
    }
    if (!current) {
      if (line !== '') headerLines.push(line);
      continue;
    }
    if (line === '') continue;
    const prefix = line[0];
    if (prefix === '\\') {
      current.rows.push({
        kind: 'meta',
        text: line,
        oldBefore: oldLine,
        newBefore: newLine,
      });
    } else if (prefix === '+') {
      current.rows.push({
        kind: 'add',
        text: line,
        oldBefore: oldLine,
        newBefore: newLine,
        newLine,
      });
      newLine++;
    } else if (prefix === '-') {
      current.rows.push({
        kind: 'del',
        text: line,
        oldBefore: oldLine,
        newBefore: newLine,
        oldLine,
      });
      oldLine++;
    } else {
      // Context rows start with a space (including blank source lines).
      current.rows.push({
        kind: 'context',
        text: line,
        oldBefore: oldLine,
        newBefore: newLine,
        oldLine,
        newLine,
      });
      oldLine++;
      newLine++;
    }
  }

  return { headerLines, hunks };
}

function lastLineOf(content: string): number {
  return content.replace(/\r?\n$/, '').split('\n').length;
}

function labelMatchesSymbol(label: string, sym: CodeSymbol): boolean {
  if (label === sym.name) return true;
  if (label === `${sym.kind} ${sym.name}`) return true;
  if (label.startsWith(`${sym.kind} `) && label.slice(sym.kind.length + 1) === sym.name) return true;
  if (label.endsWith(` ${sym.name}`)) return true;
  if (label.endsWith(`.${sym.name}`)) return true;
  return false;
}

function resolveSymbolSpans(
  symbols: CodeSymbol[],
  content: string | null,
  adapter: LanguageAdapter,
  absPath: string,
): ResolvedSymbolSpan[] {
  const real = symbols.filter((s) => s.kind !== 'export');
  if (real.length === 0) return [];

  const lastLine = content !== null ? lastLineOf(content) : Infinity;
  const fallbackSpans = symbolSpans(symbols);
  const fallback = new Map<string, [number, number]>();
  for (const [i, span] of fallbackSpans.entries()) {
    const isLast = i === fallbackSpans.length - 1;
    const end = isLast ? Math.max(span.end, lastLine) : span.end;
    fallback.set(span.sym.name, [span.start, end]);
  }

  let lineRanges: Array<{ symbol: string; start: number; end: number }> = [];
  if (content !== null) {
    try {
      lineRanges = adapter.generateSkeleton(content, absPath).lineRanges ?? [];
    } catch {
      lineRanges = [];
    }
  }

  return real.map((sym) => {
    const exactLabel = `${sym.kind} ${sym.name}`;
    const exact = lineRanges.find((r) => r.symbol === exactLabel)
      ?? (sym.kind === 'variable'
        ? lineRanges.find(
            (r) =>
              r.symbol.endsWith(` ${sym.name}`) &&
              /^(const|let|var|static)\b/.test(r.symbol),
          )
        : undefined);
    const covering = lineRanges.find(
      (r) =>
        labelMatchesSymbol(r.symbol, sym) &&
        (r.start === sym.line || (r.start <= sym.line && r.end >= sym.line)),
    );
    const suffixMatch = lineRanges.find((r) => labelMatchesSymbol(r.symbol, sym));
    const hit = exact ?? covering ?? suffixMatch;
    const range = hit
      ? ([hit.start, hit.end] as [number, number])
      : fallback.get(sym.name) ?? ([sym.line, sym.line] as [number, number]);
    return { name: sym.name, kind: sym.kind, start: range[0], end: range[1] };
  });
}

interface AnalyzerConfigLike {
  exclude?: string[];
}

function snapshotAnalyzerConfig(snapshot: ReviewSnapshot): AnalyzerConfigLike {
  const raw = snapshot.readFile('code-analyzer.config.json', 'new')
    ?? snapshot.readFile('code-analyzer.config.json', 'old');
  if (!raw) return {};
  try {
    return JSON.parse(raw) as AnalyzerConfigLike;
  } catch {
    return {};
  }
}

interface ExclusionScope {
  configExcluded: (rel: string) => boolean;
  defaultExcluded: (rel: string) => boolean;
  gitignored: (rel: string) => boolean;
}

function buildExclusionScope(snapshot: ReviewSnapshot): ExclusionScope {
  const config = snapshotAnalyzerConfig(snapshot);
  const gitignoreRaw = snapshot.readFile('.gitignore', 'new') ?? snapshot.readFile('.gitignore', 'old');
  const gitMatcher = ignore();
  if (gitignoreRaw) {
    try {
      gitMatcher.add(gitignoreRaw);
    } catch {
      // Ignore malformed .gitignore patterns rather than losing the review.
    }
  }

  const configMatcher = createExcludeMatcher(config.exclude ?? []);
  const defaultMatcher = createExcludeMatcher([...BUILTIN_IGNORES, ...DEFAULT_EXCLUDES]);
  const customExcludes = config.exclude !== undefined;
  return {
    configExcluded: (rel) => (customExcludes ? configMatcher(rel) : false),
    defaultExcluded: (rel) => (customExcludes ? false : defaultMatcher(rel)),
    gitignored: (rel) => {
      const clean = rel.replace(/^\.\//, '').split(path.sep).join('/');
      if (!clean || clean === '.' || clean.startsWith('..')) return false;
      try {
        return gitMatcher.ignores(clean);
      } catch {
        return false;
      }
    },
  };
}

function isEnvFile(relPath: string): boolean {
  const base = path.posix.basename(relPath);
  return base === '.env' || base.startsWith('.env.') || base === '.envrc';
}

function exclusionReasonFor(
  entry: SnapshotFileEntry,
  scope: ExclusionScope,
): string | undefined {
  if (entry.binary || (entry.old.exists && entry.old.binary) || (entry.new.exists && entry.new.binary)) {
    return 'binary';
  }
  if (entry.old.text === null && entry.new.text === null) return 'non-text';
  if (isEnvFile(entry.path) || (entry.oldPath !== undefined && isEnvFile(entry.oldPath))) {
    return 'environment-file';
  }
  const ext = path.posix.extname(entry.path).toLowerCase();
  if (DOCUMENTATION_EXTENSIONS.has(ext)) return 'documentation';
  if (scope.configExcluded(entry.path)) return 'excluded-by-config-exclude';
  if (scope.gitignored(entry.path)) return 'excluded-by-gitignore';
  if (scope.defaultExcluded(entry.path)) return 'excluded-by-default-scan-scope';
  return undefined;
}

function sideText(side: SnapshotFileSide): string | null {
  if (!side.exists || side.binary) return null;
  return side.text;
}

function sideRange(span: ResolvedSymbolSpan | undefined): [number, number] | undefined {
  return span ? [span.start, span.end] : undefined;
}

function signatureFor(kind: CodeSymbol['kind'] | undefined, name: string): string | undefined {
  return kind ? `${kind} ${name}` : undefined;
}

function selectRowsForRefs(
  hunk: DiffHunk,
  refs: Array<{ hunkIndex: number; rowIndex: number }>,
  hunkIndex: number,
): DiffHunkRow[][] {
  const relevant = new Set(
    refs.filter((r) => r.hunkIndex === hunkIndex).map((r) => r.rowIndex),
  );
  const keep = new Array<boolean>(hunk.rows.length).fill(false);
  for (const idx of relevant) {
    if (idx < 0 || idx >= hunk.rows.length) continue;
    keep[idx] = true;
    for (let j = Math.max(0, idx - CONTEXT_ROWS); j <= Math.min(hunk.rows.length - 1, idx + CONTEXT_ROWS); j++) {
      if (hunk.rows[j].kind === 'context') keep[j] = true;
    }
  }
  for (let j = 0; j < hunk.rows.length; j++) {
    if (hunk.rows[j].kind === 'meta' && j > 0 && keep[j - 1]) keep[j] = true;
  }
  const runs: DiffHunkRow[][] = [];
  let run: DiffHunkRow[] = [];
  for (let j = 0; j < hunk.rows.length; j++) {
    if (keep[j]) {
      run.push(hunk.rows[j]);
    } else if (run.length > 0) {
      runs.push(run);
      run = [];
    }
  }
  if (run.length > 0) runs.push(run);
  return runs;
}

function hunkBlock(rows: DiffHunkRow[]): string[] {
  if (rows.length === 0) return [];
  const oldCount = rows.filter((r) => r.kind === 'del' || r.kind === 'context').length;
  const newCount = rows.filter((r) => r.kind === 'add' || r.kind === 'context').length;
  const first = rows[0];
  const oldStart = oldCount === 0 ? Math.max(0, first.oldBefore - 1) : first.oldBefore;
  const newStart = newCount === 0 ? Math.max(0, first.newBefore - 1) : first.newBefore;
  return [`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...rows.map((r) => r.text)];
}

function splitRows(rows: DiffHunkRow[], maxRows: number, overlap: number): DiffHunkRow[][] {
  if (rows.length <= maxRows) return [rows];
  const safeMax = Math.max(2, maxRows);
  const safeOverlap = Math.max(0, Math.min(overlap, safeMax - 1));
  const parts: DiffHunkRow[][] = [];
  let start = 0;
  while (start < rows.length) {
    const end = Math.min(rows.length, start + safeMax);
    parts.push(rows.slice(start, end));
    if (end >= rows.length) break;
    const next = Math.max(start + 1, end - safeOverlap);
    if (next <= start) break;
    start = next;
  }
  return parts;
}

function renderParts(
  headerLines: string[],
  fragments: Fragment[],
  maxRows: number,
  overlap: number,
): Array<{ diffText: string; hunkIds: string[] }> {
  const totalRows = fragments.reduce((sum, f) => sum + f.rows.length, 0);
  const header = headerLines.length > 0 ? [...headerLines] : [];

  if (totalRows <= maxRows) {
    const lines = [...header];
    for (const fragment of fragments) {
      lines.push(...hunkBlock(fragment.rows));
    }
    return [{
      diffText: lines.join('\n'),
      hunkIds: Array.from(new Set(fragments.map((f) => f.hunkId))),
    }];
  }

  const out: Array<{ diffText: string; hunkIds: string[] }> = [];
  for (const fragment of fragments) {
    const windows = splitRows(fragment.rows, maxRows, overlap);
    for (const window of windows) {
      out.push({
        diffText: [...header, ...hunkBlock(window)].join('\n'),
        hunkIds: [fragment.hunkId],
      });
    }
  }
  return out;
}

/**
 * Inventory every snapshot file/hunk and build the review units and coverage
 * plan. All inputs come from the snapshot's pinned tree objects.
 */
export function buildReviewInventory(
  snapshot: ReviewSnapshot,
  options: InventoryOptions = {},
): ReviewInventory {
  const maxRows = Math.max(2, options.maxDiffLines ?? DEFAULT_MAX_UNIT_DIFF_LINES);
  const overlap = Math.max(0, options.overlapLines ?? DEFAULT_OVERLAP_LINES);
  const scope = buildExclusionScope(snapshot);

  const units: SymbolDiffUnit[] = [];
  const hunks: InventoryHunk[] = [];
  const unitRecords: InventoryUnitRecord[] = [];
  const excluded: CoverageExcluded[] = [];

  for (const entry of snapshot.files) {
    const parsed = parseUnifiedPatch(entry.path, entry.patch);
    const oldPath = entry.oldPath;
    let reason = exclusionReasonFor(entry, scope);
    if (!reason && options.sourceFilter) {
      const candidates = [entry.path, ...(entry.oldPath ? [entry.oldPath] : [])];
      for (const candidate of candidates) {
        const decision = options.sourceFilter.check(candidate);
        if (decision.excluded) {
          reason = decision.reason ?? 'excluded by review source filter';
          break;
        }
      }
    }

    if (reason) {
      excluded.push({
        file: entry.path,
        ...(oldPath ? { oldPath } : {}),
        reason,
        hunks: parsed.hunks.length,
      });
      for (const h of parsed.hunks) {
        hunks.push({
          id: h.id,
          file: entry.path,
          ...(oldPath ? { oldPath } : {}),
          excludedReason: reason,
          unitIds: [],
        });
      }
      continue;
    }

    if (parsed.hunks.length === 0) {
      excluded.push({
        file: entry.path,
        ...(oldPath ? { oldPath } : {}),
        reason: 'no-textual-hunks',
        hunks: 0,
      });
      continue;
    }

    const oldText = sideText(entry.old);
    const newText = sideText(entry.new);
    if (oldText === null && newText === null) {
      excluded.push({
        file: entry.path,
        ...(oldPath ? { oldPath } : {}),
        reason: 'non-text',
        hunks: parsed.hunks.length,
      });
      for (const h of parsed.hunks) {
        hunks.push({
          id: h.id,
          file: entry.path,
          ...(oldPath ? { oldPath } : {}),
          excludedReason: 'non-text',
          unitIds: [],
        });
      }
      continue;
    }

    const absPath = path.join(snapshot.root, ...entry.path.split('/'));
    const adapter = getAdapter(absPath);
    const parseSymbols = adapter.name !== 'generic';

    const oldSymbols = parseSymbols && oldText !== null ? adapter.extractSymbols(oldText) : [];
    const newSymbols = parseSymbols && newText !== null ? adapter.extractSymbols(newText) : [];
    const oldSpans = resolveSymbolSpans(oldSymbols, oldText, adapter, absPath);
    const newSpans = resolveSymbolSpans(newSymbols, newText, adapter, absPath);
    const oldByName = new Map(oldSpans.map((s) => [s.name, s]));
    const newByName = new Map(newSpans.map((s) => [s.name, s]));
    const oldNames = new Set(oldSpans.map((s) => s.name));
    const newNames = new Set(newSpans.map((s) => s.name));
    const lastNewLine = newText !== null ? lastLineOf(newText) : 0;

    const buckets = new Map<string, SymbolBucket>();
    const fallbackRefs: RowRef[] = [];

    for (let hunkIndex = 0; hunkIndex < parsed.hunks.length; hunkIndex++) {
      const hunk = parsed.hunks[hunkIndex];
      for (let rowIndex = 0; rowIndex < hunk.rows.length; rowIndex++) {
        const row = hunk.rows[rowIndex];
        if (row.kind !== 'add' && row.kind !== 'del') continue;
        const matched = new Set<string>();

        if (row.kind === 'add' && row.newLine !== undefined) {
          for (const span of newSpans) {
            if (row.newLine >= span.start && row.newLine <= span.end) matched.add(span.name);
          }
        } else if (row.kind === 'del' && row.oldLine !== undefined) {
          for (const span of oldSpans) {
            if (row.oldLine >= span.start && row.oldLine <= span.end) matched.add(span.name);
          }
          // A deletion gap belongs to a new-side symbol when the lines on both
          // sides of the gap sit inside it (same rule as symbol-diff.ts).
          const gap = row.newBefore;
          for (const span of newSpans) {
            if (gap - 1 >= span.start && gap <= span.end && gap <= lastNewLine) {
              matched.add(span.name);
            }
          }
        }

        if (matched.size === 0) {
          fallbackRefs.push({ hunkIndex, rowIndex });
          continue;
        }

        for (const name of matched) {
          let bucket = buckets.get(name);
          if (!bucket) {
            const oldSpan = oldByName.get(name);
            const newSpan = newByName.get(name);
            const changeType: SymbolDiffUnit['changeType'] = newNames.has(name)
              ? (oldNames.has(name) ? 'modified' : 'added')
              : 'deleted';
            bucket = {
              name,
              kind: (newSpan ?? oldSpan)?.kind ?? 'variable',
              changeType,
              ...(oldSpan ? { oldRange: sideRange(oldSpan) } : {}),
              ...(newSpan ? { newRange: sideRange(newSpan) } : {}),
              refs: [],
            };
            buckets.set(name, bucket);
          }
          bucket.refs.push({ hunkIndex, rowIndex });
        }
      }
    }

    const seeds: Array<{
      symbol: string;
      kind: 'symbol' | 'file';
      changeType: SymbolDiffUnit['changeType'];
      oldSignature?: string;
      newSignature?: string;
      oldRange?: [number, number];
      newRange?: [number, number];
      hasOld: boolean;
      hasNew: boolean;
      refs: RowRef[];
      order: number;
    }> = [];

    for (const bucket of buckets.values()) {
      const oldSpan = oldByName.get(bucket.name);
      const newSpan = newByName.get(bucket.name);
      seeds.push({
        symbol: bucket.name,
        kind: 'symbol',
        changeType: bucket.changeType,
        ...(oldSpan ? { oldSignature: signatureFor(oldSpan.kind, oldSpan.name) } : {}),
        ...(newSpan ? { newSignature: signatureFor(newSpan.kind, newSpan.name) } : {}),
        ...(bucket.oldRange ? { oldRange: bucket.oldRange } : {}),
        ...(bucket.newRange ? { newRange: bucket.newRange } : {}),
        hasOld: oldSpan !== undefined,
        hasNew: newSpan !== undefined,
        refs: bucket.refs,
        order: bucket.newRange?.[0] ?? bucket.oldRange?.[0] ?? 0,
      });
    }

    if (fallbackRefs.length > 0) {
      const changeType: SymbolDiffUnit['changeType'] = !entry.old.exists
        ? 'added'
        : !entry.new.exists
          ? 'deleted'
          : 'modified';
      seeds.push({
        symbol: '<file>',
        kind: 'file',
        changeType,
        hasOld: entry.old.exists,
        hasNew: entry.new.exists,
        refs: fallbackRefs,
        order: Number.MAX_SAFE_INTEGER,
      });
    }

    seeds.sort((a, b) => a.order - b.order || a.symbol.localeCompare(b.symbol));
    const unitIdsByHunk = new Map<string, string[]>();
    const scopeOldPath = entry.old.exists ? (oldPath ?? entry.path) : undefined;
    const scopeNewPath = entry.new.exists ? entry.path : undefined;

    for (const seed of seeds) {
      const seedOldPath = seed.hasOld ? (oldPath ?? entry.path) : undefined;
      const seedNewPath = seed.hasNew ? entry.path : undefined;
      const fragments: Fragment[] = [];
      for (let hunkIndex = 0; hunkIndex < parsed.hunks.length; hunkIndex++) {
        const refsForHunk = seed.refs.filter((r) => r.hunkIndex === hunkIndex);
        if (refsForHunk.length === 0) continue;
        const hunk = parsed.hunks[hunkIndex];
        for (const rows of selectRowsForRefs(hunk, seed.refs, hunkIndex)) {
          if (rows.length > 0) fragments.push({ hunkId: hunk.id, rows });
        }
      }
      if (fragments.length === 0) continue;

      const rendered = renderParts(parsed.headerLines, fragments, maxRows, overlap);
      const baseId = `${entry.path}::${seed.kind}:${seed.symbol}`;
      rendered.forEach((part, index) => {
        const coverageId = `${baseId}#part-${index + 1}`;
        const partNumber = index + 1;
        const partCount = rendered.length;
        const unit: SymbolDiffUnit = {
          file: entry.path,
          symbol: seed.symbol,
          changeType: seed.changeType,
          ...(seed.oldSignature ? { oldSignature: seed.oldSignature } : {}),
          ...(seed.newSignature ? { newSignature: seed.newSignature } : {}),
          callers: [],
          callees: [],
          diffText: part.diffText,
          coverageId,
          unitKind: seed.kind,
          ...(seedOldPath ? { oldPath: seedOldPath } : {}),
          ...(seedNewPath ? { newPath: seedNewPath } : {}),
          hunkIds: part.hunkIds,
          ...(seed.oldRange ? { oldLineRange: seed.oldRange } : {}),
          ...(seed.newRange ? { newLineRange: seed.newRange } : {}),
          part: partNumber,
          parts: partCount,
        };
        units.push(unit);
        unitRecords.push({
          unitId: coverageId,
          unit,
          hunkIds: part.hunkIds,
          file: entry.path,
          ...(seedOldPath ? { oldPath: seedOldPath } : {}),
          symbol: seed.symbol,
          kind: seed.kind,
          changeType: seed.changeType,
          part: partNumber,
          parts: partCount,
        });
        for (const hunkId of part.hunkIds) {
          const ids = unitIdsByHunk.get(hunkId) ?? [];
          ids.push(coverageId);
          unitIdsByHunk.set(hunkId, ids);
        }
      });
    }

    for (const h of parsed.hunks) {
      hunks.push({
        id: h.id,
        file: entry.path,
        ...(scopeOldPath ? { oldPath: scopeOldPath } : {}),
        unitIds: unitIdsByHunk.get(h.id) ?? [],
      });
    }
  }

  return { units, hunks, unitRecords, excluded };
}

/** Resolve final reviewed/excluded/incomplete coverage from delivery outcome. */
export function finalizeReviewCoverage(
  inventory: ReviewInventory,
  outcome: CoverageOutcome,
): ReviewCoverage {
  const defaultReason = outcome.incompleteReasons?.get('*') ?? 'unit not delivered';
  const reasonFor = (unitId: string): string =>
    outcome.incompleteReasons?.get(unitId) ?? defaultReason;

  const coverageHunks: CoverageHunk[] = inventory.hunks.map((hunk) => {
    if (hunk.excludedReason) {
      return {
        id: hunk.id,
        file: hunk.file,
        ...(hunk.oldPath ? { oldPath: hunk.oldPath } : {}),
        status: 'excluded',
        reason: hunk.excludedReason,
        unitIds: [],
      };
    }
    if (hunk.unitIds.length === 0) {
      return {
        id: hunk.id,
        file: hunk.file,
        ...(hunk.oldPath ? { oldPath: hunk.oldPath } : {}),
        status: 'incomplete',
        reason: 'no review unit assigned',
        unitIds: [],
      };
    }
    const pending = hunk.unitIds.filter((id) => !outcome.delivered.has(id));
    if (pending.length === 0) {
      return {
        id: hunk.id,
        file: hunk.file,
        ...(hunk.oldPath ? { oldPath: hunk.oldPath } : {}),
        status: 'reviewed',
        unitIds: [...hunk.unitIds],
      };
    }
    return {
      id: hunk.id,
      file: hunk.file,
      ...(hunk.oldPath ? { oldPath: hunk.oldPath } : {}),
      status: 'incomplete',
      reason: reasonFor(pending[0]),
      unitIds: [...hunk.unitIds],
    };
  });

  const reviewed: CoverageReviewedUnit[] = [];
  const incomplete: CoverageIncomplete[] = [];
  for (const record of inventory.unitRecords) {
    if (outcome.delivered.has(record.unitId)) {
      reviewed.push({
        unitId: record.unitId,
        file: record.file,
        ...(record.oldPath ? { oldPath: record.oldPath } : {}),
        symbol: record.symbol,
        changeType: record.changeType,
        kind: record.kind,
        hunkIds: [...record.hunkIds],
        part: record.part,
        parts: record.parts,
      });
    } else {
      incomplete.push({
        unitId: record.unitId,
        file: record.file,
        ...(record.oldPath ? { oldPath: record.oldPath } : {}),
        symbol: record.symbol,
        hunkIds: [...record.hunkIds],
        reason: reasonFor(record.unitId),
      });
    }
  }
  for (const hunk of coverageHunks) {
    if (hunk.status === 'incomplete' && hunk.unitIds.length === 0) {
      incomplete.push({
        file: hunk.file,
        ...(hunk.oldPath ? { oldPath: hunk.oldPath } : {}),
        hunkIds: [hunk.id],
        reason: hunk.reason ?? 'no review unit assigned',
      });
    }
  }

  const counts = {
    totalHunks: coverageHunks.length,
    reviewedHunks: coverageHunks.filter((h) => h.status === 'reviewed').length,
    excludedHunks: coverageHunks.filter((h) => h.status === 'excluded').length,
    incompleteHunks: coverageHunks.filter((h) => h.status === 'incomplete').length,
    totalUnits: inventory.unitRecords.length,
    reviewedUnits: reviewed.length,
    excludedFiles: inventory.excluded.length,
  };

  return {
    complete: counts.incompleteHunks === 0 && incomplete.length === 0,
    counts,
    hunks: coverageHunks,
    excluded: inventory.excluded.map((e) => ({ ...e })),
    reviewed,
    incomplete,
  };
}
