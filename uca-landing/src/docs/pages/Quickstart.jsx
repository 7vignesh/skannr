import CodeBlock from '../CodeBlock'
import { Callout, C } from '../prose'
import quickstartOutput from '../examples/quickstart-output.txt?raw'
import jsonShape from '../examples/json-shape.txt?raw'

/** Quickstart: install, run, read the output, get JSON. Every command here was run. */
export default function Quickstart() {
  return (
    <>
      <p>
        You need Node.js 18 or newer. Skannr reads your project from disk and runs on your machine. Asking a question
        makes no network connection.
      </p>

      <h2>1. Install, or run without installing</h2>
      <CodeBlock language="bash" filename="terminal">
        {`# run once, nothing installed
npx skannr "how does authentication work?"

# or install it
npm install -g skannr`}
      </CodeBlock>
      <Callout title="Check the version">
        <p>
          <C>skannr --version</C> prints <C>0.3.0</C>. Older releases printed <C>0.1.4</C> whatever was installed; if you
          see that, upgrade with <C>npm install -g skannr@latest</C>.
        </p>
      </Callout>

      <h2>2. Ask a question about a project</h2>
      <p>
        Run it from your project, or point it at a project with <C>--root</C> (the default is the directory you are in).
        Use <C>--modules</C> to say which directory to scan, and <C>--limit</C> for how many files to return.
      </p>
      <CodeBlock language="bash" filename="terminal">
        {`skannr "retry link options" --modules packages/client --limit 3`}
      </CodeBlock>

      <Callout tone="warn" title="Scanning starts below src/">
        <p>
          With no <C>--modules</C>, Skannr scans the sub-directories of <C>src</C> (or <C>lib</C>, <C>packages</C>,{' '}
          <C>apps</C>, <C>modules</C>, whichever it finds first). Files that sit directly in <C>src/</C> are not scanned
          (<a href="https://github.com/7vignesh/skannr/issues/40">issue #40</a>). If a top-level file is missing from the
          results, add <C>--modules src</C>.
        </p>
      </Callout>

      <h2>3. Read the output</h2>
      <p>This is the start of the real output of that command, run against tRPC:</p>
      <CodeBlock language="text" filename="output">
        {quickstartOutput}
      </CodeBlock>
      <ul className="mt-4 list-disc space-y-2 pl-6 leading-7">
        <li>
          <strong>The header</strong> gives the number of files, how many fewer tokens their skeletons have than the same
          files in full (these three went from 1,073 to 346 tokens), and the time taken. Versions before 0.3.0 printed this
          figure 100 times too small (<a href="https://github.com/7vignesh/skannr/issues/14">issue #14</a>).
        </li>
        <li>
          <strong>Each file</strong> shows its path and a relevance score between 0 and 1. The score is only meaningful
          relative to the other files in the same run.
        </li>
        <li>
          <strong>The arrow line</strong> says why the file ranked: which words matched and whether the module name
          matched.
        </li>
        <li>
          <strong>The skeleton</strong> follows. The terminal shows the first 20 lines of each skeleton and marks the cut
          with <C>... (truncated)</C>. <C>--format markdown</C> keeps only the first 30 lines of each, with no marker. Only
          <C>--json</C> returns the whole skeleton (281 lines for the first file of a larger query in the test run).
        </li>
      </ul>

      <h2>4. Get it as JSON or Markdown</h2>
      <CodeBlock language="bash" filename="terminal">
        {`skannr "retry link options" --modules packages/client --limit 3 --json
skannr "retry link options" --modules packages/client --limit 3 --format markdown`}
      </CodeBlock>
      <p>
        Use <C>--json</C> when you need whole skeletons. The terminal and Markdown formats are for reading and cut each one.
        The JSON has this shape (skeleton text replaced by <C>...</C>, and the fields that vary shown as placeholders):
      </p>
      <CodeBlock language="json" filename="output.json">
        {jsonShape}
      </CodeBlock>

      <Callout tone="warn" title="The first run prints a banner before the JSON">
        <p>
          On a machine that has never run Skannr, the first <C>--json</C> run writes a telemetry notice to standard output
          ahead of the JSON, so the output does not parse (<a href="https://github.com/7vignesh/skannr/issues/39">issue #39</a>).
          Run <C>skannr --telemetry-off</C> once before scripting it. That also turns telemetry off for good. See the{' '}
          <a href="/docs/cli">CLI reference</a> for what telemetry sends.
        </p>
      </Callout>

      <h2>5. Look at one file</h2>
      <p>
        <C>skannr skeleton</C> prints one file's skeleton and the exact line range of every symbol, for TypeScript,
        JavaScript, Python, Go, Rust and Java. Read the lines you need from the original file afterwards.
      </p>
      <CodeBlock language="bash" filename="terminal">
        {`skannr skeleton packages/client/src/links/retryLink.ts
skannr skeleton src/billing.py --json`}
      </CodeBlock>

      <h2>6. See what it saves on your project</h2>
      <p>
        <C>skannr report --format html</C> writes a single-file Token Diet Report: every source file compared with its
        skeleton, totalled per directory, with the files where the skeleton is larger than the source listed separately.
        Add <C>--redact</C> to replace file and directory names before you share it. See{' '}
        <a href="/docs/benchmarks#token-diet-report">the benchmarks page</a>.
      </p>
      <CodeBlock language="bash" filename="terminal">
        {`skannr report --format html --redact   # writes skannr-report.html`}
      </CodeBlock>

      <h2>Where it writes files</h2>
      <p>
        Skannr keeps its caches in <C>.skannr/cache</C>: query results in the directory you run it from, and per-file
        skeletons in the project root. <C>skannr init</C> adds <C>.skannr/cache</C> to your <C>.gitignore</C>.{' '}
        <C>skannr cache clear</C> empties both (use <C>--root</C> for another project), and <C>--skip-cache</C> ignores
        the query cache for one run. Telemetry settings are kept in <C>~/.skannr/config.json</C>.
      </p>
      <p>
        To keep the skeleton cache warm as you work, run <C>skannr hooks install</C> once in a git repository. After each
        commit and branch checkout, git re-skeletonizes the changed files in the background without slowing git down. See{' '}
        <a href="/docs/cli">the CLI reference</a>.
      </p>
    </>
  )
}
