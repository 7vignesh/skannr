/**
 * `skannr init` - one-command onboarding.
 *
 * Detects installed coding agents, merges the skannr MCP server into their
 * config (JSON, or TOML for Codex), writes a marker-delimited routing block
 * into each agent's instructions file, installs the guard pre-commit hook, and
 * optionally scaffolds a default rules file. Pure helpers (detection, MCP
 * merge, block upsert, planning) are separated from the filesystem actions so
 * they can be tested in isolation.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { installHook } from './guard/hook-installer';

/** The MCP server entry skannr adds when no global `skannr-mcp` is installed. */
export const SKANNR_MCP_ENTRY = {
  command: 'npx',
  args: ['-y', 'skannr', '--mcp'],
} as const;

/** The entry used when a global `skannr-mcp` binary is on PATH (no npx resolution at startup). */
export const SKANNR_MCP_BINARY_ENTRY = {
  command: 'skannr-mcp',
  args: [] as string[],
} as const;

/** A server command: what an agent runs to start skannr's MCP server. */
export interface McpCommand {
  command: string;
  args: readonly string[];
}

/** Config file format of an agent's MCP config. */
export type ConfigFormat = 'json' | 'toml';

/** A coding agent that skannr can configure. */
export interface AgentDef {
  /** Stable key used by `--agent <name>`. */
  key: string;
  /** Human-readable label for prompts. */
  label: string;
  /**
   * Candidate directories/files that indicate the agent is installed.
   * Paths starting with `~` resolve against home; others against the project root.
   */
  detectPaths: string[];
  /**
   * Project-local MCP config path (relative to root). Written by default.
   * Undefined when the agent has no project-local config.
   */
  projectConfigPath?: string;
  /**
   * Home-level MCP config path (`~`-relative). Written only with `--global`.
   * Undefined when the agent has no global config.
   */
  globalConfigPath?: string;
  /** Top-level key that holds the servers. VS Code uses `servers`. Default `mcpServers`. */
  serversKey?: ServersKey;
  /** Config file format. Default `json`. Codex uses TOML (`[mcp_servers.<name>]`). */
  format?: ConfigFormat;
  /**
   * Project-local instructions file (relative to root) that receives the skannr
   * routing block. Undefined when skannr does not write one for this agent.
   */
  instructionsPath?: string;
}

/** Top-level key an MCP config file uses for its server map. */
export type ServersKey = 'mcpServers' | 'servers';

/** The skannr server entry for a config format. VS Code's format requires `type`. */
export function mcpEntryFor(
  serversKey: ServersKey,
  server: McpCommand = SKANNR_MCP_ENTRY,
): Record<string, unknown> {
  const entry = { command: server.command, args: [...server.args] };
  return serversKey === 'servers' ? { type: 'stdio', ...entry } : entry;
}

/**
 * True when `current` already starts skannr in one of the two supported ways
 * (npx or the global binary) for this config format. Either form is accepted so
 * that teammates with and without a global install do not keep rewriting each
 * other's committed config.
 */
function isSkannrEntry(current: unknown, serversKey: ServersKey): boolean {
  if (!current) return false;
  const json = JSON.stringify(current);
  return [SKANNR_MCP_ENTRY, SKANNR_MCP_BINARY_ENTRY].some(
    (form) => json === JSON.stringify(mcpEntryFor(serversKey, form)),
  );
}

/**
 * True when an executable named `name` exists in one of the PATH directories.
 * Looks at the filesystem only; nothing is executed. On Windows, PATHEXT
 * extensions (`.cmd`, `.exe`, ...) are tried.
 */
export function findOnPath(
  name: string,
  pathEnv: string | undefined = process.env.PATH,
  pathExt: string | undefined = process.env.PATHEXT,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!pathEnv) return false;
  const exts = platform === 'win32' ? (pathExt || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean) : [''];
  // PATH is always in the host's format (`C:\...;D:\...` on Windows), so split by the host delimiter.
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      try {
        if (fs.statSync(path.join(dir, name + ext.toLowerCase())).isFile()) return true;
      } catch {
        // not here
      }
    }
  }
  return false;
}

