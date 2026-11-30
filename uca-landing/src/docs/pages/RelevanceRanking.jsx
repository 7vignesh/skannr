import CodeBlock from '../CodeBlock'
import { Callout, C, Table } from '../prose'
import rankingCompare from '../examples/ranking-compare.txt?raw'

/** How files are ranked, and which ranker each entry point uses. */
export default function RelevanceRanking() {
  return (
    <>
      <p>
        Before it builds any skeleton, Skannr decides which files to build them for. It scores every scanned file against
        your question, sorts, and keeps the top <C>--limit</C> files (10 by default; the MCP tool defaults to 8). The
        ranking is lexical: it looks at words in paths, names and file contents. There are no embeddings and no language
        model involved, which is also why it runs offline.
      </p>

      <h2>Two rankers</h2>
      <Table
        head={['', 'rankFiles (plain)', 'rankFilesEnhanced']}
        rows={[
          ['Source', 'src/ranker.ts', 'src/ranker-enhanced.ts'],
          [
            'What it looks at',
            'Words of the question (longer than 2 characters) in the file name, in the path, and in the file text',
            'The same, plus: identifiers split on camelCase, a small synonym list, exported names, imports, how many other matched files import this one, and a final re-rank of the best candidates',
          ],
          [
            'Used by',
            'The CLI (skannr "question"), and the library unless you ask otherwise',
            'The MCP scan_codebase tool, skannr benchmark, and the library with enhancedRanking: true',
          ],
          [
            'Cost',
            '20 to 54 ms for 112 files on a laptop',
            'About 0.3 to 0.9 s for the same 112 files. It was about 23 s before it stopped asking ts-morph\u2019s type checker for each file\u2019s exports (issue #30)',
          ],
        ]}
      />
      <Callout title="Which ranker you get depends on how you call it">
        <p>
          The command line uses the plain ranker. An agent connected through MCP gets the enhanced one. The enhanced
          ranker used to make cold MCP queries on large directories take tens of seconds to minutes; the 7 to 77 second
          timings in the project&apos;s older benchmark notes are that. Since the fix for{' '}
          <a href="https://github.com/7vignesh/skannr/issues/30">issue #30</a> the same six rankings take 0.4 to 7.4
          seconds and return identical results. See the <a href="/docs/benchmarks">benchmarks page</a>.
        </p>
      </Callout>

      <h2>The plain ranker, exactly</h2>
      <p>
        For each word in the question, a file earns up to 10 points: <strong>5</strong> if the file name contains the
        word, <strong>3</strong> if any folder or file name in the path contains it, and up to <strong>2</strong> from how
        often the word appears in the text (0.1 per occurrence, capped). The file&apos;s total is divided by 10 times the
        number of words, so the score runs from 0 to 1. Ties are broken by path, alphabetically.
      </p>
      <p>
        Because the file name and path weigh most, a file called <C>cache.ts</C> beats a file that merely mentions caching
        many times. That works well for questions that name a concept the code is organized around, and badly for a
        question whose words only appear inside function bodies.
      </p>
      <Callout tone="warn" title="Punctuation in the question can crash the plain ranker">
        <p>
          The words are put into a regular expression without escaping. A question containing <C>[</C> or <C>(</C> (for
          example <C>skannr &quot;what does foo[ do&quot;</C>) exits with <C>Invalid regular expression</C> and status 1 (
          <a href="https://github.com/7vignesh/skannr/issues/38">issue #38</a>). The enhanced ranker has the same defect.
          Leave brackets and parentheses out of the question for now.
        </p>
      </Callout>

      <h2>The enhanced ranker</h2>
      <p>It computes three scores for every file and blends them:</p>
      <ul className="mt-4 list-disc space-y-2 pl-6 leading-7">
        <li>
          <strong>Lexical, weight 0.5.</strong> Matches of the question words against identifier pieces in the path and in
          the file. The question is expanded first: <C>auth</C> also searches <C>authentication</C>, <C>authorize</C>,{' '}
          <C>permission</C> and <C>access</C>. Seven words expand: <C>auth</C>, <C>authentication</C>, <C>permission</C>,{' '}
          <C>message</C>, <C>upload</C>, <C>endpoint</C> and <C>encryption</C>. The lists are fixed in the source.
        </li>
        <li>
          <strong>Detailed score, weight 0.3.</strong> Exact and partial file-name matches, path matches, word frequency on
          a log scale, exported names that match, a bonus for dense files, and a small bonus for files of 50 to 500 lines
          (files over 500 lines are penalised).
        </li>
        <li>
          <strong>Structural, weight 0.2.</strong> Matching exports and imports, symbol density, and a few path hints (for
          example, <C>index</C> files for questions with &quot;where&quot;, &quot;entry&quot; or &quot;flow&quot;).
        </li>
      </ul>
      <p>
        Then two adjustments. Files that other high-scoring files import get a dependency boost (15% of the final blend).
        And the best <C>max(limit &times; 4, 20)</C> candidates are re-scored once more by phrase and word matches, with
        the re-score weighing 25%.
      </p>

      <h2>The two rankers on the same question</h2>
      <p>
        This is real output from Skannr&apos;s own <C>src/</C> directory (48 files) for the question{' '}
        <em>&quot;cache ttl expiry&quot;</em>. The 24-hour expiry is defined in <C>src/cache.ts</C>.
      </p>
      <CodeBlock language="text" filename="ranking-compare.txt">
        {rankingCompare}
      </CodeBlock>
      <p>
        Both put <C>cache.ts</C> first. The enhanced ranker separates it from the rest by a wider margin and explains why
        (&quot;directly imported by a matched file&quot;, &quot;dense exports/symbols&quot;). It took about 6.8 s on this
        directory against a few milliseconds for the plain one.
      </p>
      <Callout title="Scores are not percentages">
        <p>
          The enhanced scores are stretched so that the best and worst file in the <em>current scan</em> sit at the ends
          of the range, then blended. A 0.73 means &quot;top of this list&quot;, not &quot;73% relevant&quot;, and the same
          score in a different question or a different directory means something else. Compare scores only within one
          result.
        </p>
      </Callout>

      <h2>What the &quot;why&quot; line says</h2>
      <p>
        Each result carries a short reason, built from the signals above: <C>keyword match: ...</C> (up to three matched
        words), <C>directly imported by a matched file</C>, <C>high import-graph centrality</C>,{' '}
        <C>dense exports/symbols</C>, <C>module name matches query</C>. When none applies it says{' '}
        <C>cross-rerank phrase match</C>. It tells you which signal fired. It is not a judgement that the file answers the
        question.
      </p>

      <h2>Things that surprise people</h2>
      <ul className="mt-4 list-disc space-y-2 pl-6 leading-7">
        <li>
          <strong>Test files rank.</strong> In the Quickstart query, <C>retryLink.test.ts</C> ranked first, above{' '}
          <C>retryLink.ts</C>, because both match the words and the test names them more. Skannr does not exclude tests;
          use <C>--modules</C> to point it at a directory without them, or raise <C>--limit</C>.
        </li>
        <li>
          <strong>Scanning starts below <C>src/</C>.</strong> Without <C>--modules</C>, files that sit directly in{' '}
          <C>src/</C> are not scanned, so on this repository &quot;cache ttl expiry&quot; does not return{' '}
          <C>cache.ts</C> unless you pass <C>--modules src</C> (
          <a href="https://github.com/7vignesh/skannr/issues/40">issue #40</a>).
        </li>
        <li>
          <strong>It reads <C>.gitignore</C>.</strong> Files your <C>.gitignore</C> excludes are not scanned, nor are{' '}
          <C>node_modules</C>, <C>dist</C>, <C>build</C>, <C>coverage</C>, <C>.git</C>, <C>vendor</C>, <C>target</C> and
          minified bundles.
        </li>
        <li>
          <strong>Results are cached.</strong> The same question over the same files is answered from{' '}
          <C>.skannr/cache</C> in the directory you run from. A repeat query took about 0.1 s in the benchmarks.
          Pass <C>--skip-cache</C> when you are testing a change.
        </li>
      </ul>
    </>
  )
}
