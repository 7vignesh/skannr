import Introduction from './pages/Introduction'
import Quickstart from './pages/Quickstart'
import AstSkeletonCompression from './pages/AstSkeletonCompression'
import RelevanceRanking from './pages/RelevanceRanking'
import AgentWorkflows from './pages/AgentWorkflows'
import Cli from './pages/Cli'
import Api from './pages/Api'
import Benchmarks from './pages/Benchmarks'
import Limitations from './pages/Limitations'

// One component per page, keyed by the slug in pages.js.
const bodies = {
  introduction: Introduction,
  quickstart: Quickstart,
  'ast-skeleton-compression': AstSkeletonCompression,
  'relevance-ranking': RelevanceRanking,
  'agent-workflows': AgentWorkflows,
  cli: Cli,
  api: Api,
  benchmarks: Benchmarks,
  limitations: Limitations,
}

/** The component that renders the body of the page with this slug. */
export function pageContent(slug) {
  return bodies[slug]
}
