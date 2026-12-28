/**
 * Immutable Git review snapshots.
 *
 * A snapshot pins every input a review uses to Git objects:
 * - staged mode: HEAD tree (old) and the index tree captured once with
 *   `git write-tree` (new)
 * - range mode: merge-base tree (old) and HEAD tree (new)
 *
 * File contents, patches, manifests and evidence are read from those captured
 * tree/blob objects only. Working-tree changes after capture cannot leak into a
 * review, and the dirty state at capture time is recorded explicitly.
 */

import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as path from 'path';
import { TextDecoder } from 'util';

const MAX_BUFFER = 100 * 1024 * 1024;
const ZERO_OID = /^0+$/;
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export type SnapshotMode = 'staged' | 'range';

export type SnapshotFileStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'typechange'
  | 'unknown';

export interface SnapshotFileSide {
  exists: boolean;
  mode?: string;
  blobOid?: string;
  /** SHA-256 of the exact blob bytes. */
  digest?: string;
  size?: number;
  /** True when the content is binary or is not valid UTF-8 text. */
  binary: boolean;
  /** Exact decoded text (including CRLF/BOM) when not binary; null otherwise or when absent. */
  text: string | null;
}

export interface SnapshotFileEntry {
  /** New-side path, or the old path for deletions. Repo-relative with forward slashes. */
  path: string;
  /** Old-side path when it differs (rename/copy). */
  oldPath?: string;
  status: SnapshotFileStatus;
  rawStatus: string;
  similarity?: number;
  old: SnapshotFileSide;
  new: SnapshotFileSide;
  /** Unified diff for this entry, read from the captured tree objects. */
  patch: string;
  binary: boolean;
}

export interface SnapshotManifestEntry {
  path: string;
  mode: string;
  type: string;
  oid: string;
}

export interface SnapshotDirtyEntry {
  path: string;
  oldPath?: string;
  indexStatus: string;
  worktreeStatus: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
}

export interface SnapshotDirtyStatus {
  /** Any staged, unstaged or untracked entry. */
  clean: boolean;
  /** No unstaged or untracked changes (the working tree matches the snapshot's checked-out state). */
  worktreeClean: boolean;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  entries: SnapshotDirtyEntry[];
}

export interface SnapshotIdentity {
  mode: SnapshotMode;
  headSha: string;
  baseRef?: string;
  baseSha?: string;
  mergeBaseSha?: string;
  oldTreeSha: string;
  newTreeSha: string;
  /** Present in staged mode: the tree object captured from the index at start. */
  indexTreeSha?: string;
  manifestDigest: string;
}

export interface ReviewSnapshot {
  root: string;
  mode: SnapshotMode;
  identity: SnapshotIdentity;
  files: SnapshotFileEntry[];
  manifests: {
    old: SnapshotManifestEntry[];
    new: SnapshotManifestEntry[];
  };
  dirty: SnapshotDirtyStatus;
  /** Concatenated per-entry patches captured from the same tree objects. */
  diffText: string;
  readFile(relPath: string, side?: 'old' | 'new'): string | null;
  readBytes(relPath: string, side?: 'old' | 'new'): Buffer | null;
  hasFile(relPath: string, side?: 'old' | 'new'): boolean;
  listFiles(side?: 'old' | 'new'): string[];
  /** Find a changed entry by either its new path or its old (rename/copy) path. */
  entryForPath(relPath: string): SnapshotFileEntry | undefined;
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

function gitError(err: unknown): string {
  const e = err as { stderr?: Buffer | string; message?: string };
  const stderr = e.stderr ? e.stderr.toString().trim() : '';
  return stderr || (e.message ? e.message.split('\n')[0] : String(err));
}

function gitText(root: string, args: string[], input?: string): string {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf-8',
      maxBuffer: MAX_BUFFER,
      input,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    throw new SnapshotError(`git ${args[0]} failed: ${gitError(err)}`);
  }
}

