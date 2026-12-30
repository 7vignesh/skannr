# Guard review-quality baseline report (R0)

Generated at `2026-12-29T17:58:01.579Z` from baseline commit `92a1365188a49c8dc90773392f1f8ac1a6e88f90` (skannr 0.3.1, MIT) using raw records checked into this directory.

## Authorization

- live model runs authorized: `false`
- live model runs performed: `false`
- paid inference performed: `false`
- This report only includes raw records supplied to the scorer.
- The legacy Guard scanners-only reviewer performs deterministic scanners with no model or paid API call.
- Live model or frontier comparisons require explicit authorization and separately recorded raw records.

## Evaluation protocol

- protocolId: `skannr-review-evaluation-gate0-v1`
- protocol sha256: `e0480ba86afd78612ef303bae6abbedcdf939f98349d3c812b7f449410f305ee`
- frozenAt: `2026-12-29`
- protocol live model runs authorized: `false`

## Scope

- included reviewer kinds: `legacy-guard-scanners-only`
- included evaluation modes: `scanners-only`
- semantic Guard LLM review included: `false`
- This report contains no external-model reviewer. It is only a deterministic/scanners-only baseline, not the semantic Guard LLM review baseline, which has not been run and remains pending explicit authorization and separately recorded raw records.

## Corpus

11 cases (7 defect cases, 4 clean cases) covering 11 defects, 6 severe (high+critical).

| Split | Cases | Defect cases | Clean cases | Defects | Severe defects |
| --- | --- | --- | --- | --- | --- |
| development | 2 | 1 | 1 | 4 | 2 |
| calibration | 4 | 3 | 1 | 3 | 2 |
| holdout | 5 | 3 | 2 | 4 | 2 |

## Reviewer: `legacy-guard-scanners-only`

**skannr Guard (legacy scanners-only)** (kind: `legacy-guard-scanners-only`)

| Field | Value |
| --- | --- |
| evaluationModes | scanners-only |
| toolVersion | 0.3.1 |
| model | none |
| modelVersion | none |
| effort | deterministic-scanners-only |
| allowances | maxRequests=0, maxTokens=unbounded, timeoutMs=360000; Deterministic scanners-only path: no provider configuration, no model request and no paid API call. Scanner availability is recorded in rawOutput.scanners; unavailable scanners are reported as skipped. |
| promptAccess | case requirements recorded in the snapshot (not consumed by the scanners-only pipeline); materialized base snapshot with candidate.patch applied as a base..candidate git history |
| toolAccess | git diff/show for changed files; gitleaks if installed (otherwise reported as skipped); semgrep if installed (otherwise reported as skipped); osv-scanner if installed (otherwise reported as skipped) |

### Denominators

| Cases | Completed | Defect cases | Completed defect cases | Defects | Severe defects | Clean cases | Completed clean cases |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 11 | 11 | 7 | 7 | 11 | 6 | 4 | 4 |

### Metrics

| Metric | Value | Wilson 95% |
| --- | --- | --- |
| Coverage (completed cases) | 100.0% (11/11) | [74.1%, 100.0%] |
| Defect recall | 0.0% (0/11) | [0.0%, 25.9%] |
| Severe defect recall (high+critical) | 0.0% (0/6) | [0.0%, 39.0%] |
| Finding precision | n/a (TP 0, confirmed FP 0, pending 0; evaluated 0; duplicates 0, out-of-scope 0, new true defects 0) | n/a |
| Attribution of matched findings | n/a (0/0) | n/a |
| Clean noise (actionable findings per completed clean PR) | 0 actionable across 4/4 clean cases (confirmed FP 0, pending 0); per clean PR 0, per expected clean PR 0 | n/a |
| Completeness (resolved findings) | 0/0 resolved; 0 pending; cases scored complete 11/11 (100.0%) | n/a |
| Latency | p50 158 ms, p95 292 ms across 11 completed records | n/a |

### Usage

Reported, estimated and unavailable values are kept separate; unavailable is never treated as zero.

| Field | Unit | Reported count | Reported total | Estimated count | Estimated total | Unavailable count | Unavailable reasons |
| --- | --- | --- | --- | --- | --- | --- | --- |
| inputTokens | tokens | 0 | n/a | 0 | n/a | 11 | legacy Guard scanners-only path makes no model call and reports no token usage |
| outputTokens | tokens | 0 | n/a | 0 | n/a | 11 | legacy Guard scanners-only path makes no model call and reports no token usage |
| totalTokens | tokens | 0 | n/a | 0 | n/a | 11 | legacy Guard scanners-only path makes no model call and reports no token usage |
| requests | requests | 11 | 0 | 0 | n/a | 0 | - |
| costUsd | USD | 11 | 0 | 0 | n/a | 0 | - |

### Per-case outcomes

| Case | Split | Verdict | Record | Scoring | Defects matched | Severe matched | Findings | TP | Confirmed FP | Pending | Duplicate | Out of scope | New true defects | Clean actionable | Duration |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| agent-cli-forwarding | holdout | defect | completed | complete | 0/1 | 0/1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 152 ms |
| cache-stdout | holdout | defect | completed | complete | 0/1 | 0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 115 ms |
| clean-accuracy-harness | development | clean | completed | complete | 0/0 | 0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 145 ms |
| clean-benchmark-docs | holdout | clean | completed | complete | 0/0 | 0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 165 ms |
| clean-scanners-only | holdout | clean | completed | complete | 0/0 | 0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 292 ms |
| clean-update-cli | calibration | clean | completed | complete | 0/0 | 0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 176 ms |
| guard-core-symbol-review | development | defect | completed | complete | 0/4 | 0/2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 257 ms |
| guard-kiro-provider | calibration | defect | completed | complete | 0/1 | 0/1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 158 ms |
| ranker-regex-metachar | calibration | defect | completed | complete | 0/1 | 0/1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 151 ms |
| telemetry-stdout | calibration | defect | completed | complete | 0/1 | 0/0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 149 ms |
| ts-skeleton-adapter-initial | holdout | defect | completed | complete | 0/2 | 0/1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 216 ms |

No failed, incomplete or missing records.

## Paired comparisons

### `legacy-guard-scanners-only` vs `none`

- status: `not_computed_single_reviewer`
- method: `paired_case_bootstrap`
- metric: `mean_case_defect_recall_difference (B - A)`
- paired defect cases: 0

## Limitations

- Pilot corpus: 11 cases covering 11 defects and 4 clean changes; below the R0 exit targets of 40 defects, 10 clean changes and at least 20 held-out PRs.
- Cases are retrospective commits from one repository selected because defects were later fixed and tested; they are not a random sample of live PRs.
- Oracle labels are agent-adjudicated; humanConfirmed is false and independent human confirmation is pending.
- Matching uses file plus curated causal-flaw and consequence terms; ambiguous or new claims remain pending until adjudicated and are counted conservatively in precision and clean noise.
- Recall uses the full corpus defect denominator, so failed, missing or incomplete records count as unreported coverage rather than being silently dropped.
- Adjudicated new_true_defect findings count as true positives in precision but do not enter oracle recall; a new true defect on a clean case should trigger re-curation.
- No semantic Guard LLM baseline is included; the included reviewer(s) are deterministic/scanners-only or fixture reviewers and their recall/latency must not be read as semantic Guard review quality.
- Latency is wall-clock time for the offline fixture run and depends on host performance and which optional scanner binaries are installed.
