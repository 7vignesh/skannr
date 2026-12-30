# Prepared five-case Kiro calibration run (NOT EXECUTED)

Status: **prepared only; do not execute as part of the repository review task.**
This document provides exact commands and stopping criteria for a future
five-case Kiro CLI calibration run. It does not authorize live inference: the
committed `benchmarks/review/protocol.json` remains
`liveModelRunsAuthorized: false`, and no live model, purchase, automatic billing
or provider fallback is performed by the current PR.

Calibration follows the frozen split policy: it is for threshold and budget
calibration only and never supports final claims. No holdout case is included.

## Selected cases (five, non-holdout)

| Case | Split | Oracle kind |
|---|---|---|
| `clean-accuracy-harness` | development | clean |
| `guard-core-symbol-review` | development | defect (4 defects) |
| `clean-update-cli` | calibration | clean |
| `guard-kiro-provider` | calibration | defect (high) |
| `ranker-regex-metachar` | calibration | defect (high) |

Mode: `rules` (protocol budgets: 10 requests / 40,960 total output tokens /
180,000 ms timeout per case). The harness records Kiro token usage as chars/4
estimates only and `costUsd` as unavailable; subscription credits are tracked
outside the harness.

## Authorization and preconditions

Do not run any live command until all of the following hold:

1. A human explicitly approves the provider (`kiro-cli`), exact model id,
   credit/spending cap and live calibration run in a separate authorization
   step. The frozen Gate 0 protocol does not provide that authorization.
2. `kiro-cli` is installed at version `3.0.0` or newer and is already
   authenticated through the user's existing login or `KIRO_API_KEY`. Guard
   never logs in, creates keys, buys credits or falls back to another provider.
3. The operator sets a positive, pre-approved numeric credit cap and can see
   the account's current credit balance/usage in the Kiro portal
   (`https://app.kiro.dev`). If the balance cannot be observed, stop before the
   first case.
4. The committed `benchmarks/review/protocol.json` stays untouched. The run
   uses a temporary calibration root; its temporary protocol copy may set
   `liveModelRunsAuthorized: true` only after item 1 is satisfied.

## 1. Inspect authentication, version and models (no inference)

Run from the repository root:

```bash
REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

kiro-cli --version
kiro-cli whoami --format json
```

If `whoami` reports not authenticated/logged out and `KIRO_API_KEY` is unset,
stop and run `kiro-cli login` manually; do not print or commit credentials.
Then list models and select an exact available model id. Never guess a model id
or silently use the account default:

```bash
kiro-cli chat --list-models --format json
export KIRO_MODEL='<exact-model-id-copied-from-the-list-above>'
test -n "$KIRO_MODEL"
```

`subscriptionReviewerDescriptor()` requires a non-empty model id and passes it
as `--model "$KIRO_MODEL"`. If Kiro writes a model-pin warning to stderr even
though the process exits 0, Guard fails the case with a configuration error
instead of recording a different model as completed.

## 2. Prepare the temporary calibration root

Only after separate authorization (item 1 above), copy the benchmark root and
enable live runs **only in the temporary copy**:

```bash
CAL_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/skannr-kiro-calibration.XXXXXX")"
cp -R "$REPO_ROOT/benchmarks/review/." "$CAL_ROOT/"

node -e 'const fs=require("fs");const p=process.argv[1];const j=JSON.parse(fs.readFileSync(p,"utf8"));if(j.protocolId!=="skannr-review-evaluation-gate0-v1"||j.status!=="frozen")throw new Error("unexpected protocol");j.liveModelRunsAuthorized=true;fs.writeFileSync(p,JSON.stringify(j,null,2)+"\n");' "$CAL_ROOT/protocol.json"

# Confirm the committed repository protocol is still unauthorized.
node -e 'const j=require(process.argv[1]);if(j.liveModelRunsAuthorized!==false)throw new Error("committed protocol must stay unauthorized");console.log("committed protocol liveModelRunsAuthorized=false");' "$REPO_ROOT/benchmarks/review/protocol.json"

# Confirm the temporary protocol is authorized and exists only under CAL_ROOT.
node -e 'const j=require(process.argv[1]);if(j.liveModelRunsAuthorized!==true)throw new Error("temporary calibration copy is not authorized");console.log("temporary calibration protocol authorized");' "$CAL_ROOT/protocol.json"
```

Run every case with `--root "$CAL_ROOT"`. Never point a live run at the
committed `benchmarks/review` root, and never commit records from `$CAL_ROOT`.