function gitBuffer(root: string, args: string[]): Buffer {
  try {
    const out = execFileSync('git', args, {
      cwd: root,
      maxBuffer: MAX_BUFFER,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return Buffer.isBuffer(out) ? out : Buffer.from(out);
  } catch (err) {
    throw new SnapshotError(`git ${args[0]} failed: ${gitError(err)}`);
  }
}

function sha256(bytes: Buffer | string): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function normalizeRel(relPath: string): string {
  return relPath
    .split(path.sep)
    .join('/')
    .replace(/^\.\//, '');
}

function decodeContent(bytes: Buffer): { binary: boolean; text: string | null } {
  if (bytes.includes(0)) return { binary: true, text: null };
  try {
    return { binary: false, text: UTF8.decode(bytes) };
  } catch {
    return { binary: true, text: null };
  }
}

function readBlob(root: string, oid: string, cache: Map<string, Buffer>): Buffer {
  const cached = cache.get(oid);
  if (cached) return cached;
  const bytes = gitBuffer(root, ['cat-file', 'blob', oid]);
  cache.set(oid, bytes);
  return bytes;
}

function sideFromOid(
  root: string,
  oid: string | undefined,
  mode: string | undefined,
  cache: Map<string, Buffer>,
): SnapshotFileSide {
  if (!oid || ZERO_OID.test(oid)) {
    return { exists: false, binary: false, text: null };
  }
  const bytes = readBlob(root, oid, cache);
  const decoded = decodeContent(bytes);
  return {
    exists: true,
    mode,
    blobOid: oid,
    digest: sha256(bytes),
    size: bytes.length,
    binary: decoded.binary,
    text: decoded.text,
  };
}

interface RawEntry {
  oldMode: string;
  newMode: string;
  oldOid: string;
  newOid: string;
  rawStatus: string;
  oldPath: string;
  newPath: string;
  similarity?: number;
}

function parseRawEntries(output: string): RawEntry[] {
  const tokens = output.split('\0');
  const entries: RawEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const meta = tokens[i++];
    if (!meta) continue;
    if (!meta.startsWith(':')) {
      throw new SnapshotError(`unexpected git diff --raw record: ${meta}`);
    }
    const fields = meta.slice(1).split(' ');
    const oldMode = fields[0];
    const newMode = fields[1];
    const oldOid = fields[2];
    const newOid = fields[3];
    const rawStatus = fields[4] ?? 'M';
    const code = rawStatus[0];
    const similarity = rawStatus.length > 1 ? parseInt(rawStatus.slice(1), 10) : undefined;

    let oldPath: string;
    let newPath: string;
    if (code === 'R' || code === 'C') {
      oldPath = tokens[i++];
      newPath = tokens[i++];
    } else {
      const p = tokens[i++];
      oldPath = p;
      newPath = p;
    }
    entries.push({
      oldMode,
      newMode,
      oldOid,
      newOid,
      rawStatus,
      oldPath,
      newPath,
      similarity: Number.isNaN(similarity) ? undefined : similarity,
    });
  }
  return entries;
}

function statusFromCode(code: string): SnapshotFileStatus {
  switch (code) {
    case 'A':
      return 'added';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    case 'T':
      return 'typechange';
    case 'M':
      return 'modified';
    default:
      return 'unknown';
  }
}

function parseTreeManifest(root: string, treeSha: string): SnapshotManifestEntry[] {
  const output = gitText(root, ['ls-tree', '-r', '-z', '--full-tree', treeSha]);
  const entries: SnapshotManifestEntry[] = [];
  for (const record of output.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab === -1) continue;
    const [mode, type, oid] = record.slice(0, tab).split(' ');
    const filePath = record.slice(tab + 1);
    entries.push({ path: filePath, mode, type, oid });
  }
  return entries;
}

function readDirtyStatus(root: string): SnapshotDirtyStatus {
  const output = gitText(root, [
    '-c', 'core.quotepath=false',
    '--no-optional-locks',
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
  ]);
  const tokens = output.split('\0');
  const entries: SnapshotDirtyEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const record = tokens[i++];
    if (!record || record.length < 3) continue;
    const indexStatus = record[0];
    const worktreeStatus = record[1];
    const firstPath = record.slice(3);
    let oldPath: string | undefined;
    if (indexStatus === 'R' || indexStatus === 'C' || worktreeStatus === 'R' || worktreeStatus === 'C') {
      oldPath = tokens[i++];
    }
    const untracked = indexStatus === '?' && worktreeStatus === '?';
    const staged = !untracked && indexStatus !== ' ' && indexStatus !== '?';
    const unstaged = !untracked && worktreeStatus !== ' ' && worktreeStatus !== '?';
    entries.push({
      path: firstPath,
      ...(oldPath !== undefined ? { oldPath } : {}),
      indexStatus,
      worktreeStatus,
      staged,
      unstaged,
      untracked,
    });
  }
  const staged = entries.some((e) => e.staged);
  const unstaged = entries.some((e) => e.unstaged);
  const untracked = entries.some((e) => e.untracked);
  return {
    clean: !staged && !unstaged && !untracked,
    worktreeClean: !unstaged && !untracked,
    staged,
    unstaged,
    untracked,
    entries,
  };
}

