import { useEffect, useMemo, useState } from 'react'
import { useTypewriter } from '../hooks/useTypewriter'

function renderLine(line, showCursor) {
  const baseClass = line.trim().startsWith('↳') ? 'text-accent' : 'text-fg/80'

  const parts = line.split('{ ... }')

  return (
    <span className={baseClass}>
      {parts.map((part, idx) => (
        <span key={`${part}-${idx}`}>
          {part}
          {idx < parts.length - 1 && <span className="text-muted-fg">{'{ ... }'}</span>}
        </span>
      ))}
      {showCursor && <span className="animate-pulse text-fg">|</span>}
    </span>
  )
}

export default function Hero() {
  const [start, setStart] = useState(false)

  // Real output of: skannr "retry link options" --modules packages/client --limit 3
  // run on trpc/trpc at 8405090, trimmed (second ranked file, first 18 lines of its skeleton).
  const lines = useMemo(
    () => [
      '$ skannr "retry link options" --modules packages/client --limit 3',
      '',
      '  ...',
      '  packages/client/src/links/retryLink.ts  [0.617]',
      '    ↳ keyword match: retry, link, options · module name matches query',
      '',
      '    /* Skeleton of retryLink.ts */',
      '',
      '    // packages/client/src/links/retryLink.ts:10-19',
      '    interface RetryLinkOptions<TInferrable extends InferrableClientTypes> {',
      '      /**',
      '       * The retry function',
      '       */',
      '      retry: (opts: RetryFnOptions<TInferrable>) => boolean;',
      '      /**',
      '       * The delay between retries in ms (defaults to 0)',
      '       */',
      '      retryDelayMs?: (attempt: number) => number;',
      '    }',
    ],
    []
  )

  useEffect(() => {
    const t = setTimeout(() => setStart(true), 800)
    return () => clearTimeout(t)
  }, [])

  const { displayed, done } = useTypewriter(start ? lines : [], 30, 400)

  return (
    <section
      className="relative px-5 pt-32 pb-24 min-h-screen flex flex-col items-center justify-center"
      style={{
        backgroundImage: 'radial-gradient(rgb(var(--fg) / 0.07) 1px, transparent 1px)',
        backgroundSize: '32px 32px',
      }}
    >
      <div
        className="eyebrow inline-flex items-center gap-2 border border-dashed border-fg/30 rounded-sm px-3 py-2 mb-8 opacity-0 motion-safe:animate-fade-in-up motion-reduce:opacity-100 motion-reduce:translate-y-0 [animation-delay:0ms]"
      >
        <span className="w-2 h-2 rounded-full bg-green motion-safe:animate-pulse" />
        v0.3.0 · Line ranges in 6 languages<span className="hidden sm:inline"> · Token Diet Report</span>
      </div>

      <h1 className="glitch font-display text-4xl md:text-6xl font-semibold tracking-tight text-center leading-[1.05] opacity-0 motion-safe:animate-fade-in-up motion-reduce:opacity-100 motion-reduce:translate-y-0 [animation-delay:80ms]">
        Any repo. Any question.
        <br />
        <span className="text-muted-fg">Without reading every file.</span>
      </h1>

      <p className="mt-6 max-w-xl text-center text-lg text-muted-fg opacity-0 motion-safe:animate-fade-in-up motion-reduce:opacity-100 motion-reduce:translate-y-0 [animation-delay:180ms]">
        Skannr gives AI assistants a ranked, compressed view of a codebase, and reviews your changes
        before you push. Everyday commands run on your machine with no network connection.
      </p>

      <div className="flex flex-col sm:flex-row gap-4 mt-10 opacity-0 motion-safe:animate-fade-in-up motion-reduce:opacity-100 motion-reduce:translate-y-0 [animation-delay:280ms]">
        <a
          href="#install"
          className="bg-accent text-bg font-semibold px-6 py-3 rounded-sm transition-all duration-300 hover:opacity-85 hover:-translate-y-0.5 active:translate-y-0"
        >
          Get started
        </a>
        <a
          href="/docs"
          className="border border-fg/30 px-6 py-3 rounded-sm text-fg transition-all duration-300 hover:border-fg hover:bg-fg/5 hover:-translate-y-0.5 active:translate-y-0"
        >
          Read the Docs
        </a>
        <a
          href="https://github.com/7vignesh/skannr"
          className="border border-dashed border-fg/30 px-6 py-3 rounded-sm transition-all duration-300 hover:border-fg hover:bg-fg/5 hover:-translate-y-0.5 active:translate-y-0"
        >
          View on GitHub
        </a>
      </div>

      <div className="w-full max-w-3xl mx-auto mt-16 rounded-md border border-border bg-card overflow-hidden opacity-0 shadow-[0_24px_48px_-32px_rgba(10,10,10,0.25)] motion-safe:animate-scale-in motion-safe:[animation-delay:420ms] motion-reduce:opacity-100 motion-reduce:translate-y-0 transition-[box-shadow,border-color] duration-500 hover:border-fg/30">
        <div className="flex items-center gap-2 px-4 py-3 border-b border-fg/5">
          <span className="w-3 h-3 rounded-full bg-fg/15" />
          <span className="w-3 h-3 rounded-full bg-fg/15" />
          <span className="w-3 h-3 rounded-full bg-fg/15" />
          <span className="ml-2 text-xs font-mono text-muted-fg">bash</span>
        </div>
        <pre className="p-5 overflow-x-auto font-mono text-sm leading-7">
          {lines.map((_, idx) => {
            const current = displayed[idx] ?? ''
            const showCursor = !done && idx === displayed.length - 1
            return (
              <div key={`line-${idx}`} className="min-h-6">
                {renderLine(current, showCursor)}
              </div>
            )
          })}
        </pre>
      </div>
      <p className="mt-4 text-xs text-muted-fg">
        Real output on trpc/trpc, trimmed.
      </p>
    </section>
  )
}
