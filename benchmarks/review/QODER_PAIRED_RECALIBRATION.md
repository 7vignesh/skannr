# Prepared paired Sonus correctness/deep recalibration (NOT EXECUTED)

Status: **prepared only; no live inference is authorized or performed by this document.**
This plan defines a paired post-hardening recalibration for the same five non-holdout
cases used in the 2026-12-30 Qoder Sonus calibration. The committed
`benchmarks/review/protocol.json` remains `liveModelRunsAuthorized: false`. Do not merge
recalibration records into the committed corpus, modify the frozen protocol/report, or
treat calibration measurements as final model-quality claims.

## Purpose

Measure the effect of the calibration-hardening changes on Sonus (`qoder-cli` 1.2.8):

- causal-evidence automatic scoring (location + causal evidence grounding),
- scoped deep passes with fresh-session context preservation,
- input/output/request/time verification reservations,
- causal-equivalence deduplication and distinct-defect preservation,
- tunable correctness batching with timeout split-and-retry,
- archive preservation and privacy audit.

The preserved 2026-12-30 records under
`benchmarks/review/calibration/qoder-sonus-2026-12-30/` are the pre-hardening paired
baseline. New records must remain in isolated temporary roots created by this run.

## Selected cases (same five, non-holdout)

| Case | Split | Provisional oracle |
|---|---|---|
| `clean-accuracy-harness` | development | clean |
| `guard-core-symbol-review` | development | defect (4 defects) |
| `clean-update-cli` | calibration | clean |
| `guard-kiro-provider` | calibration | defect (high) |
| `ranker-regex-metachar` | calibration | defect (high) |

All oracle labels remain provisional (`humanConfirmed: false`). No holdout case may be
included.

## Paired run design

- **Provider/model**: `qoder-cli` (minimum `1.2.0`, currently verified `1.2.8`) with
  explicit `--model Sonus`; no model or provider fallback.
- **Modes**: `correctness` and `deep`, each across all five cases in a separate temporary
  calibration root so records and mode completeness are isolated and preserved.
- **Protocol budgets**: use the frozen Gate 0 mode budgets (`correctness`: 10 requests,
  100,000 total input tokens, 40,960 total output tokens, 4,096 output tokens/call,
  180,000 ms timeout; `deep`: 24 requests, 250,000 total input tokens, 98,304 total output
  tokens, 4,096 output tokens/call, 300,000 ms timeout).
- **Proposed stopping caps**: `QODER_CORRECTNESS_CREDIT_CAP=400` and
  `QODER_DEEP_CREDIT_CAP=600` (matching the pre-hardening thresholds), subject to exact
  operator approval before Case 1. Stop immediately on any auth/quota/model-pin/provider
  error, budget exhaustion, missing numeric portal balance, or unexpected purchase flow.
- **Monitoring**: record exact starting balance from `/usage` or Qoder Account Settings >
  Usage; keep the portal open; after every case inspect the case record's
  `rawOutput.review.usage.providerCredits`, estimated tokens, completeness/verification,
  and update the external ledger. Never estimate credits from tokens or `costUsd`.

## Authorization and preconditions

Do not run live commands until all hold:

1. A human explicitly approves the provider (`qoder-cli`), exact model `Sonus`, both
   credit caps, and the paired recalibration run in a separate authorization step.
2. `qodercli` is installed (`>= 1.2.0`) and already authenticated (`qodercli status -o json`
   reports `logged_in: true` or `QODER_PERSONAL_ACCESS_TOKEN` is set). Guard never logs in
   or purchases credits.
3. The operator observes the exact starting credit balance and confirms no automatic
   overage/reload/add-on purchase is enabled.
4. The committed `benchmarks/review/protocol.json` is untouched. Temporary protocol copies
   may set `liveModelRunsAuthorized: true` only after item 1.

## Exact preparation commands

