import CodeBlock from '../CodeBlock'
import { Callout, C, Table } from '../prose'
import tokenBench from '../data/token-bench.json'
import ranking from '../data/ranking-results.json'
import toolBench from '../data/tool-call-bench.json'

const ISSUE = 'https://github.com/7vignesh/skannr/issues/'

const int = (n) => Math.round(n).toLocaleString('en-US')
const pct = (n) => n.toFixed(1) + '%'
const usd = (n) => '$' + n.toFixed(4)
const secs = (ms) => (ms / 1000).toFixed(1) + ' s'

/** Everything numeric on this page is read from benchmarks/results/*.json and docs/benchmarks/results.json. */
export default function Benchmarks() {
  const env = tokenBench.environment
  const rows = tokenBench.results
  const scen = ranking.results
  const sum = ranking.summary
  const times = scen.map((s) => s.coldRunMs)
  const tools = toolBench.results
  const total = (f) => tools.reduce((s, r) => s + f(r), 0)
  const saved = (raw, sk) => (raw > 0 ? pct(100 * (1 - sk / raw)) : 'n/a')
  const toolRaw = total((r) => r.raw.tokens)
  const toolSk = total((r) => r.skannr.tokens)
  const losses = tools.filter((r) => r.skannr.tokens > r.raw.tokens).length

  return (
    <>
      <p>
        Skannr has three benchmarks and one report. They measure different things, and two of them use different token
        counters, so their numbers should not be compared with each other.
      </p>
      <Table
        head={['', 'bench:tokens', 'benchmark', 'bench:tools']}
        rows={[
          ['Command', 'npm run bench:tokens', 'skannr-benchmark (npm run benchmark)', 'npm run bench:tools'],
          ['What it does', 'Builds a skeleton of every file in a directory and compares it with the raw source. No question, no ranking.', 'Asks one question about one directory and returns the 10 best-matching files as skeletons. Implemented in src/benchmark.ts.', 'Replays 8 questions two ways, full reads against skeleton + symbol slices, with scripted tool calls.'],
          ['Token counter', 'o200k_base (gpt-tokenizer)', "Skannr's own approximate counter: splits on whitespace and punctuation", 'o200k_base (gpt-tokenizer)'],
          ['Ranker', 'none', 'src/ranker-enhanced.ts (enhancedRanking: true). The CLI default is src/ranker.ts.', 'none (the files are given)'],
          ['Measures', 'What skeleton generation alone does to size and time.', 'Skeletons of the top 10 files against the whole directory, so most of the saving is files left out.', 'Tokens and calls an agent spends to reach the answer lines.'],
        ]}
      />
      <p>
        <C>skannr report</C> runs the <C>bench:tokens</C> comparison on your own project. See{' '}
        <a href="#token-diet-report">the Token Diet Report</a> below.
      </p>

      <h2>Directory compression: bench:tokens</h2>
      <p>
        For each target it lists the <C>.ts</C> and <C>.tsx</C> files once, counts the tokens of the raw source and of the
        skeleton Skannr builds for the same files, and times building every skeleton (one warmup pass, then the median of{' '}
        {rows[0].latency.timedRuns} timed passes). It skips <C>node_modules</C>, <C>dist</C>, <C>.git</C>, <C>.next</C> and{' '}
        <strong><C>*.d.ts</C> files, so declaration files were not measured</strong>.
      </p>
      <Table
        head={['Target', 'Files', 'Lines', 'Raw tokens', 'Skeleton tokens', 'Reduction', 'Input cost saved per query*', 'Median time', 'Per file']}
        rows={rows.map((r) => [
          r.label.replace(/`/g, ''),
          r.files,
          int(r.lines),
          int(r.rawTokens),
          int(r.skeletonTokens),
          pct(r.reductionPct),
          usd(r.costSavedUsd),
          int(r.latency.medianMs) + ' ms',
          int(r.latency.medianPerFileMs) + ' ms',
        ])}
      />
      <p>
        * An assumption, not a measurement: ${env.assumedUsdPer1MInputTokens.toFixed(2)} per 1M input tokens applied to the
        measured difference. No model was called, and the price is a reference rate, so replace it with your own.
      </p>
      <p>
        Tokens are <C>{env.tokenizer.encoding}</C> from <C>{env.tokenizer.package}</C> {env.tokenizer.version}, with CRLF
        line endings normalized to LF before counting. Measured at Skannr commit <C>{env.skannrCommit.slice(0, 7)}</C> on{' '}
        {env.platform}, {env.cpu.replace(/\(R\)|\(TM\)/g, '')} ({env.cpuThreads} threads), {env.memoryGB} GB RAM, Node{' '}
        {env.node}. The large target is tRPC at commit <C>8405090</C>. Other models tokenize differently. Token counts were
        identical across repeated runs.
      </p>
      <Callout tone="warn" title="Treat the times as rough">
        <p>
          The five timed runs inside one invocation agree closely (for <C>src</C>:{' '}
          {rows[1].latency.runsMs.map((m) => int(m)).join(', ')} ms). Separate invocations do not. Running the same code
          three times gave 18,346, 16,571 and 5,601 ms for <C>src</C>. The table is the third run, which was the fastest of
          the three for two of the targets. The machine was on battery with other programs open, and that was not
          controlled.
        </p>
      </Callout>
      <p>
        Skeleton size does not depend on where the project is checked out. Before the fix for{' '}
        <a href={ISSUE + '28'}>#28</a>, absolute paths leaked into some types, and the same files gave a larger skeleton
        in a deeper directory. That fix alone made the tRPC skeletons 3.1% smaller (50,879 to 49,298 tokens). Copying
        written types as written (<a href={ISSUE + '29'}>#29</a>) then made them 0.7% larger again, to the 49,656 in the
        table.
      </p>

      <h2>Ranking benchmark: skannr benchmark</h2>
      <p>
        {scen.length} scenarios across three repositories. Each asks one question about one directory and counts the tokens
        of the 10 returned skeletons.
      </p>
      <Table
        head={['Repository', 'Directory', 'Query', 'Files', 'Directory tokens', 'Top 10 raw', 'Skeletons', 'vs directory', 'vs top 10 raw', 'Cold time']}
        rows={scen.map((s) => [
          s.repo + ' (' + s.commit.slice(0, 7) + ')',
          s.module,
          s.query,
          s.moduleFileCount,
          int(s.moduleBaselineTokens) + (s.baselineIsExtrapolated ? '*' : ''),
          int(s.topFilesRawTokens),
          int(s.topFilesSkeletonTokens),
          pct(s.reductionVsModulePct),
          pct(s.reductionVsTopFilesRawPct),
          secs(s.coldRunMs),
        ])}
      />
      <p>
        * Estimated from a 200-file sample, because the directory has more than 200 files.
      </p>
      <Table
        head={['', 'vs directory', 'vs top 10 raw']}
        rows={[
          ['Mean of ' + sum.scenarios, pct(sum.meanReductionVsModulePct), pct(sum.meanReductionVsTopFilesRawPct)],
          ['Range', pct(sum.minReductionVsModulePct) + ' to ' + pct(sum.maxReductionVsModulePct), pct(sum.minReductionVsTopFilesRawPct) + ' to ' + pct(sum.maxReductionVsTopFilesRawPct)],
        ]}
      />
      <p>
        <strong>How to read it.</strong> &quot;vs directory&quot; is what you would save against pasting the whole directory.
        Most of that comes from returning 10 files instead of hundreds, not from compression. &quot;vs top 10 raw&quot; is the
        saving from skeletons alone on the same 10 files, and it is the smaller and more variable number. The mean top-1
        keyword coverage was {sum.meanTop1KeywordCoveragePct}% and the mean path-intent match {sum.meanPathIntentMatchPct}%.
        Both only check that returned files contain the query&apos;s words. They do not measure whether the files answer the
        question.
      </p>
      <p>
        <strong>Why these cold times are long.</strong> They range from {secs(Math.min(...times))} to{' '}
        {secs(Math.max(...times))}, measured before <a href={ISSUE + '30'}>#30</a> was fixed. This benchmark runs the
        enhanced ranker, which used to ask the TypeScript type checker about every file in the directory (about 125 ms per
        file). It now reads exports from the syntax tree: the same six rankings take 0.4 to 7.4 s of ranking time instead
        of 24 to 227 s, and return the same files, in the same order, with the same scores. The default CLI uses the plain
        ranker (<C>src/ranker.ts</C>), which never had this cost. The measurements are in <C>docs/BENCHMARKS.md</C>{' '}
        (&quot;Ranking latency&quot;) and on the <a href="/docs/relevance-ranking">ranking page</a>.
      </p>

      <h2 id="tool-calls">Tool calls: bench:tools</h2>
      <p>
        <C>npm run bench:tools</C> replays two ways an agent can collect the code for each of the {tools.length} questions
        used by the accuracy harness below. It calls no model. The <strong>raw</strong> route reads every file the
        question needs, in full. The <strong>skannr</strong> route calls <C>get_file_skeleton</C> on each file, then{' '}
        <C>read_symbol_range</C> on the smallest symbol that covers each answer line the skeleton lacks. Tokens are{' '}
        <C>{toolBench.tokenizer.encoding}</C>, counted on the exact text each tool returns, which for the two skannr tools
        is the MCP server&apos;s JSON.
      </p>
      <Table
        head={['Question', 'Raw calls', 'Raw tokens', 'Skannr calls', 'Skannr tokens', 'Saved', 'Answer lines (raw / skannr)']}
        rows={[
          ...tools.map((r) => [
            r.id,
            r.raw.calls.length,
            int(r.raw.tokens),
            r.skannr.calls.length,
            int(r.skannr.tokens),
            saved(r.raw.tokens, r.skannr.tokens),
            `${r.raw.evidenceCovered}/${r.raw.evidenceTotal} / ${r.skannr.evidenceCovered}/${r.skannr.evidenceTotal}`,
          ]),
          [
            'All ' + tools.length,
            total((r) => r.raw.calls.length),
            int(toolRaw),
            total((r) => r.skannr.calls.length),
            int(toolSk),
            saved(toolRaw, toolSk),
            `${total((r) => r.raw.evidenceCovered)}/${total((r) => r.raw.evidenceTotal)} / ${total((r) => r.skannr.evidenceCovered)}/${total((r) => r.skannr.evidenceTotal)}`,
          ],
        ]}
      />
      <p>
        <strong>How to read it.</strong> Skeleton-first returned {saved(toolRaw, toolSk)} fewer tokens over all{' '}
        {tools.length} questions, but it used more calls, and it cost <em>more</em> tokens on {losses} of them, all about
        small files. That is why <C>skannr init</C> tells agents to read files under about 120 lines directly. In-process
        time for all {tools.length} questions was {toolBench.timing.rawMs} ms raw, {int(toolBench.timing.skannrColdMs)} ms
        for skannr with a cold cache, and {toolBench.timing.skannrWarmMs} ms warm. Those numbers exclude Node startup, MCP
        transport and the model round trips that the extra calls cost.
      </p>
      <Callout tone="warn" title="An upper bound, not an agent">
        <p>
          The script knows which lines hold the answer and always opens the right symbol. A real agent can open the wrong
          one or read the whole file anyway. The raw route never uses partial reads or grep, which real agents do. Only
          TypeScript, one repository, {tools.length} questions.
        </p>
      </Callout>

      <h2 id="token-diet-report">Your own project: the Token Diet Report</h2>
      <p>
        <C>skannr report --format html</C> (or <C>--format md</C>) runs the same file-by-file comparison as{' '}
        <C>bench:tokens</C> on your repository, in any language Skannr parses. It totals the result per directory, lists
        the most-imported files, and keeps every file whose skeleton is larger than its source in a table of its own.
        Test files are left out unless you pass <C>--include-tests</C>, because their bodies shrink to almost nothing and
        inflate the total.
      </p>
      <CodeBlock language="bash" filename="terminal">
        {`skannr report --format html                 # writes skannr-report.html
skannr report --format html --redact        # pseudonyms instead of names, safe to share
skannr report --format md -o -              # Markdown to stdout`}
      </CodeBlock>
      <p>
        Counts are exact <C>o200k_base</C> when the optional <C>gpt-tokenizer</C> package is installed, and approximate
        otherwise; the report says which. <C>--redact</C> replaces the project name, every directory and every path with
        stable pseudonyms such as <C>dir-3</C> and <C>file-12.ts</C>. The HTML is one file with inline CSS and no scripts,
        and it makes no network requests.
      </p>

      <h2>Answer quality: not measured</h2>
      <p>
        <C>npm run bench:eval</C> asks a model eight questions about the Skannr repository, once with the raw source of the
        files that hold the answer and once with their skeletons, and scores the answers by checking that they name the
        required files and symbols. It needs <C>OPENROUTER_API_KEY</C> or <C>OPENAI_API_KEY</C>. <strong>It has not been
        run</strong>, so there is no accuracy result and nothing on this page says that answers from skeletons are as
        good as answers from source. <C>npm run bench:eval -- --dry-run</C> validates the questions and builds the prompts
        without calling a model. It shows that the skeletons keep 12 of the 23 answer lines verbatim, so about half of the
        answers depend on a function body; <C>docs/BENCHMARKS.md</C> has the per-question table.
      </p>

      <h2>Reproduce</h2>
      <CodeBlock language="bash" filename="terminal (from a checkout of the Skannr repository)">
        {`npm install
npm run bench:tokens                       # first run clones tRPC into benchmarks/.fixtures/
npm run bench:tokens -- --targets dirA,dirB   # your own directories
npm run bench:tools                        # scripted tool-call comparison, no model`}
      </CodeBlock>
      <p>
        The ranking benchmark is run from the repository being measured, with the <C>--scenarios</C> option added in
        0.3.0. The scenario files and the exact commands are in <C>docs/BENCHMARKS.md</C>. Only TypeScript was measured,
        on one machine.
      </p>
      <p>
        When the skeletons do worse than raw files, or are wrong, see <a href="/docs/limitations">Limitations &amp; Edge
        Cases</a>.
      </p>
    </>
  )
}
