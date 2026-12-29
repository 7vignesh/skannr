/**
 * R4.a (#125): project-aware TS/JS symbol reference index over immutable
 * Git snapshots. All files and compiler configuration come from the captured
 * snapshot; the working tree is never consulted. Indexing is bounded by file
 * count and byte budgets, results are cache-keyed by snapshot, config, parser
 * and dependency digests, and unresolved/dynamic/heuristic edges are labeled
 * explicitly.
 */

import * as crypto from 'crypto';
import * as path from 'path';
import { Node, Project, SourceFile, SyntaxKind, ts } from 'ts-morph';
import type { ReviewSnapshot } from './snapshot';

export const SYMBOL_REFERENCE_PARSER_VERSION = 'ts-morph-21-symbolrefs-v1';
export const DEFAULT_SYMBOL_INDEX_MAX_FILES = 400;
export const DEFAULT_SYMBOL_INDEX_MAX_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_REFERENCES = 200;

const MAX_CACHE_ENTRIES = 4;
const MAX_SKIPPED_REPORT = 100;
const MAX_DYNAMIC_REPORT = 100;
const VIRTUAL_ROOT = '/repo';

const SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

const IGNORED_SEGMENTS = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.cache',
  '__pycache__',
  'vendor',
  'target',
  '.git',
]);

export type ReferenceKind =
  | 'call_site'
  | 'reference'
  | 'import'
  | 'export'
  | 'type_reference';

export type ReferenceProvenance = 'resolved' | 'heuristic';

export type UnresolvedReferenceReason =
  | 'dynamic'
  | 'unresolved'
  | 'not-found'
  | 'unindexed'
  | 'budget'
  | 'parse-error';

export interface SymbolSnapshotSpan {
  side: 'old' | 'new';
  path: string;
  digest: string;
  lineStart: number;
  lineEnd: number;
  excerpt: string;
}

export interface SymbolReferenceTarget {
  /** Path relative to the repository root. */
  file: string;
  /** Simple symbol name or qualified member path such as `Class.method`. */
  symbol: string;
  side?: 'old' | 'new';
}

export interface SymbolDefinition {
  id: string;
  file: string;
  symbol: string;
  qualifiedName: string;
  kind: string;
  side: 'old' | 'new';
  /** All declaration spans (overloads and implementation) for this symbol. */
  declarations: SymbolSnapshotSpan[];
}

export interface SymbolReference {
  id: string;
  targetId: string;
  target: { file: string; symbol: string };
  side: 'old' | 'new';
  file: string;
  callerSymbol?: string;
  kind: ReferenceKind;
  provenance: ReferenceProvenance;
  snapshot: SymbolSnapshotSpan;
}

export interface UnresolvedReference {
  target: { file: string; symbol: string };
  reason: UnresolvedReferenceReason;
  detail: string;
  file?: string;
  line?: number;
  provenance?: ReferenceProvenance;
}

export interface SymbolReferenceOptions {
  side?: 'old' | 'new';
  /** Changed files/targets indexed first when the budget is tight. */
  priorityFiles?: string[];
  /** Review source filter; excluded files are never read or indexed. */
  includeFile?: (relFile: string) => boolean;
  maxFiles?: number;
  maxBytes?: number;
  maxReferences?: number;
}

export interface SymbolReferenceCacheInfo {
  key: string;
  hit: boolean;
  snapshotId: string;
  dependencyDigest: string;
  configDigest: string;
  parserVersion: string;
  typescriptVersion: string;
}

export interface SymbolReferenceResult {
  side: 'old' | 'new';
  indexedFiles: number;
  indexedBytes: number;
  skippedFiles: string[];
  skippedCount: number;
  truncated: boolean;
  configPath?: string;
  configError?: string;
  definitions: SymbolDefinition[];
  references: SymbolReference[];
  unresolved: UnresolvedReference[];
  targetResolutions: Array<{
    file: string;
    symbol: string;
    definitionIds: string[];
    resolved: boolean;
  }>;
  cache: SymbolReferenceCacheInfo;
}

interface DynamicCall {
  file: string;
  line: number;
  kind: 'dynamic-import' | 'dynamic-require';
  detail: string;
}

interface FileMeta {
  digest: string;
  size: number;
}