```bash
REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
qodercli --version
qodercli status -o json
export QODER_MODEL='Sonus'
test -n "$QODER_MODEL"
export QODER_CORRECTNESS_CREDIT_CAP='400'
export QODER_DEEP_CREDIT_CAP='600'

CAL_CORRECTNESS="$(mktemp -d "${TMPDIR:-/tmp}/skannr-qoder-recal-correctness.XXXXXX")"
CAL_DEEP="$(mktemp -d "${TMPDIR:-/tmp}/skannr-qoder-recal-deep.XXXXXX")"
cp -R "$REPO_ROOT/benchmarks/review/." "$CAL_CORRECTNESS/"
cp -R "$REPO_ROOT/benchmarks/review/." "$CAL_DEEP/"
for d in "$CAL_CORRECTNESS" "$CAL_DEEP"; do
  node -e 'const fs=require("fs");const p=process.argv[1];const j=JSON.parse(fs.readFileSync(p,"utf8"));if(j.protocolId!=="skannr-review-evaluation-gate0-v1"||j.status!=="frozen")throw new Error("unexpected protocol");j.liveModelRunsAuthorized=true;fs.writeFileSync(p,JSON.stringify(j,null,2)+"\n");' "$d/protocol.json"
done
node -e 'const j=require(process.argv[1]);if(j.liveModelRunsAuthorized!==false)throw new Error("committed protocol must stay unauthorized");console.log("committed protocol liveModelRunsAuthorized=false");' "$REPO_ROOT/benchmarks/review/protocol.json"

# correctness (one case per command; insert STOP CHECK after every case)
npm run bench:review -- --root "$CAL_CORRECTNESS" --provider qoder-cli --model "$QODER_MODEL" --mode correctness --case clean-accuracy-harness
# STOP CHECK: inspect record, providerCredits, completeness/verification and portal balance.
npm run bench:review -- --root "$CAL_CORRECTNESS" --provider qoder-cli --model "$QODER_MODEL" --mode correctness --case guard-core-symbol-review
# STOP CHECK.
npm run bench:review -- --root "$CAL_CORRECTNESS" --provider qoder-cli --model "$QODER_MODEL" --mode correctness --case clean-update-cli
# STOP CHECK.
npm run bench:review -- --root "$CAL_CORRECTNESS" --provider qoder-cli --model "$QODER_MODEL" --mode correctness --case guard-kiro-provider
# STOP CHECK.
npm run bench:review -- --root "$CAL_CORRECTNESS" --provider qoder-cli --model "$QODER_MODEL" --mode correctness --case ranker-regex-metachar
# STOP CHECK: do not score/publish as final claims.

# deep (separate root; always pass --case; STOP CHECK after every case)
npm run bench:review -- --root "$CAL_DEEP" --provider qoder-cli --model "$QODER_MODEL" --mode deep --case clean-accuracy-harness
# STOP CHECK: inspect deep pass coverage, duplicates, verification attempted/requests and portal balance.
npm run bench:review -- --root "$CAL_DEEP" --provider qoder-cli --model "$QODER_MODEL" --mode deep --case guard-core-symbol-review
# STOP CHECK.
npm run bench:review -- --root "$CAL_DEEP" --provider qoder-cli --model "$QODER_MODEL" --mode deep --case clean-update-cli
# STOP CHECK.
npm run bench:review -- --root "$CAL_DEEP" --provider qoder-cli --model "$QODER_MODEL" --mode deep --case guard-kiro-provider
# STOP CHECK.
npm run bench:review -- --root "$CAL_DEEP" --provider qoder-cli --model "$QODER_MODEL" --mode deep --case ranker-regex-metachar
# STOP CHECK: record final ledger; do not publish claims.
```

Record status/usage check after each case (substitute case id and mode root):

```bash
MODE=correctness
CASE_ID=clean-accuracy-harness
ROOT="$CAL_CORRECTNESS"
node -e 'const fs=require("fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const u=r.rawOutput?.review?.usage;const rep=r.rawOutput?.report;console.log(JSON.stringify({caseId:r.caseId,mode:r.evaluation?.mode,status:r.status,model:r.reviewer?.model,durationMs:r.durationMs,completeness:rep?.completeness??null,verification:rep?.verification?.semantic??null,requests:r.usage.requests.value??null,inputTokens:r.usage.inputTokens,outputTokens:r.usage.outputTokens,providerCredits:u?.providerCredits??null,failure:r.failure?.reason??null}));if(r.status!=="completed"||r.failure!==null)process.exit(1);' "$ROOT/records/qoder-cli/$CASE_ID.json"
```

## Stop criteria

Stop immediately before the next case on any of:

1. Authentication failure (`41` / `error_code 105`), quota/credits exhausted (`error_code`
   `110,113-119,122`), model pin/configuration error (`42`, `52`, `430`, stderr model
   warning), nonzero exit, timeout, or a non-completed record.
2. Cumulative credits since `start_credits` reaches or exceeds the relevant cap, remaining
   headroom is below the largest observed single-case delta, or the portal balance cannot
   be observed.
3. Any purchase, add-on, automatic billing/reload prompt, or unexpected provider/model
   fallback.
4. A command omits `--case` or references a holdout case; committed protocol modified;
   temporary protocol not independently authorized.

## Paired reporting (after authorized run only)

Score each temporary root offline against the five provisional oracles and compare
case-by-case with the archived 2026-12-30 pre-hardening records; report both modes
separately and as a paired table:

- defect recall and severe defect recall (provisional labels only),
- clean-case noise / actionable findings on clean cases,
- completeness (`complete`/`partial`), incomplete reasons, and verification
  `attempted/completed/requests/semantic` state,
- deep pass coverage (completed/active passes, units reviewed/planned), duplicate
  `deduplicatedCandidates` and cluster counts,
- latency (`durationMs`), estimated input/output tokens, request counts, and
  `providerCredits` with per-case and cumulative ledger; `costUsd` remains unavailable.

Do not archive post-hardening records until the run is explicitly approved and the
sensitivity audit passes; keep all new records under their temporary roots unless a
separate preservation step is approved.
