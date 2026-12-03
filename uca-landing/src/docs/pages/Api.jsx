import CodeBlock from '../CodeBlock'
import { Callout, C, Table } from '../prose'

const ISSUE = 'https://github.com/7vignesh/skannr/issues/'

/** The library surface. Signatures come from src/ and the 16 exports of skannr 0.3.0; behavior was run. */
export default function Api() {
  return (
    <>
      <p>
        Skannr is also a library. <C>npm install skannr</C>, then <C>require(&apos;skannr&apos;)</C> or{' '}
        <C>import</C> from it. The package ships its own TypeScript types. It exports sixteen values and the types listed
        at the end. The exports are the same in 0.2.4 and 0.3.0. The 0.3.0 features (<C>skannr skeleton</C>,{' '}
        <C>skannr report</C> and the MCP file tools) are reached through the CLI and the MCP server, not through these
        exports.
      </p>
      <Callout tone="warn" title="Read these before relying on it">
        <p>
          <strong>Printing.</strong> In the updated source (unreleased), cached results are returned without a notice.
          Published 0.3.0 still prints &quot;Cache hit&quot;; use <C>skipCache: true</C> there. <C>analyzeProject</C> still
          writes &quot;Symbol mapping saved to&quot; to stdout when it writes a mapping, so enabling{' '}
          <C>generateMapping</C> can interfere with JSON printed to stdout from the same process.
        </p>
        <p>
          <strong>Options that do nothing.</strong> <C>cacheConfig</C> is accepted and ignored, and a custom{' '}
          <C>exclude</C> list does not exclude anything (<a href={ISSUE + '45'}>#45</a>).
        </p>
        <p>
          <strong>Paths.</strong> A relative <C>root</C> is resolved against the current directory. Cached results are keyed
          by the root and stored in <C>.skannr/cache</C> in the current directory.
        </p>
      </Callout>

      <h2>analyzeProject</h2>
      <p>
        The whole pipeline: scan, rank, build skeletons, count tokens. It is what the command line calls.
      </p>
      <CodeBlock language="typescript" filename="signature">
        {`function analyzeProject(
  options: AnalyzeOptions & {
    skipCache?: boolean
    cacheConfig?: Partial<CacheConfig>   // accepted, ignored (#45)
  },
): Promise<AnalysisResult>`}
      </CodeBlock>
      <Table
        head={['Option', 'Type', 'Default', 'Notes']}
        rows={[
          ['root', 'string', 'required', 'Project directory.'],
          ['question', 'string', 'required', 'Natural language. Punctuation is matched literally.'],
          ['limit', 'number', '10', 'Files to return. The CLI also uses 10; the MCP tool uses 8.'],
          ['moduleKeys', 'string[]', 'auto-discovered', <>Directories to scan, relative to root or to src, lib, packages, apps, modules. An unknown key throws "No matching modules found for keys: ...". Files directly under src/ need a key such as "src" (<a href={ISSUE + '40'}>#40</a>).</>],
          ['moduleDefinitions', 'Record<string, string[]>', 'none', 'A module name mapped to directories. This is what "modules" in code-analyzer.config.json becomes.'],
          ['lang', "'typescript' | 'javascript' | 'python' | 'auto'", "'auto'", 'typescript and javascript scan .ts .tsx .js .jsx; python scans .py .pyi; auto scans every file type and ranks them together, so notes.md and data.json can appear in the result.'],
          ['extensions', 'string[]', 'from lang', 'An explicit list, such as [".ts"]. It wins over lang.'],
          ['exclude', 'string[]', 'built-in list', <>Does not honor your own patterns (<a href={ISSUE + '45'}>#45</a>). .gitignore and the built-in ignores (node_modules, dist, build, coverage, vendor, .git, and similar) always apply.</>],
          ['enhancedRanking', 'boolean', 'false', 'Use rankFilesEnhanced. Slower on large directories: see Relevance File Ranking. The CLI never sets it.'],
          ['generateMapping', 'boolean', 'false', 'Build [SYMBOL:name] markers and write a mapping file. Only TypeScript files get mappings.'],
          ['mappingOutputPath', 'string', '<root>/code-analyzer.mapping.json', 'Where to write the mapping.'],
          ['skipCache', 'boolean', 'false', 'Do not read or write the cache.'],
        ]}
      />
      <p>
        The result has <C>question</C>, <C>root</C> (absolute), <C>limit</C> and <C>files</C>. With no matching files,{' '}
        <C>files</C> is an empty array and nothing throws. Calling it with no argument throws &quot;Options are required (must
        include root and question)&quot;. <C>tokenReduction</C> and <C>executionMs</C> are added by the command line, not by this
        function.
      </p>
      <CodeBlock language="typescript" filename="types">
        {`interface AnalysisResult {
  question: string
  root: string                 // absolute
  limit: number
  files: FileAnalysis[]
  tokenReduction?: number      // set by the CLI only
  executionMs?: number         // set by the CLI only
  evidence?: string
}

interface FileAnalysis {
  path: string                 // relative to root
  score: number                // 0 to 1
  why: string
  skeleton: string
  lineRanges?: { symbol: string; start: number; end: number }[]   // 1-based, inclusive
  originalTokenCount: number
  skeletonTokenCount: number
}`}
      </CodeBlock>
      <CodeBlock language="javascript" filename="example.js">
        {`const { analyzeProject } = require('skannr')

const result = await analyzeProject({
  root: '/path/to/project',
  question: 'where are retries configured?',
  limit: 3,
  moduleKeys: ['packages/client'],
  skipCache: true,
})
for (const f of result.files) {
  console.log(f.path, f.score.toFixed(2), f.skeletonTokenCount + '/' + f.originalTokenCount)
}`}
      </CodeBlock>

      <h2>Scanning</h2>
      <CodeBlock language="typescript" filename="signatures">
        {`function scanFiles(rootDir: string, options?: {
  extensions?: string[]
  exclude?: string[]
  moduleKeys?: string[]
  moduleDefinitions?: Record<string, string[]>
}): string[]                           // absolute paths

function scanTypeScriptFiles(rootDir: string): string[]    // .ts and .tsx
function discoverModules(root: string): string[]           // directory names`}
      </CodeBlock>
      <p>
        <C>scanFiles</C> without <C>extensions</C> returns every file type, including <C>.json</C>, <C>.md</C> and{' '}
        <C>.gitignore</C>. It honors the project&apos;s <C>.gitignore</C>. <C>scanTypeScriptFiles</C> is{' '}
        <C>scanFiles</C> with <C>[&apos;.ts&apos;, &apos;.tsx&apos;]</C>; it does not skip <C>.d.ts</C> files.{' '}
        <C>discoverModules</C> returns the subdirectories of the first of <C>src</C>, <C>lib</C>, <C>packages</C>,{' '}
        <C>apps</C>, <C>modules</C> that has any; if none does, the top-level directories except <C>node_modules</C>, build
        output and dot-folders. On a project with <C>src/mod</C> and <C>src/skipme</C> it returned{' '}
        <C>[&quot;mod&quot;, &quot;skipme&quot;]</C>.
      </p>

      <h2>Ranking</h2>
      <CodeBlock language="typescript" filename="signatures">
        {`function rankFiles(filePaths: string[], question: string, limit = 10): RankedFile[]

function rankFilesEnhanced(
  filePaths: string[], question: string, limit = 10, rootPath?: string,   // rootPath defaults to process.cwd()
): EnhancedRankedFile[]

interface RankedFile { path: string; score: number; why: string; lineRanges?: SymbolLineRange[] }
interface EnhancedRankedFile extends RankedFile {
  reasons: string[]; dependencies?: string[]; symbolCount?: number; complexity?: number
}`}
      </CodeBlock>
      <p>
        Both take absolute paths and return them as given, highest score first. An empty list returns an empty array. How the
        scores are computed, and why the second function is much slower, is on the{' '}
        <a href="/docs/relevance-ranking">Relevance File Ranking</a> page.
      </p>

      <h2>Skeletons and token counts</h2>
      <CodeBlock language="typescript" filename="signatures">
        {`function buildSkeletonForFile(filePath: string, rootDir?: string): { skeleton: string; lineRanges?: SymbolLineRange[] }

function buildSkeletonWithMapping(filePath: string, rootPath: string):
  { skeleton: string; symbols: SymbolLocation[]; lineRanges: SymbolLineRange[] }

function countTokens(text: string): number`}
      </CodeBlock>
      <p>
        <C>buildSkeletonForFile</C> never throws. If the file cannot be read it returns a skeleton that is the comment{' '}
        <C>/* Failed to parse file: ENOENT: no such file or directory, ... */</C>. <C>rootDir</C> is optional. The header
        reads <C>/* Skeleton of a.ts */</C> either way. Types are printed as the source names them, without the{' '}
        <C>import(&quot;&lt;absolute path&gt;&quot;)</C> wrapper older versions added (<a href={ISSUE + '28'}>#28</a>), so the
        skeleton does not depend on where the project is checked out.
      </p>
      <p>
        <C>countTokens</C> is a heuristic, not a model tokenizer. It splits on whitespace and punctuation and counts the
        pieces: <C>&quot;&quot;</C> gives 0 and <C>function add(a, b) {'{'} return a + b {'}'}</C> gives 7. Use it to compare
        two texts, not to predict a bill.
      </p>

      <h2>Symbol mapping</h2>
      <CodeBlock language="typescript" filename="signatures">
        {`function getSymbolDetails(symbolId: string, mapping: SymbolMapping): { content: string; location: SymbolLocation } | null
function saveMappingToFile(mapping: SymbolMapping, outputPath: string): void
function loadMappingFromFile(mappingPath: string): SymbolMapping

interface SymbolMapping { generatedAt: string; rootPath: string; files: Record<string, { originalPath: string; symbols: SymbolLocation[] }> }
interface SymbolLocation {
  symbolId: string; symbolName: string
  symbolType: 'function' | 'method' | 'constructor' | 'arrow-function' | 'variable'
  filePath: string; startLine: number; endLine: number; startPos: number; endPos: number
  parentClass?: string; signature?: string
}`}
      </CodeBlock>
      <p>
        <C>getSymbolDetails</C> returns <C>null</C> for an unknown id. Two symbols with the same name in different files share
        an id, and the first one in the mapping is returned. The file is read from <C>mapping.rootPath</C>, so a mapping
        moved to another machine cannot resolve (<C>getSymbolDetails</C> throws <C>ENOENT</C>). A worked example is on the{' '}
        <a href="/docs/agent-workflows">Agent Context Workflows</a> page.
      </p>

      <h2>Cache</h2>
      <CodeBlock language="typescript" filename="signatures">
        {`class CacheManager {
  constructor(config?: Partial<CacheConfig>)
  get(root, question, analyzedFiles, moduleKeys?, enhancedRanking?, limit?): AnalysisResult | null
  set(root, question, analyzedFiles, result, moduleKeys?, enhancedRanking?, limit?): void
  clear(): void
  clearMemory(): void
  getStats(): { hits: number; misses: number; invalidations: number; hitRate: number; cacheSize: number }
  getCacheDir(): string
}
function getCacheManager(): CacheManager
function initializeCacheManager(config?: Partial<CacheConfig>): CacheManager
const DEFAULT_CACHE_CONFIG: CacheConfig   // { enabled: true, inMemory: true, onDisk: true, cacheDir: <cwd>/.skannr/cache }`}
      </CodeBlock>
      <p>
        <C>analyzeProject</C> uses the manager from <C>getCacheManager()</C>. Call <C>initializeCacheManager</C> before the
        first <C>analyzeProject</C> call to use your own settings: with <C>{'{ cacheDir }'}</C> set, the entries were written
        there and the default directory was not created. An entry is dropped when a scanned file changes: after an edit the
        next call was a miss.
      </p>

      <h2>Exported types</h2>
      <p>
        <C>AnalyzeOptions</C>, <C>AnalysisResult</C>, <C>FileAnalysis</C>, <C>RankedFile</C>, <C>SymbolLineRange</C>,{' '}
        <C>SymbolMapping</C>, <C>SymbolLocation</C>, <C>CacheConfig</C> and <C>CacheEntry</C>.{' '}
        <C>EnhancedRankedFile</C> is the return type of <C>rankFilesEnhanced</C> but is not exported by name.
      </p>
      <Callout title="Not exported">
        <p>
          Guard (<C>runGuard</C>, <C>loadRules</C>, and so on) and the blast-radius code are not part of the package&apos;s
          entry point. Use the <C>skannr guard</C> and <C>skannr risk</C> commands, or the MCP tools, for those.
        </p>
      </Callout>
    </>
  )
}
