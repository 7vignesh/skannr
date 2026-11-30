import CodeBlock from '../CodeBlock'
import { Callout, C, Table } from '../prose'

/** Introduction: what Skannr is, what it is not, and what is measured. */
export default function Introduction() {
  return (
    <>
      <p>
        Skannr gives an AI coding assistant a ranked, compressed view of a codebase so it does not have to read whole
        files. You ask a question in plain language. Skannr ranks the files in your project by how well they match,
        then returns each of the top files as a <strong>skeleton</strong>: the declarations, signatures and doc comments
        with the function bodies removed.
      </p>

      <h2>What it does</h2>
      <ul className="mt-4 list-disc space-y-2 pl-6 leading-7">
        <li>
          <strong>Ranks files</strong> against a question. There are two rankers, a plain keyword one and an
          &quot;enhanced&quot; one that also uses exports and imports. See <a href="/docs/relevance-ranking">Relevance File Ranking</a>.
        </li>
        <li>
          <strong>Builds skeletons</strong> with the exact line range of every symbol, for TypeScript and JavaScript (with{' '}
          <C>ts-morph</C>) and Python, Go, Rust and Java (with tree-sitter). See{' '}
          <a href="/docs/ast-skeleton-compression">AST Skeleton Compression</a>.
        </li>
        <li>
          <strong>Runs as a CLI, a library and an MCP server</strong>, so a coding agent can call it. Agents can fetch one
          file's skeleton (<C>get_file_skeleton</C>) and then only the symbol they need (<C>read_symbol_range</C>). See{' '}
          <a href="/docs/agent-workflows">Agent Context Workflows</a>.
        </li>
        <li>
          <strong>Reports what it saves</strong> on your project: <C>skannr report --format html</C> writes a Token Diet
          Report you can share, with names redacted if you ask. See <a href="/docs/benchmarks#token-diet-report">Benchmarks</a>.
        </li>
        <li>
          It also has <C>risk</C> (what a change can break) and <C>guard</C> (an AI review of staged changes). Those are
          covered in the <a href="/docs/cli">CLI reference</a>, not in this section.
        </li>
      </ul>

      <h2>What to expect</h2>
      <p>
        On six queries against three open-source TypeScript projects, the skeletons Skannr returned used 72% to 97% fewer
        tokens than the whole directory they were taken from (88% on average, counted with Skannr's approximate token counter). That compares the result with pasting the
        entire directory, so most of the saving comes from returning ten files instead of hundreds. Measured on the same
        files, compressing them to skeletons saves less (43% on average), and in one case the skeletons were larger than
        the source. Small files cost more as skeletons than in full. The <a href="/docs/benchmarks">benchmarks page</a>{' '}
        has every number and its limits.
      </p>

      <Callout tone="warn" title="Know these limits before you rely on it">
        <p>
          A skeleton has no function bodies. If the answer is in the logic, read the file, or only the symbol you need.{' '}
          <a href="/docs/limitations">Limitations &amp; Edge Cases</a> lists what else is lost.
        </p>
        <p>
          Files in other languages come back as their first 50 lines, not as a skeleton. Every measurement on these pages
          is of TypeScript.
        </p>
      </Callout>

      <h2>Which version these pages describe</h2>
      <p>
        These pages describe <C>skannr@0.3.0</C> and the <C>main</C> branch. The{' '}
        <a href="https://github.com/7vignesh/skannr/blob/main/CHANGELOG.md">changelog</a> lists what changed. In 0.3.0
        the most visible changes are multi-language line ranges, the <C>skeleton</C> and <C>report</C> commands, two new
        MCP tools, and Codex and Pi support in <C>skannr init</C>. On <C>main</C> since then: opt-in{' '}
        <C>skannr hooks</C>, path-independent skeletons that print types as written, and much faster cold ranking for
        agents. Those arrive with the next npm release.
      </p>

      <CodeBlock language="bash" filename="terminal">
        {`npx skannr "how does authentication work?"`}
      </CodeBlock>
      <p>
        Next: <a href="/docs/quickstart">Quickstart</a>.
      </p>

      <Table
        head={['Part', 'Where it is described']}
        rows={[
          ['Skeletons', <a key="s" href="/docs/ast-skeleton-compression">AST Skeleton Compression</a>],
          ['Ranking', <a key="r" href="/docs/relevance-ranking">Relevance File Ranking</a>],
          ['Using it with agents', <a key="a" href="/docs/agent-workflows">Agent Context Workflows</a>],
          ['Commands and flags', <a key="c" href="/docs/cli">CLI Commands &amp; Flags</a>],
          ['Library', <a key="l" href="/docs/api">Programmatic API</a>],
          ['Numbers', <a key="b" href="/docs/benchmarks">Token &amp; Latency Benchmarks</a>],
        ]}
      />
    </>
  )
}
