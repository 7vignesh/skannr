# Prepared five-case Qoder CLI calibration run (NOT EXECUTED)

Status: **prepared only; do not execute until explicitly authorized.**
This document provides exact commands, credit-monitoring steps and stopping
criteria for a five-case Qoder CLI calibration run. It does not authorize live
inference: the committed `benchmarks/review/protocol.json` remains
`liveModelRunsAuthorized: false`, and no live model, purchase, automatic billing
or provider fallback is performed.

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

Mode: `rules` (protocol budgets: 10 requests / 100,000 total input tokens /
40,960 total output tokens / 4,096 output tokens per call / 180,000 ms timeout
per case).

Unlike Kiro CLI, Qoder CLI's official headless mode (`--print --output-format json`)
supports:
- **Provider-side output cap**: Guard passes `--max-output-tokens <n>` per call
  in addition to post-call budget enforcement.
- **Read-only tool, MCP & config isolation**: `--tools ""`, `--strict-mcp-config`,
  `--setting-sources user` (skips repo-local `.qoder/` settings/hooks), and
  `--permission-mode default`.
- **Fresh non-persisted sessions**: `--no-session-persistence` on a fresh
  process per call with the prompt on stdin.
- **Token and per-call credit telemetry**: parses `usage.input_tokens` (including
  `cache_read_input_tokens` / `cache_creation_input_tokens` when present),
  `usage.output_tokens`, and `total_credits` (or `modelUsage[*].credits`) from
  `--output-format json`. Guard accumulates reported credits in
  `rawOutput.review.usage.providerCredits` without converting subscription
  credits to `costUsd` (`costUsd` stays `unavailable`).

## Prepared candidate model & stopping threshold

- **Prepared model**: `Sonus` (exact CLI model name from `qodercli --list-models`;
  official reference multiplier `8x` per the September 21, 2026 Qoder Model Usage
  Reference Factor Adjustment Notice; verify live account display in `/model`).
- **Prepared stopping threshold**: `QODER_CREDIT_CAP=100` credits (cumulative
  cap across the 5 cases, plus headroom stop rule: stop if remaining cap is less
  than the largest observed single-case credit delta).
- **Pending before Case 1**: exact starting account balance from `/usage` or
  Account Settings > Usage, confirmation that overages/add-on auto-purchases are
  disabled, and explicit human authorization to start live inference.

## Authorization and preconditions

Do not run any live command until all of the following hold:

1. A human explicitly approves the provider (`qoder-cli`), exact model name,
   numeric credit cap, and live calibration run in a separate authorization
   step. The frozen Gate 0 protocol does not provide that authorization.
2. `qodercli` is installed at version `1.2.0` or newer and is already
   authenticated through `qodercli login` or `QODER_PERSONAL_ACCESS_TOKEN`.
   Guard never logs in, creates keys, buys credits, enables overages or falls
   back to another provider or model.
3. The operator records the exact starting account credit balance and confirms
   no automatic overage/add-on purchase is enabled via interactive `/usage` in
   Qoder CLI or Qoder Account Settings > Usage. If the starting balance cannot
   be observed, stop before the first case.
4. The committed `benchmarks/review/protocol.json` stays untouched. The run
   uses a temporary calibration root; its temporary protocol copy may set
   `liveModelRunsAuthorized: true` only after item 1 is satisfied.

## 1. Inspect authentication, version and models (no inference)

Run from the repository root:

```bash
REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

qodercli --version
qodercli status -o json
```

Verify `logged_in: true` (or set `QODER_PERSONAL_ACCESS_TOKEN`). If not logged
in, stop and run `qodercli login` manually; do not print or commit credentials.
Then list available models and pin an exact model name (avoid `Auto` when
calibrating a fixed model):

```bash
qodercli --list-models
export QODER_MODEL='Sonus'
test -n "$QODER_MODEL"
```

`subscriptionReviewerDescriptor()` requires a non-empty model id and passes it
as `--model "$QODER_MODEL"`. If Qoder CLI exits with `42`/`52`, returns a JSON
error result, or writes a model-pin warning to stderr, Guard fails the case
instead of recording a fallback model as completed.

## 2. Prepare the temporary calibration root

Only after separate authorization (item 1 above), copy the benchmark root and
enable live runs **only in the temporary copy**:

