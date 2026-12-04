const items = [
  'Claude Code',
  'Gemini CLI',
  'Cursor',
  'Kiro',
  'Codex',
  'Pi',
  'Ollama',
  'Any MCP Client',
]

export default function Marquee() {
  // Two copies so the -50% translate loops without a visible jump.
  const loop = [...items, ...items]

  return (
    <section className="border-y border-dashed border-fg/20 py-6" aria-label="Works with">
      <p className="eyebrow mb-4 text-center">Works with</p>
      <div className="overflow-hidden [mask-image:linear-gradient(to_right,transparent,black_12%,black_88%,transparent)]">
        <ul className="flex w-max gap-12 motion-safe:animate-marquee">
          {loop.map((name, i) => (
            <li
              key={`${name}-${i}`}
              aria-hidden={i >= items.length}
              className="whitespace-nowrap font-display text-xl font-medium text-muted-fg"
            >
              {name}
            </li>
          ))}
        </ul>
      </div>
    </section>
  )
}