/** Prefer the global `skannr-mcp` binary when it is installed; fall back to npx. */
export function resolveMcpCommand(env: NodeJS.ProcessEnv = process.env): McpCommand {
  return findOnPath('skannr-mcp', env.PATH ?? env.Path, env.PATHEXT)
    ? { command: SKANNR_MCP_BINARY_ENTRY.command, args: [...SKANNR_MCP_BINARY_ENTRY.args] }
    : { command: SKANNR_MCP_ENTRY.command, args: [...SKANNR_MCP_ENTRY.args] };
}

/** Built-in agent definitions. Order controls prompt/plan ordering. */
export const AGENTS: AgentDef[] = [
  {
    key: 'claude-code',
    label: 'Claude Code',
    detectPaths: ['~/.claude', '.mcp.json'],
    projectConfigPath: '.mcp.json',
    globalConfigPath: '~/.claude.json',
    instructionsPath: 'CLAUDE.md',
  },
  {
    key: 'cursor',
    label: 'Cursor',
    detectPaths: ['~/.cursor', '.cursor'],
    projectConfigPath: '.cursor/mcp.json',
    globalConfigPath: '~/.cursor/mcp.json',
    instructionsPath: '.cursor/rules/skannr.mdc',
  },
  {
    key: 'kiro',
    label: 'Kiro',
    detectPaths: ['~/.kiro', '.kiro'],
    projectConfigPath: '.kiro/settings/mcp.json',
    globalConfigPath: '~/.kiro/settings/mcp.json',
  },
  {
    key: 'vscode-copilot',
    label: 'VS Code Copilot',
    detectPaths: ['.vscode'],
    projectConfigPath: '.vscode/mcp.json',
    serversKey: 'servers',
  },
  {
    key: 'gemini-cli',
    label: 'Gemini CLI',
    detectPaths: ['~/.gemini', '.gemini'],
    projectConfigPath: '.gemini/settings.json',
    globalConfigPath: '~/.gemini/settings.json',
    instructionsPath: 'GEMINI.md',
  },
  {
    key: 'codex',
    label: 'Codex',
    detectPaths: ['~/.codex', '.codex'],
    // Codex reads project config only for trusted projects.
    projectConfigPath: '.codex/config.toml',
    globalConfigPath: '~/.codex/config.toml',
    format: 'toml',
    instructionsPath: 'AGENTS.md',
  },
  {
    key: 'pi',
    label: 'Pi',
    detectPaths: ['~/.pi', '.pi'],
    // Pi reads project config only after project trust is granted.
    projectConfigPath: '.pi/mcp.json',
    globalConfigPath: '~/.pi/agent/mcp.json',
    instructionsPath: 'AGENTS.md',
  },
];

/** Resolve a `~`-prefixed or root-relative path to an absolute path. */
export function resolvePath(p: string, home: string, root: string): string {
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(home, p.slice(2));
  }
  return path.join(root, p);
}

/** Return the agents whose detect paths exist. */
export function detectAgents(home: string, root: string): AgentDef[] {
  return AGENTS.filter((agent) =>
    agent.detectPaths.some((p) => fs.existsSync(resolvePath(p, home, root))),
  );
}

/**
 * Merge the skannr MCP entry into an existing MCP config object.
 * Pure: never touches the filesystem. Preserves other servers and keys.
 * Returns `{ config, changed }`. `changed` is false when skannr is already present and identical.
 */
export function mergeMcpConfig(
  existing: unknown,
  serversKey: ServersKey = 'mcpServers',
  server: McpCommand = SKANNR_MCP_ENTRY,
): { config: Record<string, unknown>; changed: boolean } {
  const base: Record<string, unknown> =
    existing && typeof existing === 'object' && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  const rawServers = base[serversKey];
  const servers: Record<string, unknown> =
    rawServers && typeof rawServers === 'object' && !Array.isArray(rawServers)
      ? { ...(rawServers as Record<string, unknown>) }
      : {};

  if (isSkannrEntry(servers.skannr, serversKey)) {
    return { config: base, changed: false };
  }

  servers.skannr = mcpEntryFor(serversKey, server);
  base[serversKey] = servers;
  return { config: base, changed: true };
}

