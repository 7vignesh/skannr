# Qoder Sonus calibration archive (non-holdout, provisional)

This directory preserves the 11 raw calibration records from the 2026-12-30 Qoder CLI
Sonus run across five non-holdout cases. It is an audit archive only:

- Records are byte-identical copies from the temporary calibration roots; SHA-256 hashes
  are recorded in `manifest.json`.
- No holdout case is included. All labels remain provisional (`humanConfirmed: false`).
- The frozen Gate 0 protocol (`benchmarks/review/protocol.json`) remains
  `liveModelRunsAuthorized: false` and is not modified by this archive.
- These are calibration measurements only; do not merge them into `benchmarks/review/records/`,
  modify frozen reports/oracles, or present them as final model-quality claims.
- No live inference, purchases, or paid overages are performed by this commit.

`adjudication/pending-unmatched.json` contains every finding not automatically matched to a
provisional oracle defect, grouped by causal equivalence and left pending independent human
adjudication. See `adjudication/README.md`.
