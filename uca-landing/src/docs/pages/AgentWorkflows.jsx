import CodeBlock from '../CodeBlock'
import { Badge, Callout, C, Table } from '../prose'

/** Using Skannr with coding agents: MCP, scripts, and fetching one function body. Checked against skannr 0.3.0. */
export default function AgentWorkflows() {
  return (
    <>
      <p>
        Skannr is useful to an agent when it replaces &quot;read ten whole files&quot; with &quot;read ten skeletons, then
        open the one function that matters&quot;. There are three ways to wire it in, from least to most setup.
      </p>

      <h2>1. As an MCP server</h2>
      <p>
        Skannr includes an MCP server (<C>skannr --mcp</C>, or the separate <C>skannr-mcp</C> command). An agent that
        speaks MCP can then call it as a tool. The server announces five tools:
      </p>
      <Table
        head={['Tool', 'Required arguments', 'Optional arguments']}
        rows={[
          ['scan_codebase', 'question, root', 'limit (default 8), modules (comma-separated), lang'],
          ['get_file_skeleton', 'root, path', ''],
          ['read_symbol_range', 'root, path', 'symbol, or start_line and end_line'],
          ['blast_radius', 'root', 'diff, hops (default 2)'],
          ['guard_review', 'root', 'diff, diff_only, fix'],
        ]}
      />
      <p>
        <C>scan_codebase</C> finds the files for a question. It returns the same JSON as <C>skannr &quot;...&quot; --json</C>:
        the ranked files, each with its skeleton. <C>get_file_skeleton</C> returns one file&apos;s skeleton and the line
        range of every symbol, and <C>read_symbol_range</C> returns the source of one of those symbols. Section 3 below
        shows the two together. Both only read files inside the <C>root</C> you pass.
      </p>
      <Callout tone="warn" title="Three things to know before you connect an agent">
        <p>
          <strong><C>scan_codebase</C> uses the enhanced ranker.</strong> A cold call over tRPC&apos;s{' '}
          <C>packages/server</C> (112 files) takes about 2.5 s; over 300 to 500 files, ranking alone takes 2 to 7 s. Before
          the fix for <a href="https://github.com/7vignesh/skannr/issues/30">issue #30</a> those were tens of seconds to
          several minutes (see <a href="/docs/relevance-ranking">Relevance File Ranking</a>). Pass <C>modules</C> to
          narrow the scan. The two file tools are fast once a file is cached.
        </p>
        <p>
          <strong><C>root</C> must be an absolute path.</strong> The tool descriptions say so and there is no default.
        </p>
        <p>
          <strong>The result carries file paths.</strong> The tool descriptions make no savings claim (see the{' '}
          <a href="/docs/benchmarks">benchmarks</a> for measured figures). Each file&apos;s path is relative to the
          project, but <C>scan_codebase</C> also returns the project&apos;s absolute <C>root</C>, which is the path you passed
          in. The agent and its model provider receive both. Since the fix for{' '}
          <a href="https://github.com/7vignesh/skannr/issues/28">issue #28</a>, type annotations in skeletons no longer
          contain the absolute path of your machine.
        </p>
      </Callout>

      <h3>Let Skannr write the config</h3>
      <p>
        <C>skannr init</C> detects Claude Code, Cursor, Kiro, VS Code, Gemini CLI, Codex and Pi by their config folders,
        shows what it will write, and asks once. It writes the project-local files shown below and never touches your
        home directory unless you pass <C>--global</C>. For Claude Code, Cursor, Gemini CLI, Codex and Pi it also adds a
        short routing block to the agent&apos;s instructions file (<C>CLAUDE.md</C>, <C>.cursor/rules/skannr.mdc</C>,{' '}
        <C>GEMINI.md</C>, <C>AGENTS.md</C>). The block tells the agent to read files under about 120 lines directly and
        to use the two file tools on larger ones, because on small files a skeleton plus a slice costs more than the file
        (see <a href="/docs/benchmarks#tool-calls">the tool-call benchmark</a>).
      </p>
      <CodeBlock language="bash" filename="terminal">
        {`skannr init                  # every agent it detects, asks first
skannr init --yes --agent codex`}
      </CodeBlock>
      <p>
        The blocks below are what it writes, if you prefer to do it by hand. If <C>skannr-mcp</C> is on your PATH (after{' '}
        <C>npm install -g skannr</C>), <C>init</C> writes <C>&quot;command&quot;: &quot;skannr-mcp&quot;</C> with no
        arguments instead of <C>npx</C>, which saves resolving the package on every agent start.
      </p>

      <h3>Claude Code</h3>
      <p>
        Project-scoped servers live in a <C>.mcp.json</C> file at the project root. Create it by hand:
      </p>
      <CodeBlock language="json" filename=".mcp.json">
        {`{
  "mcpServers": {
    "skannr": {
      "command": "npx",
      "args": ["-y", "skannr", "--mcp"]
    }
  }
}`}
      </CodeBlock>

      <h3>Cursor</h3>
      <p>
        Cursor reads the same <C>mcpServers</C> block from <C>.cursor/mcp.json</C> in the project, or{' '}
        <C>~/.cursor/mcp.json</C> for every project.
      </p>
      <CodeBlock language="json" filename=".cursor/mcp.json">
        {`{
  "mcpServers": {
    "skannr": {
      "command": "npx",
      "args": ["-y", "skannr", "--mcp"]
    }
  }
}`}
      </CodeBlock>

      <h3>Kiro and Gemini CLI</h3>
      <p>
        Kiro reads <C>.kiro/settings/mcp.json</C> in the workspace or <C>~/.kiro/settings/mcp.json</C> for all workspaces,
        with the same block. Gemini CLI reads <C>mcpServers</C> from <C>settings.json</C>, in <C>.gemini/settings.json</C> for
        a project or <C>~/.gemini/settings.json</C> for a user; add the block as a top-level key and keep your other
        settings.
      </p>

      <h3>Pi</h3>
      <p>
        Pi reads the same <C>mcpServers</C> block from <C>.pi/mcp.json</C> in the project (after you trust the project) or{' '}
        <C>~/.pi/agent/mcp.json</C> for every project.
      </p>

      <h3>Codex <Badge tone="warn">TOML</Badge></h3>
      <p>
        Codex uses TOML: <C>.codex/config.toml</C> in a trusted project, or <C>~/.codex/config.toml</C>.
      </p>
      <CodeBlock language="toml" filename=".codex/config.toml">
        {`[mcp_servers.skannr]
command = "npx"
args = [ "-y", "skannr", "--mcp" ]`}
      </CodeBlock>

      <h3>VS Code <Badge tone="warn">different format</Badge></h3>
      <p>
        VS Code uses a <C>servers</C> key, not <C>mcpServers</C>, and wants a <C>type</C>:
      </p>
      <CodeBlock language="json" filename=".vscode/mcp.json">
        {`{
  "servers": {
    "skannr": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "skannr", "--mcp"]
    }
  }
}`}
      </CodeBlock>

      <h2>2. From a script or a custom pipeline</h2>
      <p>
        If your agent does not speak MCP, call Skannr from the shell and paste the result into the prompt. Use{' '}
        <C>--json</C> so you get the whole skeleton (the terminal and Markdown formats cut each one). Two notices can
        otherwise end up in front of the JSON and break parsing: the first-run telemetry banner (run{' '}
        <C>skannr --telemetry-off</C> once;{' '}
        <a href="https://github.com/7vignesh/skannr/issues/39">issue #39</a>) and a &quot;Cache hit&quot; line on a
        repeated query (add <C>--skip-cache</C>; <a href="https://github.com/7vignesh/skannr/issues/41">issue #41</a>).
      </p>
      <CodeBlock language="bash" filename="terminal">
        {`skannr "retry link options" --root . --modules packages/client --limit 3 --json --skip-cache \\
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
      for (const f of JSON.parse(s).files) console.log('// ' + f.path + '\\n' + f.skeleton + '\\n')
    })" > context.txt`}
      </CodeBlock>
      <p>
        From Node, skip the shell and call the library. This recipe was run against the published package; it builds a
        three-file prompt of 368 tokens:
      </p>
      <CodeBlock language="javascript" filename="build-context.js">
        {`const { analyzeProject, countTokens } = require('skannr')

async function buildContext(root, question) {
  const result = await analyzeProject({
    root,                              // absolute or relative path to the project
    question,
    limit: 3,
    moduleKeys: ['packages/client'],   // which directory to scan
    skipCache: true,
  })
  const context = result.files
    .map((f) => '### ' + f.path + '\\n\`\`\`ts\\n' + f.skeleton + '\\n\`\`\`')
    .join('\\n\\n')
  console.log(result.files.length + ' files, ' + countTokens(context) + ' tokens')
  return context
}

buildContext(process.cwd(), 'retry link options')`}
      </CodeBlock>
      <p>
        See the <a href="/docs/api">Programmatic API</a> page for every option and return type.
      </p>

      <h2>3. Fetch one function body when the skeleton is not enough</h2>
      <p>
        A skeleton tells an agent <em>where</em> something is. When the agent needs <em>how</em> it works, it should fetch
        just that function. There are three ways.
      </p>
      <h3>Over MCP: get_file_skeleton, then read_symbol_range</h3>
      <p>
        <C>get_file_skeleton</C> lists every symbol of a file with its 1-based, inclusive line range.{' '}
        <C>read_symbol_range</C> takes one of those names (or a bare member name such as <C>load</C> when it is
        unambiguous) and returns exactly those lines. This works the same for TypeScript, JavaScript, Python, Go, Rust and
        Java. For a 13-line TypeScript file, the skeleton listed these ranges:
      </p>
      <CodeBlock language="text" filename="get_file_skeleton  (lineRanges)">
        {`class SampleService          3-9
SampleService.load           6-8
SampleService.constructor    4-4
function formatMessage       11-13`}
      </CodeBlock>
      <CodeBlock language="json" filename='read_symbol_range { "symbol": "SampleService.load" }'>
        {`{
  "startLine": 6,
  "endLine": 8,
  "text": "  load(): string {\\n    return readFileSync(this.source, 'utf-8');\\n  }"
}`}
      </CodeBlock>
      <p>
        That file is small, so reading it whole would have cost fewer tokens: the skeleton reply alone was 961
        characters of JSON for a 13-line file. This route pays off on large files. <C>skannr init</C> writes that rule
        into the agent&apos;s instructions. An ambiguous or unknown name returns an error listing the names that exist;
        overloads have one entry each, so pick one by <C>start_line</C>/<C>end_line</C>. Replies are capped at 1,000
        lines and say when they were cut.
      </p>
      <h3>By line range, from any output</h3>
      <p>
        Every declaration in a skeleton carries a comment with its line range in the original file (for example{' '}
        <C>// src/ttl-cache.ts:22-30</C>), and the JSON has the same ranges in <C>lineRanges</C>. From the command line,{' '}
        <C>skannr skeleton &lt;file&gt;</C> prints them for one file. An agent with a file-reading tool can read exactly
        those lines.
      </p>
      <h3>By symbol name, with <C>--with-mapping</C></h3>
      <p>
        With <C>--with-mapping</C> each body is replaced by a marker, and Skannr writes a mapping file (
        <C>code-analyzer.mapping.json</C>, or the path you give with <C>--mapping-output</C>) that records where each symbol
        lives. This is the real output for a small file:
      </p>
      <CodeBlock language="text" filename="output">
        {`/* Skeleton of login.ts - Generated with symbol mapping */

export function login(user: string, pass: string): boolean {
  /* [SYMBOL:login] - Implementation available via get_symbol_details */
}`}
      </CodeBlock>
      <p>
        <C>getSymbolDetails</C> turns a symbol id back into its source text:
      </p>
      <CodeBlock language="javascript" filename="fetch-symbol.js">
        {`const { loadMappingFromFile, getSymbolDetails } = require('skannr')

const mapping = loadMappingFromFile('code-analyzer.mapping.json')
const found = getSymbolDetails('login', mapping)   // null if the id is unknown
console.log(found.content)    // the function's source text
console.log(found.location)   // { symbolId, symbolName, symbolType, filePath, startLine, endLine, ... }`}
      </CodeBlock>
      <Callout tone="warn" title="Details worth knowing">
        <p>
          <strong>The mapping file goes into your project by default.</strong> Without <C>--mapping-output</C> it is
          written as <C>code-analyzer.mapping.json</C> in the directory you pass as <C>--root</C>, next to your own files.
          Add it to your <C>.gitignore</C> or give it another path.
        </p>
        <p>
          <strong>Symbol ids are plain names for functions</strong> (<C>login</C>) and <C>Class.method</C> for methods. Two
          functions with the same name in different files get the same id. With a <C>helper</C> in{' '}
          <C>src/a/util.ts</C> and another in <C>src/b/util.ts</C>, the mapping lists both as <C>helper</C> and{' '}
          <C>getSymbolDetails(&quot;helper&quot;)</C> returns the one in <C>src/a</C>. An unknown id returns <C>null</C>.
        </p>
        <p>
          <strong>Over MCP, use <C>read_symbol_range</C> instead.</strong> The marker text says <C>get_symbol_details</C>,
          and Skannr&apos;s interactive <C>skannr agent</C> mode (which needs a Gemini API key) has a tool of that name, but
          the MCP server does not. <C>read_symbol_range</C> does the same job from the line ranges and needs no mapping
          file.
        </p>
      </Callout>

      <h2>A prompt that works with skeletons</h2>
      <p>
        Skeletons have no logic, so tell the model that. A short instruction avoids the model guessing at what a trimmed
        body does:
      </p>
      <CodeBlock language="text" filename="prompt">
        {`The code below is a skeleton: declarations and signatures only, with bodies replaced
by /* trimmed */. Each declaration is preceded by a comment with its line range in the
original file. If you need to know what a function does, do not guess: name the file and
the line range you need, and I will send it.`}
      </CodeBlock>
    </>
  )
}
