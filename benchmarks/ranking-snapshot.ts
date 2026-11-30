/**
 * #30 regression check: the enhanced ranker must return the same files, in the
 * same order and with the same scores, before and after the optimization.
 *
 * Runs every scenario in docs/benchmarks/*.json against a checkout of the
 * matching repository under benchmarks/.fixtures/<name>, and writes the ranked
 * list (path + score) plus the cold ranking time to a JSON file. Run once on the
 * old code and once on the new, then compare the two files.
 *
 * Usage: npx tsx benchmarks/ranking-snapshot.ts <out.json>
 */

import * as fs from 'fs';
import * as path from 'path';
import { scanFiles } from '../src/scanner';
import { rankFilesEnhanced } from '../src/ranker-enhanced';
import { initializeAdapters } from '../src/languages/registry';

const SCENARIO_FILES: Record<string, string> = { nest: 'nest.json', trpc: 'trpc.json', typeorm: 'typeorm.json' };

async function main(): Promise<void> {
  const out = process.argv[2];
  if (!out) throw new Error('usage: ranking-snapshot.ts <out.json>');
  await initializeAdapters();
  const results: unknown[] = [];
  for (const [fixture, file] of Object.entries(SCENARIO_FILES)) {
    const root = path.join(__dirname, '.fixtures', fixture);
    if (!fs.existsSync(root)) {
      console.error(`skip ${fixture}: ${root} not found`);
      continue;
    }
    const scenarios = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'benchmarks', file), 'utf8')) as Array<{
      moduleKey: string;
      query: string;
      limit: number;
    }>;
    for (const s of scenarios) {
      const files = scanFiles(root, { moduleKeys: [s.moduleKey] });
      const t0 = performance.now();
      const ranked = rankFilesEnhanced(files, s.query, s.limit, root);
      const ms = Math.round(performance.now() - t0);
      const list = ranked.map((r) => [path.relative(root, r.path).split(path.sep).join('/'), Number(r.score.toFixed(10))]);
      console.log(`${fixture} ${s.moduleKey} "${s.query}": ${files.length} files, ${ms.toLocaleString('en-US')} ms`);
      results.push({ fixture, ...s, files: files.length, ms, ranked: list });
    }
  }
  fs.writeFileSync(out, JSON.stringify(results, null, 2) + '\n');
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