interface CachedSymbolIndex {
  key: string;
  side: 'old' | 'new';
  snapshotId: string;
  dependencyDigest: string;
  configDigest: string;
  configPath?: string;
  configError?: string;
  parserVersion: string;
  typescriptVersion: string;
  project: Project;
  sourceFiles: Map<string, SourceFile>;
  fileMeta: Map<string, FileMeta>;
  dynamicCalls: DynamicCall[];
  indexedFiles: number;
  indexedBytes: number;
  skippedFiles: string[];
  skippedAll: Set<string>;
  skippedCount: number;
  truncated: boolean;
}

interface LoadedConfig {
  options: ts.CompilerOptions;
  configPath?: string;
  configDigest: string;
  error?: string;
}

interface ConfigSource {
  path: string;
  raw: string;
}

const indexCache = new Map<string, CachedSymbolIndex>();

/** Clear the in-process symbol index cache (primarily used by deterministic tests). */
export function clearSymbolReferenceCache(): void {
  indexCache.clear();
}

function sha256(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function normalizeRel(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function virtualPath(relPath: string): string {
  return `${VIRTUAL_ROOT}/${normalizeRel(relPath)}`;
}

function relativeFromVirtual(absPath: string): string {
  const normalized = absPath.replace(/\\/g, '/');
  if (normalized.startsWith(`${VIRTUAL_ROOT}/`)) return normalized.slice(VIRTUAL_ROOT.length + 1);
  return normalized.replace(/^\/+/, '');
}

function isSourcePath(relPath: string): boolean {
  const clean = normalizeRel(relPath);
  if (clean.split('/').some((segment) => IGNORED_SEGMENTS.has(segment))) return false;
  return SOURCE_EXTENSIONS.has(path.posix.extname(clean).toLowerCase());
}

function fileExistsInSnapshot(snapshot: ReviewSnapshot, relPath: string, side: 'old' | 'new'): boolean {
  return snapshot.listFiles(side).includes(normalizeRel(relPath));
}

function fileDigestFor(snapshot: ReviewSnapshot, side: 'old' | 'new', relPath: string): FileMeta | null {
  const clean = normalizeRel(relPath);
  const entry = snapshot.entryForPath(clean);
  if (entry) {
    const data = side === 'old' ? entry.old : entry.new;
    if (data.exists && data.digest) return { digest: data.digest, size: data.size ?? 0 };
  }
  const bytes = snapshot.readBytes(clean, side);
  if (!bytes) return null;
  return { digest: sha256(bytes), size: bytes.length };
}

function spanForLines(
  text: string,
  side: 'old' | 'new',
  relPath: string,
  digest: string,
  lineStart: number,
  lineEnd: number,
): SymbolSnapshotSpan {
  const lines = text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const start = Math.max(1, Math.min(lineStart, lines.length));
  const end = Math.max(start, Math.min(lineEnd, lines.length));
  return {
    side,
    path: normalizeRel(relPath),
    digest,
    lineStart: start,
    lineEnd: end,
    excerpt: lines.slice(start - 1, end).join('\n'),
  };
}

function configFileName(snapshot: ReviewSnapshot, side: 'old' | 'new'): string | undefined {
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    if (fileExistsInSnapshot(snapshot, name, side)) return name;
  }
  return undefined;
}

function readConfigObject(
  snapshot: ReviewSnapshot,
  side: 'old' | 'new',
  relPath: string,
  seen: Set<string>,
): { config: Record<string, unknown>; raw: string; chain: ConfigSource[] } | undefined {
  const clean = normalizeRel(relPath);
  if (seen.has(clean)) return undefined;
  seen.add(clean);
  const raw = snapshot.readFile(clean, side);
  if (raw === null) return undefined;
  const parsed = ts.parseConfigFileTextToJson(virtualPath(clean), raw);
  if (!parsed.config || typeof parsed.config !== 'object' || Array.isArray(parsed.config)) {
    return undefined;
  }
  const current = parsed.config as Record<string, unknown>;
  let merged: Record<string, unknown> = { ...current };
  let chain: ConfigSource[] = [{ path: clean, raw }];
  const baseExtends = current.extends;
  if (typeof baseExtends === 'string' && (baseExtends.startsWith('.') || baseExtends.startsWith('/'))) {
    const dir = path.posix.dirname(clean);
    let basePath = baseExtends.startsWith('/')
      ? baseExtends.replace(/^\/+/, '')
      : path.posix.normalize(path.posix.join(dir, baseExtends));
    if (!basePath.endsWith('.json')) basePath += '.json';
    const base = readConfigObject(snapshot, side, basePath, seen);
    if (base) {
      const baseOptions = (base.config.compilerOptions ?? {}) as Record<string, unknown>;
      const ownOptions = (current.compilerOptions ?? {}) as Record<string, unknown>;
      merged = {
        ...base.config,
        ...current,
        compilerOptions: { ...baseOptions, ...ownOptions },
      };
      chain = [{ path: clean, raw }, ...base.chain];
    }
  }
  return { config: merged, raw, chain };
}

function loadSnapshotConfig(snapshot: ReviewSnapshot, side: 'old' | 'new'): LoadedConfig {
  const configPath = configFileName(snapshot, side);
  const defaults: ts.CompilerOptions = {
    allowJs: true,
    checkJs: false,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    skipLibCheck: true,
    resolveJsonModule: true,
  };
  if (!configPath) {
    return { options: defaults, configDigest: sha256('<no-tsconfig>') };
  }
  const raw = snapshot.readFile(configPath, side) ?? '';
  const loaded = readConfigObject(snapshot, side, configPath, new Set());
  if (!loaded) {
    return {
      options: defaults,
      configPath,
      configDigest: sha256(raw),
      error: `Could not parse ${configPath} from the captured snapshot.`,
    };
  }
  // The effective config includes inherited configs; digest the full chain so
  // cache identity and configDigest change when an extended base config changes.
  const configDigest = sha256(JSON.stringify(loaded.chain.map((item) => [item.path, item.raw])));
  const rawCompilerOptions = (loaded.config.compilerOptions ?? {}) as Record<string, unknown>;
  const converted = ts.convertCompilerOptionsFromJson(rawCompilerOptions, VIRTUAL_ROOT);
  const options: ts.CompilerOptions = {
    ...defaults,
    ...converted.options,
    allowJs: true,
    checkJs: false,
  };
  if (converted.options.baseUrl === undefined && converted.options.paths !== undefined) {
    options.baseUrl = VIRTUAL_ROOT;
  }
  const errors = converted.errors
    .filter((d) => d.category === ts.DiagnosticCategory.Error)
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '));
  return {
    options,
    configPath,
    configDigest,
    ...(errors.length > 0 ? { error: `Invalid ${configPath} compilerOptions: ${errors.join('; ')}` } : {}),
  };
}

function eligibleEntries(
  snapshot: ReviewSnapshot,
  side: 'old' | 'new',
  options: SymbolReferenceOptions,
): Array<{ path: string; oid: string; priority: number }> {
  const manifest = side === 'old' ? snapshot.manifests.old : snapshot.manifests.new;
  const priorityOrder = new Map<string, number>();
  (options.priorityFiles ?? []).forEach((file, index) => {
    const clean = normalizeRel(file);
    if (!priorityOrder.has(clean)) priorityOrder.set(clean, index);
  });
  return manifest
    .filter((entry) => entry.type === 'blob')
    .map((entry) => ({ path: normalizeRel(entry.path), oid: entry.oid }))
    .filter((entry) => isSourcePath(entry.path))
    .filter((entry) => !options.includeFile || options.includeFile(entry.path))
    .map((entry) => ({ ...entry, priority: priorityOrder.get(entry.path) ?? Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => a.priority - b.priority || a.path.localeCompare(b.path));
}

function detectDynamicCalls(sourceFiles: Map<string, SourceFile>): DynamicCall[] {
  const out: DynamicCall[] = [];
  for (const [relPath, sourceFile] of Array.from(sourceFiles.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    const text = sourceFile.getFullText();
    if (!text.includes('require(') && !text.includes('import(')) continue;
    for (const call of sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const expression = call.getExpression();
      let kind: DynamicCall['kind'] | undefined;
      if (expression.getKind() === SyntaxKind.ImportKeyword) {
        kind = 'dynamic-import';
      } else if (Node.isIdentifier(expression) && expression.getText() === 'require') {
        kind = 'dynamic-require';
      }
      if (!kind) continue;
      const args = call.getArguments();
      const first = args[0];
      const staticSpecifier = first
        && (Node.isStringLiteral(first) || Node.isNoSubstitutionTemplateLiteral(first));
      if (staticSpecifier) continue;
      out.push({
        file: relPath,
        line: call.getStartLineNumber(),
        kind,
        detail: first ? first.getText().slice(0, 120) : 'missing module specifier',
      });
      if (out.length >= MAX_DYNAMIC_REPORT) return out;
    }
  }
  return out;
}

function buildIndex(snapshot: ReviewSnapshot, side: 'old' | 'new', options: SymbolReferenceOptions): { index: CachedSymbolIndex; hit: boolean } {
  const maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_SYMBOL_INDEX_MAX_FILES);
  const maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_SYMBOL_INDEX_MAX_BYTES);
  const config = loadSnapshotConfig(snapshot, side);
  const eligible = eligibleEntries(snapshot, side, options);
  const manifest = side === 'old' ? snapshot.manifests.old : snapshot.manifests.new;
  const dependencyDigest = sha256(
    JSON.stringify(manifest.map((e) => [e.path, e.oid])),
  );
  const eligibleDigest = sha256(JSON.stringify(eligible.map((e) => [e.path, e.oid, e.priority])));
  const snapshotId = `${side}:${side === 'old' ? snapshot.identity.oldTreeSha : snapshot.identity.newTreeSha}:${snapshot.identity.manifestDigest}`;
  const key = sha256(JSON.stringify({
    parserVersion: SYMBOL_REFERENCE_PARSER_VERSION,
    typescriptVersion: ts.version,
    snapshotId,
    dependencyDigest,
    eligibleDigest,
    configDigest: config.configDigest,
    maxFiles,
    maxBytes,
  }));

  const cached = indexCache.get(key);
  if (cached) {
    indexCache.delete(key);
    indexCache.set(key, cached);
    return { index: cached, hit: true };
  }

  const project = new Project({
    useInMemoryFileSystem: true,
    skipAddingFilesFromTsConfig: true,
    compilerOptions: config.options,
  });
  const sourceFiles = new Map<string, SourceFile>();
  const fileMeta = new Map<string, FileMeta>();
  const skippedFiles: string[] = [];
  const skippedAll = new Set<string>();
  let skippedCount = 0;
  let indexedBytes = 0;
  let truncated = false;

  for (const entry of eligible) {
    if (sourceFiles.size >= maxFiles) {
      truncated = true;
      skippedCount += 1;
      if (skippedFiles.length < MAX_SKIPPED_REPORT) skippedFiles.push(entry.path);
      skippedAll.add(entry.path);
      continue;
    }
    const bytes = snapshot.readBytes(entry.path, side);
    if (!bytes) continue;
    if (indexedBytes + bytes.length > maxBytes) {
      truncated = true;
      skippedCount += 1;
      if (skippedFiles.length < MAX_SKIPPED_REPORT) skippedFiles.push(entry.path);
      skippedAll.add(entry.path);
      continue;
    }
    const text = snapshot.readFile(entry.path, side);
    if (text === null) continue;
    try {
      const sourceFile = project.createSourceFile(virtualPath(entry.path), text, { overwrite: true });
      sourceFiles.set(entry.path, sourceFile);
      fileMeta.set(entry.path, { digest: sha256(bytes), size: bytes.length });
      indexedBytes += bytes.length;
    } catch (err) {
      truncated = true;
      skippedCount += 1;
      if (skippedFiles.length < MAX_SKIPPED_REPORT) skippedFiles.push(entry.path);
      skippedAll.add(entry.path);
      void err;
    }
  }

  const dynamicCalls = detectDynamicCalls(sourceFiles);
  const index: CachedSymbolIndex = {
    key,
    side,
    snapshotId,
    dependencyDigest,
    configDigest: config.configDigest,
    ...(config.configPath ? { configPath: config.configPath } : {}),
    ...(config.error ? { configError: config.error } : {}),
    parserVersion: SYMBOL_REFERENCE_PARSER_VERSION,
    typescriptVersion: ts.version,
    project,
    sourceFiles,
    fileMeta,
    dynamicCalls,
    indexedFiles: sourceFiles.size,
    indexedBytes,
    skippedFiles,
    skippedAll,
    skippedCount,
    truncated,
  };
  indexCache.set(key, index);
  while (indexCache.size > MAX_CACHE_ENTRIES) {
    const oldest = indexCache.keys().next().value as string | undefined;
    if (!oldest) break;
    indexCache.delete(oldest);
  }
  return { index, hit: false };
}

export function makeStableSymbolId(
  snapshot: ReviewSnapshot,
  side: 'old' | 'new',
  file: string,
  qualifiedName: string,
): string {
  const treeSha = side === 'old' ? snapshot.identity.oldTreeSha : snapshot.identity.newTreeSha;
  return `${normalizeRel(file)}#${qualifiedName}@${side}:${treeSha}`;
}

function declaredName(node: Node): string | undefined {
  const candidate = node as unknown as { getName?: () => string | undefined };
  if (typeof candidate.getName === 'function') {
    const value = candidate.getName();
    if (typeof value === 'string' && value.length > 0) return value;
  }
  if (Node.isVariableDeclaration(node)) return node.getName();
  if (Node.isConstructorDeclaration(node)) return 'constructor';
  return undefined;
}

function declarationNameNode(node: Node): Node | undefined {
  const candidate = node as unknown as { getNameNode?: () => Node | undefined };
  if (typeof candidate.getNameNode === 'function') {
    try {
      return candidate.getNameNode();
    } catch {
      return undefined;
    }
  }
  if (Node.isVariableDeclaration(node)) return node.getNameNode();
  return undefined;
}

function qualifiedNameOf(node: Node, simpleName: string): string {
  const ancestors: string[] = [];
  let current = node.getParent();
  while (current) {
    if (
      Node.isClassDeclaration(current)
      || Node.isInterfaceDeclaration(current)
      || Node.isModuleDeclaration(current)
    ) {
      const name = (current as unknown as { getName?: () => string | undefined }).getName?.();
      if (name) ancestors.unshift(name);
    }
    current = current.getParent();
  }
  return ancestors.length > 0 ? `${ancestors.join('.')}.${simpleName}` : simpleName;
}

function isDeclarationNode(node: Node): boolean {
  return (
    Node.isFunctionDeclaration(node)
    || Node.isClassDeclaration(node)
    || Node.isInterfaceDeclaration(node)
    || Node.isTypeAliasDeclaration(node)
    || Node.isEnumDeclaration(node)
    || Node.isMethodDeclaration(node)
    || Node.isPropertyDeclaration(node)
    || Node.isGetAccessorDeclaration(node)
    || Node.isSetAccessorDeclaration(node)
    || Node.isConstructorDeclaration(node)
    || Node.isVariableDeclaration(node)
  );
}

function collectDeclarations(sourceFile: SourceFile, symbol: string): Node[] {
  const wantedQualified = symbol.includes('.') ? symbol : undefined;
  const simpleWanted = symbol.slice(symbol.lastIndexOf('.') + 1);
  const direct: Node[] = [];
  for (const node of sourceFile.getDescendants()) {
    if (!isDeclarationNode(node)) continue;
    const name = declaredName(node);
    if (!name || name !== simpleWanted) continue;
    const qualified = qualifiedNameOf(node, name);
    if (wantedQualified) {
      if (qualified === wantedQualified || qualified.endsWith(`.${wantedQualified}`)) direct.push(node);
    } else if (!qualified.includes('.')) {
      direct.push(node);
    }
  }
  if (direct.length > 0) return direct;

  // Follow re-exports through the snapshot project to the real declaration.
  try {
    const exported = sourceFile.getExportedDeclarations().get(symbol)
      ?? sourceFile.getExportedDeclarations().get(simpleWanted);
    if (exported && exported.length > 0) return [...exported];
  } catch {
    // Fall through to explicit not-found reporting.
  }
  return [];
}

function nodePositionKey(node: Node): string {
  return `${relativeFromVirtual(node.getSourceFile().getFilePath())}:${node.getStart()}`;
}

function referenceSpan(
  node: Node,
  snapshot: ReviewSnapshot,
  side: 'old' | 'new',
  fileMeta: Map<string, FileMeta>,
): SymbolSnapshotSpan {
  const statement = node.getFirstAncestor((ancestor) => Node.isStatement(ancestor));
  const target = statement ?? node;
  const sourceFile = node.getSourceFile();
  const relPath = relativeFromVirtual(sourceFile.getFilePath());
  const text = sourceFile.getFullText();
  const meta = fileMeta.get(relPath) ?? fileDigestFor(snapshot, side, relPath) ?? { digest: sha256(text), size: Buffer.byteLength(text) };
  return spanForLines(
    text,
    side,
    relPath,
    meta.digest,
    target.getStartLineNumber(),
    target.getEndLineNumber(),
  );
}

function classifyReference(node: Node): ReferenceKind {
  let current: Node | undefined = node;
  while (current) {
    if (Node.isImportSpecifier(current) || Node.isImportClause(current) || Node.isNamespaceImport(current)) {
      return 'import';
    }
    if (Node.isExportSpecifier(current) || Node.isExportDeclaration(current)) return 'export';
    if (Node.isTypeReference(current) || Node.isTypeQuery(current) || Node.isHeritageClause(current)) {
      return 'type_reference';
    }
    if (Node.isCallExpression(current) || Node.isNewExpression(current)) {
      if (current.getStart() <= node.getStart() && node.getEnd() <= current.getEnd()) return 'call_site';
    }
    current = current.getParent();
  }
  return 'reference';
}

function callerSymbolOf(node: Node): string | undefined {
  const ancestor = node.getFirstAncestor((a) => (
    Node.isFunctionDeclaration(a)
    || Node.isMethodDeclaration(a)
    || Node.isClassDeclaration(a)
    || Node.isVariableDeclaration(a)
  ));
  if (!ancestor) return undefined;
  const name = declaredName(ancestor);
  if (!name) return undefined;
  return qualifiedNameOf(ancestor, name);
}

function heuristicFallbackForTarget(
  index: CachedSymbolIndex,
  snapshot: ReviewSnapshot,
  target: SymbolReferenceTarget,
  targetId: string,
  maxRemaining: number,
): SymbolReference[] {
  const targetPath = normalizeRel(target.file);
  const simpleName = target.symbol.slice(target.symbol.lastIndexOf('.') + 1);
  const sourceFiles = Array.from(index.sourceFiles.entries()).sort(([a], [b]) => a.localeCompare(b));
  const out: SymbolReference[] = [];
  for (const [relPath, sourceFile] of sourceFiles) {
    let importsTarget = false;
    for (const decl of sourceFile.getImportDeclarations()) {
      const resolved = decl.getModuleSpecifierSourceFile();
      if (resolved && normalizeRel(relativeFromVirtual(resolved.getFilePath())) === targetPath) {
        importsTarget = true;
        break;
      }
    }
    if (!importsTarget) {
      for (const decl of sourceFile.getExportDeclarations()) {
        const resolved = decl.getModuleSpecifierSourceFile();
        if (resolved && normalizeRel(relativeFromVirtual(resolved.getFilePath())) === targetPath) {
          importsTarget = true;
          break;
        }
      }
    }
    if (!importsTarget) continue;
    const lines = sourceFile.getFullText().replace(/\r\n/g, '\n').split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!new RegExp(`(^|[^\\w$])${simpleName.replace(/[$]/g, '\\$')}(?![\\w$])`).test(lines[i])) continue;
      const meta = index.fileMeta.get(relPath) ?? fileDigestFor(snapshot, index.side, relPath);
      if (!meta) continue;
      const snapshotSpan = spanForLines(sourceFile.getFullText(), index.side, relPath, meta.digest, i + 1, i + 1);
      out.push({
        id: `${targetId}:heuristic:${relPath}:${i + 1}`,
        targetId,
        target: { file: target.file, symbol: target.symbol },
        side: index.side,
        file: relPath,
        kind: 'reference',
        provenance: 'heuristic',
        snapshot: snapshotSpan,
      });
      if (out.length >= maxRemaining) return out;
    }
  }
  return out;
}

