/**
 * Pin the release workflow's supply-chain controls: v* tags only, exact version
 * parity, GitHub OIDC with provenance, no long-lived npm token.
 */

import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.join(__dirname, '..');
const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'publish.yml'), 'utf-8');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
const triggerBlock = workflow.slice(workflow.indexOf('on:'), workflow.indexOf('jobs:'));
const publishJob = workflow.slice(workflow.indexOf('  publish:'), workflow.indexOf('  release:'));
const releaseJob = workflow.slice(workflow.indexOf('  release:'));

describe('publish workflow', () => {
  it('runs only for pushed v* tags', () => {
    expect(triggerBlock).toMatch(/^on:\r?\n\s+push:\r?\n\s+tags:\r?\n\s+- 'v\*'/m);
    expect(triggerBlock).not.toMatch(/^\s+(workflow_dispatch|release|pull_request|schedule):/m);
    expect(triggerBlock).not.toMatch(/^\s+branches:/m);
  });

  it('grants only OIDC and read permissions to the publish job', () => {
    expect(publishJob).toMatch(/permissions:\r?\n\s+contents: read\r?\n\s+id-token: write/);
  });

  it('checks exact tag/package-version parity before installing and publishing', () => {
    expect(publishJob).toContain('expected="v$(node -p "require(\'./package.json\').version")"');
    expect(publishJob).toContain('if [ "$GITHUB_REF_NAME" != "$expected" ]; then');
    expect(publishJob.indexOf('GITHUB_REF_NAME')).toBeLessThan(publishJob.indexOf('npm ci'));
  });

  it('uses Node 24 and the public npm registry without dependency caching', () => {
    expect(publishJob).toContain('uses: actions/setup-node@v5');
    expect(publishJob).toContain("node-version: '24'");
    expect(publishJob).toContain("registry-url: 'https://registry.npmjs.org'");
    expect(publishJob).toContain('package-manager-cache: false');
  });

  it('requires an npm version with trusted publishing support', () => {
    expect(publishJob).toContain('npm install --global npm@^11.5.1');
    expect(publishJob).toContain('older than 11.5.1');
  });

  it('runs all checks and publishes with provenance', () => {
    for (const command of [
      'run: npm ci',
      'run: npx tsc --noEmit',
      'run: npm run build',
      'run: npm test',
      'run: npm publish --provenance',
    ]) {
      expect(publishJob).toContain(command);
    }
  });

  it('uses no long-lived npm token or whoami probe', () => {
    expect(workflow).not.toContain('NPM_TOKEN');
    expect(workflow).not.toContain('NODE_AUTH_TOKEN');
    expect(workflow).not.toContain('npm whoami');
  });

  it('creates the GitHub Release only after publish', () => {
    expect(releaseJob).toContain('needs: publish');
    expect(releaseJob).toMatch(/permissions:\r?\n\s+contents: write/);
    expect(releaseJob).toContain('gh release create "$GITHUB_REF_NAME"');
    expect(releaseJob).toContain('--generate-notes');
  });

  it('declares the repository npm needs to validate the trusted publisher', () => {
    expect(pkg.repository).toEqual({
      type: 'git',
      url: 'git+https://github.com/7vignesh/skannr.git',
    });
  });
});
