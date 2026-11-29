import CodeBlock from '../CodeBlock'
import { Badge, Callout, C, Table } from '../prose'

/** Using Skannr with coding agents: MCP, scripts, and fetching one function body. */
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
        speaks MCP can then call it as a tool. The server announces three tools:
      </p>
      <Table
        head={['Tool', 'Required arguments', 'Optional arguments']}
        rows={[
          ['scan_codebase', 'question, root', 'limit (default 8), modules (comma-separated), lang'],
          ['blast_radius', 'root', 'diff, hops (default 2)'],
          ['guard_review', 'root', 'diff, diff_only, fix'],
        ]}
      />
      <p>
        <C>scan_codebase</C> is the one that does what this section is about. It returns the same JSON as{' '}
        <C>skannr &quot;...&quot; --json</C>: the ranked files, each with its skeleton. Started over stdio, the published{' '}
        <C>0.2.4</C> server completes the MCP handshake, lists these tools, and answers <C>scan_codebase</C> with two
        files and their skeletons (8,527 characters in the test run).
      </p>
      <Callout tone="warn" title="Three things to know before you connect an agent">
        <p>
          <strong>It uses the slower ranker.</strong> <C>scan_codebase</C> always uses the enhanced ranker. On a directory of
          a hundred files that is tens of seconds for the first call (see{' '}
          <a href="/docs/relevance-ranking">Relevance File Ranking</a>, and{' '}
          <a href="https://github.com/7vignesh/skannr/issues/30">issue #30</a>). Pass <C>modules</C> to narrow the scan.
          Agents have timeouts.
        </p>
        <p>
          <strong><C>root</C> must be an absolute path.</strong> The tool description says so and there is no default.
        </p>
        <p>
          <strong>The tool description overstates the savings.</strong> It tells the agent that results come &quot;with
          ~96.5% token reduction&quot;. That figure is not what was measured: see the{' '}
          <a href="/docs/benchmarks">benchmarks</a>. The result also carries paths and, in some type annotations, the
          absolute path of your machine (<a href="https://github.com/7vignesh/skannr/issues/28">issue #28</a>); the agent
          and its model provider receive both.
        </p>
      </Callout>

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

      <h3>Let Skannr write these files <Badge tone="warn">main only</Badge></h3>
      <p>
        The next release adds <C>skannr init</C>, which detects Claude Code, Cursor, Kiro, VS Code and Gemini CLI by their
        config folders, shows what it will write, and asks once. It writes the project-local files above and never touches
        your home directory unless you pass <C>--global</C>. It is not in the published <C>0.2.4</C>. Until then, use the
        blocks above.
      </p>
      <CodeBlock language="bash" filename="terminal (main branch)">
        {`skannr init --yes --agent cursor`}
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
        just that function. There are two ways.
      </p>
      <h3>By line range</h3>
      <p>
        Every declaration in a skeleton carries a comment with its line range in the original file (for example{' '}
        <C>// src/ttl-cache.ts:22-30</C>), and the JSON has the same ranges in <C>lineRanges</C>. The ranges are 1-based and
        inclusive; three of them, checked against the file, each started on the declaration and ended on its closing
        brace. An agent can read exactly those lines.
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
          <strong>The MCP server has no tool for this.</strong> The marker text says <C>get_symbol_details</C>, and
          Skannr&apos;s interactive <C>skannr agent</C> mode (which needs a Gemini API key) has a tool of that name, but the
          three MCP tools above do not. Over MCP, use the line ranges.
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
