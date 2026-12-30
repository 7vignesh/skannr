# Skannr

[![CI](https://github.com/7vignesh/skannr/actions/workflows/ci.yml/badge.svg)](https://github.com/7vignesh/skannr/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/skannr)](https://www.npmjs.com/package/skannr)
[![npm weekly downloads](https://img.shields.io/npm/dw/skannr)](https://www.npmjs.com/package/skannr)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

A CLI tool and MCP server that helps developers and AI assistants understand any codebase. Scans files, generates compressed structural skeletons with the exact line range of every symbol (TypeScript, JavaScript, Python, Go, Rust, Java), and ranks results using hybrid retrieval. On six queries against NestJS, TypeORM and tRPC, the skeletons it returned used 72% to 97% fewer tokens than the whole module (88% on average). Compared file by file with their own source, skeletons save less (43% on average in the same benchmark), and on small files they can be larger. See [Benchmarks](./docs/BENCHMARKS.md) for the method and the limits, and [CHANGELOG.md](./CHANGELOG.md) for what is new in 0.3.0.

## Install

Requires Node.js 20 or newer.

```bash
npm install -g skannr
```

Or use without installing:

```bash
npx skannr "how does auth work?"
```

Check for a newer release, or update a global install:

```bash
skannr update --check
skannr update
```

For an `npx` or project-local install, `skannr update` prints the command for that install mode instead of changing a different copy.

## Quick start

```bash
npx skannr demo     # see a review on a throwaway repo with a planted bug (no setup)
npx skannr init     # connect skannr to the coding agents it finds in this project
```

`demo` builds a temporary git repo with a hardcoded secret, runs guard on it, and deletes the repo. If no review provider is available it prints a labelled sample instead. Use `--sample` to skip the provider call.

`init` finds Claude Code, Cursor, Kiro, VS Code Copilot, Gemini CLI, Codex and Pi by their config folders, lists exactly what it will write, and asks once. It adds the skannr MCP server to each agent's **project-local** config, installs the guard pre-commit hook, adds `.skannr/cache` to `.gitignore`, and creates `.skannr/rules.json` if there is none. It never touches your home directory unless you pass `--global`.

It also writes a short routing block that tells the agent to call `get_file_skeleton` and `read_symbol_range` before reading large files in full. The block goes between `<!-- skannr:start -->` and `<!-- skannr:end -->` markers. Re-running `init` replaces only the text between the markers and leaves the rest of the file alone.

| Agent | MCP config (project / `--global`) | Routing block |
|---|---|---|
| Claude Code | `.mcp.json` / `~/.claude.json` | `CLAUDE.md` |
| Cursor | `.cursor/mcp.json` / `~/.cursor/mcp.json` | `.cursor/rules/skannr.mdc` (`alwaysApply: true`) |
| Gemini CLI | `.gemini/settings.json` / `~/.gemini/settings.json` | `GEMINI.md` |
| Codex | `.codex/config.toml` / `~/.codex/config.toml` (`[mcp_servers.skannr]`) | `AGENTS.md` |
| Pi | `.pi/mcp.json` / `~/.pi/agent/mcp.json` | `AGENTS.md` |
| Kiro | `.kiro/settings/mcp.json` / `~/.kiro/settings/mcp.json` | none |
| VS Code Copilot | `.vscode/mcp.json` (project only) | none |

Codex and Pi load project config only for projects you have marked as trusted. Routing blocks are written in project scope only.

If `skannr-mcp` is on your `PATH` (`npm install -g skannr`), configs start it directly; otherwise they use `npx -y skannr --mcp`, which resolves the package on every agent start. An existing entry in either form counts as configured, so teammates with and without a global install do not keep rewriting each other's files.

```bash
skannr init --yes              # no prompt
skannr init --agent codex      # one agent only
skannr init --global           # write home-level configs instead
skannr init --no-rules         # do not create .skannr/rules.json
skannr init --no-agent-rules   # do not write routing blocks
```

Existing config is merged, not replaced, and running `init` twice changes nothing. `init` never rewrites a file it cannot edit safely. That includes JSON with comments or trailing commas (JSONC, common in VS Code), TOML that does not parse, a Codex `mcp_servers` defined as an inline table, an existing `skannr` entry with different settings, and unbalanced skannr markers. It reports each such file and, for configs, prints the snippet to paste.

The routing block tells agents to read files under about 120 lines directly, and to use `get_file_skeleton` plus `read_symbol_range` on larger files. The threshold comes from `npm run bench:tools`: every file under about 70 lines cost more tokens as skeleton plus slice than as a plain read. Re-running `init` after an upgrade replaces an older block in place.

## Benchmarks

`npm run bench:tokens` measures what skannr's skeletonizer does to whole directories of TypeScript. For each target it lists the `.ts` and `.tsx` files once (skipping `node_modules`, `dist`, `.git`, `.next` and `*.d.ts`), counts the tokens of the raw source and of the skeleton skannr builds for the same files with the `o200k_base` tokenizer, and times building every skeleton (one warmup pass, then the median of five timed passes).

| Target | Files | Lines | Raw tokens | Skeleton tokens | Token reduction | Input cost saved per query* | Median skeleton time (ms) | Per file (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| skannr `src/guard` (small) | 18 | 2,217 | 18,375 | 5,826 | 68.3% | $0.0314 | 3,330 | 185 |
| skannr `src` (medium) | 51 | 10,850 | 87,655 | 25,598 | 70.8% | $0.1551 | 7,458 | 146 |
| trpc/trpc `packages/server/src` @8405090 (large) | 110 | 18,679 | 127,823 | 49,656 | 61.2% | $0.1954 | 24,080 | 219 |

\* Assumed reference rate of $2.50 per 1M input tokens, applied to the measured token counts. It is not a measured price.

Tokens: o200k_base (gpt-tokenizer). Time: median of the timed runs for building every skeleton in the target, including reading the files.

Measured at skannr `aac5b28` plus the fix for [#29](https://github.com/7vignesh/skannr/issues/29) on Windows x64, 11th Gen Intel Core i5-1135G7 @ 2.40GHz (8 threads), 16 GB RAM, Node v22.21.1, `gpt-tokenizer` 4.1.2. The large target is tRPC at commit `8405090`, cloned by the script into `benchmarks/.fixtures/`. Every timed run is in [`benchmarks/results/token-bench.json`](./benchmarks/results/token-bench.json). To reproduce, run `npm install && npm run bench:tokens` (the first run clones tRPC); `--targets dirA,dirB` measures your own directories.

How to read it:

- **Token counts are exact for `o200k_base`, and they no longer depend on where the project is checked out.** Before [#28](https://github.com/7vignesh/skannr/issues/28) was fixed, a type declared in the same file was printed as `import("<absolute path>/file").Name`, so skeletons were larger in a longer checkout path: 21,417 against 22,425 skeleton tokens for the same files in two locations. Now the same files give the same skeleton from a 48- and a 149-character path. On tRPC, which did not change, that fix took the skeletons from 50,879 to 49,298 tokens. Printing written types as written ([#29](https://github.com/7vignesh/skannr/issues/29)) then added 0.7%, to 49,656: an annotation such as `AnalyzeOptions & { skipCache?: boolean }` is copied instead of collapsing to `any`. `src` itself grows as this repository does (51 files here), so its row is not comparable with older numbers. Other models tokenize differently.
- **Times are not stable on this machine.** The five timed runs for tRPC were 18,999, 24,499, 24,284, 24,080 and 21,927 ms here, and 10,221 ms in an earlier run of older code. Neither fix adds per-file work, so treat changes in time between runs as noise on a laptop that was not controlled. Per-file skeleton cost is tracked in [#30](https://github.com/7vignesh/skannr/issues/30).
- **The dollar column is an assumption applied to measured tokens.** It is what the token difference would cost at the stated reference rate if you sent the whole directory raw instead of as skeletons. No model was called.
- **This is a different measurement from [Performance](#performance).** The table compresses every file in a directory and does no ranking. The `skannr benchmark` command (see [docs/BENCHMARKS.md](./docs/BENCHMARKS.md)) asks a question and returns the 10 best-matching files as skeletons, so its reduction against the whole module also includes the effect of leaving files out. Neither replaces the other.
- **Only TypeScript was measured**, on three directories, on one machine.

Whether a model answers as well from skeletons as from the full source is not measured here. `npm run bench:eval` asks a model eight questions about this repository once with the raw source and once with skeletons, and scores the answers. It needs `OPENROUTER_API_KEY` or `OPENAI_API_KEY` and **has not been run**, so there are no accuracy results and none of the figures above say anything about answer quality. `npm run bench:eval -- --dry-run` validates the questions and builds the prompts without calling a model.

`npm run bench:tools` replays the same eight questions with scripted tool calls and no model: reading every needed file in full against `get_file_skeleton` plus `read_symbol_range` for the lines the answer needs. Skeleton-first returned 40% fewer tokens over all eight (19,994 to 11,958) but used 20 calls instead of 11, and it cost more tokens on the four questions about small files. The script always opens the right symbol, so treat it as an upper bound. Method and per-question numbers are in [docs/BENCHMARKS.md](./docs/BENCHMARKS.md#tool-call-comparison-zero-llm-scripted).

When raw files are the better choice:

- You need to know what a function does, not what it is called. Skeletons replace function and method bodies, and most variable initializers, with a placeholder, so logic, error handling and exact constants are gone.
- You need exact types for values with no written annotation. Skeletons copy written annotations exactly, but where the source wrote none and the value comes from an imported function (`z.object(...)`, `path.join(...)`), the type prints as `any`, because each skeleton is built from one file and imports do not resolve.
- The files are small. Each skeleton adds a header and a comment with source line numbers per declaration, so little is saved, and in one scenario of the ranking benchmark the skeletons were larger than the raw files (see [docs/BENCHMARKS.md](./docs/BENCHMARKS.md)).
- Skeleton building is not free, but it is fast after the first file: under a second for the 51 files of this repository's `src/`. The times in the table above are for building every skeleton in a directory and were measured on a laptop whose times varied run to run. Repeated queries are served from a cache (see [Performance](#performance)).

## Usage

### Ask about any codebase

```bash
skannr "how does authentication work?"
skannr "database queries" -n 5
skannr "API endpoints" --json
skannr "class structure" --lang python
```

No config needed. Auto-detects language and module structure.

### One file

```bash
skannr skeleton src/auth/session.ts           # skeleton + exact line ranges per symbol
skannr skeleton src/auth/session.ts --json
skannr skeleton src/auth/session.ts --no-cache
```

Skeletons are stored per file in `.skannr/cache/<sha256 of path and content>+<adapter version>.json`. Every call hashes the file, so an edit or a skeleton-format change (new adapter version) is a cache miss automatically. Nothing needs to be kept in sync for correctness. Old entries are not pruned automatically; `skannr cache clear` removes them.

### Keep the cache warm from git (opt-in)

> `skannr hooks` is on `main` and ships in the next npm release; it is not in 0.3.0.

```bash
skannr hooks install          # add skannr to post-commit and post-checkout
skannr hooks uninstall        # remove it again
skannr hooks refresh --from HEAD~1 --to HEAD   # what the hooks run; usable by hand
```

A stale cache is never served, but the first skeleton request after a commit or branch switch pays a cold build for each changed file. With the hooks installed, git starts `skannr hooks refresh` in the background after each commit and branch checkout. The refresh re-skeletonizes only the files that changed between the two revisions, so those requests are cache hits. A file checkout (`git checkout -- file`) does nothing.

- **It never blocks or fails git.** The refresh runs detached and its output is discarded. If the skannr that installed the hook is gone, the hook falls back to `npx --no-install skannr`, and if that fails too, the commit or checkout is unaffected.
- **Existing hooks are kept.** The block goes between `# >>> skannr-cache-hooks start >>>` and `# <<< skannr-cache-hooks end <<<`, right after the shebang so an `exit` later in your hook cannot skip it. `uninstall` restores your file byte for byte, and deletes it only if nothing else was in it.
- **It finds the hooks directory git uses** (`git rev-parse --git-path hooks`), so `core.hooksPath`, worktrees and submodules work.
- `install` adds `.skannr/cache` to `.gitignore` if nothing there already covers it. `skannr init` does not install these hooks.

### Risk analysis

Check the downstream impact of your changes before pushing:

```bash
skannr risk
skannr risk --json
skannr risk -n 3
skannr risk --diff feature.patch
```

Walks the dependency graph, finds affected files, flags untested code, gives you a 0-10 score. No LLM, no API key. About 1.4 seconds on a 66-file repo; see [Performance](#performance) for large repos.

### Guard (AI code review)

Reviews staged changes against coding rules at the symbol level:

```bash
git add .
skannr guard
skannr guard --fix
skannr guard --fix --dry-run
skannr guard --pr-mode
skannr guard --scanners-only --base origin/main   # no model, no API key: scanners only
skannr guard --base origin/develop
skannr guard --json
```

Auto-detects your coding agent (Claude, Gemini, Kiro, Ollama). No API key needed if you already have one installed. Works out of the box with built-in rules.

### Security scanners

Guard also runs three deterministic scanners on the same change. They are optional: a scanner that is not installed is skipped, shown in the output, and never fails the review.

| Scanner | Finds | Scope |
|---|---|---|
| [gitleaks](https://github.com/gitleaks/gitleaks) | hardcoded secrets | the staged diff, or every commit in `base..HEAD` with `--base`/`--pr-mode`, so a secret added and then deleted on the same branch is still reported |
| [semgrep](https://semgrep.dev) | insecure code patterns (`p/default` rules) | the changed files, only on lines the change added |
| [osv-scanner](https://github.com/google/osv-scanner) | known vulnerabilities in changed lockfiles | only vulnerabilities the change introduces, not ones already at the base |

Install whichever you want on your `PATH`; skannr finds them by name. semgrep needs Python (`pip install semgrep`) and has no native Windows build, so on Windows run it under WSL. Findings appear in the same list as LLM findings, tagged by rule (`gitleaks:aws-access-token`), and the JSON output includes each violation's `source` and a `scanners` report of what ran and what was skipped.

A secret or a critical vulnerability fails the review on its own, even when the LLM provider is down. Use `skannr guard --no-scanners` to skip them.

Privacy: gitleaks and osv-scanner read your files locally. osv-scanner sends package names and versions to osv.dev. semgrep downloads its rules from semgrep.dev on first use and runs with metrics off. None of them send your source code.

Install as a pre-commit hook:

```bash
skannr guard install
skannr guard uninstall
```

Custom rules (optional): `.skannr/rules.json`, `.skannr/rules.yaml` or `.skannr/rules.yml` share the same schema. JSON is checked first when more than one exists.

```json
// .skannr/rules.json
{
  "rules": [
    {
      "id": "no-mutations",
      "description": "Do not mutate function arguments",
      "severity": "high",
      "fixable": false,
      "category": "functional"
    }
  ]
}
```

### Review profile (opt-in)

Legacy `skannr guard` behavior and output stay the same unless you opt in with `.skannr/review.json` or a review flag/environment variable. The review profile requires an explicit provider (it never auto-detects or silently falls back to a cloud provider), validates configuration, enforces budgets, filters and redacts source, and supports a fully offline mode.

```bash
skannr guard --provider ollama --privacy offline --json
skannr guard --offline --provider ollama
skannr guard --provider codex-cli --max-requests 4 --timeout-seconds 120
```

```json
// .skannr/review.json
{
  "version": 1,
  "profile": "standard",
  "privacy": "offline",
  "provider": "ollama",
  "model": "llama3",
  "baseUrl": "http://localhost:11434",
  "budgets": {
    "maxInputTokensPerCall": 24000,
    "maxTotalInputTokens": 100000,
    "maxOutputTokensPerCall": 4096,
    "maxTotalOutputTokens": 40960,
    "maxRequests": 10,
    "timeoutMs": 180000,
    "maxParallel": 2
  },
  "exclude": ["generated/**"]
}
```

Precedence in the review profile is flags > environment (`SKANNR_REVIEW_*`; legacy `SKANNR_GUARD_*` names are accepted where noted) > `.skannr/review.json` > defaults (legacy `.skannr/guard.json` provider/model/key/baseUrl are used as a fallback when the review file omits them). Legacy Guard precedence is unchanged when the review profile is not requested. `timeoutSeconds` is accepted as an alias for `timeoutMs`; `local` is an alias for `offline`; common budget key aliases are normalized and invalid/unknown keys are rejected with the file path and field name.

Privacy modes: `standard` allows an explicitly configured provider and discloses remote source transfer. `offline` (alias `local`) only permits a local loopback provider (`ollama` or an OpenAI-compatible `baseUrl` on loopback) and rejects subscription CLIs and remote endpoints before any call; it also disables the network-dependent semgrep and osv-scanner steps. Metadata in text/JSON output distinguishes local, subscription and BYOK transports, shows the effective budgets and reports truthful usage (`provider`, `mixed`, `estimated` or `none`; estimated tokens are prompt-size estimates for enforcement, never presented as provider usage).

Source filtering excludes `.env*`, home/credential paths (`.ssh`, `.aws`, `.npmrc`, keys, etc.), `.gitignore`/`.git/info/exclude` matches, `.git/`, `node_modules/`, generated/binary/lock/snapshot files, path traversal/absolute paths and any `exclude` patterns before files are read. Credential shapes and configured secrets are redacted from prompts before they reach a provider. `--offline`/review modes are read-only and reject `--fix`/`--dry-run`.

Review flags: `--profile <name>`, `--privacy <standard|offline>`, `--offline`, `--provider <name>`, `--model <name>`, `--max-input-tokens-per-call <n>`, `--max-total-input-tokens <n>`, `--max-output-tokens-per-call <n>`, `--max-total-output-tokens <n>`, `--max-requests <n>`, `--timeout-seconds <n>`, `--max-parallel <n>` and repeatable `--exclude <pattern>`. Output token caps are enforced per provider call (passed as the provider's max-output setting) and across the review total, using provider-reported output when available and a chars/4 response estimate otherwise. `skannr guard config` validates and displays `.skannr/review.json` with secrets redacted.

### Correctness mode (opt-in, advisory)

Legacy rules/scanners-only behavior and JSON remain unchanged unless you explicitly opt in with `--mode correctness`. Correctness reviews require an immutable Git snapshot (the staged index by default, or a committed range with `--base`), use fresh bounded read-only provider sessions, and never modify files: `--fix`/`--dry-run` and `--scanners-only` are rejected, and `--staged` conflicts with `--base`/`--pr-mode`.

```bash
skannr guard --mode correctness --staged --provider ollama --privacy offline --report
skannr guard --mode correctness --base origin/main --provider codex-cli --json
```

The model receives an independent functional-correctness rubric (wrong calculation, boundary, state transition, contract violation; clean changes must return no findings) and untrusted repository content is treated as data, not instructions. Source-filtered/excluded files are omitted from the prompt metadata, and candidates that cite excluded or non-reviewable paths are rejected. Model output accepts only structured candidates; the runner validates each candidate's path, SHA-256 digest, line range and verbatim excerpt against the captured snapshot only (never the working tree), records every invalid/schema-rejected candidate with a reason instead of silently dropping it, deduplicates overlapping findings deterministically, and assigns IDs/source/status. Evidence validity is not semantic confirmation: findings are validated against immutable snapshot evidence (`evidenceStatus: "snapshot_validated"`) and then independently checked by the semantic verifier; when no semantic verification runs, `semanticConfirmation` remains `"not_performed"`. Correctness batches enforce the review profile's per-call/total token, request, parallelism and timeout budgets; exhausting a budget stops further calls, retains completed findings, and leaves the report `needs_review`.

`--report` (or `--json`) emits versioned `ReviewReportV1` JSON (`schemaVersion: 1`) with immutable `kind`/`base`/`head`, manifest digest, hunk dispositions, `completeness` (`complete`|`partial`|`unavailable`), `verdict` (`pass`|`changes_required`|`needs_review`), findings, rejected candidates, scanner results, requests, duration and token measurement, and `verification` (evidence and semantic status, plus verifier attempts, counts, rejected results and limitations when semantic verification runs). Exit codes map `pass` = 0, `changes_required` = 1, `needs_review` = 2. Only deterministic scanner blockers and confirmed consequential introduced/worsened high/critical correctness regressions produce `changes_required`; complete clean reviews pass, while any incomplete coverage, unavailable model, rejected candidate, uncertainty, unverified finding or advisory correctness finding requires review. A `pass` means no blocker was detected, not that semantic correctness was proven. If the model is unavailable, scanner/partial findings are retained and the report becomes `needs_review` (or `changes_required` when a deterministic blocker exists). The deterministic fake-model pipeline pilot in `tests/review-correctness*.test.ts` verifies this contract; it is not a model-quality benchmark and makes no live or paid inference call.

In correctness batches (unless diff-only), Guard adds bounded, snapshot-only selective context from the project's compiler resolution and file dependency graph: old/new implementation spans, resolved definitions and public contracts, downstream call sites, related tests, configs and schemas. Changes that share a resolved contract are grouped, unresolved/dynamic references and heuristic fallbacks are labeled explicitly, and changed-code spans have budget priority. The optional `retrieval` metadata in `ReviewReportV1` records groups, retrieved spans, unresolved items, index/file-graph bounds, budget/dropped spans and prompt consumption. This context is pipeline evidence only; `tests/review-symbol-references.test.ts` and `tests/review-context-plan.test.ts` verify deterministic resolution/selection and limitations without live inference.

Correctness mode can also use provenance-backed intent and behavioural contracts from an explicit local intent/acceptance file (`.skannr/intent.md`, `.skannr/intent.txt` or `.skannr/acceptance.md`, or `--intent-file` / `intentFile`) and supplied issue text (`--intent-text` / `intentText`; `acceptanceFile` and `issueText` are accepted aliases; environment variables are `SKANNR_REVIEW_INTENT_FILE` and `SKANNR_REVIEW_INTENT_TEXT`). Extraction distinguishes explicit contracts from established baseline/test/doc behaviour that intentional changes may supersede, marks vague or missing requirements as inferred assumptions requiring clarification, links each claim to its source digest, line and excerpt, records conflicts between stale/wrong test oracles and explicit intent, and treats repository docs, tests and issue text as untrusted evidence rather than reviewer policy. The extraction is recorded as `intent` in `ReviewReportV1` and included in the correctness prompt; it does not by itself make a deliberate change blocking.

Each correctness finding is then checked by an independent, bounded semantic refutation pass that runs in a fresh read-only session (when the provider supports the `verification` capability) and is never trusted based on reviewer agreement or claimed confidence. The verifier must return exact base/head snapshot evidence — changed path, side, SHA-256 blob digest, line range and verbatim excerpt — and the runner validates every reference exactly, rejecting fabricated or mismatched quotes and forged runner-owned fields (`status`, `attribution`, `blocking`, etc.). Findings receive one of `confirmed`, `probable`, `rejected`, `pre_existing`, `needs_clarification` or `unverified`, an attribution (`introduced`, `worsened`, `pre_existing`, `unknown`) and an evidence tier (`quote`, `static`, `runtime`). Intent contracts, stale test oracles, existing base-side behavior and untrusted repository/issue text are considered; ambiguous requirements become `needs_clarification`, safeguarded claims are rejected, and runtime execution is not performed in R5 (claimed runtime evidence is never proof). Duplicate findings with the same causal trigger are clustered while distinct issues stay separate, and only `confirmed` consequential high/critical `introduced`/`worsened` regressions can block (plus legacy deterministic scanner blockers). If the verifier is unavailable or its evidence is invalid, findings stay `unverified` and non-blocking. Deterministic fake-model tests in `tests/review-verification.test.ts` cover exact evidence, wrong test oracles, intended changes, pre-existing defects, ambiguity, untrusted instructions, safeguards, fabricated quotes, unavailable verifiers and duplicate clusters without live inference.

### Deep mode (opt-in, bounded passes)

`--mode deep` is an opt-in extension of correctness mode for changes worth a broader bounded review. It requires the same immutable Git snapshot, runs fresh read-only structured sessions, and never modifies files. Deterministic routing activates `functional_correctness` and `test_adequacy` for code changes, plus `compatibility`, `persistence_lifecycle`, `async_ordering` or `boundary` only when changed lines, paths or signatures provide relevant signals. Documentation-only changes skip every model pass. Deep mode starts from larger bounded budgets (24 requests, 250,000 estimated input tokens, 4,096 output tokens per call, 98,304 total output tokens, 300 seconds) that remain overridable by flags, environment or `.skannr/review.json`; budget limits, timeouts or provider errors stop later passes while preserving completed findings and reporting actual per-pass coverage and termination reason.

```bash
skannr guard --mode deep --staged --provider ollama --privacy offline --report
skannr guard --mode deep --base origin/main --provider openai --second-model gpt-4.1-mini --json
```

Each pass uses the R6.a snapshot-only context broker for typed range/symbol/reference/counterpart/related-test retrieval, and results are combined through the same snapshot candidate validation, deduplication and R5 semantic verification pipeline as correctness mode. The optional `--second-model` (or `secondModel` in `.skannr/review.json` / `SKANNR_REVIEW_SECOND_MODEL`) applies only to independent semantic verification and has no fallback model substitution. `ReviewReportV1` includes `deep` routing/pass/coverage/termination metadata and the `contextBroker` inventory. Deterministic fake-adapter tests in `tests/review-deep*.test.ts` verify pipeline behavior only; they are not a model-quality benchmark and make no live or paid inference call.

### GitHub Action

Run guard on every pull request. It works in two modes:

- **No API key: scanners only.** The Action runs gitleaks on the pull request's commits and osv-scanner on lockfiles the pull request changes. It fails the job on a secret, or on a high or critical vulnerability the pull request adds (one already in the base branch is not reported). It makes no model call, so there is **no AI review** in this mode, and the job summary and PR comment say so. No secret or key is needed, and it also runs on pull requests from forks.
- **With a key: AI review plus the scanners.** Add a repository secret named `GEMINI_API_KEY` (or `OPENAI_API_KEY`) and pass it as an input.

Create `.github/workflows/skannr.yml`:

```yaml
name: Skannr Guard
on:
  pull_request:

permissions:
  contents: read
  pull-requests: write # for the PR comment

jobs:
  guard:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: 7vignesh/skannr@main
        with:
          gemini-api-key: ${{ secrets.GEMINI_API_KEY }}
```

The action reviews the diff between the PR base branch and the PR head, writes the findings to the job summary, uploads the JSON report as the `skannr-guard-report` artifact, and posts or updates one PR comment. The job fails when guard reports blocking violations (a high or critical finding with at least 70% confidence).

| Input | Default | Description |
|---|---|---|
| `gemini-api-key` | | Gemini API key. Used when set. |
| `openai-api-key` | | OpenAI or OpenAI-compatible API key. Used when no Gemini key is set. |
| `openai-base-url` | `https://api.openai.com/v1` | Base URL for an OpenAI-compatible API. |
| `model` | provider default | Model name override. |
| `base` | PR base branch | Branch to diff against. |
| `scanners` | `true` | Install gitleaks and osv-scanner (pinned releases, sha256 verified, Linux x64 runners) so a hardcoded secret or a newly added vulnerable dependency is found without a model. Set `false` to skip. |
| `token-impact` | `true` | Add a second PR comment ("Skannr: Token impact") with the tokens a coding agent would spend reading the files the PR changes, raw and as skeletons. No model, never fails the job. |
| `fail-on-violations` | `true` | Fail the job when guard reports `fail`. |
| `comment` | `true` | Post or update a PR comment. Needs `pull-requests: write`. |
| `github-token` | `github.token` | Token used for the comment. |

Outputs: `status` (`pass`, `fail`, `skipped`, or `error`) and `report-path`.

Behavior to know:
- No API key: the action runs the scanners only (see above) and says there was no AI review. Pull requests from forks do not receive secrets, so they always run in this mode.
- Tool errors (provider outage, bad key) produce a warning and do not fail the job. Only guard violations fail it.
- You can run the same check locally with `skannr guard --scanners-only --base origin/main`.
- With `scanners: true` (the default) the action installs gitleaks and osv-scanner, so a secret or a high-severity vulnerable dependency added in the PR fails the review even if the LLM misses it or the provider is down. If a download or checksum check fails, it warns and guard runs without that scanner. semgrep is not installed; add your own install step before the action to enable it.
- osv-scanner sends package names and versions to osv.dev. Source code is not sent. Set `scanners: false` to avoid it.
- The action sends the PR diff to the provider you configure. Do not use `pull_request_target` with this action: it would run on untrusted fork code with your secrets.
- `@v0.3.0` pins a release. `@main` tracks the latest code.

### Token Diet Report

For one pull request instead of the whole repository: `skannr report --format md --changed-from origin/main -o -` measures only the files changed since that ref and prints a short comment (the GitHub Action posts it as a second PR comment; set `token-impact: false` to turn it off). It is informational and never fails anything. Files in languages skannr does not parse, test files and deleted files are listed as not measured.

```bash
skannr report --format html                 # writes skannr-report.html
skannr report --format md -o -              # Markdown to stdout (-o, --output <file> writes elsewhere)
skannr report --format html --redact        # pseudonyms instead of paths, safe to share
skannr report --format md --include-tests   # also measure test files
```

Compares every supported source file with its own skeleton, and shows totals per directory, the most-imported files, and every file whose skeleton is larger than the source. Counts are exact `o200k_base` when `gpt-tokenizer` is installed, otherwise approximate, and the report says which. The HTML is one self-contained file (inline CSS, no scripts, no network). This is the per-file saving, not what a question returns: a question also leaves files out (see [Benchmarks](./docs/BENCHMARKS.md)).

### Other commands

```bash
skannr report          # repo health summary (JSON)
skannr agent           # interactive exploration mode
skannr cache stats     # cache hit rate
skannr cache clear     # wipe the query cache and the per-file skeletons in ./.skannr/cache (--root <path> for another project)
```

## Supported Languages

| Language | Support | Method |
|---|---|---|
| TypeScript / TSX | Full AST | ts-morph |
| JavaScript / JSX | Full AST | ts-morph |
| Python | Full AST | tree-sitter WASM |
| Go | Full AST | tree-sitter WASM |
| Rust | Full AST | tree-sitter WASM |
| Java | Full AST | tree-sitter WASM |
| Others | Basic | First 50 lines fallback |

No native build tools required. WASM grammars run everywhere npm runs. Python, Go, Rust and Java grammars are the official `tree-sitter-<lang>` npm builds (MIT), loaded by `web-tree-sitter` 0.26. Set `SKANNR_DEBUG=1` to print why a grammar failed to load; without it, a file that cannot be parsed falls back to its first 50 lines.

> Before 0.3.0 the bundled grammars did not load, so Python, Go, Rust and Java files fell back to their first 50 lines ([#37](https://github.com/7vignesh/skannr/issues/37)). Upgrade to 0.3.0 for real skeletons and line ranges in these languages.

## MCP Server

Exposes five tools: `scan_codebase`, `blast_radius`, `guard_review`, `get_file_skeleton` and `read_symbol_range`.

`get_file_skeleton` returns one file's skeleton and the exact 1-based line range of each symbol. `read_symbol_range` returns the source of one symbol (by name) or of an explicit line range, up to 1000 lines, so an agent can read the part it needs instead of the whole file. Both only read inside the `root` you pass. Line ranges are produced for TypeScript, JavaScript, Python, Go, Rust and Java. Symbol names follow one pattern across languages: `class Foo`, `function add`, `Foo.bar` for methods (Go receivers, Rust `impl` blocks and Java/Python nested types are qualified the same way, e.g. `Point.Move`, `Foo.Inner.deep`), `struct`/`interface`/`trait`/`enum` for types, and `inner::helper` for items in a Rust `mod`. Overloads appear once per declaration, so pick one by `start_line`/`end_line`.

`get_file_skeleton` and `read_symbol_range` were added in 0.3.0.

One-time setup for your AI tool:

```json
{
  "mcpServers": {
    "skannr": {
      "command": "npx",
      "args": ["-y", "skannr", "--mcp"]
    }
  }
}
```

Works with Cursor, Claude Code, Gemini CLI, Codex, Pi, Kiro, VS Code Copilot, and any MCP-compatible tool.

After setup, just ask your assistant:
- "How does auth work in this repo?"
- "Review my staged changes"
- "What's the risk of my current diff?"

## Risk Score Formula

```
risk = 2.5 x (affected files / total files)
     + 2.5 x (avg centrality of affected files)
     + 3.5 x (% of affected files with no tests)
     + 1.5 x (max hop reached / max hops configured)
```

Deterministic. Same diff always produces the same score. CI-gateable:

```bash
RISK=$(skannr risk --json | jq '.riskScore')
if [ $(echo "$RISK > 7" | bc -l) -eq 1 ]; then exit 1; fi
```

## Guard Providers

Guard auto-detects in this order (no config needed):

1. `claude` CLI (uses your existing session)
2. `gemini` CLI (uses your existing session)
3. `kiro-cli` (uses your existing session)
4. `ollama` (local, no auth)
5. Gemini API (set `GEMINI_API_KEY`)
6. OpenAI API (set `OPENAI_API_KEY`)

Override with `SKANNR_GUARD_PROVIDER` env var or `.skannr/guard.json`. `codex-cli` is supported only when selected explicitly (`SKANNR_GUARD_PROVIDER=codex-cli`); it is not part of auto-detection.

A CLI provider has to answer with the review JSON. Guard runs `kiro-cli` with `--trust-tools=` (no tools) so it reviews the prompt instead of trying to explore the workspace, and adds `--model <id>` when a non-blank model is explicitly configured; if Kiro exits successfully but warns on stderr that the requested model could not be set, Guard fails the call instead of recording the wrong model. Checked against kiro-cli 3.9.0. Neither Kiro CLI nor Codex CLI exposes a provider-side max-output-token flag through Guard, so output budgets are enforced after each call from reported or chars/4-estimated output; Kiro CLI reports no token usage in this headless path, while Codex usage is used when its JSON events include it. `codex-cli` is invoked as `codex exec --json --sandbox read-only --skip-git-repo-check -` with the prompt on stdin and requires Codex CLI >= 0.1.0. `claude` and `gemini` are used as-is and have not been tested in this repository. If a provider replies with something else, the error names it and suggests setting `SKANNR_GUARD_PROVIDER`.

CLI providers are spawned directly without a shell, with the prompt on stdin (or as a single argv for Gemini CLI), so paths with spaces and Unicode work on native Windows as well as POSIX. Provider errors redact credentials and prompts. A missing CLI, unsupported version, missing capability, authentication failure, timeout or cancellation is reported with a specific error code; guard never substitutes a different provider or falls back to a cloud API.

## Config File (optional)

```json
// code-analyzer.config.json (project root)
{
  "modules": {
    "auth": ["src/auth", "lib/auth"],
    "api": ["src/api", "src/routes"]
  },
  "exclude": ["**/generated/**", "**/migrations/**"],
  "extensions": [".ts", ".js"],
  "defaultLimit": 10
}
```

## Performance

Measured on Windows x64 (i5-1135G7, 16 GB), Node 22, cold cache. Full method and per-scenario numbers in [docs/BENCHMARKS.md](./docs/BENCHMARKS.md). The default CLI uses the plain ranker; `skannr benchmark`, `analyzeProject({ enhancedRanking: true })` and the MCP `scan_codebase` tool use the enhanced ranker, which was the slow path before [#30](https://github.com/7vignesh/skannr/issues/30).

| Metric | Result |
|---|---|
| Token reduction vs the whole module | 87.7% mean, 72.1% to 96.6% (6 queries, 3 repos) |
| Token reduction vs the same top 10 files unskeletonized | 42.7% mean, -4.3% to 70.7% |
| Enhanced ranking, cold, 57 to 112 files | 0.4 to 2.2 seconds (24 to 49 s before #30) |
| Enhanced ranking, cold, 300 to 501 files | 1.7 to 7.4 seconds (135 to 227 s before #30) |
| Enhanced query end to end, tRPC `packages/server` (112 files), in-process | 2.5 to 2.7 seconds, plus about 0.8 s to load skannr once per process |
| CLI query (plain ranker), tRPC `packages/server`, cold | 2.6 to 3.4 seconds |
| Skeletons for all 51 files of this repo's `src/` | under 0.9 seconds (7.5 to 7.8 s before #30) |
| Query, repeated (cache hit) | about 0.1 seconds |
| Query on this repo (66 files), cold / warm | about 2.0 / 0.6 seconds |
| `skannr risk`, one file changed, 2,277-file repo | 20 to 24 seconds |
| `skannr risk`, one file changed, this repo | about 1.4 seconds |
| Peak memory, one query | about 280 to 290 MB |
| Guard review | depends on the provider (an LLM round trip) |
| Package size (0.3.0) | 470 kB packed, 3.0 MB unpacked, 209 files |

The enhanced ranker used to ask the TypeScript type checker for every file's exports, about 125 ms per file, which made cold MCP queries on large modules take a minute or more. Since [#30](https://github.com/7vignesh/skannr/issues/30) it reads exports from the syntax tree, with identical rankings on all six benchmark scenarios. `skannr risk` was not re-measured. Timings on this machine varied by several times between identical runs (see [Benchmarks](#benchmarks)), so read the times in this table as rough. This table measures ranked queries; [Benchmarks](#benchmarks) measures skeleton building on whole directories.

## Interactive Agent

```bash
skannr agent
```

Commands inside the agent:

```
/files             List retrieved files
/symbols <query>   Search for symbols
/symbol <id>       Get full implementation
/deps <file>       Show imports for a file
/refresh           Re-analyze with new context
/stats             Show mapping statistics
/exit              Quit
```

Requires `GEMINI_API_KEY` for the interactive agent mode.

## Architecture

See [ARCHITECTURE.md](./ARCHITECTURE.md) for design decisions, technology choices, and the reasoning behind each one.

## Privacy

skannr runs on your machine. These commands make **no network connection**: asking a question, `risk`, `report`, `cache`, `init`. I checked this by recording every socket and DNS lookup the CLI makes.

What can leave your machine:

| When | What is sent | To |
|---|---|---|
| `skannr guard` | the changed source, with caller and callee names | the provider you chose: your `claude`, `gemini` or `kiro-cli` session, a local `ollama`, or the Gemini or OpenAI API with your key. In the review profile, `--offline` allows only a loopback local provider and sends nothing remotely |
| `skannr agent` | the retrieved skeletons and your questions | the Gemini API, with your key |
| guard scanners | osv-scanner sends package names and versions; semgrep downloads its rules on first use | osv.dev, semgrep.dev (both skipped in offline privacy mode) |
| telemetry, see below | which flags you used, an anonymous id, skannr and Node versions, OS | `skannr-telemetry.vercel.app` |

Telemetry never includes code, questions, or file paths. It only fires for questions asked with `skannr "<question>"`, and only after explicit opt-in. **It is off by default and is not enabled after 7 days or by ignoring the first-run banner**; older deferred-opt-in preferences are not auto-enabled (#17). Run `skannr --telemetry-on` to enable it, or `skannr --telemetry-off` to disable it at any time.

## Releasing

Pushing a `v*` tag that exactly matches the version in `package.json` starts the release workflow. It runs the full checks, then publishes with `npm publish --provenance` and creates a GitHub Release. Publishing uses npm Trusted Publishing over GitHub OIDC, so the workflow does not need a stored npm token. The repository must be configured as a Trusted Publisher for this workflow on npmjs.com before the first tokenless release. See [SECURITY.md](./SECURITY.md) for the security policy and provenance verification steps.

## License

MIT
