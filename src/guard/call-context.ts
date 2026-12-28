/**
 * Pull caller/callee context from the existing dependency graph.
 * Enriches SymbolDiffUnit[] with cross-file relationship information
 * so the LLM can detect breakages beyond the changed file.
 */

import * as path from 'path';
import { scanFiles, readFileContent } from '../scanner';
import { analyzeDependencyGraph } from '../ranker-enhanced';
import { getAdapter } from '../languages/registry';
import { buildReverseGraph } from '../blast-radius';
import { loadConfig } from '../config';
import { symbolRangeByName } from './symbol-diff';
import type { SymbolDiffUnit } from './types';

/**
 * Enrich symbol diff units with caller and callee context.
 * Uses the project's dependency graph to find:
 * - callers: files that import the changed file (reverse deps)
 * - callees: the modules that the changed symbol itself uses (via the file's imports)
 */
export interface CallContextOptions {
  /** Optional file filter for the review profile (excluded files are not consulted). */
  includeFile?: (relFile: string) => boolean;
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

  // Group units by file
  const fileSet = new Set(units.map((u) => u.file));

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
          callers.push(importer);
        }
      }
    }

    // Callees: the modules this symbol's own text uses, not every import of the file.
    const callees = symbolCallees(unit, root);

    // Format as "file:symbol" where possible
    unit.callers = [...new Set(callers)].slice(0, 10).map((c) => formatCallerRef(c, root));
    unit.callees = callees.slice(0, 10);
  }

  return units;
}

/**
 * Format a caller file reference, attempting to identify which symbols
 * in that file actually reference the changed file.
 */
function formatCallerRef(callerFile: string, root: string): string {
  const absPath = path.join(root, callerFile);
  const content = readFileContent(absPath);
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
function symbolCallees(unit: SymbolDiffUnit, root: string): string[] {
  const abs = path.join(root, unit.file);
  const content = readFileContent(abs);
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
