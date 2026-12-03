import CodeBlock from '../CodeBlock'
import { Callout, C, Table } from '../prose'

const ISSUE = 'https://github.com/7vignesh/skannr/issues/'

/** Every command and flag. Checked against `--help` of skannr 0.3.0 and against src/cli.ts. */
export default function Cli() {
  return (
    <>
      <p>
        The package installs four commands: <C>skannr</C> (everything below), <C>skannr-benchmark</C>, <C>skannr-agent</C>{' '}
        and <C>skannr-mcp</C>. Run <C>skannr --help</C> or <C>skannr &lt;command&gt; --help</C> for the same text. This
        page describes <C>skannr@0.3.0</C> and the <C>main</C> branch. New in 0.3.0: <C>skeleton</C>,{' '}
        <C>report --format</C>, <C>init</C>, <C>demo</C>, <C>cache clear --root</C>, and the <C>guard</C> flags{' '}
        <C>--base</C> and <C>--no-scanners</C>. On <C>main</C>, after 0.3.0: <C>skannr hooks</C>.
      </p>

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
          ['--lang <mode>', 'auto', 'typescript, javascript, python or auto. Anything else exits with code 1. auto includes Go, Rust and Java.'],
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
          ['-V, --version', '', 'Prints the package version.'],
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
          The query cache lives in <C>.skannr/cache</C> in the directory you <strong>run the command from</strong>, not in{' '}
          <C>--root</C>. Per-file skeletons (<C>skannr skeleton</C>, <C>skannr report</C> and the MCP skeleton tools) are
          cached in <C>.skannr/cache</C> in the project root. The mapping file goes into <C>--root</C>.{' '}
          <C>skannr init</C> adds <C>.skannr/cache</C> to <C>.gitignore</C>; add the mapping file yourself.
        </p>
      </Callout>
      <Callout title="Output you can parse">
        <p>
          In the updated source (unreleased), the first-run telemetry notice goes to stderr and cached results no longer
          print a &quot;Cache hit&quot; line. JSON and Markdown reports remain parseable on repeated queries without{' '}
          <C>--skip-cache</C>. Published 0.3.0 still needs <C>--skip-cache</C> and <C>skannr --telemetry-off</C> before
          scripting. With <C>--with-mapping</C>, a &quot;Symbol mapping saved to&quot; message can still be printed to stdout
          when a mapping is written.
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

      <h2>skannr skeleton &lt;file&gt;</h2>
      <p>
        Prints one file&apos;s skeleton, followed by the exact 1-based line range of every symbol. Works for TypeScript,
        JavaScript, Python, Go, Rust and Java. The result is cached per file in <C>.skannr/cache</C> in the project root
        and rebuilt automatically when the file or the skeleton format changes.
      </p>
      <Table
        head={['Option', 'What it does']}
        rows={[
          ['--root <path>', 'Project root. <file> is resolved against it and must be inside it. Default: current directory.'],
          ['--json', 'JSON: path, adapter, skeleton, lineRanges, totalLines, token counts, and whether it came from the cache.'],
          ['--no-cache', 'Rebuild instead of reading .skannr/cache.'],
        ]}
      />
      <p>
        <strong>Exit codes.</strong> 0 on success. 1 when the file does not exist, is outside <C>--root</C>, is a
        directory, looks binary, or is over 2 MB.
      </p>

      <h2>skannr report</h2>
      <p>
        Without <C>--format</C>, prints a JSON summary: <C>type</C>, <C>version</C>, <C>root</C>,{' '}
        <C>scannedFileCount</C>, <C>moduleKeys</C>, <C>languages</C> and <C>extensions</C>. With <C>--format md</C> or{' '}
        <C>--format html</C> it writes a Token Diet Report instead: every supported source file compared with its own
        skeleton, per directory, with the most-imported files and the files whose skeleton is larger than the source. See{' '}
        <a href="/docs/benchmarks#token-diet-report">Benchmarks</a>.
      </p>
      <Table
        head={['Option', 'What it does']}
        rows={[
          ['--root <path>', 'Project root. Default: current directory.'],
          ['--lang <mode>', 'Language filter, as for a question. Default: auto.'],
          ['--format <fmt>', 'md or html. Anything else exits with code 1.'],
          ['-o, --output <file>', 'Where to write it. Default: skannr-report.md or skannr-report.html in the current directory. "-" writes to stdout.'],
          ['--redact', 'Replace the project name, directories and file paths with pseudonyms such as dir-3 and file-12.ts.'],
          ['--include-tests', 'Also measure test files. They are left out by default because their bodies inflate the savings.'],
        ]}
      />
      <p>
        <C>--redact</C>, <C>--output</C> and <C>--include-tests</C> need <C>--format</C>. Token counts are exact{' '}
        <C>o200k_base</C> when the optional <C>gpt-tokenizer</C> package is installed and approximate otherwise; the report
        says which.
      </p>

      <h2>skannr cache</h2>
      <p>
        <C>skannr cache stats</C> prints hits, misses, hit rate, size and the directory of the query cache.{' '}
        <C>skannr cache clear</C> deletes the query cache in the current directory and the per-file skeletons in{' '}
        <C>--root</C> (default: the current directory). It only deletes skeleton entries, not other files in the folder.
      </p>

      <h2>skannr hooks</h2>
      <Callout tone="warn" title="Not in skannr@0.3.0">
        <p>
          <C>skannr hooks</C> is on <C>main</C> and ships in the next npm release. With 0.3.0 the command does not exist.
        </p>
      </Callout>
      <p>
        Opt-in git hooks that keep <C>.skannr/cache</C> warm. A stale cache entry is never served, because every read
        re-hashes the file. Without the hooks, though, the first skeleton request after a commit or branch switch pays a
        cold build for each changed file. With them, git starts a refresh of just the changed files in the background.
      </p>
      <Table
        head={['Command', 'What it does']}
        rows={[
          ['skannr hooks install', 'Add skannr to post-commit and post-checkout, and add .skannr/cache to .gitignore if nothing covers it.'],
          ['skannr hooks uninstall', 'Remove the skannr block. Your own hook lines are restored byte for byte; a hook file that only held skannr is deleted.'],
          ['skannr hooks refresh', 'What the hooks run: re-skeletonize the files changed between --from (default HEAD~1; "none" means every file in --to) and --to (default HEAD). --json prints what was refreshed, skipped and failed.'],
        ]}
      />
      <p>
        All three take <C>--root</C> (default: the current directory). The hooks only act on commits and branch
        checkouts; <C>git checkout -- file</C> does nothing. Unsupported files, <C>node_modules</C> and{' '}
        <C>.skannr/</C> itself are skipped.
      </p>
      <Callout title="They never block or fail git">
        <p>
          The refresh runs detached, with its output discarded, so <C>git commit</C> returns at once (about a quarter of a
          second in tests, with the refresh finishing a couple of seconds later). If the skannr that installed the hook
          has since been removed, the hook falls back to <C>npx --no-install skannr</C>. If that fails too, the commit or
          checkout is not affected.
        </p>
        <p>
          The block sits between <C># &gt;&gt;&gt; skannr-cache-hooks start &gt;&gt;&gt;</C> and{' '}
          <C># &lt;&lt;&lt; skannr-cache-hooks end &lt;&lt;&lt;</C>, right after the shebang, so an <C>exit</C> later in your
          own hook cannot skip it. Hooks are found with <C>git rev-parse --git-path hooks</C>, so{' '}
          <C>core.hooksPath</C> and worktrees work. <C>skannr init</C> does not install these hooks.
        </p>
      </Callout>

      <h2>skannr init</h2>
      <p>
        Detects Claude Code, Cursor, Kiro, VS Code (Copilot), Gemini CLI, Codex and Pi from their config folders, lists
        what it will write, asks <C>Proceed? [y/N]</C>, then adds the MCP server entry, writes a short routing block into
        the agent&apos;s instructions file, installs the <C>guard</C> pre-commit hook and adds <C>.skannr/cache</C> to{' '}
        <C>.gitignore</C> (in a git repository), and creates a starter <C>.skannr/rules.json</C> unless one exists. With
        closed stdin and no <C>--yes</C> the answer is no.
      </p>
      <Table
        head={['Agent', 'MCP config (project / --global)', 'Routing block']}
        rows={[
          ['claude-code', '.mcp.json / ~/.claude.json', 'CLAUDE.md'],
          ['cursor', '.cursor/mcp.json / ~/.cursor/mcp.json', '.cursor/rules/skannr.mdc'],
          ['gemini-cli', '.gemini/settings.json / ~/.gemini/settings.json', 'GEMINI.md'],
          ['codex', '.codex/config.toml / ~/.codex/config.toml', 'AGENTS.md'],
          ['pi', '.pi/mcp.json / ~/.pi/agent/mcp.json', 'AGENTS.md'],
          ['kiro', '.kiro/settings/mcp.json / ~/.kiro/settings/mcp.json', 'none'],
          ['vscode-copilot', '.vscode/mcp.json (project only)', 'none'],
        ]}
      />
      <p>
        The routing block sits between <C>&lt;!-- skannr:start --&gt;</C> and <C>&lt;!-- skannr:end --&gt;</C>. It tells
        the agent to read files under about 120 lines directly and to use <C>get_file_skeleton</C> and{' '}
        <C>read_symbol_range</C> on larger ones. Re-running <C>init</C> replaces only the text between the markers. If{' '}
        <C>skannr-mcp</C> is on your PATH, configs start it directly; otherwise they use <C>npx -y skannr --mcp</C>. A file
        <C> init</C> cannot edit safely (JSON with comments, TOML that does not parse, an existing <C>skannr</C> entry with
        other settings, unbalanced markers) is reported and left alone, with the snippet to paste.
      </p>
      <Table
        head={['Option', 'What it does']}
        rows={[
          ['--root <path>', 'Project to configure. Default: current directory.'],
          ['--yes', 'Skip the confirmation.'],
          ['--agent <name>', 'Configure one agent: claude-code, cursor, kiro, vscode-copilot, gemini-cli, codex or pi.'],
          ['--global', 'Write the home-directory configs instead of project files. Routing blocks are not written.'],
          ['--no-rules', 'Do not create .skannr/rules.json.'],
          ['--no-agent-rules', 'Do not write routing blocks.'],
        ]}
      />
      <p>
        Exit code 2 for an unknown <C>--agent</C>. It exits 0 when nothing is detected. Codex and Pi load project config
        only for projects you have marked as trusted.
      </p>

      <h2>skannr demo</h2>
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
          ['--base <ref>', 'The base for the PR diff. Implies --pr-mode. Default: origin/main.'],
          ['--diff-only', 'Skip the cross-file context. Faster and cheaper.'],
          ['--no-scanners', 'Skip gitleaks, semgrep and osv-scanner. A scanner that is not installed is skipped and reported, not an error.'],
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

      <h2>skannr agent / skannr-agent</h2>
      <p>
        A chat session that answers questions about your project using the Gemini API. It needs <C>GEMINI_API_KEY</C> or{' '}
        <C>--api-key</C> and sends the skeletons it retrieves to Google. Options: <C>--root</C>, <C>--question &quot;...&quot;</C>,{' '}
        <C>--interactive</C> (<C>-i</C>), <C>--limit</C>, <C>--model</C> (default <C>gemini-2.0-flash-exp</C>) and{' '}
        <C>--api-key</C>. It writes <C>code-analyzer.mapping.json</C> into the project before it asks anything.{' '}
        <C>skannr agent</C> starts interactive chat by default; <C>skannr agent --question &quot;...&quot;</C> answers one
        question. Pass <C>--interactive</C> to force chat mode when a question is also supplied. The standalone{' '}
        <C>skannr-agent</C> still requires either <C>--question</C> or <C>--interactive</C>.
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