function diffEntryPatch(
  root: string,
  oldTreeSha: string,
  newTreeSha: string,
  paths: string[],
): string {
  return gitText(root, [
    '--literal-pathspecs',
    '-c', 'core.quotepath=false',
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--find-renames',
    '--no-abbrev',
    oldTreeSha,
    newTreeSha,
    '--',
    ...paths,
  ]);
}

interface SnapshotCaptureInput {
  root: string;
  mode: SnapshotMode;
  headSha: string;
  baseRef?: string;
  baseSha?: string;
  mergeBaseSha?: string;
  oldTreeSha: string;
  newTreeSha: string;
  indexTreeSha?: string;
}

function buildSnapshot(input: SnapshotCaptureInput): ReviewSnapshot {
  const root = path.resolve(input.root);
  const blobCache = new Map<string, Buffer>();

  const oldManifest = parseTreeManifest(root, input.oldTreeSha);
  const newManifest = parseTreeManifest(root, input.newTreeSha);

  const raw = gitText(root, [
    '-c', 'core.quotepath=false',
    'diff',
    '--raw',
    '-z',
    '--find-renames',
    '--no-abbrev',
    '--no-ext-diff',
    input.oldTreeSha,
    input.newTreeSha,
  ]);
  const rawEntries = parseRawEntries(raw);

  const files: SnapshotFileEntry[] = rawEntries.map((r) => {
    const oldSide = sideFromOid(root, r.oldOid, r.oldMode, blobCache);
    const newSide = sideFromOid(root, r.newOid, r.newMode, blobCache);
    const code = r.rawStatus[0];
    const paths = code === 'R' || code === 'C' ? [r.oldPath, r.newPath] : [r.newPath];
    const patch = diffEntryPatch(root, input.oldTreeSha, input.newTreeSha, paths);
    const binary = oldSide.binary || newSide.binary;
    return {
      path: r.newPath,
      ...(r.oldPath !== r.newPath ? { oldPath: r.oldPath } : {}),
      status: statusFromCode(code),
      rawStatus: r.rawStatus,
      ...(r.similarity !== undefined ? { similarity: r.similarity } : {}),
      old: oldSide,
      new: newSide,
      patch,
      binary,
    };
  });

  const manifestDigest = sha256(
    JSON.stringify({
      mode: input.mode,
      oldTreeSha: input.oldTreeSha,
      newTreeSha: input.newTreeSha,
      files: files.map((f) => ({
        path: f.path,
        oldPath: f.oldPath,
        status: f.status,
        rawStatus: f.rawStatus,
        similarity: f.similarity,
        old: {
          exists: f.old.exists,
          mode: f.old.mode,
          blobOid: f.old.blobOid,
          digest: f.old.digest,
          size: f.old.size,
          binary: f.old.binary,
        },
        new: {
          exists: f.new.exists,
          mode: f.new.mode,
          blobOid: f.new.blobOid,
          digest: f.new.digest,
          size: f.new.size,
          binary: f.new.binary,
        },
      })),
    }),
  );

  const identity: SnapshotIdentity = {
    mode: input.mode,
    headSha: input.headSha,
    ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
    ...(input.baseSha !== undefined ? { baseSha: input.baseSha } : {}),
    ...(input.mergeBaseSha !== undefined ? { mergeBaseSha: input.mergeBaseSha } : {}),
    oldTreeSha: input.oldTreeSha,
    newTreeSha: input.newTreeSha,
    ...(input.indexTreeSha !== undefined ? { indexTreeSha: input.indexTreeSha } : {}),
    manifestDigest,
  };

  const oldMap = new Map(oldManifest.map((e) => [e.path, e]));
  const newMap = new Map(newManifest.map((e) => [e.path, e]));
  const diffText = files
    .map((f) => (f.patch.endsWith('\n') ? f.patch : f.patch ? `${f.patch}\n` : ''))
    .join('');

  const snapshot: ReviewSnapshot = {
    root,
    mode: input.mode,
    identity,
    files,
    manifests: { old: oldManifest, new: newManifest },
    dirty: readDirtyStatus(root),
    diffText,
    readBytes(relPath: string, side: 'old' | 'new' = 'new'): Buffer | null {
      const p = normalizeRel(relPath);
      const entry = (side === 'old' ? oldMap : newMap).get(p);
      if (!entry || entry.type !== 'blob') return null;
      return readBlob(root, entry.oid, blobCache);
    },
    readFile(relPath: string, side: 'old' | 'new' = 'new'): string | null {
      const bytes = snapshot.readBytes(relPath, side);
      if (bytes === null) return null;
      const decoded = decodeContent(bytes);
      return decoded.binary ? null : decoded.text;
    },
    hasFile(relPath: string, side: 'old' | 'new' = 'new'): boolean {
      return (side === 'old' ? oldMap : newMap).has(normalizeRel(relPath));
    },
    listFiles(side: 'old' | 'new' = 'new'): string[] {
      return Array.from((side === 'old' ? oldMap : newMap).values())
        .filter((e) => e.type === 'blob')
        .map((e) => e.path)
        .sort();
    },
    entryForPath(relPath: string): SnapshotFileEntry | undefined {
      const p = normalizeRel(relPath);
      return files.find((f) => f.path === p || f.oldPath === p);
    },
  };

  return snapshot;
}

