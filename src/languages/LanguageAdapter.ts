import type { SymbolLineRange } from '../types';

export interface Symbol {
  name: string;
  kind: 'function' | 'class' | 'interface' | 'type' | 'variable' | 'export';
  line: number;
}

export interface SkeletonResult {
  skeleton: string;
  lineRanges?: SymbolLineRange[];
  /**
   * True when the adapter could not produce a real skeleton (parser not ready,
   * parse failure) and returned a fallback. Degraded results must not be cached.
   */
  degraded?: boolean;
}

export interface LanguageAdapter {
  name: string;
  /**
   * Version of this adapter's skeleton output. Part of the skeleton cache key:
   * bump it whenever a change alters generated skeletons or line ranges.
   */
  version: string;
  extensions: string[];
  canHandle(filePath: string): boolean;
  generateSkeleton(content: string, filePath: string, rootDir?: string): SkeletonResult;
  extractSymbols(content: string): Symbol[];
  extractImports(content: string): string[];
}
