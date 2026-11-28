import { ArrowLeft, ArrowRight } from 'lucide-react'
import { neighbours, pagePath } from './pages'

/** Previous and Next links for a page, in the order of the sidebar. */
export default function Pagination({ slug }) {
  const { prev, next } = neighbours(slug)
  if (!prev && !next) return null

  return (
    <nav
      aria-label="Pagination"
      className="mt-16 grid grid-cols-1 gap-4 border-t border-white/5 pt-8 sm:grid-cols-2"
    >
      {prev ? (
        <a
          href={pagePath(prev)}
          rel="prev"
          className="group rounded-xl border border-border bg-card p-4 transition-colors hover:border-accent/40 hover:bg-card-hover"
        >
          <span className="flex items-center gap-1.5 text-xs text-[#888]">
            <ArrowLeft size={14} aria-hidden /> Previous
          </span>
          <span className="mt-1 block font-medium text-white group-hover:text-accent">{prev.title}</span>
        </a>
      ) : (
        <span aria-hidden className="hidden sm:block" />
      )}
      {next ? (
        <a
          href={pagePath(next)}
          rel="next"
          className="group rounded-xl border border-border bg-card p-4 text-left transition-colors hover:border-accent/40 hover:bg-card-hover sm:text-right"
        >
          <span className="flex items-center gap-1.5 text-xs text-[#888] sm:justify-end">
            Next <ArrowRight size={14} aria-hidden />
          </span>
          <span className="mt-1 block font-medium text-white group-hover:text-accent">{next.title}</span>
        </a>
      ) : null}
    </nav>
  )
}
