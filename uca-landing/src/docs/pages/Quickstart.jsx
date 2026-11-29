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
      <Callout title="The version number">
        <p>
          <C>skannr --version</C> prints <C>0.1.4</C> for the published <C>0.2.4</C> package. The version string in the code
          was never updated. The package you installed is 0.2.4; check with <C>npm ls -g skannr</C>.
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
          <strong>The header</strong> gives the number of files, a token-reduction figure and the time taken.{' '}
          <strong>Do not rely on the percentage.</strong> It prints 0.68% here although these three files went from 1,073
          to 346 tokens, which is a 67.8% reduction. It is shown 100 times too small (
          <a href="https://github.com/7vignesh/skannr/issues/14">issue #14</a>).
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

      <h2>Where it writes files</h2>
      <p>
        Skannr keeps a cache in a <C>.code-analyzer-cache</C> folder in the directory you run it from (not in the project
        you scan with <C>--root</C>). Add it to your <C>.gitignore</C>, or clear it with <C>skannr cache clear</C>. Use{' '}
        <C>--skip-cache</C> to ignore it for one run. Telemetry settings are kept in <C>~/.skannr/config.json</C>.
      </p>
    </>
  )
}
