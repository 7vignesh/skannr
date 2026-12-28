/**
 * R2.a (#117): immutable Git snapshots pin staged/committed trees, keep exact
 * source/digest mappings for paths, CRLF, rename/delete and binary input, and
 * record the dirty working tree explicitly.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import {
  captureRangeSnapshot,
  captureStagedSnapshot,
  SnapshotError,
} from '../src/guard/review/snapshot';

function git(root: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function gitBytes(root: string, args: string[]): Buffer {
  return execFileSync('git', args, {
    cwd: root,
    stdio: ['ignore', 'pipe', 'ignore'],
  }) as Buffer;
}

function initRepo(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 't@t.local']);
  git(root, ['config', 'user.name', 't']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  git(root, ['config', 'core.autocrlf', 'false']);
  return root;
}

function write(root: string, rel: string, content: string | Buffer): void {
  const full = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function commitAll(root: string, message: string): void {
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', message]);
}

function sha256(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

describe('review snapshots (#117)', () => {
  it('staged snapshot pins the index, not unrelated working-tree edits', () => {
    const repo = initRepo('skannr-snap-staged-');
    try {
      const base = "export function greet() {\r\n  return 'old';\r\n}\r\n";
      const staged = "export function greet() {\r\n  return 'staged';\r\n}\r\n";
      const unstaged = "export function greet() {\r\n  return 'unstaged';\r\n}\r\n";
      write(repo, 'src/app.ts', base);
      commitAll(repo, 'base');

      write(repo, 'src/app.ts', staged);
      git(repo, ['add', 'src/app.ts']);
      write(repo, 'src/app.ts', unstaged);

      const statusBefore = git(repo, ['status', '--porcelain=v1']);
      const snapshot = captureStagedSnapshot(repo);
      const statusAfter = git(repo, ['status', '--porcelain=v1']);

      const headSha = git(repo, ['rev-parse', 'HEAD']).trim();
      const indexTree = git(repo, ['write-tree']).trim();
      const oldBlob = git(repo, ['rev-parse', 'HEAD:src/app.ts']).trim();
      const newBlob = git(repo, ['rev-parse', ':src/app.ts']).trim();

      expect(snapshot.mode).toBe('staged');
      expect(snapshot.identity.mode).toBe('staged');
      expect(snapshot.identity.headSha).toBe(headSha);
      expect(snapshot.identity.oldTreeSha).toBe(git(repo, ['rev-parse', 'HEAD^{tree}']).trim());
      expect(snapshot.identity.indexTreeSha).toBe(indexTree);
      expect(snapshot.identity.newTreeSha).toBe(indexTree);
      expect(snapshot.identity.manifestDigest).toMatch(/^[0-9a-f]{64}$/);

      const entry = snapshot.files.find((f) => f.path === 'src/app.ts')!;
      expect(entry).toBeDefined();
      expect(entry.status).toBe('modified');
      expect(entry.old.exists).toBe(true);
      expect(entry.new.exists).toBe(true);
      expect(entry.old.text).toBe(base);
      expect(entry.new.text).toBe(staged);
      expect(entry.new.text).not.toContain('unstaged');
      expect(entry.old.blobOid).toBe(oldBlob);
      expect(entry.new.blobOid).toBe(newBlob);
      expect(entry.old.digest).toBe(sha256(Buffer.from(base, 'utf-8')));
      expect(entry.new.digest).toBe(sha256(Buffer.from(staged, 'utf-8')));
      expect(entry.new.size).toBe(Buffer.byteLength(staged, 'utf-8'));
      expect(snapshot.readBytes('src/app.ts', 'old')).toEqual(
        gitBytes(repo, ['cat-file', 'blob', oldBlob]),
      );
      expect(snapshot.readBytes('src/app.ts', 'new')).toEqual(
        gitBytes(repo, ['cat-file', 'blob', newBlob]),
      );
      expect(snapshot.readFile('src/app.ts', 'old')).toBe(base);
      expect(snapshot.readFile('src/app.ts', 'new')).toBe(staged);
      expect(entry.patch).toContain("+  return 'staged';");
      expect(entry.patch).not.toContain('unstaged');

      expect(snapshot.dirty.staged).toBe(true);
      expect(snapshot.dirty.unstaged).toBe(true);
      expect(snapshot.dirty.untracked).toBe(false);
      expect(snapshot.dirty.clean).toBe(false);
      expect(snapshot.dirty.worktreeClean).toBe(false);
      const dirtyApp = snapshot.dirty.entries.find((e) => e.path === 'src/app.ts')!;
      expect(dirtyApp.indexStatus).toBe('M');
      expect(dirtyApp.worktreeStatus).toBe('M');

      // Capturing a snapshot only reads Git objects and reports status; it does
      // not change the index or the working tree.
      expect(statusAfter).toBe(statusBefore);

      // The captured snapshot stays pinned even if the index changes afterwards.
      write(repo, 'src/app.ts', "export function greet() {\r\n  return 'later';\r\n}\r\n");
      git(repo, ['add', 'src/app.ts']);
      expect(snapshot.readFile('src/app.ts', 'new')).toBe(staged);
      expect(snapshot.diffText).toContain("+  return 'staged';");
      expect(snapshot.diffText).not.toContain('later');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('range snapshot resolves refs/merge-base once and ignores a dirty checkout', () => {
    const repo = initRepo('skannr-snap-range-');
    try {
      write(repo, 'src/a.ts', "export function f() {\n  return 'base';\n}\n");
      write(repo, 'src/caller.ts', "import { f } from './a';\nexport function useF() {\n  return f();\n}\n");
      commitAll(repo, 'base');

      git(repo, ['checkout', '-b', 'feature']);
      write(repo, 'src/a.ts', "export function f() {\n  return 'commit';\n}\n");
      commitAll(repo, 'feature change');

      git(repo, ['checkout', 'main']);
      write(repo, 'src/other.ts', 'export const other = 1;\n');
      commitAll(repo, 'main only');

      git(repo, ['checkout', 'feature']);
      write(repo, 'src/a.ts', "export function f() {\n  return 'dirty';\n}\n");
      write(repo, 'src/caller.ts', 'export function useF() {\n  return 1;\n}\n');
      write(repo, 'src/untracked.ts', 'export const untracked = true;\n');

      const first = captureRangeSnapshot(repo, 'main');
      const second = captureRangeSnapshot(repo, 'main');
      const headSha = git(repo, ['rev-parse', 'HEAD']).trim();
      const baseSha = git(repo, ['rev-parse', 'main']).trim();
      const mergeBase = git(repo, ['merge-base', 'main', 'HEAD']).trim();

      expect(first.mode).toBe('range');
      expect(first.identity.mode).toBe('range');
      expect(first.identity.headSha).toBe(headSha);
      expect(first.identity.baseRef).toBe('main');
      expect(first.identity.baseSha).toBe(baseSha);
      expect(first.identity.mergeBaseSha).toBe(mergeBase);
      expect(first.identity.mergeBaseSha).not.toBe(baseSha);
      expect(first.identity.indexTreeSha).toBeUndefined();
      expect(first.identity.oldTreeSha).toBe(git(repo, ['rev-parse', `${mergeBase}^{tree}`]).trim());
      expect(first.identity.newTreeSha).toBe(git(repo, ['rev-parse', `${headSha}^{tree}`]).trim());
      expect(first.identity.manifestDigest).toBe(second.identity.manifestDigest);

      const entry = first.files.find((f) => f.path === 'src/a.ts')!;
      expect(entry.old.text).toBe("export function f() {\n  return 'base';\n}\n");
      expect(entry.new.text).toBe("export function f() {\n  return 'commit';\n}\n");
      expect(entry.new.text).not.toContain('dirty');
      expect(entry.patch).toContain("+  return 'commit';");
      expect(entry.patch).not.toContain('dirty');
      expect(first.readFile('src/caller.ts', 'new')).toContain("import { f } from './a';");
      expect(first.readFile('src/caller.ts', 'new')).not.toContain('return 1;');
      expect(first.readFile('src/untracked.ts', 'new')).toBeNull();
      expect(first.hasFile('src/untracked.ts', 'new')).toBe(false);

      expect(first.dirty.staged).toBe(false);
      expect(first.dirty.unstaged).toBe(true);
      expect(first.dirty.untracked).toBe(true);
      expect(first.dirty.clean).toBe(false);
      expect(first.dirty.worktreeClean).toBe(false);
      expect(first.dirty.entries.find((e) => e.path === 'src/a.ts')?.unstaged).toBe(true);
      expect(first.dirty.entries.find((e) => e.path === 'src/untracked.ts')?.untracked).toBe(true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('handles rename/delete, spaces/unicode paths, CRLF, and binary/invalid UTF-8 content', () => {
    const repo = initRepo('skannr-snap-edge-');
    try {
      const oldLines = Array.from({ length: 10 }, (_, i) => `line ${i}\n`).join('');
      const newLines = oldLines.replace('line 9\n', 'line 9 changed\n');
      write(repo, 'src/old name ü.ts', oldLines);
      write(repo, 'src/gone é.ts', 'export const gone = 1;\n');
      write(repo, 'src/crlf.txt', 'first\r\nsecond\r\n');
      write(repo, 'src/blob.bin', Buffer.from([0, 1, 2, 3, 255]));
      write(repo, 'src/invalid-utf8.txt', Buffer.from([0x61, 0xff, 0xfe, 0x62]));
      commitAll(repo, 'base');

      fs.rmSync(path.join(repo, 'src', 'old name ü.ts'));
      write(repo, 'src/new name ü.ts', newLines);
      fs.rmSync(path.join(repo, 'src', 'gone é.ts'));
      write(repo, 'src/crlf.txt', 'first\r\nthird\r\n');
      const newBinary = Buffer.from([0, 9, 8, 7, 255]);
      write(repo, 'src/blob.bin', newBinary);
      const newInvalid = Buffer.from([0x61, 0xff, 0xfe, 0x63]);
      write(repo, 'src/invalid-utf8.txt', newInvalid);
      write(repo, 'src/added space.ts', 'export const added = true;\n');
      git(repo, ['add', '-A']);

      const snapshot = captureStagedSnapshot(repo);
      const byPath = new Map(snapshot.files.map((f) => [f.path, f]));

      const renamed = byPath.get('src/new name ü.ts')!;
      expect(renamed).toBeDefined();
      expect(renamed.status).toBe('renamed');
      expect(renamed.oldPath).toBe('src/old name ü.ts');
      expect(renamed.similarity).toBeGreaterThanOrEqual(50);
      expect(renamed.old.text).toBe(oldLines);
      expect(renamed.new.text).toBe(newLines);
      expect(renamed.patch).toContain('rename from');
      expect(renamed.patch).toContain('rename to');
      expect(renamed.patch).toContain('+line 9 changed');
      expect(snapshot.entryForPath('src/old name ü.ts')).toBe(renamed);

      const deleted = byPath.get('src/gone é.ts')!;
      expect(deleted).toBeDefined();
      expect(deleted.status).toBe('deleted');
      expect(deleted.old.exists).toBe(true);
      expect(deleted.old.text).toBe('export const gone = 1;\n');
      expect(deleted.new.exists).toBe(false);
      expect(deleted.new.text).toBeNull();
      expect(deleted.patch).toContain('deleted file mode');
      expect(snapshot.readFile('src/gone é.ts', 'old')).toBe('export const gone = 1;\n');
      expect(snapshot.readFile('src/gone é.ts', 'new')).toBeNull();

      const binary = byPath.get('src/blob.bin')!;
      expect(binary.status).toBe('modified');
      expect(binary.binary).toBe(true);
      expect(binary.old.binary).toBe(true);
      expect(binary.new.binary).toBe(true);
      expect(binary.new.text).toBeNull();
      expect(binary.new.digest).toBe(sha256(newBinary));
      expect(binary.new.size).toBe(newBinary.length);
      expect(snapshot.readBytes('src/blob.bin', 'new')).toEqual(newBinary);
      expect(snapshot.readFile('src/blob.bin', 'new')).toBeNull();
      expect(binary.patch).toContain('Binary files');

      const invalid = byPath.get('src/invalid-utf8.txt')!;
      expect(invalid.binary).toBe(true);
      expect(invalid.new.binary).toBe(true);
      expect(invalid.new.text).toBeNull();
      expect(invalid.new.digest).toBe(sha256(newInvalid));
      expect(snapshot.readBytes('src/invalid-utf8.txt', 'new')).toEqual(newInvalid);
      expect(snapshot.readFile('src/invalid-utf8.txt', 'new')).toBeNull();

      const crlf = byPath.get('src/crlf.txt')!;
      expect(crlf.old.text).toBe('first\r\nsecond\r\n');
      expect(crlf.new.text).toBe('first\r\nthird\r\n');
      expect(crlf.new.text).toContain('\r\n');
      expect(crlf.new.digest).toBe(sha256(Buffer.from('first\r\nthird\r\n', 'utf-8')));
      expect(crlf.patch).toContain('+third');
      expect(snapshot.readFile('src/crlf.txt', 'new')).toBe('first\r\nthird\r\n');

      const added = byPath.get('src/added space.ts')!;
      expect(added.status).toBe('added');
      expect(added.old.exists).toBe(false);
      expect(added.old.text).toBeNull();
      expect(added.new.text).toBe('export const added = true;\n');
      expect(added.patch).toContain('new file mode');

      const newList = snapshot.listFiles('new');
      expect(newList).toContain('src/new name ü.ts');
      expect(newList).toContain('src/added space.ts');
      expect(newList).not.toContain('src/old name ü.ts');
      expect(newList).not.toContain('src/gone é.ts');
      const oldList = snapshot.listFiles('old');
      expect(oldList).toContain('src/old name ü.ts');
      expect(oldList).toContain('src/gone é.ts');
      expect(oldList).not.toContain('src/new name ü.ts');

      // Manifests and manifests digests cover every file; exact source bytes
      // match the captured Git blobs for old and new sides.
      for (const entry of snapshot.files) {
        for (const side of ['old', 'new'] as const) {
          const s = entry[side];
          if (!s.exists || !s.blobOid) continue;
          const lookup = side === 'old' ? entry.oldPath ?? entry.path : entry.path;
          expect(snapshot.readBytes(lookup, side)).toEqual(
            gitBytes(repo, ['cat-file', 'blob', s.blobOid]),
          );
        }
      }
      const manifestEntry = snapshot.manifests.new.find((e) => e.path === 'src/blob.bin')!;
      expect(manifestEntry.oid).toBe(git(repo, ['rev-parse', ':src/blob.bin']).trim());
      expect(snapshot.dirty.staged).toBe(true);
      expect(snapshot.dirty.worktreeClean).toBe(true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('rejects invalid base refs and non-git directories with SnapshotError', () => {
    const repo = initRepo('skannr-snap-invalid-');
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'skannr-snap-plain-'));
    try {
      write(repo, 'a.txt', 'a\n');
      commitAll(repo, 'base');
      expect(() => captureRangeSnapshot(repo, '--all')).toThrow(SnapshotError);
      expect(() => captureRangeSnapshot(repo, 'no-such-ref')).toThrow(SnapshotError);
      expect(() => captureStagedSnapshot(plain)).toThrow(SnapshotError);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });
});
