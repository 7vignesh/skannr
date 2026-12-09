/**
 * Token Diet Report: what skannr's skeletons save, per directory, for a whole
 * repository. Zero runtime dependencies; output is JSON-able data rendered to
 * Markdown or a single self-contained HTML file (inline CSS, no scripts, no
 * external requests).
 *
 * Every supported source file is skeletonized (through the per-file cache in
 * `.skannr/cache`) and compared with its own source. This is the
 * "skeleton vs raw file" number. It is not what a query returns: a query also
 * leaves files out, which `skannr benchmark` measures (docs/BENCHMARKS.md).
 */

import * as fs from 'fs';
import * as path from 'path';
import { scanFiles } from './scanner';
import { loadConfig } from './config';
import { getAdapter } from './languages/registry';
import { analyzeDependencyGraph } from './ranker-enhanced';
import { getFileSkeleton, SkeletonError } from './skeleton-store';
import { countTokens as approxTokens } from './tokenizer';

export interface Tokenizer {
  /** `o200k_base` when exact, `approximate` for skannr's own whitespace/punctuation counter. */
  name: 'o200k_base' | 'approximate';
  exact: boolean;
  count: (text: string) => number;
}

/**
 * Exact `o200k_base` counts when the optional `gpt-tokenizer` package can be
 * loaded (it is a dev dependency, not shipped with skannr), else the approximate
 * counter. The report always says which one it used.
 */
export function defaultTokenizer(): Tokenizer {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { countTokens } = require('gpt-tokenizer') as {
      countTokens: (t: string, o?: { disallowedSpecial?: Set<string> }) => number;
    };
    return { name: 'o200k_base', exact: true, count: (t) => countTokens(t, { disallowedSpecial: new Set<string>() }) };
  } catch {
    return { name: 'approximate', exact: false, count: approxTokens };
  }
}

export interface FileRow {
  path: string;
  lines: number;
  rawTokens: number;
  skeletonTokens: number;
  /** Files that import this file through a relative import. */
  fanIn: number;
  /** Relative imports of this file that resolve to another scanned file. */
  fanOut: number;
}

export interface DirRow {
  dir: string;
  files: number;
  rawTokens: number;
  skeletonTokens: number;
  /** Percent saved; negative when the skeletons are larger than the source. */
  reductionPct: number | null;
}

export interface TokenReport {
  project: string;
  redacted: boolean;
  tokenizer: { name: Tokenizer['name']; exact: boolean };
  /** True when test files were measured (`--include-tests`). */
  includesTests: boolean;
  totals: { files: number; lines: number; rawTokens: number; skeletonTokens: number; reductionPct: number | null };
  directories: DirRow[];
  /** Most-imported files first. */
  hotspots: FileRow[];
  /** Files whose skeleton has more tokens than the source, largest excess first. */
  larger: FileRow[];
  /** Every measured file, most raw tokens first. */
  largest: FileRow[];
  /** Files scanned but not measured, by reason. */
  skipped: { tests: number; unsupported: number; parserFallback: number; unreadable: number };
}

export interface ReportOptions {
  /** Restrict to these extensions (lowercase, with dot). Default: every extension skannr parses. */
  extensions?: string[];
  tokenizer?: Tokenizer;
  redact?: boolean;
  /** Measure test files too. Default false: test bodies shrink to almost nothing and inflate the total. */
  includeTests?: boolean;
  hotspotLimit?: number;
  largerLimit?: number;
  /**
   * Measure only these files (paths relative to the root, any separator). Used for a
   * pull request's changed files. Paths outside the root and files that no longer
   * exist are ignored; test files and unsupported languages are counted in `skipped`.
   */
  files?: string[];
}

/**
 * Test files by the common conventions of the languages skannr parses:
 * `*.test.*` / `*.spec.*`, `__tests__/`, `test/` or `tests/` directories,
 * Python `test_*.py` / `*_test.py`, Go `*_test.go`, Java `*Test.java` / `*Tests.java`.
 */
