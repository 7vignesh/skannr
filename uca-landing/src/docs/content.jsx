import CodeBlock from './CodeBlock'

// Placeholder bodies. The real pages replace these in the content sub-issues.
// Each one says plainly that it is a placeholder, so nobody mistakes it for documentation.

function Placeholder({ children }) {
  return (
    <>
      <p>{children}</p>
      <p>This page is a placeholder. Its content is being written; see the docs tracking issue.</p>
    </>
  )
}

const bodies = {
  introduction: () => (
    <>
      <Placeholder>Introduction to Skannr.</Placeholder>
      <CodeBlock language="text" filename="example.txt">{`Placeholder text.
The real commands arrive with the content pages.`}</CodeBlock>
    </>
  ),
  quickstart: () => <Placeholder>Install Skannr and run it on a TypeScript project.</Placeholder>,
  'ast-skeleton-compression': () => <Placeholder>How AST skeletons are built.</Placeholder>,
  'relevance-ranking': () => <Placeholder>How files are ranked for a question.</Placeholder>,
  'agent-workflows': () => <Placeholder>Using Skannr with coding agents.</Placeholder>,
  cli: () => <Placeholder>Every command and flag.</Placeholder>,
  api: () => <Placeholder>The programmatic API.</Placeholder>,
  benchmarks: () => <Placeholder>Measured token and latency results.</Placeholder>,
  limitations: () => <Placeholder>When raw files are the better choice.</Placeholder>,
}

/** The component that renders the body of the page with this slug. */
export function pageContent(slug) {
  return bodies[slug]
}
