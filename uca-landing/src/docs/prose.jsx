import { AlertTriangle, Info } from 'lucide-react'

/** A highlighted note. `tone="warn"` is for things that will surprise or break a reader. */
export function Callout({ tone = 'info', title, children }) {
  const warn = tone === 'warn'
  const Icon = warn ? AlertTriangle : Info
  return (
    <aside
      className={`my-6 flex gap-3 rounded-xl border p-4 text-sm leading-6 ${
        warn ? 'border-yellow/30 bg-yellow/[0.06]' : 'border-accent/25 bg-accent/[0.05]'
      }`}
    >
      <Icon size={18} aria-hidden className={`mt-0.5 shrink-0 ${warn ? 'text-yellow' : 'text-accent'}`} />
      <div className="min-w-0 text-[#d0d0d0] [&_p]:mt-2 [&_p:first-child]:mt-0">
        {title ? <p className="font-semibold text-white">{title}</p> : null}
        {children}
      </div>
    </aside>
  )
}

/** A small badge, for example "main only". */
export function Badge({ tone = 'neutral', children }) {
  const tones = {
    neutral: 'border-white/15 text-[#b0b0b0]',
    warn: 'border-yellow/40 text-yellow',
    ok: 'border-green/40 text-green',
  }
  return (
    <span className={`ml-2 inline-block rounded-full border px-2 py-0.5 align-middle text-[11px] font-medium ${tones[tone]}`}>
      {children}
    </span>
  )
}

/** A simple data table that scrolls sideways on narrow screens instead of widening the page. */
export function Table({ head, rows }) {
  return (
    <div className="my-6 overflow-x-auto rounded-xl border border-border">
      <table className="w-full min-w-[32rem] text-left text-sm">
        <thead className="border-b border-white/5 bg-card text-[#888]">
          <tr>
            {head.map((h) => (
              <th key={h} className="px-4 py-3 font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className="border-b border-white/5 align-top last:border-b-0">
              {row.map((cell, j) => (
                <td key={j} className={`px-4 py-3 ${j === 0 ? 'font-mono text-accent' : 'text-[#d0d0d0]'}`}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** Inline code. */
export function C({ children }) {
  return <code className="rounded bg-white/[0.07] px-1.5 py-0.5 font-mono text-[0.9em] text-[#e8e8e8]">{children}</code>
}
