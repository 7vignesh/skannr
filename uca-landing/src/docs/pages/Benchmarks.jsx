import CodeBlock from '../CodeBlock'
import { Badge, Callout, C, Table } from '../prose'
import tokenBench from '../data/token-bench.json'
import ranking from '../data/ranking-results.json'

const ISSUE = 'https://github.com/7vignesh/skannr/issues/'

const int = (n) => Math.round(n).toLocaleString('en-US')
const pct = (n) => n.toFixed(1) + '%'
const usd = (n) => '$' + n.toFixed(4)
const secs = (ms) => (ms / 1000).toFixed(1) + ' s'

/** Everything numeric on this page is read from benchmarks/results/token-bench.json and docs/benchmarks/results.json. */
export default function Benchmarks() {
  const env = tokenBench.environment
  const rows = tokenBench.results
  const scen = ranking.results
  const sum = ranking.summary
  const times = scen.map((s) => s.coldRunMs)

  return (
    <>
      <p>
        Skannr has two benchmarks. They measure different things, use different token counters, and their numbers should
        not be compared with each other.
      </p>
      <Table
        head={['', 'bench:tokens', 'benchmark']}
        rows={[
          ['Command', 'npm run bench:tokens', 'skannr-benchmark (npm run benchmark)'],
          ['What it does', 'Builds a skeleton of every file in a directory and compares it with the raw source. No question, no ranking.', 'Asks one question about one directory and returns the 10 best-matching files as skeletons. Implemented in src/benchmark.ts.'],
          ['Token counter', 'o200k_base (gpt-tokenizer)', "Skannr's own approximate counter: splits on whitespace and punctuation"],
          ['Ranker', 'none', 'src/ranker-enhanced.ts (enhancedRanking: true). The CLI default is src/ranker.ts.'],
          ['Measures', 'What skeleton generation alone does to size and time.', 'Skeletons of the top 10 files against the whole directory, so most of the saving is files left out.'],
        ]}
      />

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
        Skeleton size also depends on where the project is checked out, because absolute paths leak into some types (
        <a href={ISSUE + '28'}>#28</a>). The <C>src</C> row would differ slightly in another directory.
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
        <strong>Why the cold times are long.</strong> They range from {secs(Math.min(...times))} to{' '}
        {secs(Math.max(...times))}. This benchmark runs the enhanced ranker, which asks the TypeScript compiler about every
        file in the directory (<C>src/ranker-enhanced.ts</C>). The default CLI uses the plain ranker (<C>src/ranker.ts</C>),
        which is not slow: a cold query over tRPC&apos;s <C>packages/server</C> (105 files) took 2.4 s through the CLI. The
        MCP tool uses the enhanced ranker. Details and timings are in <a href={ISSUE + '30'}>#30</a> and{' '}
        <a href={ISSUE + '16'}>#16</a>, and on the <a href="/docs/relevance-ranking">ranking page</a>.
      </p>

      <h2>Answer quality: not measured</h2>
      <p>
        <C>npm run bench:eval</C> asks a model eight questions about the Skannr repository, once with the raw source of the
        files that hold the answer and once with their skeletons, and scores the answers by checking that they name the
        required files and symbols. It needs <C>OPENROUTER_API_KEY</C> or <C>OPENAI_API_KEY</C>. <strong>It has not been
        run</strong>, so there is no accuracy result and nothing on this page says that answers from skeletons are as
        good as answers from source. <C>npm run bench:eval -- --dry-run</C> validates the questions and builds the prompts
        without calling a model.
      </p>

      <h2>Reproduce</h2>
      <CodeBlock language="bash" filename="terminal (from a checkout of the Skannr repository)">
        {`npm install
npm run bench:tokens                       # first run clones tRPC into benchmarks/.fixtures/
npm run bench:tokens -- --targets dirA,dirB   # your own directories`}
      </CodeBlock>
      <p>
        The ranking benchmark is run from the repository being measured, and the <C>--scenarios</C> option is{' '}
        <Badge tone="warn">main only</Badge> (it is not in the published <C>skannr@0.2.4</C>). The scenario files and the
        exact commands are in <C>docs/BENCHMARKS.md</C>. Only TypeScript was measured, on one machine.
      </p>
      <p>
        When the skeletons do worse than raw files, or are wrong, see <a href="/docs/limitations">Limitations &amp; Edge
        Cases</a>.
      </p>
    </>
  )
}
