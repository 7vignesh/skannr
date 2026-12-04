import Reveal from './Reveal'

const tools = [
  {
    name: 'Claude Code',
    desc: 'MCP integration + Guard auto-detects claude CLI for zero-config reviews',
    barClass: 'bg-purple',
  },
  {
    name: 'Gemini CLI',
    desc: 'MCP via .gemini/settings.json (skannr init writes it) + Guard auto-detects gemini CLI',
    barClass: 'bg-accent',
  },
  {
    name: 'Cursor',
    desc: 'MCP via .cursor/mcp.json (skannr init writes it) for codebase search + guard + risk',
    barClass: 'bg-green',
  },
  {
    name: 'Kiro',
    desc: 'MCP via .kiro/settings/mcp.json (skannr init writes it) + Guard auto-detects kiro-cli',
    barClass: 'bg-yellow',
  },
  {
    name: 'Codex',
    desc: 'MCP via [mcp_servers.skannr] in .codex/config.toml, plus routing rules in AGENTS.md (skannr init writes both)',
    barClass: 'bg-green',
  },
  {
    name: 'Pi',
    desc: 'MCP via .pi/mcp.json, plus routing rules in AGENTS.md (skannr init writes both)',
    barClass: 'bg-purple',
  },
  {
    name: 'Ollama',
    desc: 'Local inference, no API key. Guard uses it automatically if it is installed',
    barClass: 'bg-accent',
  },
  {
    name: 'Any MCP Client',
    desc: 'Standard Model Context Protocol over stdio. VS Code Copilot reads .vscode/mcp.json (skannr init writes it)',
    barClass: 'bg-purple',
  },
]

export default function WorksWith() {
  return (
    <section id="works-with" className="py-24 px-5">
      <div className="max-w-6xl mx-auto">
        <Reveal>
          <h2 className="glitch text-3xl md:text-5xl font-semibold text-center tracking-tight">
            Works with the tools you already use.
          </h2>
        </Reveal>
        <div className="mt-12 grid grid-cols-1 items-stretch gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {tools.map((tool, i) => (
            <Reveal key={tool.name} delay={i * 90} className="h-full">
              <article className="group flex h-full min-h-[160px] gap-4 rounded-xl border border-border bg-card p-6 transition-all duration-300 hover:-translate-y-1.5 hover:border-accent/25 hover:bg-card-hover hover:shadow-[0_20px_40px_-28px_rgba(10,10,10,0.25)]">
                <div
                  className={`h-12 w-1 shrink-0 origin-top rounded-full ${tool.barClass} motion-safe:animate-bar-grow motion-reduce:opacity-100 motion-reduce:scale-y-100 transition-transform duration-300 motion-safe:group-hover:scale-y-110`}
                  aria-hidden
                />
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <h3 className="text-lg font-semibold leading-snug text-fg/80 transition-colors duration-300 group-hover:text-fg">
                    {tool.name}
                  </h3>
                  <p className="flex-1 text-sm leading-relaxed text-muted-fg">{tool.desc}</p>
                  <span className="mt-3 inline-flex w-fit rounded-full bg-green/15 px-3 py-1 text-xs font-medium text-green transition-transform duration-300 group-hover:scale-105">
                    Ready
                  </span>
                </div>
              </article>
            </Reveal>
          ))}
        </div>
      </div>
    </section>
  )
}
