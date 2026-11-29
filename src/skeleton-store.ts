/**
 * Content-addressed per-file skeleton store.
 *
 * Entries live in `<root>/.skannr/cache/<key>+<adapter_version>.json`, where
 * `key` is sha256(relative path + NUL + file content). The relative path is part
 * of the key because adapters embed it in the skeleton text. Validation is lazy:
 * on every read the file is hashed and the entry looked up by that hash, so an
 * edit or an adapter version bump simply produces a different file name. There
 * is no index and nothing to keep in sync (no git hooks).
 *
 * Stale entries are not pruned on read; `skannr cache clear` removes them.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { SymbolLineRange } from './types';
import { getAdapter, initializeAdapters } from './languages/registry';
import { countTokens } from './tokenizer';

/** Bump when the on-disk entry layout changes. */
export const SKELETON_ENTRY_SCHEMA = 1;

/** Files larger than this are refused (generated bundles, data dumps). */
export const MAX_SKELETON_FILE_BYTES = 2_000_000;

/** `read_symbol_range` never returns more than this many lines at once. */
export const MAX_SLICE_LINES = 1000;

/** Expected, user-facing failure (bad path, bad range). Not a bug. */
export class SkeletonError extends Error {}

export interface FileSkeleton {
  /** Path relative to the root, with forward slashes. */
  path: string;
  adapter: string;
  adapterVersion: string;
  skeleton: string;
  lineRanges: SymbolLineRange[];
  totalLines: number;
  /** Approximate counts from skannr's own counter, not model tokens. */
  originalTokenCount: number;
  skeletonTokenCount: number;
  /** True when served from `.skannr/cache` without calling the adapter. */
  cached: boolean;
  /** True when the adapter fell back to a raw excerpt (parser unavailable). Never cached. */
  degraded: boolean;
}

interface StoredEntry {
  schema: number;
  relPath: string;
  adapter: string;
  adapterVersion: string;
  skeleton: string;
  lineRanges: SymbolLineRange[];
  totalLines: number;
  originalTokenCount: number;
  skeletonTokenCount: number;
}

export function skeletonCacheDir(root: string): string {
  return path.join(root, '.skannr', 'cache');
}

const ENTRY_FILE = /^[0-9a-f]{64}\+[A-Za-z0-9._-]+\.json(\.\d+\.[0-9a-f]+\.tmp)?$/;

/**
 * Delete every per-file skeleton entry under `<root>/.skannr/cache`, including
 * stale versions and leftover temp files. Other files in the directory (such as
 * the query cache) are left alone. Returns the number of files removed.
 */
export function clearSkeletonCache(root: string): number {
  const dir = skeletonCacheDir(path.resolve(root));
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0; // no cache yet
  }
  let removed = 0;
  for (const name of names) {
    if (!ENTRY_FILE.test(name)) continue;
    try {
      fs.unlinkSync(path.join(dir, name));
      removed++;
    } catch {
      // already gone (concurrent clear) or locked; skip
    }
  }
  return removed;
}

/**
 * Resolve `file` (relative to `root`, or absolute) to a real path that must lie
 * inside `root`. Symlinks are resolved first, so a link pointing out of the
 * root is rejected.
 */
export function resolveInsideRoot(root: string, file: string): { abs: string; rel: string; root: string } {
  if (!root) throw new SkeletonError('root is required');
  if (!file) throw new SkeletonError('path is required');

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(path.resolve(root));
  } catch {
    throw new SkeletonError(`root does not exist: ${root}`);
  }

  let real: string;
  try {
    real = fs.realpathSync(path.resolve(realRoot, file));
  } catch {
    throw new SkeletonError(`file not found: ${file}`);
  }

  const rel = path.relative(realRoot, real);
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new SkeletonError(`path is outside root: ${file}`);
  }
  if (!fs.statSync(real).isFile()) {
    throw new SkeletonError(`not a file: ${file}`);
  }
  return { abs: real, rel: rel.split(path.sep).join('/'), root: realRoot };
}

