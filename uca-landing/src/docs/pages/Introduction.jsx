import CodeBlock from '../CodeBlock'
import { Badge, Callout, C, Table } from '../prose'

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
          <strong>Builds skeletons</strong> of TypeScript and JavaScript with <C>ts-morph</C>. See{' '}
          <a href="/docs/ast-skeleton-compression">AST Skeleton Compression</a>.
        </li>
        <li>
          <strong>Runs as a CLI, a library and an MCP server</strong>, so a coding agent can call it. See{' '}
          <a href="/docs/agent-workflows">Agent Context Workflows</a>.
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
        files, compressing them to skeletons saves less, and in one case the skeletons were larger than the source. The{' '}
        <a href="/docs/benchmarks">benchmarks page</a> has every number and its limits.
      </p>

      <Callout tone="warn" title="Know these limits before you rely on it">
        <p>
          Only <strong>TypeScript and JavaScript</strong> are skeletonized. A Python, Go, Rust or Java file comes back as
          its first 50 lines, not as a skeleton (<a href="https://github.com/7vignesh/skannr/issues/37">issue #37</a>).
        </p>
        <p>
          A skeleton has no function bodies. If the answer is in the logic, read the file.{' '}
          <a href="/docs/limitations">Limitations &amp; Edge Cases</a> lists what else is lost.
        </p>
      </Callout>

      <h2>Which version these pages describe</h2>
      <p>
        The published package is <C>skannr@0.2.4</C>. Some features exist only on the <C>main</C> branch and arrive with the
        next release. They are marked <Badge tone="warn">main only</Badge> where they appear. The{' '}
        <a href="/docs/cli">CLI reference</a> has the full list.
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