```bash
CAL_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/skannr-qoder-calibration.XXXXXX")"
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

Before any inference, record the exact starting credit balance from interactive
`/usage` or Qoder Account Settings > Usage, confirm overages/auto-reload are
off, and set the approved numeric credit cap:

```bash
export QODER_CREDIT_CAP='100'
case "$QODER_CREDIT_CAP" in ''|*[!0-9.]*) echo 'Set a numeric QODER_CREDIT_CAP before running'; exit 1;; esac
```

Maintain an external ledger with `start_credits`, per-case reported
`providerCredits` from the record, and authoritative account quota deltas from
`/usage` (or Account Settings > Usage). Never estimate credits from token
counts or `costUsd`.

## 4. Exact case commands (one command per case)

Run only the selected case per command, then perform the stop check before
continuing. Do not omit `--case`: without it, the harness would run every
corpus case including frozen holdout cases.

```bash
npm run bench:review -- --root "$CAL_ROOT" --provider qoder-cli --model "$QODER_MODEL" --mode rules --case clean-accuracy-harness
# STOP CHECK: inspect record, providerCredits and account quota before continuing (section 5).

npm run bench:review -- --root "$CAL_ROOT" --provider qoder-cli --model "$QODER_MODEL" --mode rules --case guard-core-symbol-review
# STOP CHECK: inspect record, providerCredits and account quota before continuing.

npm run bench:review -- --root "$CAL_ROOT" --provider qoder-cli --model "$QODER_MODEL" --mode rules --case clean-update-cli
# STOP CHECK: inspect record, providerCredits and account quota before continuing.

npm run bench:review -- --root "$CAL_ROOT" --provider qoder-cli --model "$QODER_MODEL" --mode rules --case guard-kiro-provider
# STOP CHECK: inspect record, providerCredits and account quota before continuing.

npm run bench:review -- --root "$CAL_ROOT" --provider qoder-cli --model "$QODER_MODEL" --mode rules --case ranker-regex-metachar
# STOP CHECK: inspect final record and credits; do not score or publish claims.
```

Record status and reported-credits check for the case just run (substitute the
case id):

```bash
CASE_ID=clean-accuracy-harness
node -e 'const fs=require("fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const u=r.rawOutput?.review?.usage;console.log(JSON.stringify({caseId:r.caseId,status:r.status,model:r.reviewer?.model,failure:r.failure?.reason??null,requests:r.usage.requests.value??null,inputTokens:r.usage.inputTokens,outputTokens:r.usage.outputTokens,providerCredits:u?.providerCredits??null}));if(r.status!=="completed"||r.failure!==null)process.exit(1);' "$CAL_ROOT/records/qoder-cli/$CASE_ID.json"
```

## 5. Credit monitoring and stop criteria

After **each** case, inspect both the case record (`providerCredits` and token
usage) and the account quota (`/usage` or Account Settings > Usage), update the
ledger with the observed delta, and continue only if every condition below
holds:

- The case record exists, validates, and has `status: "completed"` with
  `failure: null`; `reviewer.model` equals `$QODER_MODEL`.
- Cumulative credit consumption since `start_credits` (using the higher of
  observed account quota delta and summed `providerCredits`) is strictly below
  `$QODER_CREDIT_CAP`, and the remaining cap headroom is at least the largest
  observed per-case credit delta so far.
- No authentication failure, model-pin/configuration failure, quota error,
  nonzero exit, timeout, or budget error occurred.

Stop immediately (do not start the next case, do not retry with another model
or provider, do not purchase credits) when any of these occurs:

1. Authentication failure (`ProviderError` code `authentication`, exit code
   `41`, or JSON `error_code: 105`). Re-login manually only after stopping.
2. Quota or credit exhaustion (`error_code` in `110, 113, 114, 115, 116, 117,
   118, 119, 122`).
3. Model-pin or configuration failure (`ProviderError` code `configuration`,
   exit code `42` or `52`, `error_code: 430`, or stderr model warning).
4. Any case record with `status !== "completed"` or a non-null `failure`,
   including `is_error: true`, non-`success` result subtype, timeout, invalid
   output or budget/ledger failure.
5. Account credits cannot be observed, or cumulative credit consumption reaches
   or exceeds `$QODER_CREDIT_CAP` (or the next case could exceed it).
6. Any prompt or UI flow offering a purchase, add-on credits or automatic
   billing/reload; abort immediately.
7. Qoder CLI discovery reports unavailable, version `< 1.2.0`, wrong transport,
   missing capability or contradictory usage reporting.
8. A command omits `--case` or selects a holdout case; abort before it runs.
9. The temporary `$CAL_ROOT/protocol.json` is not independently authorized, or
   the committed protocol was modified.

These are calibration measurements only. Do not merge calibration records into
the committed corpus, do not change the frozen protocol/report, and do not
present calibration results as final model-quality claims.
