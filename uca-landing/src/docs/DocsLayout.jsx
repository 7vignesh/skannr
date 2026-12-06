import { useEffect } from 'react'
import { Github } from 'lucide-react'
import ThemeToggle from '../components/ThemeToggle'
import Sidebar from './Sidebar'
import Pagination from './Pagination'
import { DOCS_BASE, FIRST_PAGE, findPage, pagePath } from './pages'
import { pageContent } from './content'

const REPO = 'https://github.com/7vignesh/skannr'

/** Fixed top bar for the docs: wordmark, link back to the overview, and GitHub. */
function TopBar() {
  return (
    <header className="fixed inset-x-0 top-0 z-40 border-b border-fg/5 bg-bg/85 backdrop-blur-md">
      <div className="mx-auto flex h-14 max-w-6xl items-center justify-between px-5">
        <div className="flex items-center gap-4">
          <a href="/" className="inline-flex items-center gap-2" aria-label="Skannr home">
            <span className="font-mono text-lg font-bold text-accent">skannr</span>
            <span className="h-2 w-2 rounded-full bg-green" />
          </a>
          <span aria-hidden className="h-4 w-px bg-fg/15" />
          <a href={DOCS_BASE} className="text-sm text-fg/80 transition-colors hover:text-fg">
            Docs
          </a>
        </div>
        <div className="flex items-center gap-5 text-sm">
          <a href="/" className="hidden text-muted-fg transition-colors hover:text-fg sm:inline">
            Overview
          </a>
          <ThemeToggle />
          <a
            href={REPO}
            className="inline-flex items-center gap-1.5 rounded-lg border border-fg/20 px-3 py-1.5 transition-colors hover:border-accent hover:text-accent"
          >
            <Github size={14} aria-hidden /> GitHub
          </a>
        </div>
      </div>
    </header>
  )
}

/** The docs page for `slug`. `/docs` itself shows the first page without changing the URL. */
export default function DocsLayout({ slug }) {
  const page = slug ? findPage(slug) : FIRST_PAGE
  const missing = slug && !page

  useEffect(() => {
    document.title = page ? `${page.title} | Skannr docs` : 'Page not found | Skannr docs'
    return () => {
      document.title = 'Skannr: codebase context and code review for AI assistants'
    }
  }, [page])

  const Content = page ? pageContent(page.slug) : null

  return (
    <div className="min-h-screen bg-bg font-sans text-fg">
      <TopBar />
      <div className="mx-auto flex max-w-6xl gap-10 px-5 pb-24 pt-24">
        <Sidebar currentSlug={page ? page.slug : null} />
        <main id="docs-main" className="min-w-0 max-w-3xl flex-1">
          {missing ? (
            <div>
              <h1 className="text-3xl font-bold tracking-tight">Page not found</h1>
              <p className="mt-4 text-fg/80">
                There is no docs page at <code className="font-mono text-accent">{`${DOCS_BASE}/${slug}`}</code>.
              </p>
              <p className="mt-4">
                <a href={pagePath(FIRST_PAGE)} className="text-accent hover:underline">
                  Go to the first page
                </a>
              </p>
            </div>
          ) : (
            <article>
              <p className="text-xs font-semibold uppercase tracking-wider text-accent">{page.group}</p>
              <h1 className="mt-2 text-3xl font-bold tracking-tight md:text-4xl">{page.title}</h1>
              <div className="mt-6 text-fg/80 [&_a]:text-fg [&_a]:underline [&_a]:decoration-fg/30 [&_a]:underline-offset-4 [&_a:hover]:decoration-fg [&_code]:font-mono [&_h2]:mt-10 [&_h2]:text-2xl [&_h2]:font-semibold [&_h2]:text-fg [&_h3]:mt-8 [&_h3]:text-lg [&_h3]:font-semibold [&_h3]:text-fg [&_p]:mt-4 [&_p]:leading-7">
                <Content />
              </div>
              <Pagination slug={page.slug} />
            </article>
          )}
        </main>
      </div>
    </div>
  )
}
