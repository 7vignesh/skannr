/**
 * Universal tree-sitter adapter using web-tree-sitter (WASM).
 * Handles Python, Go, Rust, Java, and any future language by loading
 * the appropriate grammar at runtime. No native compilation required.
 */

import * as fs from 'fs';
import * as path from 'path';
import { LanguageAdapter, SkeletonResult, Symbol } from './LanguageAdapter';
import { LangConfig, getLangConfigForExt } from './lang-config';
import type { SymbolLineRange } from '../types';
import type { Node as TSNode } from 'web-tree-sitter';

// web-tree-sitter types (loaded dynamically to avoid ESM/CJS issues)
// `Parser` is the Parser class; `Language` is the Language class (static `load`).
let Parser: any = null;
let Language: any = null;
let initPromise: Promise<void> | null = null;
const loadedLanguages = new Map<string, any>();

/** Resolve path to a bundled .wasm grammar file. */
function grammarPath(filename: string): string {
  return path.join(__dirname, 'grammars', filename);
}

/** Print why tree-sitter could not load, when SKANNR_DEBUG is set. Failures otherwise degrade silently to the raw-excerpt fallback. */
function debugLog(message: string, error: unknown): void {
  if (process.env.SKANNR_DEBUG) {
    process.stderr.write(`[skannr] ${message}: ${error instanceof Error ? error.message || error.name : String(error)}\n`);
  }
}

/** Initialize the WASM parser (once). */
async function ensureInit(): Promise<boolean> {
  if (Parser) return true;
  if (initPromise) {
    await initPromise;
    return Parser !== null;
  }
  initPromise = (async () => {
    try {
      const mod = require('web-tree-sitter');
      // web-tree-sitter >= 0.25 exports named `Parser` and `Language` classes
      // and puts `init` on Parser. Older releases exported the Parser class as
      // the default export with `Parser.Language`. Support both.
      const P = mod.Parser ?? mod.default ?? mod;
      const L = mod.Language ?? P.Language;
      await P.init();
      Parser = P;
      Language = L;
    } catch (err) {
      debugLog('web-tree-sitter init failed', err);
      Parser = null;
      Language = null;
    }
  })();
  await initPromise;
  return Parser !== null;
}

/** Load a language grammar (cached). */
async function loadLanguage(config: LangConfig): Promise<any | null> {
  if (loadedLanguages.has(config.id)) {
    return loadedLanguages.get(config.id);
  }
  try {
    const wasmPath = grammarPath(config.grammarFile);
    // Pass bytes, not a path: for paths, web-tree-sitter reads the file via a
    // dynamic `import('fs/promises')`, which fails in VM-based hosts (e.g. Jest).
    const lang = await Language.load(new Uint8Array(fs.readFileSync(wasmPath)));
    loadedLanguages.set(config.id, lang);
    return lang;
  } catch (err) {
    debugLog(`failed to load grammar ${config.grammarFile}`, err);
    return null;
  }
}

/** Synchronous wrapper — uses cached state if already initialized. */
function getParserSync(config: LangConfig): { parser: any; language: any } | null {
  if (!Parser) return null;
  const lang = loadedLanguages.get(config.id);
  if (!lang) return null;
  const parser = new Parser();
  parser.setLanguage(lang);
  return { parser, language: lang };
}

/**
 * Extract the text of a node's named field, or null if not present.
 */
function fieldText(node: any, fieldName: string): string | null {
  const child = node.childForFieldName(fieldName);
  return child ? child.text : null;
}

/**
 * Get the signature of a function/method node (everything except the body).
 */
function getSignature(node: any, lines: string[], config: LangConfig): string {
  const bodyNode = node.childForFieldName(config.bodyField);
  if (!bodyNode) {
    // No body field — return the whole node text (might be a declaration)
    return node.text;
  }
  const startRow = node.startPosition.row;
  const bodyStartRow = bodyNode.startPosition.row;
  // Return lines from node start to body start (exclusive of body content)
  const sigLines = lines.slice(startRow, bodyStartRow);
  if (sigLines.length === 0) {
    // Body is on the same line as the signature
    const fullLine = lines[startRow] || '';
    const bodyCol = bodyNode.startPosition.column;
    return fullLine.slice(0, bodyCol).trimEnd();
  }
  return sigLines.join('\n');
}

