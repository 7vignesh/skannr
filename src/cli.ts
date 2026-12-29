#!/usr/bin/env node

/**
 * CLI entry point for skannr.
 *
 * Simplified command surface:
 *   skannr "how does auth work?"        → ask a question (positional)
 *   skannr risk                         → impact of working tree changes
 *   skannr risk --json                  → JSON output for CI
 *   skannr report                       → repo health report
 *   skannr agent                        → interactive agent mode
 *   skannr cache stats | clear          → cache management
 *
 * All legacy flags (--question, --root, blast-radius, etc.) remain supported.
 */

import { Command, InvalidArgumentError } from 'commander';
import * as fs from 'fs';
import * as path from 'path';
import { analyzeProject, getCacheManager } from './index';
import {
  formatHuman,
  formatJson,
  formatMarkdown,
  withCliMetrics,
} from './formatter';
import { loadConfig } from './config';
import { discoverModules, discoverSourceRoot, scanFiles } from './scanner';
import { detectRepoLanguages } from './languages/registry';
import {
  askTelemetryConsent,
  setTelemetryExplicit,
  track,
} from './telemetry';

// eslint-disable-next-line @typescript-eslint/no-var-requires -- version at runtime from package root
const VERSION: string = require('../package.json').version as string;

const VALID_LANGS = ['typescript', 'javascript', 'python', 'auto'] as const;
type Lang = (typeof VALID_LANGS)[number];

function resolveExtensionsForLanguage(lang: Lang): string[] | undefined {
  switch (lang) {
    case 'typescript':
    case 'javascript':
      return ['.ts', '.tsx', '.js', '.jsx'];
    case 'python':
      return ['.py', '.pyi'];
    case 'auto':
    default:
      return undefined;
  }
}

function printNoFilesError(): void {
  console.error(
    [
      '',
      '  ✗ No files found to analyze.',
      '',
      '  Possible causes:',
      '    · --root points to an empty or non-existent directory',
      '    · All files are excluded by .gitignore or default excludes',
      '    · --lang filter is too restrictive for this repo',
      '',
      '  Try: skannr "your question" --root /path/to/repo',
      '       skannr "your question" --lang auto',
      '',
    ].join('\n'),
  );
}

function assertRootExists(absoluteRoot: string): void {
  if (!fs.existsSync(absoluteRoot)) {
    console.error('');
    console.error(`  ✗ Directory does not exist: ${absoluteRoot}`);
    console.error('');
    console.error('  Check --root points to a valid project path.');
    console.error('');
    process.exit(1);
  }
  if (!fs.statSync(absoluteRoot).isDirectory()) {
    console.error('');
    console.error(`  ✗ Not a directory: ${absoluteRoot}`);
    console.error('');
    process.exit(1);
  }
}

function resolveLangFlag(raw: string | undefined): Lang {
  const value = (raw ?? 'auto').toLowerCase();
  if (!VALID_LANGS.includes(value as Lang)) {
    const display = raw === undefined || raw === '' ? '(empty)' : raw;
    console.error('');
    console.error(
      `  ✗ Invalid --lang "${display}". Valid values: ${VALID_LANGS.join(', ')}`,
    );
    console.error('');
    process.exit(1);
  }
  return value as Lang;
}

function resolveFormatFlag(raw: string | undefined, jsonShortcut?: boolean): 'human' | 'markdown' | 'json' {
  if (jsonShortcut) return 'json';
  const fmt = (raw ?? 'human').toLowerCase();
  if (fmt === 'json' || fmt === 'markdown' || fmt === 'human') {
    return fmt;
  }
  const display = raw === undefined || raw === '' ? '(empty)' : raw;
  console.error('');
  console.error(
    `  ✗ Invalid --format "${display}". Use human, markdown, or json.`,
  );
  console.error('');
  process.exit(1);
}

function runReport(root: string, lang: Lang): void {
  const absoluteRoot = path.resolve(root);
  assertRootExists(absoluteRoot);
  const config = loadConfig(absoluteRoot);
  const moduleKeys =
    config.modules ? Object.keys(config.modules) : discoverModules(absoluteRoot);
  const sourceRoot =
    !config.modules && discoverSourceRoot(absoluteRoot);
  const scanModuleKeys = config.modules
    ? Object.keys(config.modules)
    : sourceRoot
      ? [sourceRoot]
      : undefined;
  const extensions = resolveExtensionsForLanguage(lang) ?? config.extensions;
  const files = scanFiles(absoluteRoot, {
    extensions,
    exclude: config.exclude,
    moduleKeys: scanModuleKeys,
    moduleDefinitions: config.modules,
  });
  const languages = detectRepoLanguages(absoluteRoot);
  const report = {
    type: 'report' as const,
    version: VERSION,
    root: absoluteRoot,
    scannedFileCount: files.length,
    moduleKeys,
    languages,
    extensions: extensions ?? 'auto (from repo)',
  };
  console.log(JSON.stringify(report, null, 2));
}

// ---------------------------------------------------------------------------
// Build CLI
// ---------------------------------------------------------------------------

const program = new Command();

