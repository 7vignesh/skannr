/**
 * Build symbol/file diff units from an already-captured review snapshot.
 *
 * Every symbol, hunk and patch comes from the snapshot's tree objects; the
 * working tree is never read, even when it has unrelated edits. Complete hunk
 * accounting, file-level fallbacks and splitting live in `inventory.ts`.
 */

import type { SymbolDiffUnit } from '../types';
import type { ReviewSnapshot } from './snapshot';
import { buildReviewInventory, type InventoryOptions } from './inventory';

/** Build covered review units for every text change in the snapshot. */
export function buildSymbolDiffsFromSnapshot(
  snapshot: ReviewSnapshot,
  options: InventoryOptions = {},
): SymbolDiffUnit[] {
  return buildReviewInventory(snapshot, options).units;
}