/**
 * Get the indent level of a node based on its start column.
 */
function indent(node: any): string {
  return ' '.repeat(node.startPosition.column);
}

/**
 * Determine the body placeholder based on language.
 */
function bodyPlaceholder(config: LangConfig): string {
  if (config.id === 'python') return '    ...';
  return '  /* trimmed */';
}

/**
 * Generate skeleton for a class node.
 */
function skeletonizeClass(node: any, lines: string[], config: LangConfig): string[] {
  const out: string[] = [];
  const name = fieldText(node, config.nameField) || 'Unknown';
  const bodyNode = node.childForFieldName(config.classBodyField);

  // Class signature
  const sig = getSignature(node, lines, config);
  out.push(sig);

  if (!bodyNode) {
    return out;
  }

  // For Python, add body placeholder for the class opening
  if (config.id === 'python') {
    // Walk methods inside the class body
    for (const child of bodyNode.namedChildren) {
      if (config.methodTypes.includes(child.type)) {
        out.push('');
        const methodSig = getSignature(child, lines, config);
        out.push(methodSig);
        out.push(indent(child) + '    ...');
      }
    }
  } else {
    // For braced languages, output opening brace + method signatures
    if (!sig.includes('{')) {
      out.push(indent(node) + '{');
    }
    for (const child of bodyNode.namedChildren) {
      if (config.methodTypes.includes(child.type)) {
        const methodSig = getSignature(child, lines, config);
        out.push(methodSig);
        out.push(indent(child) + bodyPlaceholder(config));
        if (!config.id.match(/python/)) {
          out.push(indent(child) + '}');
        }
        out.push('');
      } else if (child.type === 'field_declaration' ||
                 child.type === 'field_definition' ||
                 child.type === 'annotation_type_element_declaration') {
        // Keep field declarations as-is
        out.push(child.text);
      }
    }
    out.push(indent(node) + '}');
  }

  return out;
}

/**
 * Generate skeleton for a function node.
 */
function skeletonizeFunction(node: any, lines: string[], config: LangConfig): string[] {
  const out: string[] = [];
  const sig = getSignature(node, lines, config);
  out.push(sig);

  if (config.id === 'python') {
    out.push(indent(node) + '    ...');
  } else {
    if (!sig.trimEnd().endsWith('{')) {
      out.push(indent(node) + '{');
    }
    out.push(indent(node) + bodyPlaceholder(config));
    out.push(indent(node) + '}');
  }

  return out;
}

/** 1-based inclusive line span of a node. */
function span(node: TSNode): { start: number; end: number } {
  const start = node.startPosition.row + 1;
  // A node ending at column 0 of a row stops at the end of the previous line.
  const endRow = node.endPosition.column === 0 && node.endPosition.row > node.startPosition.row
    ? node.endPosition.row - 1
    : node.endPosition.row;
  return { start, end: endRow + 1 };
}

type RangeSink = (symbol: string, node: TSNode) => void;

/** Python: decorators are part of the declaration's range. */
function pythonRanges(nodes: TSNode[], owner: string | null, add: RangeSink): void {
  for (const n of nodes) {
    const def = n.type === 'decorated_definition' ? n.childForFieldName('definition') : n;
    if (!def) continue;
    const name = fieldText(def, 'name');
    if (!name) continue;
    if (def.type === 'class_definition') {
      const qualified = owner ? `${owner}.${name}` : name;
      add(`class ${qualified}`, n);
      const body = def.childForFieldName('body');
      if (body) pythonRanges(body.namedChildren, qualified, add);
    } else if (def.type === 'function_definition') {
      add(owner ? `${owner}.${name}` : `function ${name}`, n);
    }
  }
}

