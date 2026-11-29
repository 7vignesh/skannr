/**
 * `skannr init` agent routing blocks, Codex TOML, Pi, JSONC handling and the
 * skannr-mcp binary preference. Exact file contents are pinned for every agent.
 * All filesystem work happens in temp dirs, never the real home.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parse as parseToml } from 'smol-toml';

import {
  AGENTS,
  type McpCommand,
  ROUTING_BLOCK,
  ROUTING_END,
  ROUTING_START,
  SKANNR_MCP_BINARY_ENTRY,
  SKANNR_MCP_ENTRY,
  applyInit,
  classifyJson,
  findOnPath,
  mergeCodexToml,
  mergeMcpConfig,
  planInit,
  resolveMcpCommand,
  runInit,
  upsertRoutingBlock,
} from '../src/init';

const NPX = { command: SKANNR_MCP_ENTRY.command, args: [...SKANNR_MCP_ENTRY.args] };
const BIN = { command: SKANNR_MCP_BINARY_ENTRY.command, args: [...SKANNR_MCP_BINARY_ENTRY.args] };

let home: string;
let root: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-home-'));
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-root-'));
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
});

function agent(key: string) {
  const a = AGENTS.find((x) => x.key === key);
  if (!a) throw new Error(`no agent ${key}`);
  return a;
}

function read(rel: string): string {
  return fs.readFileSync(path.join(root, rel), 'utf-8');
}

/** Run init for one agent (project scope, no rules, no git) and return the files it wrote. */
function initOne(key: string, server: McpCommand = NPX): Record<string, string> {
  const results = applyInit(planInit([agent(key)], home, root, { scaffoldRules: false, server }), root);
  const out: Record<string, string> = {};
  for (const r of results) {
    expect(r.status).toBe('written');
    out[path.relative(root, r.entry.target).split(path.sep).join('/')] = fs.readFileSync(r.entry.target, 'utf-8');
  }
  return out;
}

const BLOCK_FILE = ROUTING_BLOCK + '\n';

const MCP_JSON = JSON.stringify({ mcpServers: { skannr: NPX } }, null, 2) + '\n';

describe('exact output per agent (project scope, npx)', () => {
  it('Claude Code: .mcp.json + CLAUDE.md', () => {
    expect(initOne('claude-code')).toEqual({ '.mcp.json': MCP_JSON, 'CLAUDE.md': BLOCK_FILE });
  });

  it('Cursor: .cursor/mcp.json + .cursor/rules/skannr.mdc with alwaysApply frontmatter', () => {
    expect(initOne('cursor')).toEqual({
      '.cursor/mcp.json': MCP_JSON,
      '.cursor/rules/skannr.mdc':
        '---\n' +
        'description: Use skannr skeletons and line ranges before reading large files in full\n' +
        'alwaysApply: true\n' +
        '---\n' +
        '\n' +
        BLOCK_FILE,
    });
  });

  it('Gemini CLI: .gemini/settings.json + GEMINI.md', () => {
    expect(initOne('gemini-cli')).toEqual({ '.gemini/settings.json': MCP_JSON, 'GEMINI.md': BLOCK_FILE });
  });

  it('Kiro: .kiro/settings/mcp.json only (no instructions file)', () => {
    expect(initOne('kiro')).toEqual({ '.kiro/settings/mcp.json': MCP_JSON });
  });

  it('VS Code Copilot: .vscode/mcp.json in "servers" format only', () => {
    expect(initOne('vscode-copilot')).toEqual({
      '.vscode/mcp.json': JSON.stringify({ servers: { skannr: { type: 'stdio', ...NPX } } }, null, 2) + '\n',
    });
  });

  it('Codex: .codex/config.toml [mcp_servers.skannr] + AGENTS.md', () => {
    expect(initOne('codex')).toEqual({
      '.codex/config.toml': '[mcp_servers.skannr]\ncommand = "npx"\nargs = [ "-y", "skannr", "--mcp" ]\n',
      'AGENTS.md': BLOCK_FILE,
    });
    expect(parseToml(read('.codex/config.toml'))).toEqual({ mcp_servers: { skannr: NPX } });
  });

  it('Pi: .pi/mcp.json + AGENTS.md', () => {
    expect(initOne('pi')).toEqual({ '.pi/mcp.json': MCP_JSON, 'AGENTS.md': BLOCK_FILE });
  });

  it('with skannr-mcp on PATH every config uses the binary', () => {
    const files = { ...initOne('claude-code', BIN), ...initOne('codex', BIN) };
    expect(files['.mcp.json']).toBe(JSON.stringify({ mcpServers: { skannr: { command: 'skannr-mcp', args: [] } } }, null, 2) + '\n');
    expect(files['.codex/config.toml']).toBe('[mcp_servers.skannr]\ncommand = "skannr-mcp"\nargs = []\n');
  });
});

