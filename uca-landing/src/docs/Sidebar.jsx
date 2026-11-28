import { useEffect, useState } from 'react'
import { ChevronDown, Menu, X } from 'lucide-react'
import { groupedPages, pagePath } from './pages'

/** One collapsible group of links. The group that holds the current page starts open. */
function Group({ group, currentSlug, onNavigate }) {
  const holdsCurrent = group.pages.some((p) => p.slug === currentSlug)
  const [open, setOpen] = useState(true)

  // Reopen a group when the reader moves into it.
  useEffect(() => {
    if (holdsCurrent) setOpen(true)
  }, [holdsCurrent])

  const id = `docs-group-${group.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`

  return (
    <div className="mb-5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={id}
        className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-xs font-semibold uppercase tracking-wider text-[#888] transition-colors hover:text-white"
      >
        {group.name}
        <ChevronDown
          size={14}
          aria-hidden
          className={`transition-transform duration-200 ${open ? '' : '-rotate-90'}`}
        />
      </button>
      {open ? (
        <ul id={id} className="mt-1 space-y-0.5">
          {group.pages.map((page) => {
            const active = page.slug === currentSlug
            return (
              <li key={page.slug}>
                <a
                  href={pagePath(page)}
                  aria-current={active ? 'page' : undefined}
                  onClick={onNavigate}
                  className={`block rounded-md border-l-2 px-3 py-1.5 text-sm transition-colors ${
                    active
                      ? 'border-accent bg-accent/10 text-accent'
                      : 'border-transparent text-[#b0b0b0] hover:bg-white/[0.04] hover:text-white'
                  }`}
                >
                  {page.title}
                </a>
              </li>
            )
          })}
        </ul>
      ) : null}
    </div>
  )
}

/** The sidebar links, shared by the desktop column and the mobile drawer. */
function NavTree({ currentSlug, onNavigate }) {
  return (
    <nav aria-label="Documentation">
      {groupedPages().map((group) => (
        <Group key={group.name} group={group} currentSlug={currentSlug} onNavigate={onNavigate} />
      ))}
    </nav>
  )
}

/**
 * Sidebar: a sticky column from the md breakpoint up, and a drawer below it.
 * `topOffset` is the height of the docs top bar, so the column sits under it.
 */
export default function Sidebar({ currentSlug }) {
  const [drawer, setDrawer] = useState(false)

  // Close the drawer with Escape, and stop the page behind it from scrolling while it is open.
  useEffect(() => {
    if (!drawer) return undefined
    const onKey = (e) => {
      if (e.key === 'Escape') setDrawer(false)
    }
    document.addEventListener('keydown', onKey)
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = previous
    }
  }, [drawer])

  // A drawer left open while the window grows past md would hide nothing and lock scrolling.
  useEffect(() => {
    const query = window.matchMedia('(min-width: 768px)')
    const onChange = (e) => {
      if (e.matches) setDrawer(false)
    }
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])

  return (
    <>
      <button
        type="button"
        onClick={() => setDrawer(true)}
        aria-label="Open documentation menu"
        aria-expanded={drawer}
        className="fixed bottom-4 right-4 z-30 inline-flex items-center gap-2 rounded-full border border-white/15 bg-card px-4 py-2.5 text-sm text-white shadow-lg shadow-black/50 md:hidden"
      >
        <Menu size={16} aria-hidden /> Menu
      </button>

      <aside className="hidden w-64 shrink-0 md:block">
        <div className="sticky top-20 max-h-[calc(100vh-6rem)] overflow-y-auto pb-8 pr-2">
          <NavTree currentSlug={currentSlug} />
        </div>
      </aside>

      {drawer ? (
        <div className="fixed inset-0 z-50 md:hidden" role="dialog" aria-modal="true" aria-label="Documentation menu">
          <button
            type="button"
            aria-label="Close documentation menu"
            onClick={() => setDrawer(false)}
            className="absolute inset-0 bg-black/70"
          />
          <div className="absolute inset-y-0 left-0 flex w-72 max-w-[85vw] flex-col border-r border-border bg-bg">
            <div className="flex items-center justify-between border-b border-white/5 px-4 py-3">
              <span className="font-mono text-sm text-accent">skannr docs</span>
              <button
                type="button"
                onClick={() => setDrawer(false)}
                aria-label="Close documentation menu"
                className="text-white/80 transition-colors hover:text-accent"
              >
                <X size={18} aria-hidden />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              <NavTree currentSlug={currentSlug} onNavigate={() => setDrawer(false)} />
            </div>
          </div>
        </div>
      ) : null}
    </>
  )
}
