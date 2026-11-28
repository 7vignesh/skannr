// The single list of documentation pages. The sidebar, Previous/Next pagination,
// route matching and the page title all come from here, so they cannot disagree.

export const DOCS_BASE = '/docs'

export const GROUPS = [
  'Getting Started',
  'Core Features',
  'Reference',
  'Benchmarks & Trade-Offs',
]

// One entry per page, in reading order. `slug` is the path under /docs.
export const PAGES = [
  { slug: 'introduction', group: 'Getting Started', title: 'Introduction' },
  { slug: 'quickstart', group: 'Getting Started', title: 'Quickstart' },
  { slug: 'ast-skeleton-compression', group: 'Core Features', title: 'AST Skeleton Compression' },
  { slug: 'relevance-ranking', group: 'Core Features', title: 'Relevance File Ranking' },
  { slug: 'agent-workflows', group: 'Core Features', title: 'Agent Context Workflows' },
  { slug: 'cli', group: 'Reference', title: 'CLI Commands & Flags' },
  { slug: 'api', group: 'Reference', title: 'Programmatic API' },
  { slug: 'benchmarks', group: 'Benchmarks & Trade-Offs', title: 'Token & Latency Benchmarks' },
  { slug: 'limitations', group: 'Benchmarks & Trade-Offs', title: 'Limitations & Edge Cases' },
]

export const FIRST_PAGE = PAGES[0]

export const pagePath = (page) => `${DOCS_BASE}/${page.slug}`

/** Group the pages for the sidebar, keeping the declared group and page order. */
export function groupedPages() {
  return GROUPS.map((name) => ({ name, pages: PAGES.filter((p) => p.group === name) }))
}

/** The page for a slug, or undefined. */
export function findPage(slug) {
  return PAGES.find((p) => p.slug === slug)
}

/** The previous and next page in reading order. Either side is null at the ends. */
export function neighbours(slug) {
  const i = PAGES.findIndex((p) => p.slug === slug)
  if (i === -1) return { prev: null, next: null }
  return { prev: PAGES[i - 1] ?? null, next: PAGES[i + 1] ?? null }
}
