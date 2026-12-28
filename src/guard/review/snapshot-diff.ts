/**
 * Build symbol diff units from an already-captured review snapshot.
 *
 * Every symbol and patch comes from the snapshot's tree objects; the working
 * tree is never read, even when it has unrelated edits.
 */

import * as path from 'path';
import { getAdapter } from '../../languages/registry';
import { scopeToSymbol, symbolRangeByName, findAffectedSymbols } from '../symbol-diff';
import type { SymbolDiffUnit } from '../types';
import type { ReviewSnapshot } from './snapshot';

interface PatchPositions {
  addedLines: Set<number>;
  deletionsBefore: Set<number>;
  oldChangedLines: Set<number>;
}

function parsePatchPositions(patch: string): PatchPositions {
  const addedLines = new Set<number>();
  const deletionsBefore = new Set<number>();
  const oldChangedLines = new Set<number>();
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const row of patch.split('\n')) {
    const hunk = row.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      oldLine = parseInt(hunk[1], 10);
      newLine = parseInt(hunk[2], 10);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (row === '' || row.startsWith('\\')) continue;
    const kind = row[0];
    if (kind === '+') {
      addedLines.add(newLine);
      newLine++;
    } else if (kind === '-') {
      deletionsBefore.add(newLine);
      oldChangedLines.add(oldLine);
      oldLine++;
    } else {
      oldLine++;
      newLine++;
    }
  }
  return { addedLines, deletionsBefore, oldChangedLines };
}

function lastLineOf(content: string): number {
  return content.replace(/\r?\n$/, '').split('\n').length;
}

/** Build symbol-level units for every text change in the snapshot. */
export function buildSymbolDiffsFromSnapshot(snapshot: ReviewSnapshot): SymbolDiffUnit[] {
  const units: SymbolDiffUnit[] = [];

  for (const entry of snapshot.files) {
    if (entry.binary) continue;
    const oldText = entry.old.exists ? entry.old.text : null;
    const newText = entry.new.exists ? entry.new.text : null;
    if (oldText === null && newText === null) continue;

    const absPath = path.join(snapshot.root, ...entry.path.split('/'));
    const adapter = getAdapter(absPath);
    const oldSymbols = oldText !== null ? adapter.extractSymbols(oldText) : [];
    const newSymbols = newText !== null ? adapter.extractSymbols(newText) : [];
    const oldNames = new Set(oldSymbols.map((s) => s.name));
    const newNames = new Set(newSymbols.map((s) => s.name));
    const positions = parsePatchPositions(entry.patch);

    if (newText !== null) {
      const affected = findAffectedSymbols(
        newSymbols,
        positions.addedLines,
        newSymbols,
        positions.deletionsBefore,
        lastLineOf(newText),
      );
      for (const sym of affected) {
        if (sym.kind === 'export') continue;
        const oldSym = oldSymbols.find((s) => s.name === sym.name);
        units.push({
          file: entry.path,
          symbol: sym.name,
          changeType: oldNames.has(sym.name) ? 'modified' : 'added',
          oldSignature: oldSym ? `${oldSym.kind} ${oldSym.name}` : undefined,
          newSignature: `${sym.kind} ${sym.name}`,
          callers: [],
          callees: [],
          diffText: scopeToSymbol(entry.patch, newSymbols, sym.name, newText),
        });
      }
    }

    if (oldText !== null) {
      for (const oldSym of oldSymbols) {
        if (oldSym.kind === 'export') continue;
        if (newNames.has(oldSym.name)) continue;
        const range = symbolRangeByName(oldSymbols, oldSym.name);
        const touched =
          newText === null ||
          (range !== null &&
            Array.from(positions.oldChangedLines).some((line) => line >= range[0] && line <= range[1]));
        if (!touched) continue;
        units.push({
          file: entry.path,
          symbol: oldSym.name,
          changeType: 'deleted',
          oldSignature: `${oldSym.kind} ${oldSym.name}`,
          callers: [],
          callees: [],
          diffText: entry.patch,
        });
      }
    }
  }

  return units;
}
