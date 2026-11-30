/**
 * #30 profiler: where a cold enhanced-ranker query spends its time.
 *
 * Runs the issue's scenario (tRPC packages/server, "router procedure and
 * middleware", limit 10) through the same steps analyzeProject takes with
 * enhancedRanking: true, timing each, and prints the ranked file list so the
 * before/after order can be compared. Not shipped; a dev script.
 *
 * Usage: npx tsx benchmarks/profile-ranker.ts [--root <repo>] [--module <dir>] [--query <q>] [--limit <n>]
 */

import * as path from 'path';
import { scanFiles } from '../src/scanner';
import { rankFiles } from '../src/ranker';
import { rankFilesEnhanced, extractFileMetadata } from '../src/ranker-enhanced';
import { buildSkeletonForFile } from '../src/skeletonizer';
import { initializeAdapters } from '../src/languages/registry';

const arg = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
};

const ROOT = path.resolve(arg('--root', path.join(__dirname, '.fixtures', 'trpc')));
const MODULE = arg('--module', 'packages/server');
const QUERY = arg('--query', 'router procedure and middleware');
const LIMIT = Number(arg('--limit', '10'));

async function main(): Promise<void> {
  await initializeAdapters();
  const t = (label: string, fn: () => unknown): unknown => {
    const s = performance.now();
    const out = fn();
    console.log(`${label.padEnd(44)} ${Math.round(performance.now() - s).toLocaleString('en-US').padStart(8)} ms`);
    return out;
  };

  const files = t('scan', () => scanFiles(ROOT, { moduleKeys: [MODULE] })) as string[];
  console.log(`  files: ${files.length}`);
  t('rankFiles (plain ranker, for comparison)', () => rankFiles(files, QUERY, LIMIT));
  t('extractFileMetadata for all files', () => files.forEach((f) => extractFileMetadata(f)));
  const ranked = t('rankFilesEnhanced (cold, full)', () => rankFilesEnhanced(files, QUERY, LIMIT, ROOT)) as Array<{
    path: string;
    score: number;
  }>;
  t(`skeletons for the ${ranked.length} returned files`, () => ranked.forEach((r) => buildSkeletonForFile(r.path, ROOT)));
  console.log('ranked:');
  for (const r of ranked) console.log(`  ${r.score.toFixed(4)}  ${path.relative(ROOT, r.path).split(path.sep).join('/')}`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
