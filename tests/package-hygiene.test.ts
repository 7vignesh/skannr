/**
 * Package and README checks for what consumers install and see first.
 * The tarball check runs after `npm run build` (as CI does); the metadata and
 * README checks do not need a build.
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf-8');

function packedFiles(): Set<string> {
  const npmCli = process.env.npm_execpath;
  if (!npmCli) throw new Error('npm_execpath is missing; run this test through npm test');
  const output = execFileSync(process.execPath, [npmCli, 'pack', '--dry-run', '--json'], {
    cwd: ROOT,
    encoding: 'utf-8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const result = JSON.parse(output);
  return new Set(result[0].files.map((file: { path: string }) => file.path));
}

describe('package metadata', () => {
  it('ships the runtime output and changelog only', () => {
    expect(pkg.files).toEqual(['dist', 'CHANGELOG.md']);
  });

  it('declares Node 20 or newer', () => {
    expect(pkg.engines.node).toBe('>=20');
  });

  it('has the CLI and MCP entrypoints documented in README', () => {
    expect(pkg.bin.skannr).toBe('dist/cli.js');
    expect(pkg.bin['skannr-mcp']).toBe('dist/mcp-cli.js');
    expect(readme).toContain('npx skannr "how does auth work?"');
    expect(readme).toContain('npx -y skannr --mcp');
  });
});

describe('README first screen', () => {
  it('shows CI, npm version, weekly downloads, and license badges', () => {
    expect(readme).toContain('https://github.com/7vignesh/skannr/actions/workflows/ci.yml/badge.svg');
    expect(readme).toContain('https://img.shields.io/npm/v/skannr');
    expect(readme).toContain('https://img.shields.io/npm/dw/skannr');
    expect(readme).toContain('https://img.shields.io/badge/license-MIT-blue.svg');
    expect(readme.indexOf('badge.svg')).toBeLessThan(readme.indexOf('## Install'));
  });

  it('states the Node requirement next to installation', () => {
    const install = readme.slice(readme.indexOf('## Install'), readme.indexOf('## Quick start'));
    expect(install).toContain('Node.js 20 or newer');
  });

  it('documents tag-only trusted publishing without naming a new release', () => {
    const releasing = readme.slice(readme.indexOf('## Releasing'));
    expect(releasing).toContain('v*');
    expect(releasing).toContain('npm Trusted Publishing');
    expect(releasing).toContain('OIDC');
    expect(releasing).toContain('npm publish --provenance');
  });
});

const hasBuild = fs.existsSync(path.join(ROOT, 'dist', 'cli.js'));
const describeWithBuild = hasBuild ? describe : describe.skip;

describeWithBuild('npm package tarball', () => {
  let files: Set<string>;

  beforeAll(() => {
    files = packedFiles();
  });

  it('contains package metadata, docs, license, and changelog', () => {
    for (const file of ['package.json', 'README.md', 'LICENSE', 'CHANGELOG.md']) {
      expect(files.has(file)).toBe(true);
    }
  });

  it('contains every declared bin entrypoint', () => {
    for (const file of Object.values(pkg.bin) as string[]) {
      expect(files.has(file)).toBe(true);
    }
    expect(files.has('dist/index.js')).toBe(true);
    expect(files.has('dist/index.d.ts')).toBe(true);
  });

  it('contains all tree-sitter grammars and their license', () => {
    for (const file of [
      'dist/languages/grammars/THIRD_PARTY_LICENSES.md',
      'dist/languages/grammars/tree-sitter-go.wasm',
      'dist/languages/grammars/tree-sitter-java.wasm',
      'dist/languages/grammars/tree-sitter-python.wasm',
      'dist/languages/grammars/tree-sitter-rust.wasm',
    ]) {
      expect(files.has(file)).toBe(true);
    }
  });

  it('excludes source, tests, fixtures, and other development files', () => {
    const leaked = [...files].filter(
      (file) =>
        /^(src|tests|benchmarks|uca-landing|\.github|\.qoder)\//.test(file) ||
        /(^|\/)(fixtures?|node_modules)\//.test(file) ||
        /\.test\.[cm]?[jt]sx?$/.test(file),
    );
    expect(leaked).toEqual([]);
  });
});