export function isTestFile(relPath: string): boolean {
  const p = relPath.split('\\').join('/');
  const base = p.slice(p.lastIndexOf('/') + 1);
  return (
    /(^|\/)(__tests__|tests?)\//.test(p) ||
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(base) ||
    /^test_.*\.py$/.test(base) ||
    /_test\.(py|go)$/.test(base) ||
    /Tests?\.java$/.test(base)
  );
}

export function reductionPct(raw: number, skeleton: number): number | null {
  if (raw <= 0) return null;
  return Math.round(1000 * (1 - skeleton / raw)) / 10;
}

const toPosix = (p: string): string => p.split(path.sep).join('/');

/** Count relative-import edges between scanned files. Package and module imports are not resolved. */
function couplingCounts(absFiles: string[], root: string): Map<string, { fanIn: number; fanOut: number }> {
  const known = new Map<string, string>();
  for (const f of absFiles) {
    const rel = toPosix(path.relative(root, f));
    known.set(rel, rel);
    const noExt = rel.replace(/\.[^./]+$/, '');
    if (!known.has(noExt)) known.set(noExt, rel);
    if (/\/index$/.test(noExt) && !known.has(noExt.slice(0, -'/index'.length))) {
      known.set(noExt.slice(0, -'/index'.length), rel);
    }
  }

  const counts = new Map<string, { fanIn: number; fanOut: number }>();
  for (const rel of new Set(known.values())) counts.set(rel, { fanIn: 0, fanOut: 0 });

  for (const [from, deps] of analyzeDependencyGraph(absFiles, root)) {
    const src = toPosix(from);
    const targets = new Set<string>();
    for (const dep of deps) {
      const target = known.get(toPosix(dep).replace(/\.(js|jsx|mjs|cjs)$/, ''));
      if (target && target !== src) targets.add(target);
    }
    const c = counts.get(src);
    if (c) c.fanOut = targets.size;
    for (const t of targets) counts.get(t)!.fanIn++;
  }
  return counts;
}

/** Stable pseudonyms: `dir-1`, `file-7.ts`. Extensions are kept (they show the language, not the code). */
function redactor(rows: FileRow[]): { file: (p: string) => string; dir: (d: string) => string } {
  const dirs = [...new Set(rows.map((r) => path.posix.dirname(r.path)))].sort();
  const files = rows.map((r) => r.path).sort();
  const dirMap = new Map(dirs.map((d, i) => [d, `dir-${i + 1}`]));
  const fileMap = new Map(files.map((f, i) => [f, `file-${i + 1}${path.posix.extname(f)}`]));
  return { file: (p) => fileMap.get(p) ?? p, dir: (d) => dirMap.get(d) ?? d };
}