program
  .name('skannr')
  .description(
    [
      'Analyze any codebase. Ask questions. Get ranked, compressed file skeletons.',
      '',
      'Usage:',
      '  skannr "how does auth work?"       Ask about the codebase',
      '  skannr risk                         Check impact of current changes',
      '  skannr report                       Repo health summary',
      '  skannr agent                        Interactive exploration',
    ].join('\n'),
  )
  .version(VERSION)
  .enablePositionalOptions()
  .argument('[question]', 'natural language question about the codebase')
  .option('--root <path>', 'project root directory', process.cwd())
  .option('--question <text>', 'question (alternative to positional argument)')
  .option(
    '-n, --limit <number>',
    'number of top files to return',
    (value: string) => {
      const n = parseInt(value, 10);
      if (Number.isNaN(n) || n < 1) {
        throw new InvalidArgumentError('must be a positive number');
      }
      return n;
    },
  )
  .option('--with-mapping', 'generate symbol mapping for on-demand retrieval')
  .option('--mapping-output <path>', 'custom path for mapping file (implies --with-mapping)')
  .option('--modules <keys>', 'comma-separated module keys (auto-discovered when omitted)')
  .option(
    '--lang <mode>',
    'language filter: typescript | javascript | python | auto (default: auto)',
  )
  .option('--skip-cache', 'skip cache and force full analysis')
  .option('--cache-clear', 'clear all cached analysis results')
  .option('--cache-stats', 'show cache statistics')
  .option('--report', 'print repository health report (JSON)')
  .option(
    '--format <format>',
    'output format: human, markdown, or json',
    'human',
  )
  .option('--json', 'shortcut for --format json')
  .option('--watch', 'watch for file changes and re-analyze automatically')
  .option('--telemetry-on', 'enable anonymous usage telemetry (flags only)')
  .option('--telemetry-off', 'disable anonymous usage telemetry')
  .option('--mcp', 'run as Model Context Protocol stdio server');