/** Go: types (struct/interface/alias), functions, and methods qualified by receiver type. */
function goRanges(nodes: TSNode[], add: RangeSink): void {
  for (const n of nodes) {
    if (n.type === 'function_declaration') {
      const name = fieldText(n, 'name');
      if (name) add(`function ${name}`, n);
    } else if (n.type === 'method_declaration') {
      const name = fieldText(n, 'name');
      const receiver = n.childForFieldName('receiver');
      // `(p *Point)` / `(p Point[T])` -> `Point`
      const recvType = receiver?.text.match(/([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\])?\s*\)\s*$/)?.[1];
      if (name) add(recvType ? `${recvType}.${name}` : `function ${name}`, n);
    } else if (n.type === 'type_declaration') {
      const specs = n.namedChildren.filter((c: TSNode) => c.type === 'type_spec' || c.type === 'type_alias');
      for (const spec of specs) {
        const name = fieldText(spec, 'name');
        if (!name) continue;
        const kind = spec.childForFieldName('type')?.type;
        const label = kind === 'struct_type' ? 'struct' : kind === 'interface_type' ? 'interface' : 'type';
        // A single-spec declaration includes the `type` keyword line.
        add(`${label} ${name}`, specs.length === 1 ? n : spec);
      }
    }
  }
}

const RUST_KINDS: Record<string, string> = {
  struct_item: 'struct',
  enum_item: 'enum',
  trait_item: 'trait',
  type_item: 'type',
  union_item: 'union',
  mod_item: 'mod',
  const_item: 'const',
  static_item: 'static',
  macro_definition: 'macro',
};

/**
 * Rust: items, plus methods inside `impl` and `trait` blocks qualified by their type.
 * Items inside `mod m { ... }` are prefixed with the module path (`function m::helper`).
 */
function rustRanges(nodes: TSNode[], mod: string, add: RangeSink): void {
  for (const n of nodes) {
    if (n.type === 'function_item') {
      const name = fieldText(n, 'name');
      if (name) add(`function ${mod}${name}`, n);
    } else if (n.type === 'impl_item') {
      const typeNode = n.childForFieldName('type');
      // `Point<T>` -> `Point`, `crate::a::Point` -> `Point`
      const typeName = typeNode?.text.replace(/<[\s\S]*$/, '').split('::').pop()?.trim();
      const traitName = n.childForFieldName('trait')?.text.replace(/<[\s\S]*$/, '').split('::').pop()?.trim();
      if (!typeName) continue;
      const owner = `${mod}${typeName}`;
      add(traitName ? `impl ${traitName} for ${owner}` : `impl ${owner}`, n);
      const body = n.childForFieldName('body');
      for (const m of body?.namedChildren ?? []) {
        if (m.type !== 'function_item') continue;
        const name = fieldText(m, 'name');
        if (name) add(`${owner}.${name}`, m);
      }
    } else if (RUST_KINDS[n.type]) {
      const name = fieldText(n, 'name');
      if (!name) continue;
      const qualified = `${mod}${name}`;
      add(`${RUST_KINDS[n.type]} ${qualified}`, n);
      if (n.type === 'trait_item') {
        const body = n.childForFieldName('body');
        for (const m of body?.namedChildren ?? []) {
          if (m.type !== 'function_item' && m.type !== 'function_signature_item') continue;
          const mName = fieldText(m, 'name');
          if (mName) add(`${qualified}.${mName}`, m);
        }
      } else if (n.type === 'mod_item') {
        const body = n.childForFieldName('body');
        if (body) rustRanges(body.namedChildren, `${qualified}::`, add);
      }
    }
  }
}

const JAVA_KINDS: Record<string, string> = {
  class_declaration: 'class',
  interface_declaration: 'interface',
  enum_declaration: 'enum',
  record_declaration: 'record',
  annotation_type_declaration: 'annotation',
};

/** Java: types (nested types qualified by their owner), methods and constructors. */
function javaRanges(nodes: TSNode[], owner: string | null, add: RangeSink): void {
  for (const n of nodes) {
    const kind = JAVA_KINDS[n.type];
    if (kind) {
      const name = fieldText(n, 'name');
      if (!name) continue;
      const qualified = owner ? `${owner}.${name}` : name;
      add(`${kind} ${qualified}`, n);
      const body = n.childForFieldName('body');
      if (!body) continue;
      // enum bodies keep members inside an enum_body_declarations node
      const members = body.namedChildren.flatMap((c: TSNode) =>
        c.type === 'enum_body_declarations' ? c.namedChildren : [c],
      );
      javaRanges(members, qualified, add);
    } else if (owner && (n.type === 'method_declaration' || n.type === 'constructor_declaration' || n.type === 'compact_constructor_declaration')) {
      const name = fieldText(n, 'name');
      if (name) add(`${owner}.${name}`, n);
    }
  }
}

