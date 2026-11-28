import { useEffect } from 'react'
import Landing from './Landing'
import DocsLayout from './docs/DocsLayout'
import { matchRoute, usePathname, useLinkInterception, useScrollAfterNavigate } from './router'

function NotFound() {
  useEffect(() => {
    document.title = 'Page not found | Skannr'
    return () => {
      document.title = 'Skannr: codebase context and code review for AI assistants'
    }
  }, [])

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-bg px-5 text-center font-sans text-white">
      <p className="font-mono text-sm text-accent">404</p>
      <h1 className="mt-2 text-3xl font-bold tracking-tight">Page not found</h1>
      <p className="mt-3 text-[#888]">There is nothing at this address.</p>
      <div className="mt-8 flex gap-4 text-sm">
        <a href="/" className="rounded-lg bg-accent px-5 py-2.5 font-semibold text-black">
          Back to the overview
        </a>
        <a href="/docs" className="rounded-lg border border-white/20 px-5 py-2.5 hover:border-accent hover:text-accent">
          Read the docs
        </a>
      </div>
    </div>
  )
}

export default function App() {
  const pathname = usePathname()
  useLinkInterception()
  useScrollAfterNavigate(pathname)
  const route = matchRoute(pathname)

  if (route.name === 'home') return <Landing />
  if (route.name === 'docs') return <DocsLayout slug={route.slug} />
  return <NotFound />
}