## 3. Set the credit cap and starting balance

Before any inference, record the portal credit balance and set the operator's
approved numeric cap:

```bash
export KIRO_CREDIT_CAP='<positive-number-approved-before-run>'
case "$KIRO_CREDIT_CAP" in ''|*[!0-9.]*) echo 'Set a numeric KIRO_CREDIT_CAP before running'; exit 1;; esac
```

Maintain an external ledger with `start_credits` and per-case deltas. Keep the
portal usage page open (or check it after every case). Kiro CLI 3.14+ may print
a per-turn line such as `▸ Credits: 0.42 • Time: 12s` to stderr, but the
current harness consumes successful stderr and does not persist credits, so the
portal is the authoritative balance check. Never estimate credits from tokens
or `costUsd`.

## 4. Exact case commands (one command per case)

Run only the selected case per command, then perform the stop check before
continuing. Do not omit `--case`: without it, the harness would run every
corpus case including frozen holdout cases.

```bash
npm run bench:review -- --root "$CAL_ROOT" --provider kiro-cli --model "$KIRO_MODEL" --mode rules --case clean-accuracy-harness
# STOP CHECK: inspect record and portal credits before continuing (section 5).

npm run bench:review -- --root "$CAL_ROOT" --provider kiro-cli --model "$KIRO_MODEL" --mode rules --case guard-core-symbol-review
# STOP CHECK: inspect record and portal credits before continuing.

npm run bench:review -- --root "$CAL_ROOT" --provider kiro-cli --model "$KIRO_MODEL" --mode rules --case clean-update-cli
# STOP CHECK: inspect record and portal credits before continuing.

npm run bench:review -- --root "$CAL_ROOT" --provider kiro-cli --model "$KIRO_MODEL" --mode rules --case guard-kiro-provider
# STOP CHECK: inspect record and portal credits before continuing.

npm run bench:review -- --root "$CAL_ROOT" --provider kiro-cli --model "$KIRO_MODEL" --mode rules --case ranker-regex-metachar
# STOP CHECK: inspect final record and credits; do not score or publish claims.
```

Record status check for the case just run (substitute the case id):

```bash
CASE_ID=clean-accuracy-harness
node -e 'const fs=require("fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));console.log(r.caseId,r.status,r.failure?.reason??"ok");if(r.status!=="completed")process.exit(1);' "$CAL_ROOT/records/kiro-cli/$CASE_ID.json"
```

## 5. Credit monitoring and stop criteria

After **each** case, check the record and the portfolio/usage page, update the
ledger with the observed credit delta, and continue only if every condition
below holds:

- The case record exists, validates, and has `status: "completed"` with
  `failure: null`; `reviewer.model` equals `$KIRO_MODEL`.
- The portal reports a numeric credit balance/usage, and the cumulative credit
  delta since `start_credits` is below `$KIRO_CREDIT_CAP`. Also stop if the
  remaining budget is less than the largest observed per-case delta observed
  so far.
- No authentication failure, model-pin/configuration failure, nonzero exit,
  timeout, budget error or rate-limit/throttling error occurred.

Stop immediately (do not start the next case, do not retry with another model
or provider, do not purchase credits) when any of these occurs:

1. Authentication failure (`ProviderError` code `authentication`), including
   `Not authenticated`, `Failed to get auth` or login-required messages. Re-login
   manually only after stopping and re-checking the plan.
2. Model-pin failure or configuration error (`ProviderError` code
   `configuration`, including a Kiro stderr warning that the requested model
   could not be set). The requested model was not honored; do not fallback.
3. Any case record with `status !== "completed"` or a non-null `failure`,
   including provider nonzero exit, timeout, invalid output or budget/ledger
   failure.
4. Portal credits cannot be observed, or the cumulative credit use reaches or
   exceeds `$KIRO_CREDIT_CAP` (or the next case could exceed it).
5. Any prompt or UI flow offering a purchase, add-on credits or automatic
   billing/reload; abort immediately.
6. Kiro version/capability discovery reports unavailable, too old, wrong
   transport, missing capability or contradictory usage reporting.
7. A command omits `--case` or selects a holdout case; abort before it runs.
8. The temporary `$CAL_ROOT/protocol.json` is not independently authorized, or
   the committed protocol was modified.

These are calibration measurements only. Do not merge calibration records into
the committed corpus, do not change the frozen protocol/report, and do not
present calibration results as final model-quality claims.