function safeVersion(version: string): string {
  return version.replace(/[^A-Za-z0-9._-]/g, '_');
}

function entryPath(root: string, key: string, adapterVersion: string): string {
  return path.join(skeletonCacheDir(root), `${key}+${safeVersion(adapterVersion)}.json`);
}

function isStoredEntry(value: unknown): value is StoredEntry {
  if (!value || typeof value !== 'object') return false;
  const e = value as Record<string, unknown>;
  return (
    e.schema === SKELETON_ENTRY_SCHEMA &&
    typeof e.relPath === 'string' &&
    typeof e.adapter === 'string' &&
    typeof e.adapterVersion === 'string' &&
    typeof e.skeleton === 'string' &&
    Array.isArray(e.lineRanges) &&
    typeof e.totalLines === 'number' &&
    typeof e.originalTokenCount === 'number' &&
    typeof e.skeletonTokenCount === 'number'
  );
}

function readEntry(file: string): StoredEntry | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return isStoredEntry(parsed) ? parsed : null;
  } catch {
    return null; // missing or corrupt: treat as a miss
  }
}

/** Write via a temp file + rename so a concurrent reader never sees a partial entry. */
function writeEntry(file: string, entry: StoredEntry): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(entry), 'utf-8');
    fs.renameSync(tmp, file);
  } catch {
    // A read-only checkout must not break skeleton generation.
  }
}

export function countLines(content: string): number {
  if (content === '') return 0;
  const n = content.split(/\r?\n/).length;
  return content.endsWith('\n') ? n - 1 : n;
}

function readSource(abs: string): string {
  const size = fs.statSync(abs).size;
  if (size > MAX_SKELETON_FILE_BYTES) {
    throw new SkeletonError(`file is too large (${size} bytes, limit ${MAX_SKELETON_FILE_BYTES})`);
  }
  const buf = fs.readFileSync(abs);
  if (buf.subarray(0, 8000).includes(0)) {
    throw new SkeletonError('file looks binary');
  }
  return buf.toString('utf-8');
}

interface Loaded {
  result: FileSkeleton;
  content: string;
}

async function load(root: string, file: string, useCache: boolean): Promise<Loaded> {
  const target = resolveInsideRoot(root, file);
  const content = readSource(target.abs);
  const adapter = getAdapter(target.abs);
  const key = crypto.createHash('sha256').update(target.rel).update('\0').update(content).digest('hex');
  const cachePath = entryPath(target.root, key, adapter.version);

  if (useCache) {
    const hit = readEntry(cachePath);
    if (hit && hit.relPath === target.rel && hit.adapterVersion === adapter.version) {
      return {
        content,
        result: {
          path: target.rel,
          adapter: hit.adapter,
          adapterVersion: hit.adapterVersion,
          skeleton: hit.skeleton,
          lineRanges: hit.lineRanges,
          totalLines: hit.totalLines,
          originalTokenCount: hit.originalTokenCount,
          skeletonTokenCount: hit.skeletonTokenCount,
          cached: true,
          degraded: false,
        },
      };
    }
  }

  // Tree-sitter grammars load asynchronously; wait so we don't get the raw-excerpt fallback.
  await initializeAdapters();
  const built = adapter.generateSkeleton(content, target.abs, target.root);
  const result: FileSkeleton = {
    path: target.rel,
    adapter: adapter.name,
    adapterVersion: adapter.version,
    skeleton: built.skeleton,
    lineRanges: built.lineRanges ?? [],
    totalLines: countLines(content),
    originalTokenCount: countTokens(content),
    skeletonTokenCount: countTokens(built.skeleton),
    cached: false,
    degraded: built.degraded === true,
  };

  if (!result.degraded) {
    writeEntry(cachePath, {
      schema: SKELETON_ENTRY_SCHEMA,
      relPath: result.path,
      adapter: result.adapter,
      adapterVersion: result.adapterVersion,
      skeleton: result.skeleton,
      lineRanges: result.lineRanges,
      totalLines: result.totalLines,
      originalTokenCount: result.originalTokenCount,
      skeletonTokenCount: result.skeletonTokenCount,
    });
  }
  return { result, content };
}

