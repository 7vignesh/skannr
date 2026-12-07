import * as path from 'path';

import {
  compareVersions,
  detectInstallKind,
  runSelfUpdate,
  updateCommand,
  type InstallKind,
  type UpdateDeps,
} from '../src/update';

const GLOBAL_ROOT = path.resolve('/global/node_modules');

function harness(overrides: Partial<UpdateDeps> = {}) {
  const logs: string[] = [];
  const installed: string[] = [];
  const deps: UpdateDeps = {
    currentVersion: '0.3.1',
    packageRoot: path.join(GLOBAL_ROOT, 'skannr'),
    cwd: path.resolve('/project'),
    latestVersion: () => '0.3.1',
    globalRoot: () => GLOBAL_ROOT,
    installGlobal: (version) => installed.push(version),
    log: (message) => logs.push(message),
    ...overrides,
  };
  return { deps, logs, installed };
}

describe('version comparison', () => {
  it('orders semantic versions', () => {
    expect(compareVersions('0.3.1', '0.3.2')).toBe(-1);
    expect(compareVersions('0.3.1', '0.3.1')).toBe(0);
    expect(compareVersions('1.0.0', '0.9.9')).toBe(1);
    expect(compareVersions('v0.3.1', '0.3.1')).toBe(0);
  });

  it('rejects invalid versions', () => {
    expect(() => compareVersions('0.3', '0.3.1')).toThrow('Invalid semantic version');
  });
});

describe('install detection', () => {
  it('recognizes global npm installs', () => {
    expect(detectInstallKind(path.join(GLOBAL_ROOT, 'skannr'), path.resolve('/project'), GLOBAL_ROOT)).toBe('global');
  });

  it('recognizes npx cache installs', () => {
    const root = path.resolve('/home/me/.npm/_npx/abc123/node_modules/skannr');
    expect(detectInstallKind(root, path.resolve('/project'), GLOBAL_ROOT)).toBe('npx');
  });

  it('recognizes project-local installs', () => {
    const cwd = path.resolve('/project');
    expect(detectInstallKind(path.join(cwd, 'node_modules', 'skannr'), cwd, GLOBAL_ROOT)).toBe('local');
  });

  it('falls back to unknown for other locations', () => {
    expect(detectInstallKind(path.resolve('/opt/skannr'), path.resolve('/project'), GLOBAL_ROOT)).toBe('unknown');
  });
});

describe('updateCommand', () => {
  const cases: Array<[InstallKind, string]> = [
    ['global', 'npm install -g skannr@0.3.2'],
    ['npx', 'npx skannr@0.3.2'],
    ['local', 'npm install skannr@0.3.2'],
    ['unknown', 'npm install -g skannr@0.3.2'],
  ];

  it.each(cases)('prints the right command for %s installs', (kind, expected) => {
    expect(updateCommand(kind, '0.3.2')).toBe(expected);
  });
});

describe('runSelfUpdate', () => {
  it('reports an up-to-date install', () => {
    const { deps, logs, installed } = harness();
    expect(runSelfUpdate(deps)).toBe(0);
    expect(logs.join('\n')).toContain('already up to date');
    expect(installed).toEqual([]);
  });

  it('checks without installing in check mode', () => {
    const { deps, logs, installed } = harness({ latestVersion: () => '0.3.2' });
    expect(runSelfUpdate(deps, true)).toBe(0);
    expect(logs.join('\n')).toContain('Update available: 0.3.1 -> 0.3.2');
    expect(logs.join('\n')).toContain('skannr update');
    expect(installed).toEqual([]);
  });

  it('updates a global install to the exact latest version', () => {
    const { deps, logs, installed } = harness({ latestVersion: () => '0.3.2' });
    expect(runSelfUpdate(deps)).toBe(0);
    expect(installed).toEqual(['0.3.2']);
    expect(logs.join('\n')).toContain('Updated skannr to 0.3.2');
  });

  it('prints the npx command instead of changing the npx cache', () => {
    const npxRoot = path.resolve('/home/me/.npm/_npx/abc/node_modules/skannr');
    const { deps, logs, installed } = harness({ latestVersion: () => '0.3.2', packageRoot: npxRoot });
    expect(runSelfUpdate(deps)).toBe(0);
    expect(installed).toEqual([]);
    expect(logs.join('\n')).toContain('npx skannr@0.3.2');
  });

  it('prints the local install command instead of installing globally', () => {
    const cwd = path.resolve('/project');
    const { deps, logs, installed } = harness({
      latestVersion: () => '0.3.2',
      cwd,
      packageRoot: path.join(cwd, 'node_modules', 'skannr'),
    });
    expect(runSelfUpdate(deps)).toBe(0);
    expect(installed).toEqual([]);
    expect(logs.join('\n')).toContain('npm install skannr@0.3.2');
    expect(logs.join('\n')).not.toContain('npm install -g');
  });

  it('reports registry failures without installing', () => {
    const { deps, logs, installed } = harness({
      latestVersion: () => {
        throw new Error('offline');
      },
    });
    expect(runSelfUpdate(deps)).toBe(1);
    expect(logs.join('\n')).toContain('Could not check the npm registry');
    expect(installed).toEqual([]);
  });

  it('rejects an invalid registry version', () => {
    const { deps, logs, installed } = harness({ latestVersion: () => 'latest' });
    expect(runSelfUpdate(deps)).toBe(1);
    expect(logs.join('\n')).toContain('invalid version');
    expect(installed).toEqual([]);
  });

  it('reports a failed global install', () => {
    const { deps, logs } = harness({
      latestVersion: () => '0.3.2',
      installGlobal: () => {
        throw new Error('permission denied');
      },
    });
    expect(runSelfUpdate(deps)).toBe(1);
    expect(logs.join('\n')).toContain('Update failed: permission denied');
    expect(logs.join('\n')).toContain('npm install -g skannr@0.3.2');
  });
});