/**
 * Remove `//` and block comments and trailing commas from JSONC text, leaving
 * string contents intact. Used only to tell "JSON with comments" apart from
 * "broken JSON"; skannr never writes the stripped text back.
 */
export function stripJsonc(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

/** Classify an existing config file's text. */
export function classifyJson(
  text: string,
): { kind: 'json'; value: unknown } | { kind: 'jsonc' } | { kind: 'invalid' } {
  if (text.trim() === '') return { kind: 'json', value: undefined };
  try {
    return { kind: 'json', value: JSON.parse(text) };
  } catch {
    try {
      JSON.parse(stripJsonc(text));
      return { kind: 'jsonc' };
    } catch {
      return { kind: 'invalid' };
    }
  }
}

/** The `[mcp_servers.skannr]` TOML table for Codex, produced by the TOML serializer. */
export function codexTomlBlock(server: McpCommand = SKANNR_MCP_ENTRY): string {
  return stringifyToml({ mcp_servers: { skannr: { command: server.command, args: [...server.args] } } });
}

/**
 * Add the skannr server to Codex `config.toml` text.
 *
 * The existing file is parsed first, so a broken file is never touched. When
 * skannr is absent, the serialized `[mcp_servers.skannr]` table is appended,
 * which keeps the user's comments and formatting. The result is parsed again
 * and must equal the old document plus exactly the skannr entry. An existing
 * but different skannr entry is reported and left alone, because rewriting it
 * in place would need a comment-preserving TOML editor.
 */
export function mergeCodexToml(
  existing: string,
  server: McpCommand = SKANNR_MCP_ENTRY,
):
  | { status: 'changed'; text: string }
  | { status: 'unchanged' }
  | { status: 'conflict' | 'invalid'; reason: string } {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(existing) as Record<string, unknown>;
  } catch (err) {
    return { status: 'invalid', reason: (err instanceof Error ? err.message : String(err)).split('\n')[0] };
  }

  const servers = parsed.mcp_servers as Record<string, unknown> | undefined;
  if (servers !== undefined && (typeof servers !== 'object' || Array.isArray(servers))) {
    return { status: 'conflict', reason: '`mcp_servers` is not a table' };
  }
  if (servers?.skannr !== undefined) {
    return isSkannrEntry(servers.skannr, 'mcpServers')
      ? { status: 'unchanged' }
      : { status: 'conflict', reason: 'an [mcp_servers.skannr] entry with different settings already exists' };
  }

  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const block = codexTomlBlock(server).replace(/\n/g, eol);
  const separator = existing === '' ? '' : existing.endsWith(eol) ? eol : eol + eol;
  const text = existing + separator + block;

  let reparsed: unknown;
  try {
    reparsed = parseToml(text);
  } catch {
    // e.g. `mcp_servers = { ... }` as an inline table cannot be extended by a table header
    return { status: 'conflict', reason: '`mcp_servers` is defined inline and cannot be extended safely' };
  }
  const expected = {
    ...parsed,
    mcp_servers: { ...(servers ?? {}), skannr: { command: server.command, args: [...server.args] } },
  };
  if (JSON.stringify(reparsed) !== JSON.stringify(expected)) {
    return { status: 'conflict', reason: 'appending the table would change other settings' };
  }
  return { status: 'changed', text };
}

export const ROUTING_START = '<!-- skannr:start -->';
export const ROUTING_END = '<!-- skannr:end -->';

/** The routing block written into agent instruction files. */
/**
 * The routing block written into agent instruction files.
 *
 * The 120-line threshold comes from `npm run bench:tools` (docs/BENCHMARKS.md):
 * every file under ~70 lines cost more tokens through skeleton + slice than as
 * a plain read, and files of ~160+ lines mostly cost less. When an answer needs
 * several symbols of one file, slices add up past the file itself.
 */
export const ROUTING_SMALL_FILE_LINES = 120;

