/**
 * Opt-in git hooks that keep `.skannr/cache` warm (#66).
 *
 * `skannr hooks install` adds a block to `post-commit` and `post-checkout`
 * that starts `skannr hooks refresh` in the background and returns at once, so
 * a commit or checkout is never slowed down or failed by skannr. The refresh
 * re-skeletonizes only the files that changed between the two revisions, so the
 * next skeleton request for them is a cache hit.
 *
 * The block sits between markers, like the guard pre-commit hook, so other
 * hook content is kept as it is, and uninstall removes only the block.
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

import { getAdapter } from './languages/registry';
import { getFileSkeleton, SkeletonError } from './skeleton-store';
import { GITIGNORE_ENTRY, gitignoreCovers } from './init';

export const HOOK_NAMES = ['post-commit', 'post-checkout'] as const;
export type HookName = (typeof HOOK_NAMES)[number];

export const START_MARKER = '# >>> skannr-cache-hooks start >>>';
export const END_MARKER = '# <<< skannr-cache-hooks end <<<';

/** Where git looks for hooks in `root`: honours core.hooksPath, worktrees and submodules. */
export function gitHooksDir(root: string): string {
  let out: string;
  try {
    out = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], {
      cwd: root,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
  } catch {
    throw new Error(`Not a git repository: ${root}`);
  }
  return path.resolve(root, out);
}

/** Quote a value for a POSIX shell (git runs hooks with sh, also on Windows). */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Shell lines that run skannr with the given arguments. Prefers the skannr that
 * is installing the hook (absolute path, no npx resolution on every commit), and
 * falls back to `npx --no-install skannr` if that file has gone away since.
 * Paths are quoted in place (not stored in a variable and word-split), so paths
 * with spaces or quotes work.
 */
export function skannrInvocation(
  args: string,
  cliPath: string = path.join(__dirname, 'cli.js'),
  nodePath: string = process.execPath,
  nodeArgs: string[] = [],
): string[] {
  // sh treats backslashes as escapes; git for Windows' sh accepts C:/... paths.
  const unix = (p: string): string => p.replace(/\\/g, '/');
  const node = shQuote(unix(nodePath));
  const cli = shQuote(unix(cliPath));
  const pre = nodeArgs.map((a) => shQuote(unix(a)) + ' ').join('');
  return [
    `if [ -f ${cli} ] && [ -x ${node} ]; then`,
    `    ${node} ${pre}${cli} ${args} >/dev/null 2>&1 &`,
    `  else`,
    `    npx --no-install skannr ${args} >/dev/null 2>&1 &`,
    `  fi`,
  ];
}

export interface CliLocation {
  cliPath?: string;
  nodePath?: string;
  /** Arguments placed before the CLI path, e.g. a loader such as tsx in tests. */
  nodeArgs?: string[];
}

/** The marker-delimited block for one hook. */
export function hookBlock(hook: HookName, where: CliLocation = {}): string {
  // post-commit: compare the new commit with its parent (none for the first commit).
  // post-checkout $1=old $2=new $3=1 for a branch checkout, 0 for a file checkout.
  const range =
    hook === 'post-commit'
      ? 'FROM=$(git rev-parse --verify --quiet HEAD~1 2>/dev/null || echo none); TO=$(git rev-parse HEAD)'
      : '[ "$3" = "1" ] || exit 0; FROM="$1"; TO="$2"';
  const args = 'hooks refresh --root "$(git rev-parse --show-toplevel)" --from "$FROM" --to "$TO"';
  return [
    START_MARKER,
    '# Refresh skannr skeletons for files changed by this ' + (hook === 'post-commit' ? 'commit' : 'checkout') + '.',
    '# Runs in the background and never fails or slows git. Remove with: skannr hooks uninstall',
    `(`,
    `  ${range}`,
    ...skannrInvocation(args, where.cliPath, where.nodePath, where.nodeArgs).map((l) => `  ${l}`),
    `) >/dev/null 2>&1 || true`,
    END_MARKER,
  ].join('\n');
}

const SHEBANG = '#!/bin/sh';

export type HookChange = 'installed' | 'updated' | 'unchanged' | 'removed' | 'deleted' | 'absent';

export interface HookResult {
  hook: HookName;
  path: string;
  change: HookChange;
}

function blockSpan(content: string): { start: number; end: number } | null {
  const start = content.indexOf(START_MARKER);
  if (start < 0) return null;
  const endAt = content.indexOf(END_MARKER, start);
  if (endAt < 0) throw new Error('found the skannr start marker without an end marker; fix the hook by hand');
  return { start, end: endAt + END_MARKER.length };
}