// ---------------------------------------------------------------------------
// Root command action (question flow)
// ---------------------------------------------------------------------------
program.action(async (
  questionArg: string | undefined,
  opts: {
    root: string;
    question?: string;
    limit?: number;
    withMapping?: boolean;
    mappingOutput?: string;
    modules?: string;
    lang?: string;
    skipCache?: boolean;
    cacheClear?: boolean;
    cacheStats?: boolean;
    report?: boolean;
    format?: string;
    json?: boolean;
    watch?: boolean;
    telemetryOn?: boolean;
    telemetryOff?: boolean;
    mcp?: boolean;
  },
) => {
  try {
    // MCP mode
    if (opts.mcp || process.argv.includes('--mcp')) {
      const { startMcpServer } = await import('./mcp-server');
      await startMcpServer();
      return;
    }

    // Telemetry toggles
    if (opts.telemetryOn) {
      setTelemetryExplicit(true);
      console.log('Telemetry enabled. Thank you!');
      process.exit(0);
    }
    if (opts.telemetryOff) {
      setTelemetryExplicit(false);
      console.log('Telemetry disabled.');
      process.exit(0);
    }

    // Legacy cache flags
    if (opts.cacheClear) {
      const { clearSkeletonCache } = await import('./skeleton-store');
      const removed = clearSkeletonCache(opts.root);
      const cacheManager = getCacheManager();
      cacheManager.clear();
      console.log(`Cache cleared (query cache, and ${removed} skeleton entr${removed === 1 ? 'y' : 'ies'} under ${opts.root}).`);
      process.exit(0);
    }
    if (opts.cacheStats) {
      const cacheManager = getCacheManager();
      const stats = cacheManager.getStats();
      console.log('\n  Cache Statistics:');
      console.log(`    Hits: ${stats.hits}`);
      console.log(`    Misses: ${stats.misses}`);
      console.log(`    Hit Rate: ${stats.hitRate}%`);
      console.log(`    Size: ${(stats.cacheSize / 1024).toFixed(2)} KB`);
      console.log(`    Dir: ${cacheManager.getCacheDir()}\n`);
      process.exit(0);
    }

    const lang = resolveLangFlag(opts.lang);

    // Legacy --report flag
    if (opts.report) {
      runReport(opts.root, lang);
      process.exit(0);
    }

    // Resolve question: positional arg takes precedence over --question flag
    const question = (questionArg || opts.question || '').trim();
    if (!question) {
      program.outputHelp();
      process.exit(0);
    }

    const absoluteRoot = path.resolve(opts.root);
    assertRootExists(absoluteRoot);

    await askTelemetryConsent();

    const config = loadConfig(absoluteRoot);
    const moduleKeysFromCli = opts.modules
      ? opts.modules.split(',').map((k) => k.trim()).filter(Boolean)
      : undefined;
    const moduleKeys =
      moduleKeysFromCli && moduleKeysFromCli.length > 0
        ? moduleKeysFromCli
        : config.modules
          ? Object.keys(config.modules)
          : undefined;

    const limitProvided = opts.limit !== undefined;
    const limit = limitProvided ? opts.limit! : (config.defaultLimit ?? 10);

    const generateMapping = Boolean(opts.withMapping || opts.mappingOutput);
    const mappingOutputPath = opts.mappingOutput;

    const langExtensions = resolveExtensionsForLanguage(lang);
    const extensions = langExtensions ?? config.extensions;

    const outputFormat = resolveFormatFlag(opts.format, opts.json);

    const analyzeOptions = {
      root: absoluteRoot,
      question,
      limit,
      generateMapping,
      mappingOutputPath,
      moduleKeys,
      moduleDefinitions: config.modules,
      lang,
      exclude: config.exclude,
      extensions,
    };

    if (opts.watch) {
      const { watchAndAnalyze } = await import('./watcher');
      let watchTelemetrySent = false;
      try {
        await watchAndAnalyze(analyzeOptions, (raw, elapsedMs) => {
          const result = withCliMetrics(raw, elapsedMs);
          const formatted =
            outputFormat === 'json'
              ? formatJson(result)
              : outputFormat === 'markdown'
                ? formatMarkdown(result)
                : formatHuman(result);
          process.stdout.write(formatted + (formatted.endsWith('\n') ? '' : '\n'));
          if (!watchTelemetrySent) {
            watchTelemetrySent = true;
            track('analyze', buildTelemetryFlags(opts, outputFormat, lang, limit));
          }
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'NO_FILES') {
          printNoFilesError();
          process.exit(1);
        }
        throw error;
      }
      return;
    }

    const started = Date.now();
    const rawResult = await analyzeProject({
      ...analyzeOptions,
      skipCache: opts.skipCache,
    });

    if (rawResult.files.length === 0) {
      printNoFilesError();
      process.exit(1);
    }

    const result = withCliMetrics(rawResult, Date.now() - started);

    const formatted =
      outputFormat === 'json'
        ? formatJson(result)
        : outputFormat === 'markdown'
          ? formatMarkdown(result)
          : formatHuman(result);

    process.stdout.write(formatted + (formatted.endsWith('\n') ? '' : '\n'));
    track('analyze', buildTelemetryFlags(opts, outputFormat, lang, limit));
  } catch (error) {
    console.error(
      'Error analyzing project:',
      error instanceof Error ? error.message : error,
    );
    process.exit(1);
  }
});

// ---------------------------------------------------------------------------
// Subcommand: risk
// ---------------------------------------------------------------------------
async function runRisk(cmdOpts: { root: string; diff?: string; hops?: number; json?: boolean }): Promise<void> {
  try {
    const { computeBlastRadius, formatBlastRadiusText, formatBlastRadiusJson } =
      await import('./blast-radius');

    const absoluteRoot = path.resolve(cmdOpts.root);
    assertRootExists(absoluteRoot);

    const result = computeBlastRadius({
      root: absoluteRoot,
      diffPath: cmdOpts.diff,
      hops: cmdOpts.hops ?? 2,
    });

    const output = cmdOpts.json
      ? formatBlastRadiusJson(result)
      : formatBlastRadiusText(result);

    process.stdout.write(output + (output.endsWith('\n') ? '' : '\n'));
  } catch (error) {
    console.error(
      'Error computing risk:',
      error instanceof Error ? error.message : error,
    );
    process.exit(1);
  }
}

function riskOptions(cmd: Command): Command {
  return cmd
    .option('--root <path>', 'project root directory', process.cwd())
    .option('--diff <path>', 'path to a diff file (default: working tree vs HEAD)')
    .option('-n, --hops <n>', 'max traversal hops (default: 2)', (v: string) => {
      const n = parseInt(v, 10);
      if (Number.isNaN(n) || n < 1) {
        throw new InvalidArgumentError('must be a positive integer');
      }
      return n;
    })
    .option('--json', 'output as JSON instead of plain text');
}

riskOptions(program.command('risk').description('Check downstream impact and risk of your current changes'))
  .action(runRisk);

// Backward compat alias
riskOptions(program.command('blast-radius').description('Alias for "risk"'))
  .action(runRisk);

// ---------------------------------------------------------------------------
// Subcommand: report
// ---------------------------------------------------------------------------
program
  .command('report')
  .description('Repository health summary (JSON), or a Token Diet Report with --format md|html')
  .option('--root <path>', 'project root directory', process.cwd())
  .option('--lang <mode>', 'language filter', 'auto')
  .option('--format <fmt>', 'md or html: write a Token Diet Report (skeleton vs source tokens per directory)')
  .option('-o, --output <file>', 'output file (default: skannr-report.md / skannr-report.html in the current directory; "-" for stdout)')
  .option('--redact', 'replace the project name, directories and file paths with pseudonyms')
  .option('--include-tests', 'also measure test files (excluded by default because their bodies inflate the savings)')
  .option('--changed-from <ref>', 'with --format md: measure only the files changed since <ref> (a pull request\'s files) and print a short token-impact comment')
  .action(async (cmdOpts: { root: string; lang?: string; format?: string; output?: string; redact?: boolean; includeTests?: boolean; changedFrom?: string }) => {
    const lang = resolveLangFlag(cmdOpts.lang);
    if (cmdOpts.format === undefined) {
      if (cmdOpts.redact || cmdOpts.output || cmdOpts.includeTests || cmdOpts.changedFrom !== undefined) {
        console.error('  ✗ --redact, --output, --include-tests and --changed-from need --format md or --format html.');
        process.exit(1);
      }
      runReport(cmdOpts.root, lang);
      return;
    }
    const format = cmdOpts.format.toLowerCase();
    if (format !== 'md' && format !== 'markdown' && format !== 'html') {
      console.error(`  ✗ Invalid --format "${cmdOpts.format}" for report. Use md or html.`);
      process.exit(1);
    }
    const absoluteRoot = path.resolve(cmdOpts.root);
    assertRootExists(absoluteRoot);
    const { buildTokenReport, renderHtml, renderMarkdown, renderChangeMarkdown } = await import('./token-report');

    if (cmdOpts.changedFrom !== undefined) {
      // A pull request's files: informational, so it never fails on its own result.
      if (format === 'html') {
        console.error('  ✗ --changed-from needs --format md.');
        process.exit(1);
      }
      const ref = cmdOpts.changedFrom;
      if (ref === '' || ref.startsWith('-')) {
        console.error(`  ✗ Invalid --changed-from ref: "${ref}"`);
        process.exit(1);
      }
      const { execFileSync } = await import('child_process');
      let files: string[];
      try {
        files = execFileSync(
          'git',
          ['-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=ACMR', `${ref}...HEAD`],
          { cwd: absoluteRoot, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 },
        ).split('\n').filter(Boolean);
      } catch (err) {
        console.error(`  ✗ Could not diff against "${ref}": ${err instanceof Error ? err.message.split('\n')[0] : err}`);
        process.exit(2);
      }
      const changed = await buildTokenReport(absoluteRoot, {
        extensions: resolveExtensionsForLanguage(lang),
        includeTests: cmdOpts.includeTests === true,
        files,
      });
      const body = renderChangeMarkdown(changed);
      const dest = cmdOpts.output ?? 'skannr-token-impact.md';
      if (dest === '-') {
        process.stdout.write(body);
      } else {
        fs.writeFileSync(dest, body, 'utf-8');
        console.log(`Wrote ${dest}: ${changed.totals.files} changed file(s) measured.`);
      }
      return;
    }

    const report = await buildTokenReport(absoluteRoot, {
      extensions: resolveExtensionsForLanguage(lang),
      redact: cmdOpts.redact === true,
      includeTests: cmdOpts.includeTests === true,
    });
    if (report.totals.files === 0) {
      printNoFilesError();
      process.exit(1);
    }
    const text = format === 'html' ? renderHtml(report) : renderMarkdown(report);
    const output = cmdOpts.output ?? (format === 'html' ? 'skannr-report.html' : 'skannr-report.md');
    if (output === '-') {
      process.stdout.write(text);
      return;
    }
    fs.writeFileSync(output, text, 'utf-8');
    const t = report.totals;
    console.log(
      `Wrote ${output}: ${t.rawTokens.toLocaleString('en-US')} -> ${t.skeletonTokens.toLocaleString('en-US')} tokens ` +
        `(${t.reductionPct ?? 'n/a'}% saved, ${report.tokenizer.exact ? 'o200k_base' : 'approximate'}) across ${t.files} files` +
        `${report.redacted ? ', paths redacted' : ''}.`,
    );
  });

// ---------------------------------------------------------------------------
// Subcommand: skeleton
// ---------------------------------------------------------------------------
program
  .command('skeleton <file>')
  .description('Print the skeleton and exact symbol line ranges of one file (cached in .skannr/cache)')
  .option('--root <path>', 'project root directory; <file> is resolved against it', process.cwd())
  .option('--json', 'output as JSON')
  .option('--no-cache', 'ignore .skannr/cache and rebuild')
  .action(async (file: string, cmdOpts: { root: string; json?: boolean; cache?: boolean }) => {
    const { getFileSkeleton, SkeletonError } = await import('./skeleton-store');
    try {
      const sk = await getFileSkeleton(cmdOpts.root, file, { useCache: cmdOpts.cache !== false });
      if (cmdOpts.json) {
        console.log(JSON.stringify(sk, null, 2));
        return;
      }
      console.log(
        `// ${sk.path}  (${sk.adapter}, ${sk.totalLines} lines, ${sk.originalTokenCount} -> ${sk.skeletonTokenCount} tokens, ${sk.cached ? 'cached' : 'built'})`,
      );
      console.log(sk.skeleton);
      if (sk.degraded) {
        console.error('warning: parser unavailable for this file, showing a raw excerpt (not cached).');
      }
      if (sk.lineRanges.length > 0) {
        console.log('\n// line ranges');
        for (const r of sk.lineRanges) console.log(`${r.start}-${r.end}\t${r.symbol}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(err instanceof SkeletonError ? `Error: ${msg}` : `Unexpected error: ${msg}`);
      process.exit(1);
    }
  });

// ---------------------------------------------------------------------------
// Subcommand: agent
// ---------------------------------------------------------------------------
program
  .command('agent')
  .description('AI exploration with Gemini (interactive unless --question is provided)')
  .option('--root <path>', 'project root directory', process.cwd())
  .option('--question <text>', 'ask a single question instead of starting chat')
  .option('-i, --interactive', 'start interactive chat even with --question')
  .option('-n, --limit <number>', 'number of top files to analyze', (value: string) => {
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < 1) {
      throw new InvalidArgumentError('must be a positive integer');
    }
    return n;
  })
  .option('--model <name>', 'Gemini model name')
  .option('--api-key <key>', 'Gemini API key (or set GEMINI_API_KEY)')
  .action(async (cmdOpts: {
    root: string;
    question?: string;
    interactive?: boolean;
    limit?: number;
    model?: string;
    apiKey?: string;
  }) => {
    const args = ['--root', cmdOpts.root];
    if (cmdOpts.question !== undefined) args.push('--question', cmdOpts.question);
    if (cmdOpts.interactive || !cmdOpts.question) args.push('--interactive');
    if (cmdOpts.limit !== undefined) args.push('--limit', String(cmdOpts.limit));
    if (cmdOpts.model !== undefined) args.push('--model', cmdOpts.model);
    if (cmdOpts.apiKey !== undefined) args.push('--api-key', cmdOpts.apiKey);
    process.argv = [process.execPath, 'skannr-agent', ...args];
    await import('./agent-cli');
  });

// ---------------------------------------------------------------------------
// Subcommand: cache
// ---------------------------------------------------------------------------
const cacheCommand = program
  .command('cache')
  .description('Manage analysis cache');

cacheCommand
  .command('clear')
  .description('Clear cached analysis results and per-file skeletons (.skannr/cache)')
  .option('--root <path>', 'project root whose .skannr/cache skeleton store is cleared', process.cwd())
  .action(async (cmdOpts: { root: string }) => {
    const { clearSkeletonCache } = await import('./skeleton-store');
    const removed = clearSkeletonCache(cmdOpts.root);
    const cacheManager = getCacheManager();
    cacheManager.clear();
    console.log(`Cache cleared (query cache, and ${removed} skeleton entr${removed === 1 ? 'y' : 'ies'} under ${cmdOpts.root}).`);
  });

cacheCommand
  .command('stats')
  .description('Show cache statistics')
  .action(() => {
    const cacheManager = getCacheManager();
    const stats = cacheManager.getStats();
    console.log('\n  Cache Statistics:');
    console.log(`    Hits: ${stats.hits}`);
    console.log(`    Misses: ${stats.misses}`);
    console.log(`    Hit Rate: ${stats.hitRate}%`);
    console.log(`    Size: ${(stats.cacheSize / 1024).toFixed(2)} KB`);
    console.log(`    Dir: ${cacheManager.getCacheDir()}\n`);
  });

// ---------------------------------------------------------------------------
// Subcommand: hooks (opt-in git hooks that refresh .skannr/cache)
// ---------------------------------------------------------------------------
const hooksCommand = program
  .command('hooks')
  .description('Opt-in git hooks that refresh .skannr/cache after commits and checkouts');

hooksCommand
  .command('install')
  .description('Add skannr to post-commit and post-checkout (runs in the background; never blocks git)')
  .option('--root <path>', 'git repository root', process.cwd())
  .action(async (cmdOpts: { root: string }) => {
    const { installCacheHooks, ensureCacheIgnored } = await import('./cache-hooks');
    try {
      const root = path.resolve(cmdOpts.root);
      for (const r of installCacheHooks(root)) {
        console.log(`  ${r.change === 'unchanged' ? '=' : '+'} ${r.hook}: ${r.change} (${r.path})`);
      }
      if (ensureCacheIgnored(root)) console.log('  + .gitignore: added .skannr/cache');
      console.log('\nAfter each commit and branch checkout, changed files are re-skeletonized in the background.');
      console.log('Remove with: skannr hooks uninstall');
    } catch (err) {
      console.error(`  ✗ ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

hooksCommand
  .command('uninstall')
  .description('Remove the skannr block from post-commit and post-checkout (other hook content is kept)')
  .option('--root <path>', 'git repository root', process.cwd())
  .action(async (cmdOpts: { root: string }) => {
    const { uninstallCacheHooks } = await import('./cache-hooks');
    try {
      for (const r of uninstallCacheHooks(path.resolve(cmdOpts.root))) {
        const what = r.change === 'deleted' ? 'removed (file deleted, nothing else was in it)' : r.change === 'absent' ? 'not installed' : r.change;
        console.log(`  ${r.change === 'absent' ? '=' : '-'} ${r.hook}: ${what}`);
      }
    } catch (err) {
      console.error(`  ✗ ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

hooksCommand
  .command('refresh')
  .description('Re-skeletonize files changed between two revisions into .skannr/cache (what the hooks run)')
  .option('--root <path>', 'git repository root', process.cwd())
  .option('--from <rev>', 'old revision, or "none" for every file in --to', 'HEAD~1')
  .option('--to <rev>', 'new revision', 'HEAD')
  .option('--json', 'output as JSON')
  .action(async (cmdOpts: { root: string; from: string; to: string; json?: boolean }) => {
    const { refreshChanged } = await import('./cache-hooks');
    try {
      const r = await refreshChanged(path.resolve(cmdOpts.root), cmdOpts.from, cmdOpts.to);
      if (cmdOpts.json) {
        console.log(JSON.stringify(r, null, 2));
        return;
      }
      console.log(`Refreshed ${r.refreshed.length} skeleton(s); skipped ${r.skipped.length}; failed ${r.failed.length}.`);
      for (const f of r.failed) console.log(`  ! ${f}`);
      if (r.failed.length > 0) process.exitCode = 1;
    } catch (err) {
      console.error(`  ✗ ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  });

// ---------------------------------------------------------------------------
// Subcommand: init
// ---------------------------------------------------------------------------
program
  .command('init')
  .description('Detect coding agents and wire up skannr (MCP server + guard hook)')
  .option('--root <path>', 'project root directory', process.cwd())
  .option('--yes', 'skip the confirmation prompt')
  .option('--agent <name>', 'configure a single agent (claude-code, cursor, kiro, vscode-copilot, gemini-cli, codex, pi)')
  .option('--global', 'write home-level agent configs instead of project-local')
  .option('--no-rules', 'do not scaffold a default .skannr/rules.json')
  .option('--no-agent-rules', 'do not write the skannr routing block into CLAUDE.md, AGENTS.md, GEMINI.md or .cursor/rules')
  .action(async (cmdOpts: { root: string; yes?: boolean; agent?: string; rules?: boolean; agentRules?: boolean; global?: boolean }) => {
    const { runInit } = await import('./init');
    const confirm = async (plan: Array<{ description: string }>): Promise<boolean> => {
      process.stdout.write('\n  skannr init will:\n');
      for (const p of plan) process.stdout.write(`    - ${p.description}\n`);
      process.stdout.write('\n  Proceed? [y/N] ');
      const answer = await new Promise<string>((resolve) => {
        process.stdin.resume();
        // Closed stdin (non-interactive run without --yes) counts as "no".
        process.stdin.once('end', () => resolve(''));
        process.stdin.once('data', (d) => {
          process.stdin.pause();
          resolve(d.toString().trim().toLowerCase());
        });
      });
      return answer === 'y' || answer === 'yes';
    };
    const code = await runInit(
      {
        root: cmdOpts.root,
        yes: cmdOpts.yes,
        agent: cmdOpts.agent,
        noRules: cmdOpts.rules === false,
        noAgentRules: cmdOpts.agentRules === false,
        global: cmdOpts.global,
      },
      confirm,
    );
    process.exit(code);
  });

// ---------------------------------------------------------------------------
// Subcommand: demo
// ---------------------------------------------------------------------------
program
  .command('demo')
  .description('Build a throwaway repo with a planted bug and run guard on it')
  .option('--sample', 'show the sample review without calling a provider')
  .action(async (cmdOpts: { sample?: boolean }) => {
    try {
      const { runDemo } = await import('./demo');
      const output = await runDemo({ forceSample: cmdOpts.sample });
      process.stdout.write(output + (output.endsWith('\n') ? '' : '\n'));
    } catch (error) {
      console.error(
        'Error running demo:',
        error instanceof Error ? error.message : error,
      );
      process.exit(2);
    }
  });

// ---------------------------------------------------------------------------
// Subcommand: guard
// ---------------------------------------------------------------------------
function parsePositiveIntFlag(value: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new InvalidArgumentError('must be a positive integer');
  }
  return n;
}

function parsePositiveSecondsFlag(value: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new InvalidArgumentError('must be a positive number of seconds');
  }
  return Math.round(n * 1000);
}

const guardCommand = program
  .command('guard')
  .description('Review staged changes against team-defined rules')
  .option('--root <path>', 'project root directory', process.cwd())
  .option('--fix', 'apply auto-fixes for fixable violations')
  .option('--dry-run', 'show what --fix would change without writing')
  .option('--mode <mode>', 'review mode: rules (default) | correctness (advisory, snapshot-backed) | deep (opt-in bounded passes)')
  .option('--staged', 'review the staged index snapshot (conflicts with --base/--pr-mode)')
  .option('--pr-mode', 'review full PR diff vs base branch')
  .option('--base <ref>', 'base ref for the PR diff (implies --pr-mode, default: origin/main)')
  .option('--diff-only', 'skip cross-file context (faster, cheaper)')
  .option('--no-scanners', 'skip gitleaks, semgrep and osv-scanner')
  .option('--scanners-only', 'run only the scanners: no model call, no API key (not an AI review)')
  .option('--json', 'output as JSON (ReviewReportV1 in correctness/deep mode)')
  .option('--report', 'emit the versioned ReviewReportV1 JSON (requires --mode correctness or --mode deep)')
  .option('--profile <name>', 'opt-in review profile (supported: standard)')
  .option('--privacy <mode>', 'privacy mode: standard | offline (local is an alias)')
  .option('--offline', 'shorthand for --privacy offline; no remote provider, no remote scanners')
  .option('--provider <name>', 'review provider (must be explicit in the review profile)')
  .option('--model <name>', 'model name for the review provider')
  .option('--second-model <name>', 'optional explicitly chosen second model for deep-mode verification (no fallback)')
  .option('--max-input-tokens-per-call <n>', 'max estimated input tokens per model call', parsePositiveIntFlag)
  .option('--max-total-input-tokens <n>', 'max estimated total input tokens for the review', parsePositiveIntFlag)
  .option('--max-output-tokens-per-call <n>', 'max output tokens requested per model call', parsePositiveIntFlag)
  .option('--max-total-output-tokens <n>', 'max total output tokens for the review', parsePositiveIntFlag)
  .option('--max-requests <n>', 'max model requests including retries', parsePositiveIntFlag)
  .option('--timeout-seconds <n>', 'total review timeout in seconds', parsePositiveSecondsFlag)
  .option('--max-parallel <n>', 'max parallel model requests', parsePositiveIntFlag)
  .option('--intent-file <path>', 'explicit local intent/acceptance file (relative to project root)')
  .option('--intent-text <text>', 'supplied issue/requirement text (untrusted evidence, never reviewer policy)')
  .option(
    '--exclude <pattern>',
    'repeatable path pattern excluded from model input',
    (value: string, previous: string[] = []) => [...previous, value],
    [] as string[],
  )
  .action(async (cmdOpts: {
    root: string;
    mode?: string;
    staged?: boolean;
    fix?: boolean;
    dryRun?: boolean;
    prMode?: boolean;
    base?: string;
    diffOnly?: boolean;
    scanners?: boolean;
    scannersOnly?: boolean;
    json?: boolean;
    report?: boolean;
    profile?: string;
    privacy?: string;
    offline?: boolean;
    provider?: string;
    model?: string;
    secondModel?: string;
    maxInputTokensPerCall?: number;
    maxTotalInputTokens?: number;
    maxOutputTokensPerCall?: number;
    maxTotalOutputTokens?: number;
    maxRequests?: number;
    timeoutSeconds?: number;
    maxParallel?: number;
    exclude?: string[];
    intentFile?: string;
    intentText?: string;
  }) => {
    let cleanup = (): void => {};
    try {
      const { runGuard, formatGuardText, formatGuardJson } = await import('./guard/index');
      const { isReviewModeRequested } = await import('./guard/index');
      const reviewMode = cmdOpts.mode === 'correctness'
        || cmdOpts.mode === 'deep'
        || isReviewModeRequested(path.resolve(cmdOpts.root), {
        profile: cmdOpts.profile,
        privacy: cmdOpts.privacy,
        offline: cmdOpts.offline,
        provider: cmdOpts.provider,
        model: cmdOpts.model,
        secondModel: cmdOpts.secondModel,
        maxInputTokensPerCall: cmdOpts.maxInputTokensPerCall,
        maxTotalInputTokens: cmdOpts.maxTotalInputTokens,
        maxOutputTokensPerCall: cmdOpts.maxOutputTokensPerCall,
        maxTotalOutputTokens: cmdOpts.maxTotalOutputTokens,
        maxRequests: cmdOpts.maxRequests,
        timeoutMs: cmdOpts.timeoutSeconds,
        maxParallel: cmdOpts.maxParallel,
        exclude: cmdOpts.exclude && cmdOpts.exclude.length > 0 ? cmdOpts.exclude : undefined,
        intentFile: cmdOpts.intentFile,
        intentText: cmdOpts.intentText,
      }, process.env);
      // Only intercept signals in review mode. Legacy Guard keeps its default
      // SIGINT/SIGTERM behavior (the review profile enforces cancellation).
      const controller = reviewMode ? new AbortController() : undefined;
      if (controller) {
        const onSignal = (): void => controller.abort();
        process.once('SIGINT', onSignal);
        process.once('SIGTERM', onSignal);
        cleanup = (): void => {
          process.removeListener('SIGINT', onSignal);
          process.removeListener('SIGTERM', onSignal);
        };
      }
      const { result, exitCode } = await runGuard({
        root: cmdOpts.root,
        mode: cmdOpts.mode,
        staged: cmdOpts.staged,
        fix: cmdOpts.fix,
        dryRun: cmdOpts.dryRun,
        prMode: cmdOpts.prMode,
        base: cmdOpts.base,
        diffOnly: cmdOpts.diffOnly,
        noScanners: cmdOpts.scanners === false,
        scannersOnly: cmdOpts.scannersOnly,
        json: cmdOpts.json,
        report: cmdOpts.report,
        profile: cmdOpts.profile,
        privacy: cmdOpts.privacy,
        offline: cmdOpts.offline,
        provider: cmdOpts.provider,
        model: cmdOpts.model,
        secondModel: cmdOpts.secondModel,
        maxInputTokensPerCall: cmdOpts.maxInputTokensPerCall,
        maxTotalInputTokens: cmdOpts.maxTotalInputTokens,
        maxOutputTokensPerCall: cmdOpts.maxOutputTokensPerCall,
        maxTotalOutputTokens: cmdOpts.maxTotalOutputTokens,
        maxRequests: cmdOpts.maxRequests,
        timeoutMs: cmdOpts.timeoutSeconds,
        maxParallel: cmdOpts.maxParallel,
        exclude: cmdOpts.exclude && cmdOpts.exclude.length > 0 ? cmdOpts.exclude : undefined,
        intentFile: cmdOpts.intentFile,
        intentText: cmdOpts.intentText,
        ...(controller ? { signal: controller.signal } : {}),
      });

      if ((cmdOpts.json || cmdOpts.report) && result.review?.privacyDisclosure) {
        process.stderr.write(result.review.privacyDisclosure + '\n');
      }

      const output = (cmdOpts.json || cmdOpts.report)
        ? formatGuardJson(result)
        : formatGuardText(result);

      const payload = output + (output.endsWith('\n') ? '' : '\n');
      // Wait for stdout to flush before exiting; a large JSON report can exceed
      // the pipe buffer and be truncated by an immediate process.exit().
      await new Promise<void>((resolve) => {
        process.stdout.write(payload, () => resolve());
      });
      cleanup();
      process.exit(exitCode);
    } catch (error) {
      cleanup();
      console.error(
        'Error running guard:',
        error instanceof Error ? error.message : error,
      );
      process.exit(2);
    }
  });

guardCommand
  .command('install')
  .description('Install git pre-commit hook')
  .option('--root <path>', 'project root directory', process.cwd())
  .action(async (cmdOpts: { root: string }) => {
    const { installHook } = await import('./guard/index');
    const { installed, message } = installHook(path.resolve(cmdOpts.root));
    console.log(message);
    process.exit(installed ? 0 : 1);
  });

guardCommand
  .command('uninstall')
  .description('Remove git pre-commit hook')
  .option('--root <path>', 'project root directory', process.cwd())
  .action(async (cmdOpts: { root: string }) => {
    const { uninstallHook } = await import('./guard/index');
    const { removed, message } = uninstallHook(path.resolve(cmdOpts.root));
    console.log(message);
    process.exit(removed ? 0 : 1);
  });

guardCommand
  .command('config')
  .description('Show loaded rules and provider config')
  .option('--root <path>', 'project root directory', process.cwd())
  .action(async (cmdOpts: { root: string }) => {
    const { loadRules, loadGuardConfig, readReviewConfigFile } = await import('./guard/index');
    const root = path.resolve(cmdOpts.root);
    try {
      const rules = loadRules(root);
      const config = loadGuardConfig(root);
      console.log('\n  Guard Config:');
      console.log(`    Provider: ${config.provider}`);
      console.log(`    Model: ${config.model}`);
      console.log(`    API Key: ${config.apiKey ? '***' + config.apiKey.slice(-4) : 'not set'}`);
      const review = readReviewConfigFile(root);
      if (review) {
        const b = review.budgets ?? {};
        const safeUrl = review.baseUrl
          ? review.baseUrl.replace(/\/\/[^/]*@/, '//***@')
          : undefined;
        console.log('\n  Review Config (.skannr/review.json):');
        console.log(`    Profile: ${review.profile ?? 'standard'}`);
        console.log(`    Privacy: ${review.privacy ?? 'standard'}`);
        console.log(`    Provider: ${review.provider ?? 'not set (must be configured explicitly)'}`);
        console.log(`    Model: ${review.model ?? 'provider default'}`);
        console.log(`    API Key: ${review.apiKey ? '***' + review.apiKey.slice(-4) : 'not set'}`);
        if (safeUrl) console.log(`    Base URL: ${safeUrl}`);
        console.log(
          `    Budgets: maxInputTokensPerCall=${b.maxInputTokensPerCall ?? 'default'}, ` +
          `maxTotalInputTokens=${b.maxTotalInputTokens ?? 'default'}, ` +
          `maxRequests=${b.maxRequests ?? 'default'}, ` +
          `timeoutMs=${b.timeoutMs ?? 'default'}, ` +
          `maxParallel=${b.maxParallel ?? 'default'}`,
        );
        if (review.exclude && review.exclude.length > 0) {
          console.log(`    Exclude: ${review.exclude.join(', ')}`);
        }
        if (review.intentFile) console.log(`    Intent file: ${review.intentFile}`);
        if (review.intentText) console.log('    Intent text: supplied (untrusted evidence, never reviewer policy)');
      }
      console.log(`\n  Rules (${rules.length}):`);
      for (const r of rules) {
        console.log(`    [${r.id}] ${r.severity} | fixable=${r.fixable} | ${r.description}`);
      }
      console.log('');
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      process.exit(2);
    }
  });

// ---------------------------------------------------------------------------
// Update
// ---------------------------------------------------------------------------
program
  .command('update')
  .description('Check npm for a newer skannr and update this installation')
  .option('--check', 'check for an update without installing it')
  .action(async (cmdOpts: { check?: boolean }) => {
    const { createUpdateDeps, runSelfUpdate } = await import('./update');
    process.exit(runSelfUpdate(createUpdateDeps(VERSION), cmdOpts.check === true));
  });

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------
program.addHelpText(
  'after',
  `
Examples:
  skannr init                              Detect agents + wire up skannr
  skannr demo                              See a review on a planted-bug repo
  skannr "how does auth work?"             Ask about the codebase
  skannr "database queries" -n 5           Limit to 5 results
  skannr "endpoints" --json                JSON output
  skannr "class structure" --lang python   Force language

  skannr risk                              Impact of uncommitted changes
  skannr risk --diff feature.patch         Impact of a patch file
  skannr risk -n 3 --json                  3 hops, JSON for CI

  skannr guard                             Review staged changes against rules
  skannr guard --fix                       Auto-fix fixable violations
  skannr guard --pr-mode --json            Review PR diff, JSON output
  skannr guard --offline --provider ollama Local-only review, no remote calls
  skannr guard install                     Install pre-commit hook

  skannr report                            Repo health summary
  skannr agent                             Interactive mode
  skannr cache stats                       Cache hit rate
  skannr cache clear                       Wipe cache
  skannr update --check                    Check for a newer release
  skannr update                            Update a global install

MCP: npx -y skannr --mcp
`,
);

// ---------------------------------------------------------------------------
// Parse
// ---------------------------------------------------------------------------
program.parse(process.argv);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function buildTelemetryFlags(
  o: Record<string, unknown>,
  outputFormat: 'human' | 'markdown' | 'json',
  lang: Lang,
  limit: number,
): Record<string, boolean | string | number> {
  return {
    hasModules: Boolean(o.modules),
    hasWatch: Boolean(o.watch),
    hasReport: Boolean(o.report),
    hasMapping: Boolean(o.withMapping || o.mappingOutput),
    skipCache: Boolean(o.skipCache),
    format: outputFormat,
    lang,
    limit,
  };
}