/**
 * Collect `SymbolLineRange`s for a parsed tree, using the same naming contract
 * as `TypeScriptAdapter`: `class X`, `function f`, `X.method`, `interface I`, ...
 * Ranges are 1-based, inclusive, and cover the whole declaration (including
 * Python decorators and Java/Rust attributes/annotations that are part of the node).
 * Overloads that share a name keep one entry each, in source order.
 */
export function collectLineRanges(root: TSNode, langId: string): SymbolLineRange[] {
  const out: SymbolLineRange[] = [];
  const add: RangeSink = (symbol, node) => out.push({ symbol, ...span(node) });
  const top = root.namedChildren;
  if (langId === 'python') pythonRanges(top, null, add);
  else if (langId === 'go') goRanges(top, add);
  else if (langId === 'rust') rustRanges(top, '', add);
  else if (langId === 'java') javaRanges(top, null, add);
  return out;
}

export class TreeSitterAdapter implements LanguageAdapter {
  name: string;
  version = 'tree-sitter-2';
  extensions: string[];
  private configs: LangConfig[];
  private _initDone = false;

  constructor(configs: LangConfig[]) {
    this.configs = configs;
    this.name = 'tree-sitter';
    this.extensions = configs.flatMap((c) => c.extensions);
  }

  canHandle(filePath: string): boolean {
    const ext = path.extname(filePath).toLowerCase();
    return this.extensions.includes(ext);
  }

  /** Ensure WASM parser is initialized. Call at the start of each public method. */
  private ensureReady(ext: string): LangConfig | null {
    const config = getLangConfigForExt(ext);
    if (!config) return null;
    if (!Parser || !loadedLanguages.has(config.id)) return null;
    return config;
  }

  /** Async initialization — must be called once before using the adapter. */
  async initialize(): Promise<void> {
    if (this._initDone) return;
    const ok = await ensureInit();
    if (!ok) return;
    for (const config of this.configs) {
      await loadLanguage(config);
    }
    this._initDone = true;
  }

  /** Synchronous initialization attempt (for compat with existing sync API). */
  initializeSync(): void {
    // Trigger async init in background. Methods will return fallbacks
    // until initialization completes.
    if (!this._initDone) {
      this.initialize().catch(() => {});
    }
  }

  generateSkeleton(content: string, filePath: string): SkeletonResult {
    const ext = path.extname(filePath).toLowerCase();
    const config = this.ensureReady(ext);
    if (!config) {
      return { skeleton: content.split('\n').slice(0, 50).join('\n'), degraded: true };
    }

    try {
      const ctx = getParserSync(config);
      if (!ctx) return { skeleton: content.split('\n').slice(0, 50).join('\n'), degraded: true };

      const tree = ctx.parser.parse(content);
      if (!tree) return { skeleton: content.split('\n').slice(0, 50).join('\n'), degraded: true };

      const lines = content.split(/\r?\n/);
      const skeletonLines: string[] = [];
      const lineRanges = collectLineRanges(tree.rootNode, config.id);

      skeletonLines.push(`/* Skeleton of ${path.basename(filePath)} */`);
      skeletonLines.push('');

      for (const child of tree.rootNode.namedChildren) {
        if (config.importTypes.includes(child.type)) {
          skeletonLines.push(child.text);
        } else if (config.classTypes.includes(child.type)) {
          skeletonLines.push('');
          skeletonLines.push(...skeletonizeClass(child, lines, config));
        } else if (config.functionTypes.includes(child.type)) {
          skeletonLines.push('');
          skeletonLines.push(...skeletonizeFunction(child, lines, config));
        } else if (config.interfaceTypes.includes(child.type)) {
          skeletonLines.push('');
          skeletonLines.push(child.text);
        } else if (config.typeTypes.includes(child.type)) {
          skeletonLines.push('');
          skeletonLines.push(child.text);
        }
      }

      tree.delete();
      ctx.parser.delete();

      return { skeleton: skeletonLines.join('\n').trim(), lineRanges };
    } catch {
      return { skeleton: content.split('\n').slice(0, 50).join('\n'), degraded: true };
    }
  }

