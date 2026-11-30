import { Callout, C, Table } from '../prose'
import rerun from '../data/typeorm-driver-rerun.json'
import ranking from '../data/ranking-results.json'

const ISSUE = 'https://github.com/7vignesh/skannr/issues/'

const int = (n) => Math.round(n).toLocaleString('en-US')
const pct = (n) => n.toFixed(1) + '%'

/** When raw files are the better choice, with evidence. Numbers come from the data files in ../data. */
export default function Limitations() {
  const driver = ranking.results.find((r) => r.module.endsWith('/driver'))
  const big = rerun.files[0]
  const rest = rerun.files.slice(1)
  const restRaw = rest.reduce((s, f) => s + f.raw, 0)
  const restSkel = rest.reduce((s, f) => s + f.skeleton, 0)
  const totalRaw = rerun.files.reduce((s, f) => s + f.raw, 0)
  const totalSkel = rerun.files.reduce((s, f) => s + f.skeleton, 0)
  const b = rerun.typingsBreakdown

  return (
    <>
      <p>
        A skeleton is a summary, and a summary loses things. This page lists what is lost, the cases where skeletons are
        not smaller, and the open defects that make skeletons less exact than they should be. Each defect links to its
        issue and is described as open, not fixed.
      </p>

      <h2>Use the raw file when you need to know what the code does</h2>
      <p>
        Function and method bodies are replaced by a placeholder, and so are most variable values (anything over 50
        characters, or containing <C>{'{'}</C> or <C>=&gt;</C>). Logic, error handling, constants, and the order of
        operations are not in the skeleton. A skeleton tells a model <em>what exists and where</em>. It cannot tell it how
        a function behaves. The <a href="/docs/ast-skeleton-compression">skeleton page</a> lists what is kept and what is
        dropped, from a real before and after.
      </p>
      <p>
        Skannr gives you a way back: every declaration carries its line range in the original file, so the next step is to
        read those lines. See <a href="/docs/agent-workflows">Agent Context Workflows</a>.
      </p>

      <h2>A case where the skeletons were larger than the source</h2>
      <p>
        In the ranking benchmark, the TypeORM scenario <C>{driver.module}</C> (query &quot;{driver.query}&quot;, commit{' '}
        <C>{driver.commit.slice(0, 7)}</C>) returned 10 files with {int(driver.topFilesRawTokens)} raw tokens. Their
        skeletons came to {int(driver.topFilesSkeletonTokens)}. That is {pct(Math.abs(driver.reductionVsTopFilesRawPct))}{' '}
        <em>more</em> tokens, the one negative result of the six.
      </p>
      <p>
        The same scenario was run again on that commit to see why. The totals differ slightly from the published
        run ({int(totalRaw)} raw and {int(totalSkel)} skeleton tokens, instead of {int(driver.topFilesSkeletonTokens)}),
        because at the time skeleton size depended on the path of the checkout (<a href={ISSUE + '28'}>#28</a>, fixed
        since). The breakdown by file:
      </p>
      <Table
        head={['File', 'Raw tokens', 'Skeleton tokens']}
        rows={rerun.files.map((f) => [f.path, int(f.raw), int(f.skeleton)])}
      />
      <ul className="my-4 list-disc space-y-2 pl-6">
        <li>
          <strong>One file decides the result.</strong> <C>{big.path}</C> is {int(rerun.typingsBreakdown.sourceLines)} lines of
          declarations (a bundled typings file, with comments such as &quot;Excluded from this release type&quot;). It is{' '}
          {int(big.raw)} of the {int(totalRaw)} raw tokens. A file that is already all declarations has nothing for the
          skeleton to remove, and the skeleton adds to it.
        </li>
        <li>
          <strong>What the skeleton added to that file:</strong> {int(b.importPathWrappers)} <C>import(&quot;...&quot;)</C>{' '}
          wrappers around type names, which carried your local absolute path ({int(b.importPathWrapperTokens)} tokens,{' '}
          <a href={ISSUE + '28'}>#28</a>; these are no longer printed), and {int(b.lineRangeComments)} line-range comments ({int(b.lineRangeCommentTokens)}{' '}
          tokens). Without both, the skeleton would be {int(b.skeletonWithoutBoth)} tokens, below the source&apos;s{' '}
          {int(b.raw)}.
        </li>
        <li>
          <strong>The other nine files together shrank.</strong> {int(restRaw)} raw tokens became {int(restSkel)} (
          {pct((1 - restSkel / restRaw) * 100)} fewer). The two driver classes, <C>MysqlDriver.ts</C> and{' '}
          <C>PostgresDriver.ts</C>, lost 65% and 72%. The other seven files did not shrink: six small credential-option files
          and <C>Driver.ts</C> came out 0 to 17 tokens larger, because the header and line comments cost more than the
          little they removed.
        </li>
      </ul>
      <p>
        Two lessons follow. For declaration-heavy files, send the raw file. And a ranker that puts one huge declarations
        file in the top 10 can erase the savings of the other nine; nothing in Skannr limits that. The{' '}
        <C>bench:tokens</C> benchmark skips <C>*.d.ts</C> files, so it does not measure true declaration files at all.
      </p>

      <h2>Types are not always exact</h2>
      <ul className="my-4 list-disc space-y-3 pl-6">
        <li>
          <strong>Written types are printed as written</strong> (<a href={ISSUE + '29'}>#29</a>, fixed). A skeleton is built
          from one file alone, so imports do not resolve and the type checker cannot see imported types. Skannr therefore
          copies the annotation the source wrote: <C>AnalyzeOptions &amp; {'{ skipCache?: boolean }'}</C> and{' '}
          <C>CacheEntry | null</C> come out exactly like that. Older versions asked the checker and printed <C>any</C> and{' '}
          <C>CacheEntry</C>. Where the source wrote no type, the checker is still used, and for a value built from an
          imported function call (for example <C>z.object(...)</C> or <C>path.join(...)</C>) it can only say <C>any</C>; in
          Skannr&apos;s own <C>src/</C> that is 9 of 67 unannotated declarations. Copying the annotation verbatim made the
          tRPC skeletons 0.7% larger.
        </li>
        <li>
          <strong>Your local path used to appear in the skeleton</strong> (<a href={ISSUE + '28'}>#28</a>, fixed). Types
          declared in the same file printed as <C>import(&quot;&lt;absolute path&gt;/src/x&quot;).Name</C>, and the same 48
          files gave 21,417 and 22,425 skeleton tokens in two locations. Types are now printed as the source names them,
          and the skeleton is the same wherever the project is checked out.
        </li>
      </ul>

      <h2>Languages</h2>
      <p>
        TypeScript, JavaScript, Python, Go, Rust and Java are skeletonized, with line ranges. Other files come back as
        their first 50 lines. Everything measured on these pages is TypeScript, so the savings and the type problems above
        have not been measured for the other four languages. Before 0.3.0, Python, Go, Rust and Java also came back as
        their first 50 lines (<a href={ISSUE + '37'}>#37</a>).
      </p>

      <h2>Speed</h2>
      <p>
        Building skeletons is fast after the first file: the 51 files of Skannr&apos;s own <C>src/</C> take under a
        second, because one in-memory project is reused and the type checker is set up once (<a href={ISSUE + '30'}>#30</a>,
        fixed; it was about 125 ms per file). The enhanced ranker no longer asks the type checker either, so a cold MCP
        query over a few hundred files takes seconds, not minutes. The <C>--with-mapping</C> mode still costs about
        200 ms per file, because it reads the real file system and resolves package typings. Repeated queries are
        answered from a cache.
      </p>

      <h2>Small files</h2>
      <p>
        Each skeleton has a header line and a comment with the source line range of every declaration. On a short file
        that overhead can cost more than the body it removes. In the TypeORM rerun, six credential-option files of 65 to
        118 raw tokens each came out 0 to 17 tokens larger. In the tool-call benchmark, every file under about 70 lines
        cost more as a skeleton plus a symbol slice than as a plain read, which is why <C>skannr init</C> tells agents to
        read files under about 120 lines directly. <C>skannr report</C> lists every file where this happens in your
        project.
      </p>

      <h2>Inputs that break it</h2>
      <ul className="my-4 list-disc space-y-2 pl-6">
        <li>
          A question containing regular-expression characters such as <C>(</C> or <C>[</C> crashes both rankers and exits
          with code 1 (<a href={ISSUE + '38'}>#38</a>).
        </li>
        <li>
          Files directly under <C>src/</C> are not scanned unless you pass <C>--modules src</C> (
          <a href={ISSUE + '40'}>#40</a>).
        </li>
        <li>
          With <C>--json</C>, a first-run banner or a &quot;Cache hit&quot; line can precede the JSON (
          <a href={ISSUE + '39'}>#39</a>, <a href={ISSUE + '41'}>#41</a>).
        </li>
      </ul>

      <Callout title="What has not been measured">
        <p>
          Whether a model answers as well from skeletons as from the full source. The harness exists (
          <C>npm run bench:eval</C>) and has not been run. The scripted tool-call benchmark (<C>npm run bench:tools</C>)
          checks that the right lines are returned, not that a model uses them well. Treat every token saving on these
          pages as a saving in size, not in cost or in answer quality.
        </p>
      </Callout>
    </>
  )
}