function emptyTreeSha(root: string): string {
  return gitText(root, ['mktree'], '').trim();
}

function resolveStagedTrees(root: string): {
  headSha: string;
  oldTreeSha: string;
  indexTreeSha: string;
} {
  try {
    gitText(root, ['rev-parse', '--git-dir']);
  } catch (err) {
    throw new SnapshotError(`Not a git repository: ${root} (${err instanceof Error ? err.message : String(err)})`);
  }

  let headSha = '';
  let oldTreeSha: string;
  try {
    headSha = gitText(root, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
    oldTreeSha = gitText(root, ['rev-parse', '--verify', `${headSha}^{tree}`]).trim();
  } catch {
    oldTreeSha = emptyTreeSha(root);
  }
  const indexTreeSha = gitText(root, ['write-tree']).trim();
  return { headSha, oldTreeSha, indexTreeSha };
}

/** Capture a snapshot of the index against HEAD. */
export function captureStagedSnapshot(root: string): ReviewSnapshot {
  const resolvedRoot = path.resolve(root);
  const { headSha, oldTreeSha, indexTreeSha } = resolveStagedTrees(resolvedRoot);
  return buildSnapshot({
    root: resolvedRoot,
    mode: 'staged',
    headSha,
    oldTreeSha,
    newTreeSha: indexTreeSha,
    indexTreeSha,
  });
}

/** Capture a committed range snapshot from merge-base(baseRef, HEAD) to HEAD. */
export function captureRangeSnapshot(root: string, baseRef: string): ReviewSnapshot {
  const resolvedRoot = path.resolve(root);
  if (!baseRef || baseRef.trim() === '' || baseRef.startsWith('-')) {
    throw new SnapshotError(`Invalid base ref: "${baseRef}"`);
  }
  try {
    gitText(resolvedRoot, ['rev-parse', '--git-dir']);
  } catch (err) {
    throw new SnapshotError(`Not a git repository: ${resolvedRoot} (${err instanceof Error ? err.message : String(err)})`);
  }

  const headSha = gitText(resolvedRoot, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
  const baseSha = gitText(resolvedRoot, ['rev-parse', '--verify', `${baseRef}^{commit}`]).trim();
  const mergeBaseSha = gitText(resolvedRoot, ['merge-base', baseSha, headSha]).trim();
  if (!mergeBaseSha) throw new SnapshotError(`Could not find a merge base between ${baseRef} and HEAD`);
  const oldTreeSha = gitText(resolvedRoot, ['rev-parse', '--verify', `${mergeBaseSha}^{tree}`]).trim();
  const newTreeSha = gitText(resolvedRoot, ['rev-parse', '--verify', `${headSha}^{tree}`]).trim();

  return buildSnapshot({
    root: resolvedRoot,
    mode: 'range',
    headSha,
    baseRef,
    baseSha,
    mergeBaseSha,
    oldTreeSha,
    newTreeSha,
  });
}

/** Capture the requested snapshot mode. */
export function captureSnapshot(
  root: string,
  options: { mode?: SnapshotMode; baseRef?: string } = {},
): ReviewSnapshot {
  if (options.mode === 'range' || options.baseRef !== undefined) {
    if (!options.baseRef) throw new SnapshotError('Range snapshot requires baseRef');
    return captureRangeSnapshot(root, options.baseRef);
  }
  return captureStagedSnapshot(root);
}

// Convenience aliases for callers that prefer create* naming.
export const createStagedSnapshot = captureStagedSnapshot;
export const createRangeSnapshot = captureRangeSnapshot;
export const createSnapshot = captureSnapshot;