export const ROUTING_BLOCK = [
  ROUTING_START,
  '## Code navigation with skannr',
  '',
  'This project has the skannr MCP server configured. Choose how to read a source file by its size:',
  '',
  `- **Under about ${ROUTING_SMALL_FILE_LINES} lines:** read it directly. For small files the skeleton plus a symbol slice costs more tokens than the file.`,
  `- **${ROUTING_SMALL_FILE_LINES} lines or more:** call \`get_file_skeleton\` (root: the absolute project root, path: the file) to see its signatures and the exact line range of every symbol. Then call \`read_symbol_range\` with a symbol name from those ranges, or with \`start_line\`/\`end_line\`, to read only the code you need. If you need most of the file's symbols, read the whole file instead.`,
  '- **Finding files:** for questions like "where is X" or "how does Y work", call `scan_codebase` first.',
  '',
  'Always read the full file before you edit it. Without MCP, `npx skannr skeleton <file>` prints the same skeleton and line ranges.',
  ROUTING_END,
].join('\n');

/** Frontmatter for the Cursor rule file skannr creates (`.mdc` rules need it to load). */
export const CURSOR_RULE_FRONTMATTER = [
  '---',
  'description: Use skannr skeletons and line ranges before reading large files in full',
  'alwaysApply: true',
  '---',
  '',
].join('\n');

/**
 * Insert or replace the marker-delimited skannr block in `content`.
 * Everything outside the markers is preserved byte for byte, and the file's
 * line endings are kept. Malformed markers (only one, duplicated, or out of
 * order) are reported instead of guessed at.
 */
export function upsertRoutingBlock(
  content: string,
  block: string = ROUTING_BLOCK,
): { status: 'changed'; text: string } | { status: 'unchanged' } | { status: 'malformed'; reason: string } {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const body = block.replace(/\r?\n/g, eol);
  const count = (s: string): number => content.split(s).length - 1;
  const starts = count(ROUTING_START);
  const ends = count(ROUTING_END);

  if (starts === 0 && ends === 0) {
    const separator =
      content === '' || content.endsWith(eol + eol) ? '' : content.endsWith(eol) ? eol : eol + eol;
    return { status: 'changed', text: content + separator + body + eol };
  }
  if (starts !== 1 || ends !== 1) {
    return { status: 'malformed', reason: `found ${starts} start and ${ends} end skannr markers (expected one of each)` };
  }
  const s = content.indexOf(ROUTING_START);
  const e = content.indexOf(ROUTING_END);
  if (e < s) return { status: 'malformed', reason: 'the skannr end marker comes before the start marker' };

  const text = content.slice(0, s) + body + content.slice(e + ROUTING_END.length);
  return text === content ? { status: 'unchanged' } : { status: 'changed', text };
}

/** A single action the init plan will perform. */
export interface PlanEntry {
  kind: 'mcp' | 'instructions' | 'hook' | 'rules' | 'gitignore' | 'skip';
  /** Absolute target path (or agent key for `skip`). */
  target: string;
  /** What will happen, for the confirm prompt. */
  description: string;
  /** For `mcp` entries: the top-level servers key of the target file. */
  serversKey?: ServersKey;
  /** For `mcp` entries: the config file format. */
  format?: ConfigFormat;
  /** For `mcp` entries: the command written for the skannr server. */
  server?: McpCommand;
}

/** Default rules written when scaffolding `.skannr/rules.json`. */
const DEFAULT_RULES_FILE = {
  rules: [
    {
      id: 'no-hardcoded-secrets',
      description:
        'Do not hardcode API keys, passwords, tokens, or connection strings. Use environment variables.',
      severity: 'critical',
      fixable: false,
      category: 'security',
    },
    {
      id: 'no-console-log',
      description: 'Remove console.log statements before committing; use a proper logger.',
      severity: 'medium',
      fixable: true,
      category: 'code-quality',
    },
  ],
};

/** The only path `init` ever adds to `.gitignore`. */
export const GITIGNORE_ENTRY = '.skannr/cache';

/** True when `.gitignore` content already ignores the skannr cache directory. */
export function gitignoreCovers(content: string): boolean {
  const covered = new Set(['.skannr', '.skannr/', '/.skannr', '/.skannr/', '.skannr/cache', '.skannr/cache/', '/.skannr/cache', '/.skannr/cache/']);
  return content.split(/\r?\n/).some((line) => covered.has(line.trim()));
}