/** Build the report data for `root`. Skeletons come from (and fill) `<root>/.skannr/cache`. */
export async function buildTokenReport(root: string, opts: ReportOptions = {}): Promise<TokenReport> {
  const absRoot = fs.realpathSync(path.resolve(root));
  const tokenizer = opts.tokenizer ?? defaultTokenizer();
  const config = loadConfig(absRoot);

  let scanned: string[];
  if (opts.files) {
    const seen = new Set<string>();
    scanned = [];
    for (const f of opts.files) {
      const abs = path.resolve(absRoot, f);
      const rel = path.relative(absRoot, abs);
      if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel) || seen.has(abs)) continue;
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
      seen.add(abs);
      scanned.push(abs);
    }
  } else {
    scanned = scanFiles(absRoot, { extensions: opts.extensions ?? config.extensions, exclude: config.exclude });
  }
  const parseable = scanned.filter((f) => getAdapter(f).name !== 'generic');
  const supported = opts.includeTests
    ? parseable
    : parseable.filter((f) => !isTestFile(toPosix(path.relative(absRoot, f))));
  const skipped = {
    tests: parseable.length - supported.length,
    unsupported: scanned.length - parseable.length,
    parserFallback: 0,
    unreadable: 0,
  };

  const rows: FileRow[] = [];
  const measured: string[] = [];
  for (const abs of supported.sort()) {
    let sk;
    try {
      sk = await getFileSkeleton(absRoot, abs);
    } catch (err) {
      if (err instanceof SkeletonError) {
        skipped.unreadable++; // too large, binary, or vanished
        continue;
      }
      throw err;
    }
    if (sk.degraded) {
      skipped.parserFallback++;
      continue;
    }
    const raw = fs.readFileSync(abs, 'utf-8').split('\r\n').join('\n');
    rows.push({
      path: sk.path,
      lines: sk.totalLines,
      rawTokens: tokenizer.count(raw),
      skeletonTokens: tokenizer.count(sk.skeleton.split('\r\n').join('\n')),
      fanIn: 0,
      fanOut: 0,
    });
    measured.push(abs);
  }

  const coupling = couplingCounts(measured, absRoot);
  for (const r of rows) {
    const c = coupling.get(r.path);
    if (c) Object.assign(r, c);
  }

  const byDir = new Map<string, DirRow>();
  for (const r of rows) {
    const dir = path.posix.dirname(r.path);
    const d = byDir.get(dir) ?? { dir, files: 0, rawTokens: 0, skeletonTokens: 0, reductionPct: null };
    d.files++;
    d.rawTokens += r.rawTokens;
    d.skeletonTokens += r.skeletonTokens;
    byDir.set(dir, d);
  }
  const directories = [...byDir.values()]
    .map((d) => ({ ...d, reductionPct: reductionPct(d.rawTokens, d.skeletonTokens) }))
    .sort((a, b) => b.rawTokens - a.rawTokens || a.dir.localeCompare(b.dir));

  const hotspots = rows
    .filter((r) => r.fanIn > 0)
    .sort((a, b) => b.fanIn - a.fanIn || b.rawTokens - a.rawTokens || a.path.localeCompare(b.path))
    .slice(0, opts.hotspotLimit ?? 10);
  const larger = rows
    .filter((r) => r.skeletonTokens > r.rawTokens)
    .sort((a, b) => b.skeletonTokens - b.rawTokens - (a.skeletonTokens - a.rawTokens) || a.path.localeCompare(b.path))
    .slice(0, opts.largerLimit ?? 20);

  const sum = (k: 'lines' | 'rawTokens' | 'skeletonTokens'): number => rows.reduce((s, r) => s + r[k], 0);
  const totals = {
    files: rows.length,
    lines: sum('lines'),
    rawTokens: sum('rawTokens'),
    skeletonTokens: sum('skeletonTokens'),
    reductionPct: reductionPct(sum('rawTokens'), sum('skeletonTokens')),
  };

  const report: TokenReport = {
    project: path.basename(absRoot),
    redacted: false,
    tokenizer: { name: tokenizer.name, exact: tokenizer.exact },
    includesTests: opts.includeTests === true,
    totals,
    directories,
    hotspots,
    larger,
    largest: [...rows].sort((a, b) => b.rawTokens - a.rawTokens || a.path.localeCompare(b.path)),
    skipped,
  };
  return opts.redact ? redactReport(report, rows) : report;
}

