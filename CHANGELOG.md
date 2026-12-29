# Changelog

All notable changes to skannr. Versions follow [semver](https://semver.org/).

## Unreleased

### Added

- **Guard snapshot-scoped context broker (R6.a, [#128](https://github.com/7vignesh/skannr/issues/128)):** typed read-only requests for ranges, symbols, references, old/new counterparts and related tests answered only from the captured immutable snapshot manifest/blobs. Every path and line range is validated against the snapshot, unsafe/out-of-scope paths are rejected explicitly, hops/requests/bytes/time are bounded, repeated requests are detected without double-charging, no shell or arbitrary command execution is used, and budget exhaustion preserves completed results with an exact unresolved inventory and termination reason.
- **Guard opt-in deep review mode (R6.b, [#127](https://github.com/7vignesh/skannr/issues/127)):** `--mode deep` runs bounded heuristic-routed read-only passes (`functional_correctness`, `compatibility`, `persistence_lifecycle`, `async_ordering`, `boundary`, `test_adequacy`) over the immutable snapshot, using the R6.a snapshot context broker, the R3 candidate validation/deduplication schema and the R5 semantic verifier. Deep mode starts from bounded deep budgets (`24` requests / `250k` estimated input tokens / `300s`) that remain overridable by flags, environment and `.skannr/review.json`; documentation-only changes skip all model passes, budgets/time/provider errors preserve completed findings and record actual per-pass coverage and termination reason, and an optional explicit `--second-model` (or `secondModel`/`SKANNR_REVIEW_SECOND_MODEL`) is used only for semantic verification with no fallback. `ReviewReportV1` records deterministic routing/coverage in `deep` and the broker inventory in `contextBroker`; deterministic tests demonstrate pipeline behavior only, not model-quality improvement.
- **`skannr update`** checks the npm registry for a newer version. A global npm install updates itself; `npx` and project-local installs print the correct update command instead of modifying another installation. `skannr update --check` only checks.
- **Guard correctness intent contracts (R5.a, [#122](https://github.com/7vignesh/skannr/issues/122)):** optional provenance-backed intent from an explicit local intent/acceptance file or supplied issue text, linked to snapshot docs, tests, schema/config and baseline behaviour. Explicit contracts, established behaviour subject to intentional change, and inferred assumptions requiring clarification are distinguished; wrong/stale test-oracle conflicts and ambiguous requirements are reported, and repository/issue text is never treated as reviewer policy.
- **Guard semantic verification (R5.b, [#130](https://github.com/7vignesh/skannr/issues/130)):** independent bounded verifier that refutes correctness findings against requirements, safeguards and previous behaviour using exact base/head snapshot evidence (path, side, blob digest, line range, verbatim excerpt). Structured statuses (`confirmed`/`probable`/`rejected`/`pre_existing`/`needs_clarification`/`unverified`), attribution (`introduced`/`worsened`/`pre_existing`/`unknown`) and quote/static/runtime tiers are reported; forged verifier status/confidence is rejected, fabricated or mismatched quotes and unavailable verifiers stay unverified, causal duplicates are clustered without merging distinct issues, and only confirmed consequential introduced/worsened high/critical regressions block alongside legacy deterministic scanners. Runtime tiers are not executed in R5.

## 0.3.1

### Added

- **`skannr hooks install | uninstall | refresh`**: opt-in `post-commit` and `post-checkout` hooks that re-skeletonize the files a commit or branch checkout changed, in the background, so `.skannr/cache` is warm. They never block or fail git, and they keep existing hook content. Uninstall restores it byte for byte. Hooks are found with `git rev-parse --git-path hooks`, so `core.hooksPath` and worktrees work ([#66](https://github.com/7vignesh/skannr/issues/66)).
- `npm run bench:tools -- --baseline <old results.json>` prints a before/after timing table.
- **Cross-platform GitHub Actions CI** tests Node 20 and 22 on Ubuntu, macOS, and Windows, with a single `ci-ok` gate for branch protection. The workflow runs typechecking, build, the full test suite, package checks, and CLI smoke tests.
- **Tokenless npm releases** publish from `v*` tags through npm Trusted Publishing (GitHub OIDC) with provenance, after checking the tag and `package.json` version match. A GitHub Release is created after a successful publish.
- `SECURITY.md` documents the local-first security model, private vulnerability reporting, and npm provenance verification.

### Fixed

- **Cached queries no longer print a "Cache hit" message to stdout**, so repeated `--json` and `--format markdown` reports stay parseable without `--skip-cache`. Cache reads and writes are unchanged ([#41](https://github.com/7vignesh/skannr/issues/41)).
- **The first-run telemetry banner goes to stderr instead of stdout**, keeping `--json` and `--format markdown` output free of the notice ([#39](https://github.com/7vignesh/skannr/issues/39)).
- **`skannr agent` starts interactive chat instead of exiting with a missing-question error.** It also forwards `--question`, `--interactive`, `--limit`, `--model` and `--api-key` to the standalone agent CLI ([#44](https://github.com/7vignesh/skannr/issues/44)).
- **Skeletons no longer contain the checkout's absolute path,** and their size no longer depends on where the project is checked out. A type declared in the same file printed as `import("<absolute path>/file").Name` ([#28](https://github.com/7vignesh/skannr/issues/28)).
- **Skeletons print TypeScript types as the source wrote them.** Imported unions and intersections no longer collapse to `any`, and `| null` / `| undefined` are kept. Over skannr's own `src/`: 6 named types printed as `any` became 0, and 48 of 49 nullable annotations losing the null became 0 ([#29](https://github.com/7vignesh/skannr/issues/29)).
- **A question containing `[`, `(`, `?`, `+` or another regular-expression character no longer exits with `Invalid regular expression`.** Both rankers now match the question's punctuation literally, and drop sentence punctuation (`? ! . , ; :` and quotes) from the ends of words, so `work?` still matches `work` ([#38](https://github.com/7vignesh/skannr/issues/38)).

### Changed

- **The enhanced ranker and skeleton building no longer build the TypeScript type checker per file** ([#30](https://github.com/7vignesh/skannr/issues/30)). This affects the MCP `scan_codebase` tool, `skannr benchmark`, and `analyzeProject({ enhancedRanking: true })`. Cold ranking on the six benchmark scenarios went from 24-227 s to 0.4-7.4 s, with identical results. Skeletons for this repository's `src/` went from about 7.5 s to under 1 s, with byte-identical output.
- Skeleton cache entries from 0.3.0 are rebuilt once: the TypeScript adapter version is now `ts-3`.

### Removed

- **Breaking (CLI): `skannr guard --no-cache` is removed.** It never had an effect: guard has no symbol cache, and the CLI read the wrong property. Passing it is now an `unknown option` error instead of being silently ignored ([#43](https://github.com/7vignesh/skannr/issues/43)).

## 0.3.0

### Added

- **`skannr skeleton <file>`** prints one file's skeleton and the exact 1-based line range of every symbol (`--json`, `--no-cache`, `--root`). Skeletons are cached per file in `.skannr/cache/<sha256>+<adapter version>.json`. Every read re-hashes the file, so an edit or a new skeleton format is a cache miss without git hooks ([#51](https://github.com/7vignesh/skannr/issues/51)).
- **MCP tools `get_file_skeleton` and `read_symbol_range`**, alongside `scan_codebase`, `blast_radius` and `guard_review`. `read_symbol_range` returns one symbol by name, or an explicit `start_line`/`end_line` range, capped at 1,000 lines. Both tools only read inside the `root` you pass, with symlinks resolved ([#51](https://github.com/7vignesh/skannr/issues/51)).
- **Line ranges for Python, Go, Rust and Java**, named like the TypeScript ones: `class Foo`, `function add`, `Foo.bar`, `Point.Move` for Go receivers, `impl Display for Point`, `function inner::helper` for Rust modules ([#52](https://github.com/7vignesh/skannr/issues/52)).
- **`skannr report --format md|html`, the Token Diet Report.** It compares every source file with its skeleton per directory, and lists the most-imported files and every file whose skeleton is larger than its source. Options: `--redact` replaces names and paths with pseudonyms, `--include-tests`, and `-o <file>|-`. Counts are exact `o200k_base` when `gpt-tokenizer` is installed, otherwise labelled approximate. The HTML is one self-contained file ([#54](https://github.com/7vignesh/skannr/issues/54)).
- **`skannr init`** detects Claude Code, Cursor, Kiro, VS Code Copilot, Gemini CLI, Codex and Pi, and wires up the MCP server, the guard pre-commit hook and `.skannr/rules.json`. For each agent it also writes a routing block between `<!-- skannr:start -->` and `<!-- skannr:end -->` in `CLAUDE.md`, `AGENTS.md`, `GEMINI.md` or `.cursor/rules/skannr.mdc`. The block tells the agent to read files under about 120 lines directly and to use `get_file_skeleton` plus `read_symbol_range` on larger ones. Codex config is written as TOML (`[mcp_servers.skannr]`). A global `skannr-mcp` is preferred over `npx`. Files skannr cannot edit safely are reported with a snippet to paste. These include JSON with comments, invalid TOML and unbalanced markers ([#7](https://github.com/7vignesh/skannr/pull/7), [#53](https://github.com/7vignesh/skannr/issues/53)).
- **`skannr demo`** runs guard on a throwaway repo with a planted bug ([#8](https://github.com/7vignesh/skannr/pull/8)).
- **GitHub Action** (`action.yml`) runs guard on pull requests ([#10](https://github.com/7vignesh/skannr/pull/10)).
- **guard:** optional gitleaks, semgrep and osv-scanner findings merged into the review; `--base` and `--no-scanners` ([#13](https://github.com/7vignesh/skannr/pull/13)). Each LLM finding's quoted evidence is checked against the file, and findings with no matching quote are dropped ([#12](https://github.com/7vignesh/skannr/pull/12)).
- **`skannr cache clear`** also removes the per-file skeleton entries (`--root <path>` for another project).
- **Benchmarks:** `npm run bench:tokens`, `npm run bench:tools` (scripted, zero-LLM tool-call comparison), `npm run bench:eval` (LLM accuracy harness; not run yet), and `skannr benchmark --scenarios`. Method and results are in [docs/BENCHMARKS.md](./docs/BENCHMARKS.md).

### Fixed

- **Python, Go, Rust and Java files are skeletonized.** In 0.2.4 the bundled grammars never loaded with `web-tree-sitter` 0.26, so these files came back as their first 50 lines ([#37](https://github.com/7vignesh/skannr/issues/37)). The grammars are replaced with the official `tree-sitter-<lang>` npm builds (MIT, licenses in `dist/languages/grammars/THIRD_PARTY_LICENSES.md`). Set `SKANNR_DEBUG=1` to see why a grammar fails to load.
- **The token-reduction figure is measured.** The hardcoded `96.5%` fallback is gone, and the human and Markdown output was 100 times too small ([#14](https://github.com/7vignesh/skannr/issues/14)). Output now says "N% fewer/more tokens than the raw files", or nothing when nothing was measured ([#50](https://github.com/7vignesh/skannr/issues/50)).
- **`skannr --version` and the MCP server report the package version.** 0.2.4 printed `0.1.4` and announced MCP version `0.1.1`.
- **The published package contains only `dist/`, `README.md`, `CHANGELOG.md`, `LICENSE` and `package.json`.** The 0.2.4 tarball also shipped `src/`, `ARCHITECTURE.md`, `tsconfig.json`, `jest.config.js` and `.eslintrc.js`, and had no `LICENSE` file.
- guard no longer skips body-only changes to an exported function declared on line 1 ([#11](https://github.com/7vignesh/skannr/pull/11)).

### Changed

- **The cache moved from `.code-analyzer-cache` to `.skannr/cache`.** `skannr init` adds `.skannr/cache` to `.gitignore`, and nothing else. You can delete an old `.code-analyzer-cache` directory.
- The question flow and MCP `scan_codebase` wait for the tree-sitter grammars to load before answering, so non-TypeScript results are deterministic.
- New runtime dependency: `smol-toml` (BSD-3-Clause, no dependencies), used for the Codex config.
