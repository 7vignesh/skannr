import { useEffect, useRef, useState } from 'react'
import { Check, Copy } from 'lucide-react'

/**
 * Copy text to the clipboard. Returns true on success. Falls back to a hidden textarea
 * when the async clipboard API is missing (non-secure origins) or refuses.
 */
export async function copyText(text) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall through to the legacy path below.
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(area)
    return ok
  } catch {
    return false
  }
}

/**
 * A code sample with a language label, an optional filename header and a copy button.
 * `children` is the exact text that is shown and copied.
 */
export default function CodeBlock({ language, filename, children }) {
  const code = String(children).replace(/\n$/, '')
  const [state, setState] = useState('idle') // idle | copied | failed
  const timer = useRef(null)

  useEffect(() => () => clearTimeout(timer.current), [])

  const onCopy = async () => {
    const ok = await copyText(code)
    setState(ok ? 'copied' : 'failed')
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setState('idle'), 2000)
  }

  const label = state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : 'Copy'

  return (
    <figure className="my-6 overflow-hidden rounded-xl border border-border bg-card">
      <figcaption className="flex items-center justify-between gap-3 border-b border-white/5 px-4 py-2">
        <span className="min-w-0 truncate font-mono text-xs text-[#888]">
          {filename ? (
            <>
              <span className="text-[#d0d0d0]">{filename}</span>
              {language ? <span className="ml-2 uppercase tracking-wide">{language}</span> : null}
            </>
          ) : (
            <span className="uppercase tracking-wide">{language || 'text'}</span>
          )}
        </span>
        <button
          type="button"
          onClick={onCopy}
          aria-label={`Copy ${filename || language || 'code'} to the clipboard`}
          className={`inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors ${
            state === 'failed'
              ? 'border-yellow/40 text-yellow'
              : 'border-white/15 text-[#d0d0d0] hover:border-accent hover:text-accent'
          }`}
        >
          {state === 'copied' ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
          <span aria-live="polite">{label}</span>
        </button>
      </figcaption>
      <pre className="overflow-x-auto p-4 font-mono text-sm leading-6 text-[#e8e8e8]">
        <code>{code}</code>
      </pre>
    </figure>
  )
}
