/**
 * Pull caller/callee context from the existing dependency graph.
 * Enriches SymbolDiffUnit[] with cross-file relationship information
 * so the LLM can detect breakages beyond the changed file.
 */

import * as path from 'path';
import ignore from 'ignore';
import { scanFiles, readFileContent, DEFAULT_EXCLUDES, createExcludeMatcher } from '../scanner';
import { analyzeDependencyGraph } from '../ranker-enhanced';
import { getAdapter } from '../languages/registry';
import { buildReverseGraph } from '../blast-radius';
import { loadConfig, type AnalyzerConfig } from '../config';
import { symbolRangeByName } from './symbol-diff';
import type { SymbolDiffUnit } from './types';
import type { ReviewSnapshot } from './review/snapshot';

export interface CallContextOptions {
  /** Optional file filter for the review profile (excluded files are not consulted). */
  includeFile?: (relFile: string) => boolean;
}

type ContentReader = (relPath: string) => string | null;

function enrichUnits(
  units: SymbolDiffUnit[],
  root: string,
  reverseGraph: Map<string, string[]>,
  readContent: ContentReader,
  options: CallContextOptions = {},
): SymbolDiffUnit[] {
  for (const unit of units) {
    const fileRel = unit.file;
    const fileNoExt = fileRel.replace(/\.[^.]+$/, '');
    const fileBase = path.basename(fileRel, path.extname(fileRel));

    // Find callers (files that import this file)
    const callers: string[] = [];
    for (const [key, importers] of reverseGraph.entries()) {
      const normalizedKey = key.split(path.sep).join('/');
      if (
        normalizedKey === fileRel ||
        normalizedKey === fileNoExt ||
        normalizedKey.endsWith('/' + fileBase)
      ) {
        for (const importer of importers) {
          const normalizedImporter = importer.split(path.sep).join('/');
          if (options.includeFile && !options.includeFile(normalizedImporter)) continue;
          callers.push(normalizedImporter);
        }
      }
    }

    // Callees: the modules this symbol's own text uses, not every import of the file.
    const callees = symbolCallees(unit, root, readContent);

    // Format as "file:symbol" where possible
    unit.callers = [...new Set(callers)].slice(0, 10).map((c) => formatCallerRef(c, root, readContent));
    unit.callees = callees.slice(0, 10);
  }

  return units;
}

export function enrichWithCallContext(
  units: SymbolDiffUnit[],
  root: string,
  options: CallContextOptions = {},
): SymbolDiffUnit[] {
  if (units.length === 0) return units;

  // Scan project files and build dependency graph
  const config = loadConfig(root);
  const allFiles = scanFiles(root, {
    extensions: config.extensions,
    exclude: config.exclude,
  }).filter((file) => {
    if (!options.includeFile) return true;
    const rel = path.relative(root, file).split(path.sep).join('/');
    return options.includeFile(rel);
  });

  const forwardGraph = analyzeDependencyGraph(allFiles, root);
  const reverseGraph = buildReverseGraph(forwardGraph);
  return enrichUnits(
    units,
    root,
    reverseGraph,
    (rel) => readFileContent(path.join(root, rel)),
    options,
  );
}