function resolveOneTarget(
  index: CachedSymbolIndex,
  snapshot: ReviewSnapshot,
  side: 'old' | 'new',
  target: SymbolReferenceTarget,
  maxRemaining: number,
): { definitions: SymbolDefinition[]; references: SymbolReference[]; unresolved: UnresolvedReference[]; truncated: boolean } {
  const file = normalizeRel(target.file);
  const unresolved: UnresolvedReference[] = [];
  const definitions: SymbolDefinition[] = [];
  const references: SymbolReference[] = [];
  let truncated = false;

  if (index.configError) {
    unresolved.push({
      target: { file: target.file, symbol: target.symbol },
      reason: 'parse-error',
      detail: index.configError,
    });
  }
  if (!fileExistsInSnapshot(snapshot, file, side)) {
    unresolved.push({
      target: { file: target.file, symbol: target.symbol },
      reason: 'not-found',
      detail: `File ${file} is not present on the captured ${side} snapshot side.`,
    });
    return { definitions, references, unresolved, truncated };
  }
  const sourceFile = index.sourceFiles.get(file);
  if (!sourceFile) {
    const skipped = index.skippedAll.has(file);
    unresolved.push({
      target: { file: target.file, symbol: target.symbol },
      reason: skipped ? 'budget' : 'unindexed',
      detail: skipped
        ? `File ${file} was skipped by the bounded symbol index budget.`
        : `File ${file} is not an indexed TypeScript/JavaScript source file.`,
      file,
    });
    return { definitions, references, unresolved, truncated };
  }
  const targetId = makeStableSymbolId(snapshot, side, file, target.symbol);
  const declarations = collectDeclarations(sourceFile, target.symbol);
  if (declarations.length === 0) {
    unresolved.push({
      target: { file: target.file, symbol: target.symbol },
      reason: 'not-found',
      detail: `Symbol ${target.symbol} was not found in ${file} on the captured ${side} snapshot side.`,
      file,
    });
    const heuristic = heuristicFallbackForTarget(index, snapshot, target, targetId, maxRemaining);
    references.push(...heuristic);
    if (heuristic.length > 0) {
      unresolved.push({
        target: { file: target.file, symbol: target.symbol },
        reason: 'unresolved',
        detail: `Symbol declaration was not resolved; ${heuristic.length} heuristic file-graph fallback reference(s) are labeled heuristic.`,
        file,
        provenance: 'heuristic',
      });
    }
    return { definitions, references, unresolved, truncated };
  }

  const declarationKeys = new Set<string>();
  const declarationIds = new Map<string, string>();
  const seenRefs = new Set<string>();
  const definitionMap = new Map<string, SymbolDefinition>();

  for (const declaration of declarations) {
    const nameNode = declarationNameNode(declaration);
    if (nameNode) declarationKeys.add(nodePositionKey(nameNode));
    declarationKeys.add(nodePositionKey(declaration));
    const sourceRel = normalizeRel(relativeFromVirtual(declaration.getSourceFile().getFilePath()));
    const simple = declaredName(declaration) ?? target.symbol.slice(target.symbol.lastIndexOf('.') + 1);
    const qualified = qualifiedNameOf(declaration, simple);
    const actualId = makeStableSymbolId(snapshot, side, sourceRel, qualified);
    declarationIds.set(nodePositionKey(declaration), actualId);
    if (nameNode) declarationIds.set(nodePositionKey(nameNode), actualId);
    const span = referenceSpan(declaration, snapshot, side, index.fileMeta);
    let def = definitionMap.get(actualId);
    if (!def) {
      def = {
        id: actualId,
        file: sourceRel,
        symbol: simple,
        qualifiedName: qualified,
        kind: declaration.getKindName(),
        side,
        declarations: [],
      };
      definitionMap.set(actualId, def);
    }
    if (!def.declarations.some((s) => s.path === span.path && s.lineStart === span.lineStart && s.lineEnd === span.lineEnd)) {
      def.declarations.push(span);
    }
  }
  definitions.push(...definitionMap.values());
  const canonicalTargetId = definitionMap.size === 1
    ? Array.from(definitionMap.keys())[0]
    : targetId;

  for (const declaration of declarations) {
    const declarationTargetId = declarationIds.get(nodePositionKey(declaration)) ?? canonicalTargetId;
    let nodes: Node[] = [];
    try {
      const findable = declaration as unknown as { findReferencesAsNodes?: () => Node[] };
      if (typeof findable.findReferencesAsNodes === 'function') {
        nodes = findable.findReferencesAsNodes();
      }
    } catch {
      nodes = [];
    }
    for (const node of nodes) {
      const key = nodePositionKey(node);
      if (seenRefs.has(key)) continue;
      seenRefs.add(key);
      if (declarationKeys.has(key)) continue;
      const sourceRel = normalizeRel(relativeFromVirtual(node.getSourceFile().getFilePath()));
      const span = referenceSpan(node, snapshot, side, index.fileMeta);
      const kind = classifyReference(node);
      const caller = callerSymbolOf(node);
      references.push({
        id: `${declarationTargetId}:${kind}:${sourceRel}:${span.lineStart}:${span.lineEnd}:${span.excerpt.slice(0, 40)}`,
        targetId: declarationTargetId,
        target: { file: target.file, symbol: target.symbol },
        side,
        file: sourceRel,
        ...(caller ? { callerSymbol: caller } : {}),
        kind,
        provenance: 'resolved',
        snapshot: span,
      });
      if (references.length >= maxRemaining) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;
  }

  if (truncated) {
    unresolved.push({
      target: { file: target.file, symbol: target.symbol },
      reason: 'budget',
      detail: `Reference cap reached while resolving ${target.file}::${target.symbol}; further references omitted.`,
      file,
    });
  }

  if (references.length === 0) {
    const heuristic = heuristicFallbackForTarget(index, snapshot, target, canonicalTargetId, maxRemaining);
    references.push(...heuristic);
    if (heuristic.length > 0) {
      unresolved.push({
        target: { file: target.file, symbol: target.symbol },
        reason: 'unresolved',
        detail: `No resolved references found; ${heuristic.length} heuristic file-graph fallback reference(s) are labeled heuristic.`,
        file,
        provenance: 'heuristic',
      });
    }
  }

  return { definitions, references, unresolved, truncated };
}

/**
 * Resolve snapshot-backed TS/JS symbol definitions and downstream references.
 * Dynamic import/require edges are reported as unresolved with reason `dynamic`;
 * declaration resolution failures fall back to labeled heuristic references.
 */
export function resolveSymbolReferences(
  snapshot: ReviewSnapshot,
  targets: SymbolReferenceTarget[],
  options: SymbolReferenceOptions = {},
): SymbolReferenceResult {
  const side: 'old' | 'new' = options.side ?? targets[0]?.side ?? 'new';
  const built = buildIndex(snapshot, side, options);
  const index = built.index;
  const maxReferences = Math.max(1, options.maxReferences ?? DEFAULT_MAX_REFERENCES);
  const definitions: SymbolDefinition[] = [];
  const references: SymbolReference[] = [];
  const unresolved: UnresolvedReference[] = [];
  const targetResolutions: SymbolReferenceResult['targetResolutions'] = [];
  let truncated = index.truncated;

  for (const target of targets) {
    const remaining = Math.max(0, maxReferences - references.length);
    const outcome = resolveOneTarget(index, snapshot, side, target, remaining);
    definitions.push(...outcome.definitions);
    references.push(...outcome.references);
    unresolved.push(...outcome.unresolved);
    targetResolutions.push({
      file: normalizeRel(target.file),
      symbol: target.symbol,
      definitionIds: outcome.definitions.map((d) => d.id),
      resolved: outcome.definitions.length > 0,
    });
    if (outcome.truncated) truncated = true;
    if (remaining === 0 && outcome.references.length === 0) {
      unresolved.push({
        target: { file: target.file, symbol: target.symbol },
        reason: 'budget',
        detail: `Reference cap maxReferences=${maxReferences} reached before resolving this target.`,
      });
      truncated = true;
    }
  }

  // Report dynamic import/require edges explicitly; they cannot be resolved statically.
  if (index.dynamicCalls.length > 0) {
    for (const target of targets) {
      for (const call of index.dynamicCalls) {
        unresolved.push({
          target: { file: target.file, symbol: target.symbol },
          reason: 'dynamic',
          detail: `${call.kind} with non-literal module specifier (${call.detail}); static reference resolution is not possible.`,
          file: call.file,
          line: call.line,
        });
      }
    }
  }

  // Deterministic order and deduplication.
  const uniqueRefs = new Map<string, SymbolReference>();
  for (const ref of references) {
    const key = `${ref.targetId}:${ref.provenance}:${ref.file}:${ref.snapshot.lineStart}:${ref.snapshot.lineEnd}:${ref.kind}`;
    if (!uniqueRefs.has(key)) uniqueRefs.set(key, ref);
  }
  const sortedReferences = Array.from(uniqueRefs.values())
    .sort((a, b) => (
      a.file.localeCompare(b.file)
      || a.snapshot.lineStart - b.snapshot.lineStart
      || a.snapshot.lineEnd - b.snapshot.lineEnd
      || a.kind.localeCompare(b.kind)
      || a.targetId.localeCompare(b.targetId)
    ));
  let finalReferences = sortedReferences;
  if (sortedReferences.length > maxReferences) {
    finalReferences = sortedReferences.slice(0, maxReferences);
    truncated = true;
    unresolved.push({
      target: { file: '', symbol: '' },
      reason: 'budget',
      detail: `Reference cap maxReferences=${maxReferences} omitted ${sortedReferences.length - maxReferences} reference(s).`,
    });
  }
  const uniqueUnresolved = new Map<string, UnresolvedReference>();
  for (const item of unresolved) {
    const key = `${item.target.file}:${item.target.symbol}:${item.reason}:${item.file ?? ''}:${item.line ?? ''}:${item.detail}`;
    if (!uniqueUnresolved.has(key)) uniqueUnresolved.set(key, item);
  }

  return {
    side,
    indexedFiles: index.indexedFiles,
    indexedBytes: index.indexedBytes,
    skippedFiles: [...index.skippedFiles],
    skippedCount: index.skippedCount,
    truncated,
    ...(index.configPath ? { configPath: index.configPath } : {}),
    ...(index.configError ? { configError: index.configError } : {}),
    definitions,
    references: finalReferences,
    unresolved: Array.from(uniqueUnresolved.values()),
    targetResolutions,
    cache: {
      key: index.key,
      hit: built.hit,
      snapshotId: index.snapshotId,
      dependencyDigest: index.dependencyDigest,
      configDigest: index.configDigest,
      parserVersion: index.parserVersion,
      typescriptVersion: index.typescriptVersion,
    },
  };
}
