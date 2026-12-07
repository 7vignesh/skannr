/**
 * Pin the CI contract: a cross-platform matrix and one aggregate required check.
 * These tests read the workflow as text so they need no YAML dependency.
 */

import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.join(__dirname, '..');
const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf-8');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));

describe('CI workflow', () => {
  it('runs for pushes and pull requests to main only', () => {
    expect(workflow).toMatch(
      /^on:\r?\n\s+push:\r?\n\s+branches: \[main\]\r?\n\s+pull_request:\r?\n\s+branches: \[main\]/m,
    );
    expect(workflow).not.toMatch(/^\s+(workflow_dispatch|schedule|release):/m);
  });

  it('cancels outdated PR runs without cancelling main pushes', () => {
    expect(workflow).toMatch(/^concurrency:/m);
    expect(workflow).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
  });

  it('covers every supported OS and Node version', () => {
    expect(workflow).toContain('os: [ubuntu-latest, macos-latest, windows-latest]');
    expect(workflow).toContain('node-version: [20, 22]');
    expect(workflow).toContain('runs-on: ${{ matrix.os }}');
    expect(workflow).toContain('node-version: ${{ matrix.node-version }}');
    expect(workflow).toContain('fail-fast: false');
    expect(pkg.engines.node).toBe('>=20');
  });

  it('runs the real install, typecheck, build, package, CLI, and test commands', () => {
    for (const command of [
      'run: npm ci',
      'run: npx tsc --noEmit',
      'run: npm run build',
      'npm pack --dry-run',
      'node dist/cli.js --version',
      'node dist/cli.js --help',
      'run: npm test',
    ]) {
      expect(workflow).toContain(command);
    }
    expect(workflow).toContain('#!/usr/bin/env node');
  });

  it('has a ci-ok gate that requires all matrix legs to succeed', () => {
    const gate = workflow.slice(workflow.indexOf('  ci-ok:'));
    expect(gate).toContain('needs: [test]');
    expect(gate).toContain('if: always()');
    expect(gate).toContain('TEST_RESULT: ${{ needs.test.result }}');
    expect(gate).toContain('if [ "$TEST_RESULT" != "success" ]; then');
    expect(gate).toContain('exit 1');
  });

  it('tracks the lockfile required by npm ci', () => {
    expect(fs.existsSync(path.join(ROOT, 'package-lock.json'))).toBe(true);
    const gitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf-8');
    expect(gitignore).not.toMatch(/^package-lock\.json$/m);
  });
});