describe('global scope', () => {
  it('writes Codex and Pi home configs and never writes routing blocks', () => {
    const plan = planInit([agent('codex'), agent('pi')], home, root, { scaffoldRules: false, global: true, server: NPX });
    expect(plan.map((p) => p.kind)).toEqual(['mcp', 'mcp']);
    applyInit(plan, root);
    expect(parseToml(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf-8'))).toEqual({ mcp_servers: { skannr: NPX } });
    expect(JSON.parse(fs.readFileSync(path.join(home, '.pi', 'agent', 'mcp.json'), 'utf-8'))).toEqual({ mcpServers: { skannr: NPX } });
    expect(fs.readdirSync(root)).toEqual([]);
  });
});

describe('routing block', () => {
  it('plans AGENTS.md once when Codex and Pi share it', () => {
    const plan = planInit([agent('codex'), agent('pi')], home, root, { scaffoldRules: false, server: NPX });
    const instr = plan.filter((p) => p.kind === 'instructions');
    expect(instr).toHaveLength(1);
    expect(instr[0].description).toContain('AGENTS.md (Codex, Pi)');
  });

  it('appends to an existing file and leaves user text untouched', () => {
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), '# Team notes\n\nUse pnpm.\n');
    applyInit(planInit([agent('claude-code')], home, root, { scaffoldRules: false, server: NPX }), root);
    expect(read('CLAUDE.md')).toBe('# Team notes\n\nUse pnpm.\n\n' + BLOCK_FILE);
  });

  it('re-running is a no-op, and a stale block is replaced in place without touching notes around it', () => {
    const before = '# Notes above\n\n';
    const after = '\n\n## Notes below\nkeep me\n';
    fs.writeFileSync(path.join(root, 'AGENTS.md'), before + `${ROUTING_START}\nold text\n${ROUTING_END}` + after);

    const first = applyInit(planInit([agent('pi')], home, root, { scaffoldRules: false, server: NPX }), root);
    expect(first.find((r) => r.entry.kind === 'instructions')!.status).toBe('written');
    expect(read('AGENTS.md')).toBe(before + ROUTING_BLOCK + after);

    const second = applyInit(planInit([agent('pi')], home, root, { scaffoldRules: false, server: NPX }), root);
    expect(second.map((r) => r.status)).toEqual(['unchanged', 'unchanged']);
    expect(read('AGENTS.md')).toBe(before + ROUTING_BLOCK + after);
  });

  it('keeps CRLF line endings', () => {
    const out = upsertRoutingBlock('# Notes\r\n');
    expect(out.status).toBe('changed');
    const text = (out as { text: string }).text;
    expect(text.startsWith('# Notes\r\n\r\n<!-- skannr:start -->\r\n')).toBe(true);
    expect(text.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('refuses malformed markers and leaves the file alone', () => {
    for (const bad of [
      `${ROUTING_START}\nno end\n`,
      `${ROUTING_END}\n${ROUTING_START}\n`,
      `${ROUTING_START}\n${ROUTING_END}\n${ROUTING_START}\n${ROUTING_END}\n`,
    ]) {
      expect(upsertRoutingBlock(bad).status).toBe('malformed');
    }
    fs.writeFileSync(path.join(root, 'GEMINI.md'), `${ROUTING_START}\nno end\n`);
    const results = applyInit(planInit([agent('gemini-cli')], home, root, { scaffoldRules: false, server: NPX }), root);
    expect(results.find((r) => r.entry.kind === 'instructions')!.status).toBe('skipped');
    expect(read('GEMINI.md')).toBe(`${ROUTING_START}\nno end\n`);
  });

  it('an existing Cursor rule file is not given a second frontmatter', () => {
    fs.mkdirSync(path.join(root, '.cursor', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(root, '.cursor', 'rules', 'skannr.mdc'), '---\nalwaysApply: false\n---\n\nmine\n');
    applyInit(planInit([agent('cursor')], home, root, { scaffoldRules: false, server: NPX }), root);
    expect(read('.cursor/rules/skannr.mdc')).toBe('---\nalwaysApply: false\n---\n\nmine\n\n' + BLOCK_FILE);
  });

  it('--no-agent-rules skips instruction files', () => {
    const plan = planInit(AGENTS, home, root, { scaffoldRules: false, agentRules: false, server: NPX });
    expect(plan.some((p) => p.kind === 'instructions')).toBe(false);
  });
});

describe('Codex TOML merge', () => {
  it('appends to an existing config, keeps comments and other servers byte for byte', () => {
    const existing = '# my settings\nmodel = "o3" # keep\n\n[mcp_servers.other]\ncommand = "x"\n';
    const out = mergeCodexToml(existing, NPX);
    expect(out).toEqual({ status: 'changed', text: existing + '\n[mcp_servers.skannr]\ncommand = "npx"\nargs = [ "-y", "skannr", "--mcp" ]\n' });
    expect(parseToml((out as { text: string }).text)).toEqual({
      model: 'o3',
      mcp_servers: { other: { command: 'x' }, skannr: NPX },
    });
  });

  it('is idempotent and accepts either npx or the binary as already configured', () => {
    const once = (mergeCodexToml('', NPX) as { text: string }).text;
    expect(mergeCodexToml(once, NPX)).toEqual({ status: 'unchanged' });
    expect(mergeCodexToml(once, BIN)).toEqual({ status: 'unchanged' });
  });

  it('never touches invalid TOML, a different skannr entry, or an inline mcp_servers table', () => {
    expect(mergeCodexToml('model = = "x"\n', NPX).status).toBe('invalid');
    expect(mergeCodexToml('[mcp_servers.skannr]\ncommand = "custom"\n', NPX).status).toBe('conflict');
    expect(mergeCodexToml('mcp_servers = { other = { command = "x" } }\n', NPX).status).toBe('conflict');
    expect(mergeCodexToml('mcp_servers = 3\n', NPX).status).toBe('conflict');
  });

  it('applyInit reports a skipped Codex file with a paste-able snippet and leaves it unchanged', () => {
    fs.mkdirSync(path.join(root, '.codex'));
    fs.writeFileSync(path.join(root, '.codex', 'config.toml'), 'broken = = 1\n');
    const results = applyInit(planInit([agent('codex')], home, root, { scaffoldRules: false, agentRules: false, server: NPX }), root);
    expect(results[0].status).toBe('skipped');
    expect(results[0].message).toContain('not valid TOML');
    expect(results[0].message).toContain('[mcp_servers.skannr]');
    expect(read('.codex/config.toml')).toBe('broken = = 1\n');
  });
});

describe('JSONC configs', () => {
  it('classifies JSON, JSONC and broken files', () => {
    expect(classifyJson('{"a": 1}')).toEqual({ kind: 'json', value: { a: 1 } });
    expect(classifyJson('')).toEqual({ kind: 'json', value: undefined });
    expect(classifyJson('{\n  // comment\n  "a": "http://x", /* c */ "b": [1,],\n}')).toEqual({ kind: 'jsonc' });
    expect(classifyJson('{ not json')).toEqual({ kind: 'invalid' });
  });

  it('warns instead of silently skipping, and keeps the file and its comments', () => {
    fs.mkdirSync(path.join(root, '.vscode'));
    const original = '{\n  // my servers\n  "servers": {}\n}\n';
    fs.writeFileSync(path.join(root, '.vscode', 'mcp.json'), original);
    const results = applyInit(planInit([agent('vscode-copilot')], home, root, { scaffoldRules: false, server: NPX }), root);
    expect(results[0].status).toBe('skipped');
    expect(results[0].message).toMatch(/comments or trailing commas \(JSONC\)/);
    expect(results[0].message).toContain('"servers"');
    expect(results[0].message).toContain('"type": "stdio"');
    expect(read('.vscode/mcp.json')).toBe(original);
  });
});

describe('skannr-mcp preference', () => {
  it('findOnPath finds an executable by name, with PATHEXT on Windows', () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-bin-'));
    try {
      fs.writeFileSync(path.join(bin, 'skannr-mcp'), '');
      fs.writeFileSync(path.join(bin, 'other.cmd'), '');
      expect(findOnPath('skannr-mcp', bin, undefined, 'linux')).toBe(true);
      expect(findOnPath('missing', bin, undefined, 'linux')).toBe(false);
      expect(findOnPath('other', bin, '.EXE;.CMD', 'win32')).toBe(true);
      expect(findOnPath('skannr-mcp', ['/nonexistent-dir', bin].join(path.delimiter), undefined, 'linux')).toBe(true);
      expect(findOnPath('skannr-mcp', undefined)).toBe(false);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });

  it('resolveMcpCommand prefers the binary and falls back to npx', () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-bin-'));
    try {
      const name = process.platform === 'win32' ? 'skannr-mcp.cmd' : 'skannr-mcp';
      fs.writeFileSync(path.join(bin, name), '');
      expect(resolveMcpCommand({ PATH: bin, PATHEXT: '.CMD' })).toEqual(BIN);
      expect(resolveMcpCommand({ PATH: '' })).toEqual(NPX);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });

  it('an existing npx entry is kept when the binary is preferred (and vice versa)', () => {
    expect(mergeMcpConfig({ mcpServers: { skannr: NPX } }, 'mcpServers', BIN).changed).toBe(false);
    expect(mergeMcpConfig({ mcpServers: { skannr: BIN } }, 'mcpServers', NPX).changed).toBe(false);
    expect(mergeMcpConfig({ servers: { skannr: { type: 'stdio', ...BIN } } }, 'servers', NPX).changed).toBe(false);
  });
});

describe('runInit end to end', () => {
  it('configures Codex and Pi with --agent and is idempotent', async () => {
    const out = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(await runInit({ root, home, agent: 'codex', yes: true, noRules: true, server: NPX }, async () => true)).toBe(0);
    expect(await runInit({ root, home, agent: 'pi', yes: true, noRules: true, server: NPX }, async () => true)).toBe(0);
    const snapshot = { toml: read('.codex/config.toml'), pi: read('.pi/mcp.json'), agents: read('AGENTS.md') };
    expect(await runInit({ root, home, agent: 'codex', yes: true, noRules: true, server: NPX }, async () => true)).toBe(0);
    expect(await runInit({ root, home, agent: 'pi', yes: true, noRules: true, server: NPX }, async () => true)).toBe(0);
    expect({ toml: read('.codex/config.toml'), pi: read('.pi/mcp.json'), agents: read('AGENTS.md') }).toEqual(snapshot);
    expect(snapshot.agents).toBe(BLOCK_FILE);
    const printed = out.mock.calls.map((c) => String(c[0])).join('');
    expect(printed).toContain('npm install -g skannr');
  });

  it('detects Codex and Pi by their home folders', async () => {
    fs.mkdirSync(path.join(home, '.codex'));
    fs.mkdirSync(path.join(home, '.pi'));
    jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await runInit({ root, home, yes: true, noRules: true, server: NPX }, async () => true);
    expect(fs.existsSync(path.join(root, '.codex', 'config.toml'))).toBe(true);
    expect(fs.existsSync(path.join(root, '.pi', 'mcp.json'))).toBe(true);
    expect(fs.existsSync(path.join(home, '.codex', 'config.toml'))).toBe(false);
  });
});