/**
 * Build the plan: which MCP configs to touch, whether to install the hook,
 * and whether to scaffold rules. Does not write anything.
 *
 * By default only project-local MCP configs are written. With `global: true`,
 * home-level configs are written instead. Agents that lack the chosen config
 * kind produce a `skip` entry so the user sees why.
 */
export function planInit(
  agents: AgentDef[],
  home: string,
  root: string,
  opts: { scaffoldRules?: boolean; global?: boolean; agentRules?: boolean; server?: McpCommand } = {},
): PlanEntry[] {
  const { scaffoldRules = true, global = false, agentRules = true, server = SKANNR_MCP_ENTRY } = opts;
  const plan: PlanEntry[] = [];

  for (const agent of agents) {
    const relPath = global ? agent.globalConfigPath : agent.projectConfigPath;
    if (!relPath) {
      plan.push({
        kind: 'skip',
        target: agent.key,
        description: `Skip ${agent.label}: no ${global ? 'global' : 'project-local'} MCP config (use ${global ? '(drop --global)' : '--global'})`,
      });
      continue;
    }
    const target = resolvePath(relPath, home, root);
    const exists = fs.existsSync(target);
    plan.push({
      kind: 'mcp',
      target,
      description: `${exists ? 'Update' : 'Create'} ${agent.label} MCP config: add skannr server (${[server.command, ...server.args].join(' ')})`,
      serversKey: agent.serversKey ?? 'mcpServers',
      format: agent.format ?? 'json',
      server: { command: server.command, args: [...server.args] },
    });
  }

  // Routing blocks describe this project, so they are only written in project scope.
  if (agentRules && !global) {
    const seen = new Set<string>();
    for (const agent of agents) {
      if (!agent.instructionsPath) continue;
      const target = resolvePath(agent.instructionsPath, home, root);
      if (seen.has(target)) continue;
      seen.add(target);
      const users = agents.filter((a) => a.instructionsPath === agent.instructionsPath).map((a) => a.label);
      plan.push({
        kind: 'instructions',
        target,
        description: `${fs.existsSync(target) ? 'Update' : 'Create'} ${agent.instructionsPath} (${users.join(', ')}): add skannr routing block between markers`,
      });
    }
  }

  if (fs.existsSync(path.join(root, '.git'))) {
    plan.push({
      kind: 'hook',
      target: path.join(root, '.git', 'hooks', 'pre-commit'),
      description: 'Install guard pre-commit hook',
    });
  }

  if (fs.existsSync(path.join(root, '.git'))) {
    const gitignorePath = path.join(root, '.gitignore');
    const current = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf-8') : '';
    if (!gitignoreCovers(current)) {
      plan.push({
        kind: 'gitignore',
        target: gitignorePath,
        description: `Add ${GITIGNORE_ENTRY} to .gitignore`,
      });
    }
  }

  if (scaffoldRules) {
    const rulesPath = path.join(root, '.skannr', 'rules.json');
    if (!fs.existsSync(rulesPath)) {
      plan.push({
        kind: 'rules',
        target: rulesPath,
        description: 'Scaffold default rules at .skannr/rules.json',
      });
    }
  }

  return plan;
}

/** Result of applying one plan entry. */
export interface ApplyResult {
  entry: PlanEntry;
  status: 'written' | 'unchanged' | 'skipped';
  message: string;
}

/** The snippet a user can paste by hand when skannr refuses to edit a file. */
function manualSnippet(entry: PlanEntry): string {
  const server = entry.server ?? SKANNR_MCP_ENTRY;
  if (entry.format === 'toml') return codexTomlBlock(server).trimEnd();
  const key = entry.serversKey ?? 'mcpServers';
  return JSON.stringify({ [key]: { skannr: mcpEntryFor(key, server) } }, null, 2);
}

