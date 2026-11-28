// A small client-side router with no dependencies: it reads window.location.pathname,
// navigates with history.pushState, and listens to popstate for back and forward.
// Production needs the SPA rewrite in vercel.json so a hard load of /docs/... returns index.html.

import { useCallback, useEffect, useState } from 'react'

/** Normalise a pathname: no query or hash, no trailing slash (except for "/"). */
export function normalizePath(pathname) {
  const p = (pathname || '/').split('?')[0].split('#')[0]
  if (p.length > 1 && p.endsWith('/')) return p.replace(/\/+$/, '') || '/'
  return p || '/'
}

/** Decide what a pathname shows: the landing page, a docs page, or not-found. */
export function matchRoute(pathname) {
  const path = normalizePath(pathname)
  // Vercel serves the built file for /index.html itself, so treat it as the home page.
  if (path === '/' || path === '/index.html') return { name: 'home' }
  if (path === '/docs') return { name: 'docs', slug: null }
  if (path.startsWith('/docs/')) {
    const slug = path.slice('/docs/'.length)
    // A slug is a single path segment of lowercase letters, digits and hyphens.
    if (/^[a-z0-9-]+$/.test(slug)) return { name: 'docs', slug }
  }
  return { name: 'notfound' }
}

/**
 * What a click on a link should do:
 *   null   leave it to the browser (new tab, other site, in-page anchor, modified click, ...)
 *   'top'  it points at the page we are already on: do nothing but scroll to the top
 *   'go'   same-site link to another page: navigate without a page load
 */
export function linkAction(event, anchor, currentUrl) {
  if (event.defaultPrevented) return null
  if (event.button !== undefined && event.button !== 0) return null
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null
  if (!anchor || anchor.target === '_blank' || anchor.hasAttribute('download')) return null
  const href = anchor.getAttribute('href')
  if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:')) return null
  let url
  let here
  try {
    here = new URL(currentUrl)
    url = new URL(href, here)
  } catch {
    return null
  }
  if (url.origin !== here.origin) return null
  if (url.pathname === here.pathname && url.search === here.search) {
    // Same page. With a hash the browser scrolls to the anchor; without one, a reload would
    // be wasted work, so just go to the top.
    return url.hash === '' ? 'top' : null
  }
  return 'go'
}

function currentPath() {
  return typeof window === 'undefined' ? '/' : window.location.pathname
}

// Set by navigate() so that the next render scrolls, and popstate (back and forward) does not.
// Back and forward are left to the browser's own scroll restoration.
let scrollAfterNavigate = false

/** Move to a path (and optional hash) without a page load. */
export function navigate(to) {
  const url = new URL(to, window.location.href)
  const next = url.pathname + url.search + url.hash
  const here = window.location.pathname + window.location.search + window.location.hash
  if (next === here) return
  scrollAfterNavigate = true
  window.history.pushState({}, '', next)
  window.dispatchEvent(new PopStateEvent('popstate'))
}

/** The current pathname, kept in sync with back, forward and navigate(). */
export function usePathname() {
  const [pathname, setPathname] = useState(currentPath)

  useEffect(() => {
    const sync = () => setPathname(currentPath())
    window.addEventListener('popstate', sync)
    return () => window.removeEventListener('popstate', sync)
  }, [])

  return pathname
}

/**
 * After a navigate() has rendered the new page, scroll to the hash target if there is one,
 * otherwise to the top. Does nothing on first load or for back and forward.
 */
export function useScrollAfterNavigate(pathname) {
  useEffect(() => {
    if (!scrollAfterNavigate) return
    scrollAfterNavigate = false
    const hash = window.location.hash.slice(1)
    let target = null
    if (hash) {
      try {
        target = document.getElementById(decodeURIComponent(hash))
      } catch {
        target = null
      }
    }
    if (target) target.scrollIntoView()
    else window.scrollTo(0, 0)
  }, [pathname])
}

/**
 * Handle clicks on same-site links across the whole document, so plain
 * <a href="/docs/..."> elements navigate without a reload and no component
 * needs a special link type.
 */
export function useLinkInterception() {
  const onClick = useCallback((event) => {
    const anchor = event.target instanceof Element ? event.target.closest('a') : null
    const action = linkAction(event, anchor, window.location.href)
    if (!action) return
    event.preventDefault()
    if (action === 'top') window.scrollTo(0, 0)
    else navigate(anchor.getAttribute('href'))
  }, [])

  useEffect(() => {
    document.addEventListener('click', onClick)
    return () => document.removeEventListener('click', onClick)
  }, [onClick])
}
