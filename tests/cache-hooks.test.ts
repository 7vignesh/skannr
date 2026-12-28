/**
 * #66: opt-in git hooks that refresh .skannr/cache after commits and checkouts.
 * Pure block editing is tested exactly; install/uninstall/refresh run real git
 * in temp repositories (including core.hooksPath).
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  END_MARKER,
  START_MARKER,
  addBlock,
  changedFiles,
  ensureCacheIgnored,
  gitHooksDir,
  hookBlock,
  installCacheHooks,
  refreshChanged,
  removeBlock,
  shQuote,
  uninstallCacheHooks,
} from '../src/cache-hooks';
import { skeletonCacheDir } from '../src/skeleton-store';

const BLOCK = hookBlock('post-commit', { cliPath: '/opt/skannr/dist/cli.js', nodePath: '/usr/bin/node' });

describe('hook block text', () => {
  it('post-commit diffs HEAD~1..HEAD, runs in the background and always succeeds', () => {
    expect(BLOCK.startsWith(START_MARKER)).toBe(true);
    expect(BLOCK.endsWith(END_MARKER)).toBe(true);
    expect(BLOCK).toContain('FROM=$(git rev-parse --verify --quiet HEAD~1 2>/dev/null || echo none)');
    expect(BLOCK).toContain(
      `'/usr/bin/node' '/opt/skannr/dist/cli.js' hooks refresh --root "$(git rev-parse --show-toplevel)" --from "$FROM" --to "$TO" >/dev/null 2>&1 &`,
    );
    expect(BLOCK).toContain('npx --no-install skannr hooks refresh');
    expect(BLOCK).toContain(') >/dev/null 2>&1 || true');
  });

  it('post-checkout only acts on branch checkouts', () => {
    const b = hookBlock('post-checkout', { cliPath: '/x/cli.js', nodePath: '/n' });
    expect(b).toContain('[ "$3" = "1" ] || exit 0; FROM="$1"; TO="$2"');
  });

  it('quotes paths for sh, including spaces and single quotes, with forward slashes', () => {
    expect(shQuote("/a b/it's")).toBe(`'/a b/it'\\''s'`);
    const b = hookBlock('post-commit', { cliPath: "C:\\Program Files\\it's\\cli.js", nodePath: 'C:\\node\\node.exe' });
    expect(b).toContain(`'C:/node/node.exe' 'C:/Program Files/it'\\''s/cli.js' hooks refresh`);
    expect(b).not.toContain('C:\\');
  });
});

describe('addBlock / removeBlock', () => {
  it('creates a new hook with a shebang', () => {
    expect(addBlock('', BLOCK)).toEqual({ text: `#!/bin/sh\n\n${BLOCK}\n`, change: 'installed' });
  });

  it('inserts right after the shebang so an exit later in the hook cannot skip it', () => {
    const user = '#!/bin/bash\nset -e\nrun-lint\nexit 0\n';
    const { text, change } = addBlock(user, BLOCK);
    expect(change).toBe('installed');
    expect(text).toBe(`#!/bin/bash\n\n${BLOCK}\n\nset -e\nrun-lint\nexit 0\n`);
  });

  it('is idempotent and updates an older block in place', () => {
    const once = addBlock('#!/bin/sh\necho hi\n', BLOCK).text;
    expect(addBlock(once, BLOCK)).toEqual({ text: once, change: 'unchanged' });
    const newer = hookBlock('post-commit', { cliPath: '/new/cli.js', nodePath: '/usr/bin/node' });
    const updated = addBlock(once, newer);
    expect(updated.change).toBe('updated');
    expect(updated.text).toContain("'/new/cli.js'");
    expect(updated.text.split(START_MARKER)).toHaveLength(2);
  });

  it.each([
    ['shebang + body', '#!/bin/sh\necho hi\nexit 0\n'],
    ['no shebang', 'echo hi\n'],
    ['no trailing newline', '#!/bin/sh\necho hi'],
    ['CRLF', '#!/bin/sh\r\necho hi\r\n'],
  ])('uninstall restores %s byte for byte', (_label, user) => {
    const { text } = addBlock(user, BLOCK);
    expect(removeBlock(text)).toEqual({ text: user, change: 'removed' });
  });

  it('uninstall deletes a hook that only ever had skannr in it', () => {
    expect(removeBlock(addBlock('', BLOCK).text)).toEqual({ text: null, change: 'deleted' });
  });

  it('reports absent, and refuses to guess when the end marker is missing', () => {
    expect(removeBlock('#!/bin/sh\necho hi\n')).toEqual({ text: '#!/bin/sh\necho hi\n', change: 'absent' });
    expect(() => removeBlock(`#!/bin/sh\n${START_MARKER}\necho half\n`)).toThrow(/without an end marker/);
  });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function repo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-hooks-')));
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'core.autocrlf', 'false');
  return dir;
}

function write(dir: string, rel: string, body: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), body);
}

const cacheEntries = (dir: string): string[] => {
  const c = skeletonCacheDir(dir);
  return fs.existsSync(c) ? fs.readdirSync(c).filter((f) => f.endsWith('.json')) : [];
};

describe('install / uninstall in a real repository', () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it('writes both hooks, executable, and keeps an existing hook byte for byte across uninstall', () => {
    const dir = repo();
    dirs.push(dir);
    const hooks = gitHooksDir(dir);
    const user = '#!/bin/sh\necho "lint" >> lint.log\n';
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, 'post-commit'), user);

    const first = installCacheHooks(dir);
    expect(first.map((r) => [r.hook, r.change])).toEqual([
      ['post-commit', 'installed'],
      ['post-checkout', 'installed'],
    ]);
    const pc = fs.readFileSync(path.join(hooks, 'post-commit'), 'utf-8');
    expect(pc).toContain(START_MARKER);
    expect(pc).toContain('echo "lint" >> lint.log');
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(hooks, 'post-checkout')).mode & 0o111).not.toBe(0);
    }

    expect(installCacheHooks(dir).map((r) => r.change)).toEqual(['unchanged', 'unchanged']);

    expect(uninstallCacheHooks(dir).map((r) => [r.hook, r.change])).toEqual([
      ['post-commit', 'removed'],
      ['post-checkout', 'deleted'],
    ]);
    expect(fs.readFileSync(path.join(hooks, 'post-commit'), 'utf-8')).toBe(user);
    expect(fs.existsSync(path.join(hooks, 'post-checkout'))).toBe(false);
    expect(uninstallCacheHooks(dir).map((r) => r.change)).toEqual(['absent', 'absent']);
  });

  it('honours core.hooksPath', () => {
    const dir = repo();
    dirs.push(dir);
    git(dir, 'config', 'core.hooksPath', 'my-hooks');
    expect(gitHooksDir(dir)).toBe(path.join(dir, 'my-hooks'));
    installCacheHooks(dir);
    expect(fs.existsSync(path.join(dir, 'my-hooks', 'post-commit'))).toBe(true);
    expect(fs.existsSync(path.join(dir, '.git', 'hooks', 'post-commit'))).toBe(false);
  });

  it('fails clearly outside a git repository', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-nogit-')));
    dirs.push(dir);
    expect(() => installCacheHooks(dir)).toThrow(/Not a git repository/);
  });

  it('ensureCacheIgnored adds .skannr/cache once and never touches a .gitignore that covers it', () => {
    const dir = repo();
    dirs.push(dir);
    expect(ensureCacheIgnored(dir)).toBe(true);
    expect(fs.readFileSync(path.join(dir, '.gitignore'), 'utf-8')).toBe('.skannr/cache\n');
    expect(ensureCacheIgnored(dir)).toBe(false);
    fs.writeFileSync(path.join(dir, '.gitignore'), 'dist\r\n.skannr/\r\n');
    expect(ensureCacheIgnored(dir)).toBe(false);
    fs.writeFileSync(path.join(dir, '.gitignore'), 'dist');
    expect(ensureCacheIgnored(dir)).toBe(true);
    expect(fs.readFileSync(path.join(dir, '.gitignore'), 'utf-8')).toBe('dist\n.skannr/cache\n');
  });
});

describe('refresh', () => {
  let dir: string;
  beforeAll(() => {
    dir = repo();
    write(dir, 'src/a.ts', 'export function add(a: number, b: number): number {\n  return a + b;\n}\n');
    write(dir, 'src/b.py', 'def f(x):\n    return x\n');
    write(dir, 'README.md', '# notes\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'one');
    write(dir, 'src/a.ts', 'export function add(a: number, b: number): number {\n  return a + b + 0;\n}\n');
    write(dir, 'src/c.ts', 'export const c: string = "c";\n');
    git(dir, 'rm', '-q', 'src/b.py');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'two');
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('lists added, copied, modified and renamed files, not deleted ones', () => {
    expect(changedFiles(dir, 'HEAD~1', 'HEAD').sort()).toEqual(['src/a.ts', 'src/c.ts']);
    expect(changedFiles(dir, 'none', 'HEAD~1').sort()).toEqual(['README.md', 'src/a.ts', 'src/b.py']);
    expect(changedFiles(dir, '0000000000000000000000000000000000000000', 'HEAD~1').sort()).toEqual([
      'README.md',
      'src/a.ts',
      'src/b.py',
    ]);
  });

  it('caches skeletons for changed supported files and skips the rest', async () => {
    const r = await refreshChanged(dir, 'none', 'HEAD');
    expect(r.refreshed.sort()).toEqual(['src/a.ts', 'src/c.ts']);
    expect(r.skipped).toEqual(['README.md']);
    expect(r.failed).toEqual([]);
    expect(cacheEntries(dir)).toHaveLength(2);
  });

  it('never re-skeletonizes its own cache files, even if they were committed', async () => {
    const d = repo();
    try {
      write(d, '.skannr/cache/abc+ts-3.json', '{}');
      write(d, 'src/x.ts', 'export const x = 1;\n');
      git(d, 'add', '-A', '-f');
      git(d, 'commit', '-qm', 'cache committed by mistake');
      const r = await refreshChanged(d, 'none', 'HEAD');
      expect(r.refreshed).toEqual(['src/x.ts']);
      expect(r.skipped).toEqual(['.skannr/cache/abc+ts-3.json']);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('the installed hook, run by git', () => {
  let dir: string;
  beforeAll(() => {
    dir = repo();
    ensureCacheIgnored(dir); // as `skannr hooks install` does
    // Point the hook at this checkout's CLI through tsx so the test does not depend on a prior build.
    installCacheHooks(dir, {
      cliPath: path.join(__dirname, '..', 'src', 'cli.ts'),
      nodePath: process.execPath,
      nodeArgs: [require.resolve('tsx/cli')],
    });
  });

  async function waitFor(check: () => boolean, ms = 60_000): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (check()) return true;
      await new Promise((r) => setTimeout(r, 250));
    }
    return check();
  }

  /**
   * Wait until background refreshes have finished: a hook started through tsx
   * takes ~4 s just to boot, so a fixed short sleep would race with it.
   */
  async function settle(quietMs = 8_000): Promise<void> {
    let last = JSON.stringify(cacheEntries(dir));
    let stableSince = Date.now();
    while (Date.now() - stableSince < quietMs) {
      await new Promise((r) => setTimeout(r, 250));
      const now = JSON.stringify(cacheEntries(dir));
      if (now !== last) {
        last = now;
        stableSince = Date.now();
      }
    }
  }

  it('a commit returns before the refresh finishes, and the refresh fills .skannr/cache', async () => {
    write(dir, 'src/a.ts', 'export function hello(name: string): string {\n  return name;\n}\n');
    git(dir, 'add', '-A');
    const t0 = Date.now();
    git(dir, 'commit', '-qm', 'one');
    const commitMs = Date.now() - t0;
    expect(cacheEntries(dir)).toEqual([]); // not done yet when git returned
    expect(await waitFor(() => cacheEntries(dir).length === 1)).toBe(true);
    expect(commitMs).toBeLessThan(5_000);
  }, 90_000);

  it('a branch checkout refreshes only the files that differ; a file checkout does nothing', async () => {
    git(dir, 'checkout', '-qb', 'feature');
    write(dir, 'src/b.ts', 'export const b: number = 1;\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'two');
    const after2 = await waitFor(() => cacheEntries(dir).length === 2);
    expect(after2).toBe(true);
    await settle();
    fs.rmSync(skeletonCacheDir(dir), { recursive: true, force: true });

    git(dir, 'checkout', '-q', '-'); // back to the first branch: src/b.ts differs (it is removed)
    git(dir, 'checkout', '-q', 'feature'); // and forward again: src/b.ts is added
    expect(await waitFor(() => cacheEntries(dir).length === 1)).toBe(true);
    await settle();
    expect(cacheEntries(dir)).toHaveLength(1); // only src/b.ts, not src/a.ts which did not differ

    fs.rmSync(skeletonCacheDir(dir), { recursive: true, force: true });
    write(dir, 'src/a.ts', 'changed\n');
    git(dir, 'checkout', '--', 'src/a.ts'); // file checkout: flag 0
    await settle();
    expect(cacheEntries(dir)).toEqual([]);
  }, 120_000);

  it('a hook whose skannr is gone never fails or blocks git', async () => {
    const file = path.join(gitHooksDir(dir), 'post-commit');
    fs.writeFileSync(file, addBlock('', hookBlock('post-commit', { cliPath: '/no/such/cli.js', nodePath: '/no/node' })).text);
    write(dir, 'src/d.ts', 'export const d = 1;\n');
    git(dir, 'add', '-A');
    expect(() => git(dir, 'commit', '-qm', 'three')).not.toThrow();
    // The hook falls back to `npx --no-install skannr`, which fails in the
    // background after a few seconds. Wait for it so it is not still running in
    // the directory when afterAll deletes it.
    await new Promise((r) => setTimeout(r, 10_000));
  }, 30_000);

  afterAll(async () => {
    // Let any refresh still running finish before the directory is deleted;
    // on Windows an open handle makes rmdir fail with EBUSY. If a background
    // hook process still holds the temp dir after retries, leave it to the
    // runner's temp cleanup instead of failing the suite.
    await settle(3_000);
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 80, retryDelay: 250 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EBUSY') throw err;
    }
  }, 60_000);
});