/** Replace the project name, every directory and every file path with stable pseudonyms. */
export function redactReport(report: TokenReport, allRows: FileRow[]): TokenReport {
  const r = redactor(allRows);
  return {
    ...report,
    project: '(redacted)',
    redacted: true,
    directories: report.directories.map((d) => ({ ...d, dir: r.dir(d.dir) })),
    hotspots: report.hotspots.map((f) => ({ ...f, path: r.file(f.path) })),
    larger: report.larger.map((f) => ({ ...f, path: r.file(f.path) })),
    largest: report.largest.map((f) => ({ ...f, path: r.file(f.path) })),
  };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const n = (v: number): string => v.toLocaleString('en-US');
const pct = (v: number | null): string => (v === null ? 'n/a' : `${v}%`);

function tokenizerNote(report: TokenReport): string {
  return report.tokenizer.exact
    ? 'Token counts are exact for the o200k_base encoding (gpt-tokenizer). Other models tokenize differently.'
    : 'Token counts are approximate (skannr splits text on whitespace and punctuation). They are good for comparing skeletons with source, not for estimating a bill. Install gpt-tokenizer for exact o200k_base counts.';
}

function skippedNote(report: TokenReport): string {
  const s = report.skipped;
  const parts = [
    s.tests ? `${n(s.tests)} test file(s) (use --include-tests to measure them)` : '',
    s.unsupported ? `${n(s.unsupported)} file(s) in languages skannr does not parse` : '',
    s.parserFallback ? `${n(s.parserFallback)} file(s) the parser could not read` : '',
    s.unreadable ? `${n(s.unreadable)} file(s) too large, binary or unreadable` : '',
  ].filter(Boolean);
  return parts.length ? `Not measured: ${parts.join('; ')}.` : 'Every scanned file was measured.';
}

const METHOD_NOTE =
  'Each supported source file is compared with its own skannr skeleton (signatures, types and line ranges kept; function bodies removed). ' +
  'This is not what a question returns: a question also leaves files out. See docs/BENCHMARKS.md for both measurements.';

function mdEscape(s: string): string {
  return s.replace(/\|/g, '\\|');
}

export function renderMarkdown(report: TokenReport): string {
  const t = report.totals;
  const out: string[] = [];
  out.push(`# Token Diet Report: ${mdEscape(report.project)}`, '');
  out.push(
    `**${n(t.rawTokens)} → ${n(t.skeletonTokens)} tokens (${pct(t.reductionPct)} saved)** across ${n(t.files)} files and ${n(t.lines)} lines.`,
    '',
  );
  out.push(`Tokenizer: ${tokenizerNote(report)}`, '', skippedNote(report), '');

  out.push('## By directory', '', '| Directory | Files | Raw tokens | Skeleton tokens | Saved |', '|---|---:|---:|---:|---:|');
  for (const d of report.directories) {
    out.push(`| \`${mdEscape(d.dir)}\` | ${n(d.files)} | ${n(d.rawTokens)} | ${n(d.skeletonTokens)} | ${pct(d.reductionPct)} |`);
  }
  out.push('');

  out.push('## Hotspots (most imported)', '');
  if (report.hotspots.length === 0) {
    out.push('No relative imports between scanned files were found.', '');
  } else {
    out.push('| File | Imported by | Imports | Raw tokens | Skeleton tokens |', '|---|---:|---:|---:|---:|');
    for (const f of report.hotspots) {
      out.push(`| \`${mdEscape(f.path)}\` | ${f.fanIn} | ${f.fanOut} | ${n(f.rawTokens)} | ${n(f.skeletonTokens)} |`);
    }
    out.push('', 'Counts only relative imports between scanned files; package and module imports are not resolved.', '');
  }

  out.push('## Files where the skeleton is larger than the source', '');
  if (report.larger.length === 0) {
    out.push('None.', '');
  } else {
    out.push('| File | Raw tokens | Skeleton tokens | Extra |', '|---|---:|---:|---:|');
    for (const f of report.larger) {
      out.push(`| \`${mdEscape(f.path)}\` | ${n(f.rawTokens)} | ${n(f.skeletonTokens)} | +${n(f.skeletonTokens - f.rawTokens)} |`);
    }
    out.push('', 'Small or declaration-only files can grow, because the skeleton adds a header and a line-range comment per symbol.', '');
  }

  out.push('---', '', METHOD_NOTE, '');
  if (report.redacted) out.push('Paths and the project name are replaced with pseudonyms (`--redact`).', '');
  return out.join('\n');
}

function h(s: string | number): string {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** Escaped path with line-break opportunities after each `/`, so long paths wrap at directory boundaries. */
function p(s: string): string {
  return h(s).split('/').join('/<wbr>');
}

/** Bar showing the skeleton's size as a share of the source; over 100% is drawn full and marked. */
function bar(raw: number, skeleton: number): string {
  if (raw <= 0) return '';
  const ratio = skeleton / raw;
  const width = Math.min(100, Math.round(ratio * 1000) / 10);
  return `<div class="bar" title="skeleton is ${h(Math.round(ratio * 100))}% of the source"><span class="${ratio > 1 ? 'over' : ''}" style="width:${width}%"></span></div>`;
}

const CSS = `
:root{color-scheme:light dark;--fg:#1d1f23;--muted:#5d6470;--bg:#fff;--line:#e3e6ea;--keep:#2f6fdf;--over:#c2410c;--cut:#e8eef9}
@media (prefers-color-scheme:dark){:root{--fg:#e6e8eb;--muted:#9aa3ae;--bg:#14161a;--line:#2a2e35;--keep:#6a9cf0;--over:#f08a4b;--cut:#1f2733}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:960px;margin:0 auto;padding:40px 24px 64px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:40px 0 12px}
.muted{color:var(--muted);font-size:13px}
.hero{display:flex;flex-wrap:wrap;gap:12px;margin:24px 0 8px}
.stat{flex:1 1 220px;min-width:0;border:1px solid var(--line);border-radius:10px;padding:14px 16px}
.stat b{display:block;font-size:24px;line-height:1.25;font-variant-numeric:tabular-nums}
.stat span{color:var(--muted);font-size:13px}
.scroll{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
th,td{padding:7px 10px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap}
th{font-size:12px;font-weight:600;color:var(--muted);text-transform:uppercase;letter-spacing:.03em;white-space:normal}
th:first-child,td:first-child{text-align:left}
td:first-child{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;white-space:normal;overflow-wrap:anywhere}
.barcell{width:28%}
@media (max-width:640px){main{padding:24px 16px 48px}.barcell,.opt{display:none}th,td{padding:7px 6px}}
.bar{height:8px;border-radius:4px;background:var(--cut);overflow:hidden}
.bar span{display:block;height:100%;background:var(--keep)}
.bar span.over{background:var(--over)}
.neg{color:var(--over)}
footer{margin-top:40px;border-top:1px solid var(--line);padding-top:16px}
`;

/** Hidden marker used to find and update the token-impact PR comment. */
export const TOKEN_IMPACT_MARKER = '<!-- skannr-token-impact -->';

/** Escape a file name for a markdown table cell inside a PR comment (names come from the PR's author). */
function commentEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '\\|')
    .replace(/`/g, "'")
    .replace(/\r?\n/g, ' ')
    .replace(/@/g, '@\u200b');
}

/**
 * A short report on a pull request's changed files: what a coding agent would spend
 * reading them raw vs as skeletons. Informational: it never decides pass or fail.
 */
export function renderChangeMarkdown(report: TokenReport, limit = 5): string {
  const t = report.totals;
  const out: string[] = [TOKEN_IMPACT_MARKER, '### Skannr: Token impact', ''];
  if (t.files === 0) {
    out.push('No changed file skannr can measure (languages it does not parse, tests and deleted files are left out).', '');
    out.push(skippedNote(report), '');
    return out.join('\n');
  }
  out.push(
    `${n(t.files)} changed file(s): **${n(t.rawTokens)} tokens raw, ${n(t.skeletonTokens)} as skeletons** (${pct(t.reductionPct)} saved). ` +
      'This is what a coding agent would read for these files, not a review.',
    '',
  );
  out.push(`Tokenizer: ${tokenizerNote(report)}`, '');
  const top = [...report.largest].slice(0, limit);
  out.push('| Largest changed files | Raw tokens | Skeleton tokens |', '|---|---:|---:|');
  for (const f of top) out.push(`| ${commentEscape(f.path)} | ${n(f.rawTokens)} | ${n(f.skeletonTokens)} |`);
  out.push('');
  if (report.larger.length > 0) {
    out.push('**Skeleton is larger than the source** (small or declaration-only files; reading them raw is cheaper):', '');
    for (const f of report.larger.slice(0, limit)) {
      out.push(`- ${commentEscape(f.path)}: ${n(f.rawTokens)} raw, ${n(f.skeletonTokens)} skeleton`);
    }
    out.push('');
  }
  out.push(skippedNote(report).replace('Every scanned file was measured.', 'Every changed file was measured.'), '');
  out.push('Informational only. It does not affect the check result.', '');
  return out.join('\n');
}

export function renderHtml(report: TokenReport): string {
  const t = report.totals;
  const neg = (v: number | null): string => (v !== null && v < 0 ? ' class="neg"' : '');
  const rows = (items: string[]): string => items.join('\n');

  const dirRows = report.directories.map(
    (d) =>
      `<tr><td>${p(d.dir)}</td><td>${n(d.files)}</td><td>${n(d.rawTokens)}</td><td>${n(d.skeletonTokens)}</td><td${neg(d.reductionPct)}>${pct(d.reductionPct)}</td><td class="barcell">${bar(d.rawTokens, d.skeletonTokens)}</td></tr>`,
  );
  const hotRows = report.hotspots.map(
    (f) =>
      `<tr><td>${p(f.path)}</td><td>${f.fanIn}</td><td class="opt">${f.fanOut}</td><td>${n(f.rawTokens)}</td><td>${n(f.skeletonTokens)}</td></tr>`,
  );
  const largerRows = report.larger.map(
    (f) =>
      `<tr><td>${p(f.path)}</td><td>${n(f.rawTokens)}</td><td>${n(f.skeletonTokens)}</td><td class="neg">+${n(f.skeletonTokens - f.rawTokens)}</td></tr>`,
  );

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Token Diet Report: ${h(report.project)}</title>
<style>${CSS}</style>
</head>
<body>
<main>
<h1>Token Diet Report: ${h(report.project)}</h1>
<p class="muted">skannr skeletons compared with the source they came from</p>
<div class="hero">
<div class="stat"><b>${pct(t.reductionPct)}</b><span>fewer tokens</span></div>
<div class="stat"><b>${n(t.rawTokens)} → ${n(t.skeletonTokens)}</b><span>tokens (${h(report.tokenizer.exact ? 'o200k_base, exact' : 'approximate')})</span></div>
<div class="stat"><b>${n(t.files)}</b><span>files, ${n(t.lines)} lines</span></div>
</div>
<p class="muted">${h(tokenizerNote(report))} ${h(skippedNote(report))}</p>

<h2>By directory</h2>
<div class="scroll"><table>
<thead><tr><th>Directory</th><th>Files</th><th>Raw</th><th>Skeleton</th><th>Saved</th><th class="barcell">Skeleton size vs source</th></tr></thead>
<tbody>
${rows(dirRows)}
</tbody>
</table></div>

<h2>Hotspots (most imported)</h2>
${
  hotRows.length === 0
    ? '<p class="muted">No relative imports between scanned files were found.</p>'
    : `<div class="scroll"><table>
<thead><tr><th>File</th><th>Imported by</th><th class="opt">Imports</th><th>Raw</th><th>Skeleton</th></tr></thead>
<tbody>
${rows(hotRows)}
</tbody>
</table></div>
<p class="muted">Counts only relative imports between scanned files; package and module imports are not resolved.</p>`
}

<h2>Files where the skeleton is larger than the source</h2>
${
  largerRows.length === 0
    ? '<p class="muted">None.</p>'
    : `<div class="scroll"><table>
<thead><tr><th>File</th><th>Raw</th><th>Skeleton</th><th>Extra</th></tr></thead>
<tbody>
${rows(largerRows)}
</tbody>
</table></div>
<p class="muted">Small or declaration-only files can grow, because the skeleton adds a header and a line-range comment per symbol.</p>`
}

<footer class="muted">
<p>${h(METHOD_NOTE)}</p>
${report.redacted ? '<p>Paths and the project name are replaced with pseudonyms (--redact).</p>' : ''}
<p>Generated by skannr. Self-contained: no scripts and no external requests.</p>
</footer>
</main>
</body>
</html>
`;
}