/** Write the skannr MCP entry into a config file, merging with existing content. */
function applyMcp(entry: PlanEntry): ApplyResult {
  const { target } = entry;
  const server = entry.server ?? SKANNR_MCP_ENTRY;
  const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf-8') : '';

  if (entry.format === 'toml') {
    const merged = mergeCodexToml(current, server);
    if (merged.status === 'unchanged') {
      return { entry, status: 'unchanged', message: `Already configured: ${target}` };
    }
    if (merged.status !== 'changed') {
      return {
        entry,
        status: 'skipped',
        message:
          `Skipped ${target}: ${merged.status === 'invalid' ? `not valid TOML (${merged.reason})` : merged.reason}. ` +
          `Add this yourself:\n${manualSnippet(entry)}`,
      };
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, merged.text, 'utf-8');
    return { entry, status: 'written', message: `Wrote ${target}` };
  }

  const parsed = classifyJson(current);
  if (parsed.kind === 'jsonc') {
    return {
      entry,
      status: 'skipped',
      message:
        `Skipped ${target}: the file has comments or trailing commas (JSONC). Rewriting it would delete them, ` +
        `so skannr left it unchanged. Add this yourself:\n${manualSnippet(entry)}`,
    };
  }
  if (parsed.kind === 'invalid') {
    return {
      entry,
      status: 'skipped',
      message: `Skipped ${target}: existing file is not valid JSON (leave it to fix manually)`,
    };
  }

  const { config, changed } = mergeMcpConfig(parsed.value, entry.serversKey ?? 'mcpServers', server);
  if (!changed) {
    return { entry, status: 'unchanged', message: `Already configured: ${target}` };
  }

  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(config, null, 2) + '\n', 'utf-8');
  return { entry, status: 'written', message: `Wrote ${target}` };
}

/** Insert or refresh the skannr routing block in an agent instructions file. */
function applyInstructions(entry: PlanEntry): ApplyResult {
  const { target } = entry;
  const exists = fs.existsSync(target);
  // A new Cursor rule file needs frontmatter, or Cursor ignores it.
  const current = exists ? fs.readFileSync(target, 'utf-8') : target.endsWith('.mdc') ? CURSOR_RULE_FRONTMATTER : '';
  const result = upsertRoutingBlock(current);
  if (result.status === 'unchanged') {
    return { entry, status: 'unchanged', message: `Routing block up to date: ${target}` };
  }
  if (result.status === 'malformed') {
    return { entry, status: 'skipped', message: `Skipped ${target}: ${result.reason}. Fix the markers and re-run.` };
  }
  const hadBlock = current.includes(ROUTING_START);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, result.text, 'utf-8');
  const verb = !exists ? 'Wrote' : hadBlock ? 'Updated' : 'Added';
  return { entry, status: 'written', message: `${verb} routing block in ${target}` };
}

/** Append the skannr cache entry to `.gitignore`, creating the file if needed. */
function applyGitignore(entry: PlanEntry): ApplyResult {
  const current = fs.existsSync(entry.target) ? fs.readFileSync(entry.target, 'utf-8') : '';
  if (gitignoreCovers(current)) {
    return { entry, status: 'unchanged', message: `Already ignored: ${GITIGNORE_ENTRY}` };
  }
  const separator = current === '' || current.endsWith('\n') ? '' : '\n';
  fs.writeFileSync(entry.target, `${current}${separator}${GITIGNORE_ENTRY}\n`, 'utf-8');
  return { entry, status: 'written', message: `Added ${GITIGNORE_ENTRY} to ${entry.target}` };
}

/** Execute a plan. `root` is needed for the hook install. */
export function applyInit(plan: PlanEntry[], root: string): ApplyResult[] {
  const results: ApplyResult[] = [];

  for (const entry of plan) {
    if (entry.kind === 'skip') {
      results.push({ entry, status: 'skipped', message: entry.description });
    } else if (entry.kind === 'mcp') {
      results.push(applyMcp(entry));
    } else if (entry.kind === 'instructions') {
      results.push(applyInstructions(entry));
    } else if (entry.kind === 'hook') {
      const { installed, message } = installHook(root);
      results.push({
        entry,
        status: installed ? (message === 'Hook already installed.' ? 'unchanged' : 'written') : 'skipped',
        message,
      });
    } else if (entry.kind === 'gitignore') {
      results.push(applyGitignore(entry));
    } else {
      // rules
      if (fs.existsSync(entry.target)) {
        results.push({ entry, status: 'unchanged', message: `Already exists: ${entry.target}` });
      } else {
        fs.mkdirSync(path.dirname(entry.target), { recursive: true });
        fs.writeFileSync(entry.target, JSON.stringify(DEFAULT_RULES_FILE, null, 2) + '\n', 'utf-8');
        results.push({ entry, status: 'written', message: `Wrote ${entry.target}` });
      }
    }
  }

  return results;
}

