import CodeBlock from './CodeBlock'
import Introduction from './pages/Introduction'
import Quickstart from './pages/Quickstart'
import AstSkeletonCompression from './pages/AstSkeletonCompression'
import RelevanceRanking from './pages/RelevanceRanking'
import AgentWorkflows from './pages/AgentWorkflows'

// Pages that are still placeholders. They say so on the page, so nobody mistakes them for documentation.
function Placeholder({ children }) {
  return (
    <>
      <p>{children}</p>
      <p>This page is a placeholder. Its content is being written; see the docs tracking issue.</p>
    </>
  )
}

// One component per page, keyed by the slug in pages.js.
const bodies = {
  introduction: Introduction,
  quickstart: Quickstart,
  'ast-skeleton-compression': AstSkeletonCompression,
  'relevance-ranking': RelevanceRanking,
  'agent-workflows': AgentWorkflows,
  cli: () => <Placeholder>Every command and flag.</Placeholder>,
  api: () => <Placeholder>The programmatic API.</Placeholder>,
  benchmarks: () => <Placeholder>Measured token and latency results.</Placeholder>,
  limitations: () => (
    <>
      <Placeholder>When raw files are the better choice.</Placeholder>
      <CodeBlock language="text" filename="example.txt">{`Placeholder text.
The real content arrives with the benchmarks page.`}</CodeBlock>
    </>
  ),
}

/** The component that renders the body of the page with this slug. */
export function pageContent(slug) {
  return bodies[slug]
}
