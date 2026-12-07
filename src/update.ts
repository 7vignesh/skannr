/**
 * `skannr update`: check the npm registry and update this installation.
 *
 * Global npm installs can be updated in place. npx and project-local installs
 * print the command for that install mode instead of modifying a different
 * copy of the package. The update check is the only network call, and it only
 * runs when the user asks for it.
 */

import { execFileSync, spawnSync } from 'child_process';
import * as path from 'path';

export type InstallKind = 'global' | 'npx' | 'local' | 'unknown';

export interface UpdateDeps {
  currentVersion: string;
  packageRoot: string;
  cwd: string;
  latestVersion: () => string;
  globalRoot: () => string | null;
  installGlobal: (version: string) => void;
  log: (message: string) => void;
}

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseVersion(value: string): [number, number, number] | null {
  const match = SEMVER.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) throw new Error(`Invalid semantic version: ${!left ? a : b}`);
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function detectInstallKind(packageRoot: string, cwd: string, globalRoot: string | null): InstallKind {
  const normalized = packageRoot.split(path.sep).join('/');
  if (/(^|\/)_npx(\/|$)/.test(normalized)) return 'npx';
  if (globalRoot && isInside(globalRoot, packageRoot)) return 'global';
  if (isInside(path.join(cwd, 'node_modules'), packageRoot)) return 'local';
  return 'unknown';
}

export function updateCommand(kind: InstallKind, version: string): string {
  switch (kind) {
    case 'npx':
      return `npx skannr@${version}`;
    case 'local':
      return `npm install skannr@${version}`;
    default:
      return `npm install -g skannr@${version}`;
  }
}

export function runSelfUpdate(deps: UpdateDeps, checkOnly = false): number {
  let latest: string;
  try {
    latest = deps.latestVersion().trim();
  } catch {
    deps.log('Could not check the npm registry. Try again, or run: npm install -g skannr@latest');
    return 1;
  }

  if (!parseVersion(latest)) {
    deps.log(`The npm registry returned an invalid version: ${latest}`);
    return 1;
  }

  const comparison = compareVersions(deps.currentVersion, latest);
  if (comparison === 0) {
    deps.log(`skannr ${deps.currentVersion} is already up to date.`);
    return 0;
  }
  if (comparison > 0) {
    deps.log(`skannr ${deps.currentVersion} is newer than the npm latest (${latest}).`);
    return 0;
  }

  const kind = detectInstallKind(deps.packageRoot, deps.cwd, deps.globalRoot());
  const command = updateCommand(kind, latest);
  deps.log(`Update available: ${deps.currentVersion} -> ${latest}`);

  if (checkOnly) {
    deps.log(kind === 'global' ? 'Run `skannr update` to install it.' : `To update, run: ${command}`);
    return 0;
  }

  if (kind !== 'global') {
    deps.log(`To update, run: ${command}`);
    return 0;
  }

  try {
    deps.installGlobal(latest);
    deps.log(`Updated skannr to ${latest}. Restart your terminal if it still reports the old version.`);
    return 0;
  } catch (error) {
    deps.log(`Update failed: ${error instanceof Error ? error.message : String(error)}`);
    deps.log(`Run it manually: ${command}`);
    return 1;
  }
}

/** Production wiring. Version lookup goes through npm so registry and proxy settings are respected. */
export function createUpdateDeps(currentVersion: string): UpdateDeps {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const useShell = process.platform === 'win32';

  const npmOutput = (args: string[]): string =>
    execFileSync(npm, args, {
      encoding: 'utf-8',
      shell: useShell,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

  return {
    currentVersion,
    packageRoot: path.resolve(__dirname, '..'),
    cwd: process.cwd(),
    latestVersion: () => npmOutput(['view', 'skannr', 'version']),
    globalRoot: () => {
      try {
        return npmOutput(['root', '-g']).trim() || null;
      } catch {
        return null;
      }
    },
    installGlobal: (version: string) => {
      const result = spawnSync(npm, ['install', '-g', `skannr@${version}`], {
        stdio: 'inherit',
        shell: useShell,
      });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(`npm exited with code ${result.status ?? 'unknown'}`);
    },
    log: (message: string) => console.log(message),
  };
}