export interface InitOptions {
  root: string;
  /** Skip the confirm prompt. */
  yes?: boolean;
  /** Restrict to a single agent by key. */
  agent?: string;
  /** Override home dir (for tests). */
  home?: string;
  /** Skip rules scaffolding. */
  noRules?: boolean;
  /** Write home-level configs instead of project-local ones. */
  global?: boolean;
  /** Skip writing the routing block into CLAUDE.md / AGENTS.md / GEMINI.md / .cursor/rules. */
  noAgentRules?: boolean;
  /** Override the server command (for tests). Default: `skannr-mcp` if on PATH, else npx. */
  server?: McpCommand;
}

/**
 * Run the full init flow for the CLI: detect, plan, confirm, apply.
 * Returns an exit code. Prompting is delegated to `confirm` so tests can skip it.
 */
export async function runInit(
  options: InitOptions,
  confirm: (plan: PlanEntry[]) => Promise<boolean>,
): Promise<number> {
  const root = path.resolve(options.root);
  const home = options.home ?? os.homedir();

  let agents = detectAgents(home, root);
  if (options.agent) {
    const match = AGENTS.find((a) => a.key === options.agent);
    if (!match) {
      process.stderr.write(
        `Unknown agent "${options.agent}". Valid: ${AGENTS.map((a) => a.key).join(', ')}\n`,
      );
      return 2;
    }
    agents = [match];
  }

  if (agents.length === 0) {
    process.stdout.write(
      'No supported coding agents detected. Use --agent <name> to configure one explicitly.\n' +
        `Valid agents: ${AGENTS.map((a) => a.key).join(', ')}\n`,
    );
    return 0;
  }

  const plan = planInit(agents, home, root, {
    scaffoldRules: !options.noRules,
    global: options.global,
    agentRules: !options.noAgentRules,
    server: options.server ?? resolveMcpCommand(),
  });
  const actionable = plan.filter((p) => p.kind !== 'skip');
  if (actionable.length === 0) {
    for (const p of plan) process.stdout.write(`  ! ${p.description}\n`);
    process.stdout.write('\nNothing to configure for the selected scope.\n');
    return 0;
  }

  if (!options.yes) {
    const ok = await confirm(plan);
    if (!ok) {
      process.stdout.write('Aborted. No changes made.\n');
      return 0;
    }
  }

  const results = applyInit(plan, root);
  for (const r of results) {
    const mark = r.status === 'written' ? '+' : r.status === 'unchanged' ? '=' : '!';
    process.stdout.write(`  ${mark} ${r.message}\n`);
  }
  const localConfigs = results.filter(
    (r) => (r.entry.kind === 'mcp' || r.entry.kind === 'instructions') && r.status !== 'skipped' && r.entry.target.startsWith(root),
  );
  if (localConfigs.length > 0) {
    process.stdout.write(
      '\nNote: the agent config and instruction files above are project-local. Commit them to share skannr with your team,\n' +
        `or add them to .gitignore yourself. init only ever adds ${GITIGNORE_ENTRY} to .gitignore.\n`,
    );
  }
  if (results.some((r) => r.entry.kind === 'mcp' && r.entry.server?.command === 'npx')) {
    process.stdout.write(
      '\nTip: `npm install -g skannr` before running init makes agents start `skannr-mcp` directly instead of resolving it through npx on every start.\n',
    );
  }
  process.stdout.write('\nDone. Say to your agent: "review my staged changes with skannr".\n');
  return 0;
}
