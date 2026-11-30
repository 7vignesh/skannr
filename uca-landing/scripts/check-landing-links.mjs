#!/usr/bin/env node
/**
 * Headless link check for the built landing site (uca-landing/dist).
 *
 * Renders every docs route and the home page in headless Chrome (the site is
 * client-rendered, so links only exist after React runs), collects every
 * <a href>, and checks:
 *   - internal routes: each must render a real page (not the 404 view, not the
 *     docs "Page not found" view), and an #anchor must exist on that page;
 *   - external links: each must answer with a non-error HTTP status.
 *
 * Usage: node scripts/check-landing-links.mjs [--base http://localhost:4317] [--chrome <path>] [--skip-external]
 * Requires a running `vite preview` (or any server) for the built site at --base.
 */

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'

const args = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : fallback
}
const BASE = opt('--base', 'http://localhost:4317').replace(/\/$/, '')
const SKIP_EXTERNAL = args.includes('--skip-external')
const CHROME =
  opt('--chrome') ||
  [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find((p) => p && existsSync(p))

if (!CHROME) {
  console.error('No Chrome/Edge found. Pass --chrome <path> or set CHROME_PATH.')
  process.exit(2)
}

/** Render a route and return its DOM after scripts ran. */
function render(route) {
  return execFileSync(
    CHROME,
    // --timeout waits in real time. --virtual-time-budget never settles on the home page, whose typewriter
    // animation keeps scheduling timers, and the call then hangs.
    ['--headless=new', '--disable-gpu', '--no-first-run', '--timeout=3000', '--dump-dom', BASE + route],
    { encoding: 'utf-8', timeout: 60_000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 * 1024 * 1024 },
  )
}

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
const hrefs = (html) => [...html.matchAll(/<a\b[^>]*\bhref="([^"]*)"/g)].map((m) => decode(m[1]))
const ids = (html) => new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]))
const isNotFound = (html) => /Page not found/.test(html)

// Discover docs routes from the docs index page's sidebar.
const start = ['/', '/docs']
const pages = new Map()
const queue = [...start]
while (queue.length) {
  const route = queue.shift()
  if (pages.has(route)) continue
  const html = render(route)
  pages.set(route, html)
  for (const h of hrefs(html)) {
    if (h.startsWith('/docs/') && !h.includes('#')) {
      const r = h.split('?')[0]
      if (!pages.has(r) && !queue.includes(r)) queue.push(r)
    }
  }
}

const problems = []
const external = new Set()
let internalChecked = 0

for (const [route, html] of pages) {
  if (isNotFound(html)) problems.push(`${route}: renders "Page not found"`)
  for (const h of hrefs(html)) {
    if (/^https?:\/\//.test(h)) {
      if (!h.startsWith(BASE)) external.add(h)
      continue
    }
    if (h.startsWith('mailto:') || h.startsWith('tel:')) continue
    const url = new URL(h, BASE + route)
    const target = url.pathname.replace(/\/$/, '') || '/'
    const anchor = url.hash.slice(1)
    internalChecked++
    let targetHtml = pages.get(target)
    if (targetHtml === undefined) {
      targetHtml = render(target)
      pages.set(target, targetHtml)
    }
    if (isNotFound(targetHtml)) problems.push(`${route}: link ${h} -> page not found`)
    else if (anchor && !ids(targetHtml).has(decodeURIComponent(anchor))) problems.push(`${route}: link ${h} -> no element with id="${anchor}"`)
  }
}

let externalChecked = 0
if (!SKIP_EXTERNAL) {
  for (const url of [...external].sort()) {
    externalChecked++
    // npmjs.com answers 403 to every scripted client. Check the package in the registry instead.
    const npmPkg = url.match(/^https:\/\/(?:www\.)?npmjs\.com\/package\/((?:@[^/]+\/)?[^/?#]+)/)
    const probe = npmPkg ? `https://registry.npmjs.org/${npmPkg[1]}` : url
    let status = 0
    try {
      let res = await fetch(probe, { method: 'HEAD', redirect: 'follow' })
      if (res.status === 405 || res.status === 403) res = await fetch(probe, { method: 'GET', redirect: 'follow' })
      status = res.status
    } catch (e) {
      problems.push(`external ${url}: ${e.message}`)
      continue
    }
    // GitHub answers 429 to bursts; treat rate limiting as "unknown", not broken.
    if (status >= 400 && status !== 429) problems.push(`external ${url}: HTTP ${status}`)
  }
}

console.log(`pages rendered: ${pages.size}; internal links checked: ${internalChecked}; external links checked: ${externalChecked}${SKIP_EXTERNAL ? ' (skipped)' : ''}`)
if (problems.length) {
  console.log(`${problems.length} problem(s):`)
  for (const p of problems) console.log('  ' + p)
  process.exit(1)
}
console.log('no broken links')
