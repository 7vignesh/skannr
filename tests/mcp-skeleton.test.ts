/**
 * Integration test: the real MCP server over the SDK's in-memory transport.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/mcp-server';

let root: string;
let client: Client;

beforeAll(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-mcp-')));
  fs.writeFileSync(
    path.join(root, 'calc.ts'),
    'export function add(a: number, b: number): number {\n  return a + b;\n}\n\nexport function sub(a: number, b: number): number {\n  return a - b;\n}\n',
  );
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await createMcpServer().connect(serverT);
  client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientT);
});

afterAll(async () => {
  await client.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function textOf(res: any): string {
  return res.content[0].text as string;
}

describe('MCP skeleton tools', () => {
  it('lists the new tools alongside the existing ones', async () => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining(['scan_codebase', 'blast_radius', 'guard_review', 'get_file_skeleton', 'read_symbol_range']),
    );
  });

  it('get_file_skeleton returns skeleton + line ranges, then serves from cache', async () => {
    const first = JSON.parse(textOf(await client.callTool({ name: 'get_file_skeleton', arguments: { root, path: 'calc.ts' } })));
    expect(first.cached).toBe(false);
    expect(first.skeleton).toContain('function add');
    expect(first.lineRanges).toEqual(
      expect.arrayContaining([
        { symbol: 'function add', start: 1, end: 3 },
        { symbol: 'function sub', start: 5, end: 7 },
      ]),
    );
    expect(fs.readdirSync(path.join(root, '.skannr', 'cache')).filter((f) => f.endsWith('.json'))).toHaveLength(1);

    const second = JSON.parse(textOf(await client.callTool({ name: 'get_file_skeleton', arguments: { root, path: 'calc.ts' } })));
    expect(second.cached).toBe(true);
  });

  it('read_symbol_range returns a symbol by name and by line range', async () => {
    const bySymbol = JSON.parse(
      textOf(await client.callTool({ name: 'read_symbol_range', arguments: { root, path: 'calc.ts', symbol: 'function sub' } })),
    );
    expect(bySymbol).toMatchObject({
      startLine: 5,
      endLine: 7,
      text: 'export function sub(a: number, b: number): number {\n  return a - b;\n}',
    });

    const byLines = JSON.parse(
      textOf(await client.callTool({ name: 'read_symbol_range', arguments: { root, path: 'calc.ts', start_line: 1, end_line: 2 } })),
    );
    expect(byLines.text).toBe('export function add(a: number, b: number): number {\n  return a + b;');
  });

  it('returns isError (not a crash) for bad input and path traversal', async () => {
    const outside = await client.callTool({ name: 'get_file_skeleton', arguments: { root, path: '../../etc/passwd' } });
    expect(outside.isError).toBe(true);
    expect(textOf(outside)).toMatch(/outside root|not found/);

    const missing = await client.callTool({ name: 'read_symbol_range', arguments: { root, path: 'calc.ts', symbol: 'nope' } });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain('not found');

    const noSelector = await client.callTool({ name: 'read_symbol_range', arguments: { root, path: 'calc.ts' } });
    expect(noSelector.isError).toBe(true);
  });
});