/** Skeleton + exact line ranges for one file, from `.skannr/cache` when valid. */
export async function getFileSkeleton(
  root: string,
  file: string,
  opts: { useCache?: boolean } = {},
): Promise<FileSkeleton> {
  return (await load(root, file, opts.useCache !== false)).result;
}

export interface SymbolSelector {
  /** A symbol name from `lineRanges`: `Foo.bar`, `function baz`, or a bare name. */
  symbol?: string;
  /** 1-based, inclusive. Used when `symbol` is not given. */
  startLine?: number;
  endLine?: number;
}

export interface SymbolSlice {
  path: string;
  /** The matched `lineRanges` symbol, when selected by name. */
  symbol?: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  /** True when the slice was cut at MAX_SLICE_LINES; continue from endLine + 1. */
  truncated: boolean;
  text: string;
}

function matchSymbol(ranges: SymbolLineRange[], wanted: string): SymbolLineRange {
  const exact = ranges.filter((r) => r.symbol === wanted);
  const matches =
    exact.length > 0
      ? exact
      : ranges.filter((r) => r.symbol.endsWith(' ' + wanted) || r.symbol.endsWith('.' + wanted));
  if (matches.length === 1) return matches[0];

  const list = (rs: SymbolLineRange[]): string =>
    rs.slice(0, 10).map((r) => r.symbol).join(', ') + (rs.length > 10 ? ', ...' : '');
  if (matches.length > 1) {
    throw new SkeletonError(`symbol "${wanted}" is ambiguous; use one of: ${list(matches)}`);
  }
  throw new SkeletonError(`symbol "${wanted}" not found. Available: ${list(ranges) || '(none)'}`);
}

function checkLine(name: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new SkeletonError(`${name} must be a positive integer`);
  }
  return value;
}

/** A targeted slice of a file, chosen by symbol name or by explicit line range. */
export async function readSymbolRange(
  root: string,
  file: string,
  selector: SymbolSelector,
  opts: { useCache?: boolean } = {},
): Promise<SymbolSlice> {
  const { result, content } = await load(root, file, opts.useCache !== false);
  const hasLines = selector.startLine !== undefined || selector.endLine !== undefined;

  if (selector.symbol !== undefined && hasLines) {
    throw new SkeletonError('pass either symbol or start_line/end_line, not both');
  }

  let start: number;
  let end: number;
  let symbol: string | undefined;

  if (selector.symbol !== undefined) {
    if (result.lineRanges.length === 0) {
      throw new SkeletonError(
        `no line ranges are available for ${result.adapter} files; pass start_line and end_line instead`,
      );
    }
    const match = matchSymbol(result.lineRanges, selector.symbol);
    symbol = match.symbol;
    start = match.start;
    end = match.end;
  } else {
    if (selector.startLine === undefined || selector.endLine === undefined) {
      throw new SkeletonError('pass symbol, or both start_line and end_line');
    }
    start = checkLine('start_line', selector.startLine);
    end = checkLine('end_line', selector.endLine);
    if (start > end) throw new SkeletonError('start_line must be <= end_line');
    if (start > result.totalLines) {
      throw new SkeletonError(`start_line ${start} is past the end of the file (${result.totalLines} lines)`);
    }
  }

  end = Math.min(end, result.totalLines);
  let truncated = false;
  if (end - start + 1 > MAX_SLICE_LINES) {
    end = start + MAX_SLICE_LINES - 1;
    truncated = true;
  }

  const lines = content.split(/\r?\n/);
  return {
    path: result.path,
    ...(symbol !== undefined ? { symbol } : {}),
    startLine: start,
    endLine: end,
    totalLines: result.totalLines,
    truncated,
    text: lines.slice(start - 1, end).join('\n'),
  };
}
