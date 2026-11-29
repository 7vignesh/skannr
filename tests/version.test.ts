/**
 * The CLI and the MCP server report the package version, not a hardcoded string
 * (0.2.4 shipped printing 0.1.4 and announcing MCP version 0.1.1).
 */

import { execFileSync } from 'child_process';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/mcp-server';

const PKG_VERSION: string = require('../package.json').version;

describe('version reporting', () => {
  it('package version is semver', () => {
    expect(PKG_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('MCP server announces the package version', async () => {
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await createMcpServer().connect(serverT);
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientT);
    expect(client.getServerVersion()).toEqual({ name: 'skannr', version: PKG_VERSION });
    await client.close();
  });

  it('skannr --version prints the package version', () => {
    const out = execFileSync(process.execPath, [require.resolve('tsx/cli'), path.join(__dirname, '..', 'src', 'cli.ts'), '--version'], {
      encoding: 'utf-8',
    });
    expect(out.trim()).toBe(PKG_VERSION);
  });
});
