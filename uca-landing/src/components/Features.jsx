import {
  AlertTriangle,
  BarChart3,
  Code2,
  Database,
  FileSearch,
  Network,
  Plug,
  RefreshCw,
  Shield,
  Zap,
} from 'lucide-react'
import Reveal from './Reveal'

const features = [
  {
    icon: Network,
    title: 'Hybrid Retrieval',
    body: 'Lexical + structural + dependency-graph ranking. Finds architecturally central files, not just keyword matches.',
  },
  {
    icon: Zap,
    title: 'Fewer Tokens',
    body: 'Skeletons keep signatures and types and drop function bodies. On six measured queries the result used 72% to 97% fewer tokens than the whole module, 88% on average. File for file the saving is smaller, and small files can grow.',
  },
  {
    icon: AlertTriangle,
    title: 'Risk Analysis',
    body: 'Run "skannr risk" before pushing. Traverses the dependency graph, finds downstream affected files, flags untested code, and scores risk 0-10. Deterministic, with no API call.',
  },
  {
    icon: Shield,
    title: 'Guard — AI Code Review',
    body: 'Run "skannr guard" to review staged changes against team-defined rules. Symbol-level analysis with cross-file context. Auto-fix what\'s fixable, block what isn\'t. Installs as a pre-commit hook.',
  },
  {
    icon: Code2,
    title: 'Multi-Language Line Ranges',
    body: 'TypeScript, JavaScript, Python, Go, Rust and Java skeletons list the exact line range of every class, function and method, so an agent reads one symbol instead of the whole file. WASM tree-sitter, no native build tools.',
  },
  {
    icon: BarChart3,
    title: 'Token Diet Report',
    body: 'Run "skannr report --format html" for a one-file report of what skeletons save on your project, per directory, with the files where they cost more listed too. --redact replaces names before you share it.',
  },
  {
    icon: Database,
    title: 'Smart Caching',
    body: 'Per-file skeletons are cached by content hash in .skannr/cache, so an edit is picked up on the next read and nothing has to be kept in sync. Repeated queries are answered from a cache too.',
  },
  {
    icon: FileSearch,
    title: 'Ranked With Reasons',
    body: 'Every ranked file says why it matched: which query words it contains and whether its module name matches. You can see why a file made the list.',
  },
  {
    icon: Plug,
    title: 'MCP Server Built In',
    body: 'Five tools over the Model Context Protocol, including get_file_skeleton and read_symbol_range. "skannr init" wires up Claude Code, Cursor, Gemini CLI, Codex, Pi, Kiro and VS Code.',
  },
  {
    icon: RefreshCw,
    title: 'Watch Mode',
    body: 'Use --watch on large repos you touch daily. Skannr debounces file changes and re-analyzes with a fresh run (cache bypassed per pass) so output stays current.',
  },
]

export default function Features() {
  return (
    <section id="features" className="py-24 px-5">
      <div className="max-w-6xl mx-auto">
        <Reveal>
          <h2 className="text-3xl md:text-5xl font-bold text-center tracking-tight">
            Everything you need. Nothing you don't.
          </h2>
        </Reveal>
        <div className="mt-14 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
          {features.map(({ icon: Icon, title, body }, i) => (
            <Reveal key={title} delay={i * 70} className="h-full">
              <article className="group h-full rounded-xl border border-border bg-card p-6 transition-all duration-300 hover:-translate-y-1 hover:border-accent/40 hover:bg-card-hover hover:shadow-[0_0_36px_rgba(0,212,255,0.12)]">
                <Icon
                  size={24}
                  className="mb-4 text-accent transition-transform duration-300 group-hover:scale-110 group-hover:rotate-3"
                />
                <h3 className="mb-2 text-xl font-semibold">{title}</h3>
                <p className="text-[#888]">{body}</p>
              </article>
            </Reveal>
          ))}
        </div>
      </div>
    </section>
  )
}
