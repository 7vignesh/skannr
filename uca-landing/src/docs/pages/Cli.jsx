import CodeBlock from '../CodeBlock'
import { Badge, Callout, C, Table } from '../prose'

const ISSUE = 'https://github.com/7vignesh/skannr/issues/'

/** Every command and flag. Checked against `--help` of the published 0.2.4 and of main, and against src/cli.ts. */
export default function Cli() {
  return (
    <>
      <p>
        The package installs four commands: <C>skannr</C> (everything below), <C>skannr-benchmark</C>, <C>skannr-agent</C>{' '}
        and <C>skannr-mcp</C>. Run <C>skannr --help</C> or <C>skannr &lt;command&gt; --help</C> for the same text.
      </p>
      <Callout tone="warn" title="Not everything here is in the published package">
        <p>
          Items marked <Badge tone="warn">main only</Badge> exist on the <C>main</C> branch and are <strong>not</strong> in{' '}
          <C>skannr@0.2.4</C> on npm. The list was produced by comparing <C>--help</C> of the published package with{' '}
          <C>main</C>: the commands <C>init</C> and <C>demo</C>, and the <C>guard</C> flags <C>--base</C> and{' '}
          <C>--no-scanners</C>. Everything else is in both.
        </p>
        <p>
          <C>skannr --version</C> prints <C>0.1.4</C> for the published <C>0.2.4</C> package, because the string in the code
          was never updated.
        </p>
      </Callout>

      <h2>skannr &quot;question&quot;</h2>
      <p>Ranks the files in a project against a question and prints their skeletons.</p>
      <CodeBlock language="bash" filename="terminal">
        {`skannr "how does authentication work?" [options]`}
      </CodeBlock>
      <Table
        head={['Option', 'Default', 'What it does']}
        rows={[
          ['--root <path>', 'current directory', 'Project to analyze. The cache and the mapping file are not stored here: see below.'],
          ['--question <text>', 'none', 'The question, as an option. The positional argument wins if both are given.'],
          ['-n, --limit <number>', '10', 'How many files to return. Must be a positive integer. A limit in code-analyzer.config.json (defaultLimit) is used when this is not set.'],
          ['--modules <keys>', 'auto-discovered', <>Comma-separated sub-directories to scan. Needed for files directly under src/ (<a href={ISSUE + '40'}>#40</a>).</>],
          ['--lang <mode>', 'auto', <>typescript, javascript, python or auto. Anything else exits with code 1. Python files are not skeletonized (<a href={ISSUE + '37'}>#37</a>).</>],
          ['--format <format>', 'human', 'human, markdown or json.'],
          ['--json', 'off', 'Same as --format json. This is the only format with the whole skeleton of every file.'],
          ['--with-mapping', 'off', 'Replace function bodies with [SYMBOL:name] markers and write a mapping file.'],
          ['--mapping-output <path>', 'code-analyzer.mapping.json in --root', 'Where to write the mapping file. Implies --with-mapping.'],
          ['--skip-cache', 'off', 'Ignore cached results for this run.'],
          ['--cache-clear', 'off', 'Delete cached results and exit.'],
          ['--cache-stats', 'off', 'Print cache statistics and exit.'],
          ['--report', 'off', 'Print the repository summary as JSON and exit. Same as skannr report.'],
          ['--watch', 'off', 'Re-run the analysis when files change.'],
          ['--telemetry-on / --telemetry-off', '', 'Turn anonymous usage telemetry on or off and exit. See the privacy notes below.'],
          ['--mcp', 'off', 'Run as an MCP server over stdio. See Agent Context Workflows.'],
          ['-V, --version', '', 'Prints 0.1.4 (see the note above).'],
        ]}
      />
      <p>
        <strong>About <C>--root</C>.</strong> <C>skannr --help</C> prints your current directory as the default. That is{' '}
        <C>process.cwd()</C> at the moment you run it, so the same command shows a different path in every folder.
      </p>
      <p>
        <strong>Project config.</strong> A <C>code-analyzer.config.json</C> in the project root can set{' '}
        <C>modules</C> (a map from a module name to directories), <C>exclude</C>, <C>extensions</C> and{' '}
        <C>defaultLimit</C>. A file that fails to parse prints a warning and is ignored. The <C>exclude</C> setting does not
        accept your own patterns today (<a href={ISSUE + '45'}>issue #45</a>).
      </p>
      <Callout tone="warn" title="Where files are written">
        <p>
          The cache lives in <C>.code-analyzer-cache</C> in the directory you <strong>run the command from</strong>, not in{' '}
          <C>--root</C>. <C>skannr cache stats</C> and <C>skannr cache clear</C> also act on that directory. The mapping file
          goes into <C>--root</C>. Add both to your <C>.gitignore</C>.
        </p>
      </Callout>
      <Callout tone="warn" title="Output you can parse">
        <p>
          Two notices can be printed before the JSON and make it invalid: the first-run telemetry banner (
          <a href={ISSUE + '39'}>#39</a>; run <C>skannr --telemetry-off</C> once) and a &quot;Cache hit&quot; line on a repeated
          query (<a href={ISSUE + '41'}>#41</a>; add <C>--skip-cache</C>). The percentage in the header of the human output
          is 100 times too small (<a href={ISSUE + '14'}>#14</a>). A question containing regular-expression characters such
          as <C>(</C> or <C>[</C> crashes the ranker (<a href={ISSUE + '38'}>#38</a>).
        </p>
      </Callout>
      <p>
        <strong>Exit codes.</strong> 0 on success. 1 for a bad option value, a missing directory, no matching files, or an
        error while analyzing.
      </p>

      <h2>skannr risk</h2>
      <p>
        Finds the files that depend on what you changed and scores the risk. Alias: <C>skannr blast-radius</C>.
      </p>
      <Table
        head={['Option', 'Default', 'What it does']}
        rows={[
          ['--root <path>', 'current directory', 'Project root.'],
          ['--diff <path>', 'working tree vs HEAD', 'Read the change from a diff file instead of git.'],
          ['-n, --hops <n>', '2', 'How many import steps to follow. Positive integer.'],
          ['--json', 'off', 'JSON instead of text.'],
        ]}
      />
      <p>Output from a two-file project in which <C>src/db.ts</C> was edited and <C>src/auth.ts</C> imports it:</p>
      <CodeBlock language="text" filename="skannr risk --json">
        {`{
  "riskScore": 5.5,
  "summary": "Risk 5.5/10 (high): 1 file(s) changed, 1 downstream affected, 1 untested.",
  "changedFiles": ["src/db.ts"],
  "changedSymbols": [],
  "affectedNodes": [
    { "file": "src\\\\auth.ts", "hopDistance": 1, "centrality": 0, "hasTest": false }
  ],
  "formulaInputs": {
    "normalizedAffectedCount": 0.5,
    "avgCentrality": 0,
    "untestedRatio": 1,
    "normalizedMaxHopSpread": 0.5
  },
  "hops": 2
}`}
      </CodeBlock>

      <h2>skannr report</h2>
      <p>
        Prints a JSON summary: <C>type</C>, <C>version</C>, <C>root</C>, <C>scannedFileCount</C>, <C>moduleKeys</C>,{' '}
        <C>languages</C> and <C>extensions</C>. Options: <C>--root</C>, <C>--lang</C>.
      </p>

      <h2>skannr cache</h2>
      <p>
        <C>skannr cache stats</C> prints hits, misses, hit rate, size and the cache directory. <C>skannr cache clear</C>{' '}
        deletes the cached results. Both use the cache in the current directory.
      </p>

      <h2>skannr init <Badge tone="warn">main only</Badge></h2>
      <p>
        Detects Claude Code, Cursor, Kiro, VS Code (Copilot) and Gemini CLI from their config folders, lists what it will
        write, asks <C>Proceed? [y/N]</C>, then adds the MCP server entry, installs the <C>guard</C> pre-commit hook (in a git
        repository) and creates a starter <C>.skannr/rules.json</C> unless one exists. With closed stdin and no{' '}
        <C>--yes</C> the answer is no.
      </p>
      <Table
        head={['Option', 'What it does']}
        rows={[
          ['--root <path>', 'Project to configure. Default: current directory.'],
          ['--yes', 'Skip the confirmation.'],
          ['--agent <name>', 'Configure one agent: claude-code, cursor, kiro, vscode-copilot or gemini-cli.'],
          ['--global', 'Write the home-directory configs instead of project files.'],
          ['--no-rules', 'Do not create .skannr/rules.json.'],
        ]}
      />
      <p>
        Exit code 2 for an unknown <C>--agent</C>. It exits 0 when nothing is detected.
      </p>

      <h2>skannr demo <Badge tone="warn">main only</Badge></h2>
      <p>
        Builds a throwaway repository with a planted hard-coded key and runs <C>guard</C> on it. <C>--sample</C> prints a
        canned review without calling any provider. The canned review reports one critical violation,{' '}
        <C>no-hardcoded-secrets</C> in <C>src/config.ts</C>, and is headed &quot;SAMPLE - no LLM provider detected&quot; when
        no provider is available.
      </p>

      <h2>skannr guard</h2>
      <p>
        Sends your staged changes (or a PR diff) to a language model and checks them against your rules. Unlike the
        commands above, <strong>this one sends code to a provider</strong>. See the providers section below.
      </p>
      <Table
        head={['Option', 'What it does']}
        rows={[
          ['--root <path>', 'Project root. Default: current directory.'],
          ['--fix', 'Apply the fixes the model suggests for rules marked fixable.'],
          ['--dry-run', 'With --fix, show the changes without writing them.'],
          ['--pr-mode', 'Review the whole PR diff against the base branch instead of staged changes.'],
          [<>--base &lt;ref&gt; <Badge tone="warn">main only</Badge></>, 'The base for the PR diff. Implies --pr-mode. Default: origin/main.'],
          ['--diff-only', 'Skip the cross-file context. Faster and cheaper.'],
          ['--no-cache', <>Listed in --help, but it has no effect (<a href={ISSUE + '43'}>issue #43</a>).</>],
          [<>--no-scanners <Badge tone="warn">main only</Badge></>, 'Skip gitleaks, semgrep and osv-scanner. A scanner that is not installed is skipped and reported, not an error.'],
          ['--json', 'JSON output: status, summary, violations, symbolsReviewed, rulesUsed, durationMs and, when scanners ran, scanners.'],
        ]}
      />
      <p>
        <strong>Exit codes.</strong> 0 when the review passes, 1 when it fails, 2 on a tool error such as a provider failure
        or an unreadable rules file.
      </p>
      <p>
        <C>skannr guard install</C> adds a pre-commit hook to <C>.git/hooks/pre-commit</C> that runs{' '}
        <C>npx skannr guard</C> and blocks the commit on exit code 1. It appends between marker comments and does not
        overwrite an existing hook. <C>skannr guard uninstall</C> removes only that block. <C>skannr guard config</C> prints
        the provider, the model, the API key masked to its last four characters, and the loaded rules. All three take{' '}
        <C>--root</C>.
      </p>

      <h3>Rules</h3>
      <p>
        With no rules file, six built-in rules apply: <C>no-any-type</C>, <C>no-console-log</C>, <C>error-handling</C>,{' '}
        <C>no-hardcoded-secrets</C>, <C>function-complexity</C> and <C>unused-imports</C>. To use your own, create{' '}
        <C>.skannr/rules.json</C>. A rules file replaces the built-ins; it does not extend them.
      </p>
      <CodeBlock language="json" filename=".skannr/rules.json">
        {`{
  "rules": [
    {
      "id": "no-console-log",
      "description": "Remove console.log before committing.",
      "severity": "medium",
      "fixable": true,
      "category": "code-quality"
    }
  ]
}`}
      </CodeBlock>
      <p>
        <C>severity</C> is <C>low</C>, <C>medium</C>, <C>high</C> or <C>critical</C>. All five fields are required and the
        list must not be empty. A <C>rules.yaml</C> or <C>rules.yml</C> file is looked up but fails to load, because it is
        parsed as JSON (<a href={ISSUE + '46'}>issue #46</a>).
      </p>

      <h3>Providers and credentials</h3>
      <p>
        Skannr does not ship a model. <C>guard</C> uses one you already have. Without configuration it picks the first
        that exists, in this order: the <C>claude</C> command, the <C>gemini</C> command, the <C>kiro-cli</C> command,{' '}
        <C>ollama</C>, then an API key from the environment. With none of them, <C>guard config</C> reports{' '}
        <C>gemini-cli</C> and the run fails when it tries to start it.
      </p>
      <p>
        <strong>On Windows</strong> the three command-line providers build their calls with <C>cat</C> and <C>$(...)</C>, which{' '}
        <C>cmd.exe</C> does not provide, so they depend on your PATH and <C>gemini-cli</C> cannot work (
        <a href={ISSUE + '47'}>issue #47</a>). Use <C>ollama</C> or an API key there. I did not run the three commands
        end to end.
      </p>
      <Table
        head={['Provider', 'Runs', 'Default model']}
        rows={[
          ['claude-cli', 'the claude command on your machine', 'whatever the command uses'],
          ['gemini-cli', 'the gemini command', 'whatever the command uses'],
          ['kiro-cli', 'the kiro-cli command', 'whatever the command uses'],
          ['ollama', 'a local server, http://localhost:11434 or OLLAMA_BASE_URL', 'llama3'],
          ['gemini', 'the Gemini API', 'gemini-2.0-flash-exp'],
          ['openai', 'the OpenAI API, or any compatible one through OPENAI_BASE_URL', 'gpt-4o'],
        ]}
      />
      <p>Settings come from <C>.skannr/guard.json</C> (<C>provider</C>, <C>model</C>, <C>apiKey</C>, <C>baseUrl</C>) and from these environment variables, which win over the file:</p>
      <Table
        head={['Variable', 'Meaning']}
        rows={[
          ['SKANNR_GUARD_PROVIDER', 'One of the provider names above.'],
          ['SKANNR_GUARD_MODEL', 'Model name.'],
          ['SKANNR_GUARD_API_KEY', 'API key. Checked before GEMINI_API_KEY and OPENAI_API_KEY.'],
          ['GEMINI_API_KEY, OPENAI_API_KEY', 'Used when no other key is set.'],
          ['OPENAI_BASE_URL', 'Base URL for an OpenAI-compatible server.'],
          ['OLLAMA_BASE_URL', 'Address of the Ollama server.'],
        ]}
      />
      <Callout tone="warn" title="Keep keys out of git">
        <p>
          <C>.skannr/guard.json</C> can hold an <C>apiKey</C>, but a committed key is exposed to everyone with the
          repository. Use an environment variable.
        </p>
      </Callout>

      <h2>skannr-agent</h2>
      <p>
        A chat session that answers questions about your project using the Gemini API. It needs <C>GEMINI_API_KEY</C> or{' '}
        <C>--api-key</C> and sends the skeletons it retrieves to Google. Options: <C>--root</C>, <C>--question &quot;...&quot;</C>,{' '}
        <C>--interactive</C> (<C>-i</C>), <C>--limit</C>, <C>--model</C> (default <C>gemini-2.0-flash-exp</C>) and{' '}
        <C>--api-key</C>. It writes <C>code-analyzer.mapping.json</C> into the project before it asks anything. Run it
        through <C>skannr-agent</C>, not <C>skannr agent</C>: the subcommand always exits with an error (
        <a href={ISSUE + '44'}>issue #44</a>).
      </p>

      <h2>skannr-mcp and skannr-benchmark</h2>
      <p>
        <C>skannr-mcp</C> is the MCP server, the same as <C>skannr --mcp</C>. <C>skannr-benchmark</C> runs the ranking
        benchmark described on the <a href="/docs/benchmarks">Benchmarks</a> page.
      </p>

      <h2>Telemetry</h2>
      <p>
        The first run prints a notice about anonymous telemetry. It records which flags you used, not your code or
        questions. The setting is stored in <C>~/.skannr/config.json</C>. If you do not choose, telemetry turns on by
        itself seven days after the notice (<a href={ISSUE + '17'}>issue #17</a>). Run <C>skannr --telemetry-off</C> to
        turn it off.
      </p>
    </>
  )
}
