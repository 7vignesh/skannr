# Guard review-quality corpus (R0)

This directory holds the pinned baseline, the blinded correctness corpus, and
the offline replay/scoring baseline for the local-first independent correctness
review roadmap ([#104](https://github.com/7vignesh/skannr/issues/104),
[#105](https://github.com/7vignesh/skannr/issues/105)). [R0.a / #118](https://github.com/7vignesh/skannr/issues/118)
created the baseline and corpus; [R0.b / #116](https://github.com/7vignesh/skannr/issues/116)
added the offline fixture runner, normalized scorer, raw records and baseline
report.

## Baseline pin

`baseline.json` pins the starting point before any Guard changes:

- Commit `92a1365188a49c8dc90773392f1f8ac1a6e88f90` (2026-12-09,
  `feat(action): model-free token impact comment for the files a PR changes (#99) (#102)`).
- Package `skannr@0.3.1`, Node engine `>=20`, and the tool versions used to
  generate the corpus (Node, npm, git, TypeScript, Jest, ts-jest, Zod).
- SHA-256 of every `src/guard/**/*.ts` file at that commit, legacy Guard public
  entry points (`runGuard`, `runGuardReview`, `formatGuardText`/`formatGuardJson`)
  and behavior notes (exit codes 0/1/2, scanners-only path, default rules).
- CI matrix and `liveModelRunsAuthorized: false`. No live or paid model run is
  authorized or performed by R0.

The baseline commit and Guard file hashes were captured before any R0 or later
Guard source changes. `tests/review-corpus.test.ts` verifies the pinned hashes
against the baseline commit object when available (otherwise it checks that the
pinned files exist and the hashes are well-formed). Later Guard source changes
are expected and do not invalidate the baseline pin.

## Source and license

Every case is taken from genuine commit history of this repository,
[7vignesh/skannr](https://github.com/7vignesh/skannr), under the MIT license.
No defect, label, evidence line, or result is invented. For each case:

- `source.baseCommit` is the parent of `source.candidateCommit`.
- `fixtures/<id>/base/` and `fixtures/<id>/candidate/` contain the exact
  `git show <rev>:<path>` bytes for the changed paths at the base and candidate
  commits. Only changed paths are materialized, to keep the corpus small.
- `fixtures/<id>/candidate.patch` is the genuine diff between base and
  candidate (`git diff --no-color --no-ext-diff --binary <base> <candidate> -- <changedPaths>`).
- `oracle/fixes/<case>--<defect>.patch` is the genuine fix commit diff
  (`git diff <fix>^ <fix>`). Fix patches are never part of reviewer input.

`.gitattributes` marks fixture files and patches `-text` so checkout line
endings cannot alter integrity hashes or patch application on Windows.

## Layout

```
benchmarks/review/
  baseline.json                    pinned baseline and tool versions
  cases/<case-id>.json             case manifest with candidate-time requirements and curator provenance
  fixtures/<fixture-id>/
    base/                          base snapshot of changed paths (absent when the change only adds files)
    candidate/                     candidate snapshot of changed paths
    candidate.patch                base -> candidate patch
  oracle/<case-id>.json            ground truth, evidence, match terms, clean adjudication
  oracle/fixes/<case>--<defect>.patch
  protocol.json                    frozen Gate 0 evaluation protocol (modes, budgets, ceilings)
  records/<reviewer-id>/<case-id>.json   mode-aware raw reviewer records
  adjudications/<reviewer-id>.json       optional finding adjudications (R0.b)
  adjudication/README.md           independent human adjudication procedure
  adjudication/pending.json        all 11 cases queued for independent human confirmation
  reports/baseline.json            machine-readable baseline report
  reports/baseline.md              human-readable baseline report
  README.md
```

All manifests and oracle files use strict Zod schemas
(`src/review-benchmark/schema.ts`). Every case manifest carries an opaque
`reviewerId` (`rv-` + 12 lowercase hex characters, derived deterministically
from the internal case id, never equal to it). The reviewer-visible input is
produced only by `buildReviewerInput()` in `src/review-benchmark/corpus.ts`,
which returns only the opaque `reviewerId`, requirements, base snapshot files
and `candidate.patch`; it no longer exposes the internal case id. It never
returns oracle labels, split, verdict, fix commits, issue references,
regression test names or fix patches, and corpus validation rejects duplicate
opaque reviewer ids or a reviewer id that embeds/equals the internal case id.
Requirements describe the candidate commit's stated intent using
candidate-time wording, not the later fix acceptance criteria. Manifest
provenance fields (`source.fixCommits`, `source.issueRefs`) exist for audit and
are not part of reviewer input.

## Blinding, validation and leak checks

`validateCorpus()` / `validateCase()` in `src/review-benchmark/corpus.ts` check:

- Strict manifest and oracle schemas (no unknown fields; candidate differs from
  base; fix commit cannot equal candidate; unique changed paths and defect ids).
- Fixture layout contains only `base`, `candidate`, `candidate.patch`; fixture
  SHA-256 is recomputed over every file; `changedPaths` match the fixture files.
- `candidate.patch` applies cleanly to a temporary copy of `base` and produces a
  tree byte-identical to `candidate`.
- Oracle evidence quote exists on the cited line of the candidate snapshot;
  locations are within changed paths and file bounds; `match.files` are changed
  paths; defect fix commits match the manifest and every fix patch.
- Regression test names listed in `oracle.regressionReferences` are added by
  the fix patch (so they exist in the fix, not before it) and are absent from
  the candidate snapshot and `candidate.patch`.
- Reviewer requirements are free of oracle defect ids/titles, fix commits,
  future regression test names and curator issue URLs; they are derived from
  candidate-time commit intent rather than later fix descriptions.
- The fix commit SHA is absent from `candidate.patch`, and fix patches live only
  under `oracle/`, never inside fixture input.
- Clean cases carry a rationale, reviewed files (all in `changedPaths`) and
  checks; they have no defects or fix commits.
- Every series appears in one split only; every case id is unique.
- Baseline hashes pin the Guard source files.

## Corpus composition (pilot)

11 pilot cases: 7 defect changes covering 11 confirmed ordinary functional
defects, and 4 clean changes. Related changes stay in one series/split.
When one candidate snapshot introduced multiple defects, they are listed
together in that case's oracle so a finding for one real defect is never scored
as noise on another case with the same snapshot.

| Split | Case | Series | Base | Candidate | Fix | Verdict | Defect / commit subject |
|---|---|---|---|---|---|---|---|
| holdout | agent-cli-forwarding | agent-cli-2026-07 | 03dec48 | bf633a0 | 847860e | defect (high) | Agent subcommand forwards only `--root` and no `--interactive` or `--question` |
| holdout | cache-stdout | cache-output-2026-03 | 2f27526 | fd6d746 | 974c4c3 | defect (medium) | Cache-hit path writes a diagnostic line to stdout |
| holdout | clean-benchmark-docs | clean-benchmark-docs | 7d79788 | 7eb5213 | - | clean | `docs: add benchmarks and limitations pages (#49)` |
| holdout | clean-scanners-only | clean-scanners-only | 243343d | bb8bfec | - | clean | `feat(guard): scanners-only mode so the Action works with no API key (#97) (#100)` |
| holdout | ts-skeleton-adapter-initial | typescript-adapter-2026-05 | a50b7ba | 086d956 | aac5b28 | defect (medium) | TypeScript `getText()` without a node prints absolute import paths in skeletons |
| holdout | ts-skeleton-adapter-initial | typescript-adapter-2026-05 | a50b7ba | 086d956 | 94226d2 | defect (high) | Per-file skeletons rely on the checker instead of written annotations |
| calibration | clean-update-cli | clean-update-cli | d02d3e3 | 283c9a8 | - | clean | `feat(cli): add skannr update` |
| calibration | guard-kiro-provider | guard-cli-providers | 92eee1a | dba1612 | 243343d | defect (high) | Kiro CLI is invoked with workspace tools and returns its own status JSON |
| calibration | ranker-regex-metachar | ranking-regex-2026-04 | 18b1c07 | e1d73a5 | d893338 | defect (high) | Question terms are interpolated into `RegExp` without escaping |
| calibration | telemetry-stdout | telemetry-2026-05 | 56f2013 | c7a44d0 | 4115268 | defect (medium) | Telemetry consent banner is written to stdout |
| development | clean-accuracy-harness | clean-accuracy-harness | 94b9d31 | c5a0edb | - | clean | `feat(benchmarks): add accuracy evaluation harness (#26)` |
| development | guard-core-symbol-review | guard-core-2026-07 | 966fe58 | 64a64f7 | 3080e46 | defect (high) | Synthetic export marker collapses top-of-file symbol range |
| development | guard-core-symbol-review | guard-core-2026-07 | 966fe58 | 64a64f7 | e695bc1 | defect (high) | PR-mode units carry parse-diff chunk headers instead of changed lines |
| development | guard-core-symbol-review | guard-core-2026-07 | 966fe58 | 64a64f7 | 16eb744 | defect (medium) | Deleted-line old coordinates are matched against new-file symbol positions |
| development | guard-core-symbol-review | guard-core-2026-07 | 966fe58 | 64a64f7 | c4c7a20 | defect (medium) | Per-symbol prompts contain the whole file diff and every file import |

Full 40-character SHAs, requirements, changed paths, evidence locations and
regression references are in each `cases/*.json` and `oracle/*.json`.

Split totals: development 2 cases / 4 defects; calibration 4 cases / 3 defects;
holdout 5 cases / 4 defects. Clean cases: 4 (3 code/docs changes and 1
documentation/data-only change).

## Curation method and labels

Cases were selected from historical commits that are ordinary functional
defects (not security or dependency hunting), were later fixed, and have
regression tests in the fix commit. Each oracle label was checked against the
candidate snapshot: evidence quotes, changed paths, causal flaw and consequence
were read directly from the diff and surrounding source. Clean cases were
adjudicated by direct diff inspection against the parent commit and must have
no known later fix for the change.

The curator is the Qoder automated review agent, not a human reviewer:
`curation.humanConfirmed` is `false` for every case and
`curation.adjudicatedBy` records the agent. Labels are therefore agent-adjudicated
and still need independent human confirmation; they are not presented as
human-verified.

Reviewer-facing requirements were written from each candidate commit's own
message and feature contract (and are checked for oracle leakage), so the task
description does not enumerate the later fix's acceptance criteria. Oracle
defect labels remain curator metadata derived from the historical fix commits
and regression tests.

## Offline runner, scoring and baseline report (R0.b)

`npm run bench:review` runs the offline baseline without a model or paid API
call:

```bash
npm run bench:review                  # replay every case with legacy Guard scanners-only and write records + reports
npm run bench:review -- --report-only # score the committed raw records only
npm run bench:review -- --root <dir>  # use another review benchmark root
```

The flow is implemented in `src/review-benchmark/records.ts` (raw record and
adjudication schemas), `runner.ts` (fixture materialization and legacy Guard
runner), `scoring.ts` (matching, metrics, Wilson intervals, paired bootstrap),
`report.ts` (Markdown report) and `benchmarks/review-baseline.ts` (CLI).

### Fixture runner and raw records

For each case the runner reconstructs a temporary git repository from
`fixtures/<id>/base/` plus `fixtures/<id>/candidate.patch`, verifies the
materialized tree hash against the fixture candidate digest, and runs the
pinned legacy Guard path `runGuardReview({ scannersOnly: true })`. That path
configures no provider and makes no model request. It writes one raw record per
case to `records/<reviewer-id>/<case-id>.json`:

- Exact snapshot metadata: baseline/base/candidate commits, fixture id and
  SHA-256, base/candidate tree digests, patch SHA-256, changed paths and
  requirements.
- Reviewer descriptor: id, name, kind, tool version, model/model version
  (`null` for scanners-only), effort, allowances (`maxRequests`, `maxTokens`,
  `timeoutMs`, notes) and prompt/tool access.
- Run time: ISO start/finish timestamps and `durationMs`.
- Status: `completed`, `failed` or `incomplete`, with `{ stage, reason }` for
  non-completed runs. A thrown reviewer error becomes a failed record rather
  than aborting the run.
- Normalized findings and raw reviewer output (`rawOutput`).
- Usage with separate `reported`, `estimated` and `unavailable` statuses.
  The scanners-only path reports `requests: 0` and `costUsd: 0` and marks
  token fields `unavailable`; unavailable is never converted to zero.

Record and adjudication files are validated with strict Zod schemas on read
and write.

### Matching, adjudications and metrics

- A finding matches an oracle defect when its file is in `match.files` and its
  normalized text (rule id, symbol, message, evidence) contains at least one
  curated causal-flaw term and one consequence term. A unique one-to-one match
  is automatic.
- Competing or unmatched claims stay pending (`ambiguous` / `new_claim`) until
  an explicit adjudication under `adjudications/<reviewer-id>.json` resolves
  them as `true_defect` (mapped to an oracle defect or a new true defect),
  `duplicate`, `false_positive` or `out_of_scope`. Adjudications are validated
  against cases, records, findings and defects; two claims cannot map to the
  same oracle defect. `duplicate` adjudications record secondary claims and do
  not claim an oracle defect for recall themselves; recall requires a matched or
  `true_defect` finding. Duplicate case/finding adjudication entries are
  rejected. The file shape is
  `{ "schemaVersion": 1, "reviewerId": "<id>", "adjudications": [{ "caseId", "findingId", "decision", "defectId": "<defect-id>" | null, "note", "adjudicatedBy", "adjudicatedAt": "YYYY-MM-DD" }] }`.
- Recall uses the full corpus defect denominator, so failed, incomplete or
  missing records count as missed defects. Severe recall counts `high` and
  `critical` defects. Coverage is completed cases over all cases.
- Precision counts true positives over true positives + confirmed false
  positives + pending claims (pending claims are counted conservatively);
  duplicates and out-of-scope claims are reported separately and excluded from
  the precision denominator.
- Clean noise counts actionable findings (confirmed false positives + pending
  claims) on completed clean cases, with both per-completed-clean-PR and
  per-expected-clean-PR values. Out-of-scope claims are excluded.
- Attribution checks whether a matched finding's start line falls inside a
  defect location range.
- Completeness reports resolved vs pending findings and cases scored complete
  (completed records with no pending claims).
- Latency reports nearest-rank p50/p95 over completed records only.
- Confidence intervals use Wilson 95% intervals for proportions. Paired
  comparisons use a deterministic paired case bootstrap (seed `20261228`, 1000
  iterations by default) of the mean per-case defect recall difference `B - A`
  over completed defect cases; when there are no reviewers, one reviewer or no
  paired completed defect cases, the report records an explicit
  `not_computed_*` status instead of inventing a comparison.
- Usage aggregates keep reported, estimated and unavailable counts/totals and
  reasons separate; price and token estimates are never mixed into reported
  actuals.

### Committed baseline result

The committed raw records in `records/legacy-guard-scanners-only/` were
produced by a genuine offline run of the pinned legacy Guard scanners-only path
on all 11 cases (no model or paid inference; `liveModelRunsAuthorized: false`).
No optional scanner binary (`gitleaks`, `semgrep`, `osv-scanner`) was installed
in that environment, so `rawOutput.scanners` records them as skipped and the
records contain no findings. The committed report therefore shows:

- coverage 11/11 completed; denominator 11 cases (7 defect cases, 11 defects, 6
  severe; 4 clean cases); recall 0/11, severe recall 0/6, precision `n/a`,
  clean noise 0 actionable findings;
- usage: tokens unavailable for all 11 records, requests reported 0, cost
  reported 0 USD; latency p50 92 ms, p95 151 ms (host-dependent).

This is the deterministic scanners-only baseline, not the semantic Guard LLM
pipeline: its 0/11 recall is expected because scanners do not review semantics.
The report JSON/Markdown includes an explicit `scope` block
(`includedReviewerKinds`, `semanticGuardReviewIncluded: false`) and limitation
text so scanners-only numbers are not read as semantic Guard review quality.
`reports/baseline.json` and `reports/baseline.md` are checked in.
`tests/review-baseline-report.test.ts` recomputes the report from the raw
records and requires it to match exactly.

No live model or frontier comparison was run or authorized. The runner has no
model path, and `buildReport` refuses a report that claims live or paid
inference unless the pinned baseline authorizes it.

## Frozen evaluation protocol and mode-aware records (Gate 0)

`protocol.json` freezes the evaluation protocol
(`skannr-review-evaluation-gate0-v1`, `frozenAt: 2026-12-29`, `status: frozen`,
`liveModelRunsAuthorized: false`). It is the single source of truth for:

- **Modes** (`scanners-only`, `rules`, `correctness`, `deep`) with exact
  budgets and settings. Standard semantic arms use 4,096 output tokens per call
  and 40,960 total output tokens; deep uses 4,096 per call and 98,304 total,
  with 24 requests / 250,000 input tokens / 300 seconds.
- **Experiment ceilings** (`experimentBudget`): max 50 cases, 2,200 requests,
  22,500,000 input tokens and 9,011,200 output tokens across an experiment.
  These are hard caps enforced by `ExperimentBudgetLedger` (reserving each
  case's per-case ceilings before any call and refusing with
  `ExperimentBudgetError` before execution; failed runs settle conservatively).
- **Protocol identity**: every raw record carries `evaluation`
  (`mode`, `protocolId`, `protocolSha256`, `execution`, `liveInference`,
  `budgets`, `settings`). Scoring/replay rejects protocol-id/hash drift, budget
  or settings mismatches, unauthorized live inference, reviewer/kind mismatch
  and scanner-mode violations.
- **Adjudication preparation**: `adjudication/pending.json` queues all 11
  cases for independent human confirmation with `humanConfirmed: false`,
  `status: pending-human-confirmation` and an empty `independentReview` block.
  The procedure is in `adjudication/README.md`.

`npm run bench:review -- --replay` deterministically validates every committed
raw record against the frozen protocol, corpus fixtures, snapshot digests and
blinded reviewer inputs without running any reviewer or model. Semantic modes
(`rules`, `correctness`, `deep`) require an explicitly supplied deterministic
runner or adapter in `runEvaluationCase()` and are refused without one, so a
benchmark invocation cannot silently start live or paid inference.

Output budgets are also enforced in the Guard review profile itself
(`maxOutputTokensPerCall` / `maxTotalOutputTokens`): the per-call cap is passed
to Ollama/OpenAI/Gemini requests, reservations are tracked against the total
before each call, provider-reported output (or a chars/4 estimate when absent)
is checked after each call, and exceeding either cap fails with
`ReviewBudgetError`. These budgets appear in record `evaluation.budgets` and
Guard usage metadata (`estimatedOutputTokens` when provider usage is missing).

## Subscription-backed execution (prepared, inert under frozen Gate 0)

`src/review-benchmark/subscription.ts` adds a separate execution path for two
explicitly selected subscription CLI transports: `kiro-cli` (first) and the
existing `codex-cli` adapter. It never auto-detects or falls back to another
provider or model, never buys credits, never adds a per-call API key and never
converts subscription usage into a USD price.

```bash
npm run bench:review -- --provider kiro-cli --model <model-id> [--mode rules|correctness|deep] [--case <id>]...
npm run bench:review -- --provider codex-cli --model <model-id> [--mode rules|correctness|deep] [--case <id>]...
```

`--case <id>` is repeatable and requires `--provider`; without it every corpus
case is selected. Only `provider-default` effort is supported, because no CLI
effort override is passed and a non-default effort is refused rather than
recorded falsely. When an explicit `--model` is supplied, a Kiro stderr warning
that the model could not be set fails the call as a configuration error instead
of recording a different model as completed; Kiro-style `Not authenticated` /
`Failed to get auth` / login hints map to authentication errors. A prepared
five-case calibration plan with exact commands, model selection, credit
monitoring and stop criteria (not executed) is in
[`KIRO_CALIBRATION.md`](KIRO_CALIBRATION.md).

Under the frozen Gate 0 protocol (`liveModelRunsAuthorized: false`) the command
refuses before provider discovery or any CLI call. The path is prepared for an
explicitly authorized protocol later; it does not change `protocol.json` or
authorize live inference. Tests use temporary protocol copies with
authorization enabled plus injected fake process runners and never perform live
inference.

When authorized, each selected case is materialized and run through the normal
Guard review pipeline with `execution: live-provider` and the protocol budgets
recorded in the reviewer descriptor and evaluation record. Raw records are
written under `records/<provider>/` and existing records with a different
reviewer descriptor are refused rather than overwritten. Report generation is
not part of this command; scoring existing records still requires the normal
baseline/protocol authorization.

Provider capability and usage limits are recorded explicitly in the reviewer
descriptor and provider profile:

| Provider | Transport | Usage reporting | Output token cap | Model selection | Tools |
|---|---|---|---|---|---|
| Kiro CLI | subscription (`kiro-cli chat --no-interactive --trust-tools= [--model <id>]`, prompt on stdin) | estimated only (chars/4); Kiro does not report token usage here | after-call Guard budget only; no provider flag | `--model <id>` | none (`--trust-tools=`) |
| Codex CLI | subscription (`codex exec --json --sandbox read-only --skip-git-repo-check [-m <id>] -`, prompt on stdin) | provider-reported when JSON events include token usage, otherwise chars/4 estimate | after-call Guard budget only; no provider flag | `-m <id>` | read-only sandbox |

Both providers record `costUsd` as `unavailable` (no confirmed price schedule),
require `review`, `structuredJson`, `freshSession`, `readOnly` and (for
`correctness`/`deep`) `verification` capabilities, and reject adapters whose
`reportsUsage` claim disagrees with the profile's truthful capability. Guard
does not pass a provider-side output token ceiling; `maxOutputTokensPerCall`
and `maxTotalOutputTokens` are enforced from reported or estimated output after
each call, and the limitation is recorded in record notes.

## Tests

Deterministic offline Jest tests run in the existing `npm test` workflow:

```bash
npx jest tests/review-corpus.test.ts tests/review-runner.test.ts \
  tests/review-scoring.test.ts tests/review-baseline-report.test.ts
```

To inspect the corpus validation directly:

```bash
npx tsx -e "import { validateCorpus } from './src/review-benchmark/corpus'; const r = validateCorpus(undefined, { verifyPatches: true }); console.log(r.cases.length, r.problems);"
```

## Limitations

- **Pilot scale.** 11 cases (11 defects, 4 clean) start the R0 pilot. The phase
  exit target is 40 independently confirmed defects, 10 vetted clean changes and
  at least 20 held-out PRs; only 5 holdout cases exist so far.
- **Selection bias.** Cases are retrospective commits from one repository,
  chosen because defects were later fixed and covered by tests. They are not a
  random sample of live PRs, and two candidate snapshots are large feature
  commits (`guard-core-symbol-review` with 4 defects and
  `ts-skeleton-adapter-initial` with 2 defects).
- **Agent adjudication.** Labels and clean verdicts were made by an automated
  review agent through direct inspection; independent human confirmation is
  pending (`humanConfirmed: false`).
- **Partial snapshots.** Fixtures contain only paths changed between base and
  candidate, which is sufficient for diff review and patch replay but not for
  running a full project build or typecheck of a historical checkout.
- **No live model results.** R0.b records the pinned baseline and the offline
  legacy Guard scanners-only baseline (0 findings, 0/11 scanners-only recall).
  The semantic Guard LLM review baseline is pending. No live model,
  frontier-review or paid comparison has been run; those require explicit
  authorization and separately recorded raw records. The scanners-only path
  measures only deterministic scanner behavior, not Guard's LLM review quality.
- **Scanner availability.** Optional scanner binaries (`gitleaks`, `semgrep`,
  `osv-scanner`) are not bundled. Rerunning `npm run bench:review` on a host
  with some scanners installed can produce different findings, coverage and
  latency; raw records capture `rawOutput.scanners` so each run is explicit.
- **Latency is host-dependent.** Latency p50/p95 in the committed report comes
  from one offline run on the generation host and includes fixture
  materialization, git operations and scanner checks.
- **Clean-case coverage.** Four clean cases include documentation-only changes;
  more non-trivial clean changes are needed before false-positive rates are
  representative.

## R3 deterministic correctness pilot (pipeline tests only)

R3 (`#126`, `#119`) adds opt-in correctness review and `ReviewReportV1`. The
deterministic pilot for this slice lives in Jest:

- `tests/review-correctness.test.ts` — strict candidate schema, snapshot-only
  path/digest/range/excerpt validation, explicit rejection reasons,
  deterministic deduplication and rubric prompt checks.
- `tests/review-correctness-runner.test.ts` — fake-model scenarios for wrong
  calculation, boundary, state transition, clean change and forged output,
  discovery/read-only/fresh-session capability checks, partial findings on model
  failure, scanner-blocker retention, read-only snapshots, excluded-path
  rejection, token/request/timeout budget enforcement, cancellation, and a
  deterministic correctness-vs-rules baseline comparison.
- `tests/review-report.test.ts` — `ReviewReportV1` completeness, verdict and
  exit-code derivation.
- `tests/review-correctness-cli.test.ts` — CLI flags/conflicts, report JSON and
  conservative exit behavior.

These tests use deterministic fake adapters and temporary repositories with no
live or paid model inference (`liveModelRunsAuthorized` remains `false`). They
verify pipeline and contract behavior only; they are **not** a model-quality
benchmark and do not add numeric recall/precision claims to the R0 reports.

## R4 selective code context (pipeline tests only)

R4.a (`#125`) and R4.b (`#124`) add a snapshot-only symbol reference index and a
bounded selective-context planner for correctness review. Their deterministic
evidence lives in Jest:

- `tests/review-symbol-references.test.ts` — compiler-configured aliases,
  re-exports, overloads, methods and relative imports; stable per-snapshot
  symbol IDs; actual source spans/digests; dynamic/unresolved/heuristic labels;
  bounded indexing with changed-file priority; bounded reference output; cache
  identity tied to snapshot/config/dependency digests (including inherited
  tsconfig chains) and invalidation on dependency or compiler-config change;
  canonical definition IDs for re-exported/aliased targets; budget-skipped
  labels past the skipped-file reporting window; old/new downstream caller
  spans when a return contract changes (T06).
- `tests/review-context-plan.test.ts` — selective retrieval of old/new
  implementation, definitions, public contracts, call sites, tests,
  config/schema dependencies and contract grouping (T05; T06); changed-code
  budget priority, bounded index/graph and explicit budget/heuristic labels
  (T23); fair per-group span caps and changed-hunk-centered spans for long
  changed symbols; deterministic paired context-size and recall/precision measurement
  against R3 (T25); bounded planning/cache reuse on a larger snapshot; and
  correctness prompt/report `retrieval` metadata integration with `diffOnly`
  preserving R3 behavior.

On the deterministic T05/T06/T23/T25 fixture, R4 retrieval selected 50 spans
from 6 relevant files (1,499 estimated context tokens against a 20,000-token
budget; 467 tokens of mandatory changed code), grouped the shared contract
units into one group, reported 5 unresolved/heuristic items explicitly, and
kept span precision at 1.0. The mandatory R3 correctness user prompt was 787
estimated tokens with 0/4 expected evidence needles; adding the R4 context made
the user prompt 6,351 estimated tokens (1,328 -> 6,892 estimated call-input
tokens including the system prompt) and recovered 4/4 needles (paired recall
0 -> 1.0). These are fixture pipeline measurements only, not model-quality
claims; no live or paid inference was run.

### R4 limitations

- TypeScript/JavaScript is resolved with the bundled compiler API over the
  immutable snapshot; dynamic imports/requires, unresolved symbols, parse errors,
  unindexable files and budget-skipped files are reported rather than guessed.
- Reference and import scanning outside compiler resolution uses labeled
  heuristic fallbacks (symbol-name/word matching over the snapshot file graph)
  and can miss dynamic or computed references.
- Indexing, file-graph size, references, spans, unresolved entries and token
  budget are bounded; spans are capped per group and globally, and long changed
  symbols retrieve bounded changed-hunk spans instead of only a symbol prefix.
  Changed-code spans have priority, so lower-priority config/schema/test context
  can be dropped with an explicit budget record.
- Non-TypeScript ecosystems use only the snapshot file graph and heuristic
  labels; there is no semantic resolution for them yet.
- Contract grouping is based on resolved definitions and symbols mentioned in
  unit signatures/diffs, so text-only or unresolved relations may not group.
- `diffOnly` keeps the prior R3 prompt and skips R4 context; retrieval metadata
  records only what was selected/delivered, not semantic confirmation.


## R6.a snapshot-scoped read-only context broker (pipeline tests only)

R6.a (`#128`) adds a typed, snapshot-only context broker for ranges, symbols,
references, old/new counterparts and related tests. Its deterministic evidence
lives in `tests/review-context-broker.test.ts`: mocked multi-step retrieval from
captured manifest blobs (never the working tree), explicit rejection of unsafe,
out-of-scope, missing and invalid-range requests, strict request schema
rejection (no shell/arbitrary command kind), bounded hops/requests/bytes/time
with retained completed results and an exact unresolved/termination inventory,
and repeated-request detection without double-charging.

Limitations: the broker is a retrieval/validation primitive, not a semantic
reviewer; TS/JS symbol resolution uses the bounded R4 index and other languages
fall back to explicitly labeled heuristic snapshot test scans. Its byte/time
limits cover broker reads only, and deterministic fixtures do not measure model
quality or claim any live-inference improvement.

## R6.b opt-in deep review passes (pipeline tests only)

R6.b (`#127`) adds opt-in `--mode deep` bounded passes over the same immutable
snapshot. Its deterministic evidence lives in `tests/review-deep.test.ts`:
documentation-only changes skip every model pass; routing activates
`functional_correctness` and `test_adequacy` for code and specialized passes
only on deterministic changed-line/path/signature signals; active passes send
pass-specific prompts and receive R6.a context broker spans; mock candidates are
validated against the snapshot and recorded in `ReviewReportV1.deep`; request
budget exhaustion and timeout preserve completed findings, mark remaining passes
`not_run`, and report actual per-pass/coverage counts; an explicit second model
is used only for semantic verification with no hidden fallback; and a
deterministic single-pass-vs-adaptive comparison at matched budgets shows the
routed boundary pass is retained while irrelevant passes make no call. The
current starting deep budget is 24 requests / 250,000 estimated input tokens /
300 seconds, overridable like the standard review budgets.

Limitations: pass routing is deterministic and heuristic (changed lines, paths
and signatures), not a learned classifier; deterministic tests use fake
adapters keyed on pass prompts and therefore demonstrate pipeline/contract
behavior only. They do not measure or claim real model-quality improvement,
and no live or paid inference is authorized or performed.