/** Insert or replace the skannr block in hook content. Pure. */
export function addBlock(content: string, block: string): { text: string; change: HookChange } {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const body = block.split('\n').join(eol);
  if (content === '') return { text: `${SHEBANG}${eol}${eol}${body}${eol}`, change: 'installed' };

  const span = blockSpan(content);
  if (span) {
    const text = content.slice(0, span.start) + body + content.slice(span.end);
    return { text, change: text === content ? 'unchanged' : 'updated' };
  }

  // Insert after the shebang, before anything else, so an `exit` anywhere in
  // the existing hook cannot stop our block from running. The block itself runs
  // in a subshell and always succeeds, so it does not change the hook's result.
  const lines = content.split(/\r?\n/);
  if (lines[0].startsWith('#!')) {
    const [shebang, ...rest] = lines;
    return { text: [shebang, '', body, '', ...rest].join(eol), change: 'installed' };
  }
  return { text: [body, '', content].join(eol), change: 'installed' };
}

/**
 * Remove the skannr block, restoring the file byte for byte to what it was
 * before install. Returns `null` text when nothing else is left (only a shebang
 * and blank lines), so the caller can delete the file. Pure.
 */
export function removeBlock(content: string): { text: string | null; change: HookChange } {
  const span = blockSpan(content);
  if (!span) return { text: content, change: 'absent' };
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  let before = content.slice(0, span.start);
  let after = content.slice(span.end);
  // addBlock wrote `<shebang>\n\n<block>\n\n<rest>` (or `<block>\n\n<rest>`): undo exactly that.
  if (after.startsWith(eol + eol)) after = after.slice(2 * eol.length);
  else if (after.startsWith(eol)) after = after.slice(eol.length);
  if (before.endsWith(eol + eol)) before = before.slice(0, -eol.length);
  const text = before + after;
  const meaningful = text.split(/\r?\n/).filter((l) => l.trim() !== '' && l.trim() !== SHEBANG);
  return meaningful.length === 0 ? { text: null, change: 'deleted' } : { text, change: 'removed' };
}

export function installCacheHooks(root: string, where: CliLocation = {}): HookResult[] {
  const dir = gitHooksDir(root);
  fs.mkdirSync(dir, { recursive: true });
  return HOOK_NAMES.map((hook) => {
    const file = path.join(dir, hook);
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
    const { text, change } = addBlock(current, hookBlock(hook, where));
    if (change !== 'unchanged') fs.writeFileSync(file, text);
    fs.chmodSync(file, 0o755);
    return { hook, path: file, change };
  });
}

/**
 * The hooks fill `.skannr/cache` in the working tree, so make sure git ignores
 * it, as `skannr init` does. Appends only `.skannr/cache`, and only when no
 * existing line already covers it. Returns true when `.gitignore` was changed.
 */
export function ensureCacheIgnored(root: string): boolean {
  const file = path.join(root, '.gitignore');
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
  if (gitignoreCovers(current)) return false;
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  const sep = current === '' || current.endsWith('\n') ? '' : eol;
  fs.writeFileSync(file, `${current}${sep}${GITIGNORE_ENTRY}${eol}`, 'utf-8');
  return true;
}

export function uninstallCacheHooks(root: string): HookResult[] {
  const dir = gitHooksDir(root);
  return HOOK_NAMES.map((hook) => {
    const file = path.join(dir, hook);
    if (!fs.existsSync(file)) return { hook, path: file, change: 'absent' as const };
    const { text, change } = removeBlock(fs.readFileSync(file, 'utf-8'));
    if (change === 'deleted') fs.unlinkSync(file);
    else if (change === 'removed' && text !== null) fs.writeFileSync(file, text);
    return { hook, path: file, change };
  });
}

/** Files changed between two revisions, relative to the repository root. `from` may be "none" (first commit). */
export function changedFiles(root: string, from: string, to: string): string[] {
  const git = (args: string[]): string =>
    execFileSync('git', args, { cwd: root, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const zero = /^0+$/;
  const out =
    !from || from === 'none' || zero.test(from)
      ? git(['ls-tree', '-r', '--name-only', to])
      : git(['diff', '--name-only', '--diff-filter=ACMR', '-z', from, to]).split('\0').join('\n');
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

export interface RefreshResult {
  refreshed: string[];
  skipped: string[];
  failed: string[];
}

/**
 * Build (and so cache) the skeleton of every changed file skannr can
 * skeletonize. Files that are gone, unsupported, binary or too large are skipped.
 */
export async function refreshChanged(root: string, from: string, to: string): Promise<RefreshResult> {
  const result: RefreshResult = { refreshed: [], skipped: [], failed: [] };
  for (const rel of changedFiles(root, from, to)) {
    const abs = path.join(root, rel);
    const segments = rel.split('/');
    const ownCache = segments[0] === '.skannr';
    if (ownCache || !fs.existsSync(abs) || getAdapter(abs).name === 'generic' || segments.includes('node_modules')) {
      result.skipped.push(rel);
      continue;
    }
    try {
      const sk = await getFileSkeleton(root, rel);
      (sk.degraded ? result.skipped : result.refreshed).push(rel);
    } catch (err) {
      (err instanceof SkeletonError ? result.skipped : result.failed).push(rel);
    }
  }
  return result;
}