  extractSymbols(content: string): Symbol[] {
    // Determine the config from context (we don't have filePath here,
    // so try each config until one parses successfully)
    for (const config of this.configs) {
      const ctx = getParserSync(config);
      if (!ctx) continue;

      try {
        const tree = ctx.parser.parse(content);
        if (!tree) { ctx.parser.delete(); continue; }

        const symbols: Symbol[] = [];
        this.walkSymbols(tree.rootNode, symbols, config);
        tree.delete();
        ctx.parser.delete();

        if (symbols.length > 0) return symbols;
      } catch {
        ctx.parser.delete();
      }
    }
    return [];
  }

  extractImports(content: string): string[] {
    for (const config of this.configs) {
      const ctx = getParserSync(config);
      if (!ctx) continue;

      try {
        const tree = ctx.parser.parse(content);
        if (!tree) { ctx.parser.delete(); continue; }

        const imports: string[] = [];
        for (const child of tree.rootNode.namedChildren) {
          if (config.importTypes.includes(child.type)) {
            // Extract module name from import
            const text = child.text;
            imports.push(text);
          }
        }
        tree.delete();
        ctx.parser.delete();

        if (imports.length > 0) return imports;
      } catch {
        ctx.parser.delete();
      }
    }
    return [];
  }

  /** Extract symbols with a file path hint for correct config selection. */
  extractSymbolsForFile(content: string, filePath: string): Symbol[] {
    const ext = path.extname(filePath).toLowerCase();
    const config = this.ensureReady(ext);
    if (!config) return [];

    const ctx = getParserSync(config);
    if (!ctx) return [];

    try {
      const tree = ctx.parser.parse(content);
      if (!tree) { ctx.parser.delete(); return []; }

      const symbols: Symbol[] = [];
      this.walkSymbols(tree.rootNode, symbols, config);
      tree.delete();
      ctx.parser.delete();
      return symbols;
    } catch {
      ctx.parser.delete();
      return [];
    }
  }

  /** Extract imports with a file path hint for correct config selection. */
  extractImportsForFile(content: string, filePath: string): string[] {
    const ext = path.extname(filePath).toLowerCase();
    const config = this.ensureReady(ext);
    if (!config) return [];

    const ctx = getParserSync(config);
    if (!ctx) return [];

    try {
      const tree = ctx.parser.parse(content);
      if (!tree) { ctx.parser.delete(); return []; }

      const imports: string[] = [];
      for (const child of tree.rootNode.namedChildren) {
        if (config.importTypes.includes(child.type)) {
          imports.push(child.text);
        }
      }
      tree.delete();
      ctx.parser.delete();
      return imports;
    } catch {
      ctx.parser.delete();
      return [];
    }
  }

  private walkSymbols(node: any, symbols: Symbol[], config: LangConfig): void {
    for (const child of node.namedChildren) {
      const name = fieldText(child, config.nameField);
      if (!name) continue;

      if (config.functionTypes.includes(child.type)) {
        symbols.push({
          name,
          kind: 'function',
          line: child.startPosition.row + 1,
        });
      } else if (config.classTypes.includes(child.type)) {
        symbols.push({
          name,
          kind: 'class',
          line: child.startPosition.row + 1,
        });
        // Walk class body for methods
        const body = child.childForFieldName(config.classBodyField);
        if (body) {
          for (const member of body.namedChildren) {
            if (config.methodTypes.includes(member.type)) {
              const methodName = fieldText(member, config.nameField);
              if (methodName) {
                symbols.push({
                  name: methodName,
                  kind: 'function',
                  line: member.startPosition.row + 1,
                });
              }
            }
          }
        }
      } else if (config.interfaceTypes.includes(child.type)) {
        symbols.push({
          name,
          kind: 'interface',
          line: child.startPosition.row + 1,
        });
      } else if (config.typeTypes.includes(child.type)) {
        symbols.push({
          name,
          kind: 'type',
          line: child.startPosition.row + 1,
        });
      }
    }
  }
}