const BUILTIN_GITIGNORE = [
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

function loadSnapshotConfig(snapshot: ReviewSnapshot): AnalyzerConfig {
  const raw = snapshot.readFile('code-analyzer.config.json', 'new');
  if (!raw) return {};
  try {
    return JSON.parse(raw) as AnalyzerConfig;
  } catch {
    return {};
  }
}

function snapshotProjectFiles(
  snapshot: ReviewSnapshot,
  config: AnalyzerConfig,
  options: CallContextOptions = {},
): string[] {
  const ig = ignore();
  ig.add(BUILTIN_GITIGNORE);
  const gitignore = snapshot.readFile('.gitignore', 'new');
  if (gitignore) ig.add(gitignore);
  const isExcluded = createExcludeMatcher(config.exclude ?? DEFAULT_EXCLUDES);
  const extensions = config.extensions?.map((e) => e.toLowerCase());

  return snapshot.listFiles('new').filter((rel) => {
    if (ig.ignores(rel)) return false;
    if (isExcluded(rel)) return false;
    if (options.includeFile && !options.includeFile(rel)) return false;
    if (extensions && extensions.length > 0) {
      if (!extensions.includes(path.extname(rel).toLowerCase())) return false;
    }
    return true;
  });
}

/**
 * Snapshot-aware call context: project files and contents are read from the
 * captured new-side tree, never from the working tree.
 */
export function enrichWithCallContextFromSnapshot(
  units: SymbolDiffUnit[],
  snapshot: ReviewSnapshot,
  options: CallContextOptions = {},
): SymbolDiffUnit[] {
  if (units.length === 0) return units;

  const root = snapshot.root;
  const config = loadSnapshotConfig(snapshot);
  const relFiles = snapshotProjectFiles(snapshot, config, options);
  const absFiles = relFiles.map((rel) => path.join(root, ...rel.split('/')));
  const contents = new Map<string, string | null>();
  relFiles.forEach((rel, i) => contents.set(absFiles[i], snapshot.readFile(rel, 'new')));

  const forwardGraph = analyzeDependencyGraph(absFiles, root, contents);
  const reverseGraph = buildReverseGraph(forwardGraph);
  return enrichUnits(
    units,
    root,
    reverseGraph,
    (rel) => snapshot.readFile(rel.split(path.sep).join('/'), 'new'),
    options,
  );
}

/**
 * Format a caller file reference, attempting to identify which symbols
 * in that file actually reference the changed file.
 */
function formatCallerRef(callerFile: string, root: string, readContent: ContentReader): string {
  const absPath = path.join(root, callerFile);
  const content = readContent(callerFile);
  if (!content) return callerFile;

  const adapter = getAdapter(absPath);
  const symbols = adapter.extractSymbols(content);

  // Return the file with its top exported symbols for context
  const topSymbols = symbols
    .filter((s) => s.kind === 'function' || s.kind === 'class')
    .slice(0, 3)
    .map((s) => s.name);

  if (topSymbols.length > 0) {
    return `${callerFile}:${topSymbols.join(',')}`;
  }
  return callerFile;
}

/**
 * Names bound by each import of a file, mapped to the module they come from.
 * `import fs from 'fs'`, `import * as fs` and `import { a as b }` bind `fs`/`b`;
 * `from x import y` (Python) binds `y`. Relative modules are resolved against the file.
 */
function importBindings(content: string, fileRel: string): Map<string, string> {
  const bindings = new Map<string, string>();
  const resolve = (mod: string): string =>
    mod.startsWith('.') ? path.posix.normalize(path.posix.join(path.posix.dirname(fileRel), mod)) : mod;

  const esm = /import\s+(?:type\s+)?([^;'"]+?)\s+from\s+['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = esm.exec(content)) !== null) {
    const mod = resolve(m[2]);
    const clause = m[1];
    const named = clause.match(/\{([^}]*)\}/);
    if (named) {
      for (const part of named[1].split(',')) {
        const local = part.trim().split(/\s+as\s+/).pop()?.replace(/^type\s+/, '').trim();
        if (local) bindings.set(local, mod);
      }
    }
    const ns = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
    if (ns) bindings.set(ns[1], mod);
    const def = clause.replace(/\{[^}]*\}/, '').replace(/\*\s+as\s+[A-Za-z_$][\w$]*/, '').replace(/,/g, ' ').trim();
    if (def) for (const d of def.split(/\s+/)) if (/^[A-Za-z_$][\w$]*$/.test(d)) bindings.set(d, mod);
  }

  const py = /^\s*from\s+([A-Za-z0-9_./]+)\s+import\s+([^\n#]+)/gm;
  while ((m = py.exec(content)) !== null) {
    for (const part of m[2].replace(/[()]/g, '').split(',')) {
      const local = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (local && /^[A-Za-z_]\w*$/.test(local)) bindings.set(local, m[1]);
    }
  }
  return bindings;
}

/** Modules a changed symbol's text refers to, found by looking for the file's import names inside it. */
function symbolCallees(unit: SymbolDiffUnit, root: string, readContent: ContentReader): string[] {
  const abs = path.join(root, unit.file);
  const content = readContent(unit.file);
  if (!content) return [];
  const range = symbolRangeByName(getAdapter(abs).extractSymbols(content), unit.symbol);
  if (!range) return [];
  const lines = content.split(/\r?\n/);
  const text = lines.slice(range[0] - 1, range[1]).join('\n');
  const used = new Set<string>();
  for (const [name, mod] of importBindings(content, unit.file.split(path.sep).join('/'))) {
    if (new RegExp(`(^|[^\\w$.])${name.replace(/\$/g, '\\$')}(?![\\w$])`).test(text)) used.add(mod);
  }
  return [...used];
}
