# Qoder Sonus staged calibration archive (non-holdout, provisional)

This directory preserves the three raw records from the 2026-12-31 staged Qoder CLI
Sonus run with a 500-credit combined cap. It is an audit archive only:

- Records are byte-identical copies from the temporary calibration roots; SHA-256 hashes
  are recorded in `manifest.json`.
- Cases: correctness `clean-accuracy-harness`, correctness
  `guard-core-symbol-review`, and deep `clean-accuracy-harness`.
- No holdout case is included. All labels remain provisional (`humanConfirmed: false`).
- The frozen Gate 0 protocol (`benchmarks/review/protocol.json`) remains
  `liveModelRunsAuthorized: false` and is not modified by this archive.
- These are calibration measurements only; do not merge them into `benchmarks/review/records/`,
  modify frozen reports/oracles, or present them as final model-quality claims.
- The staged run reported 215.958 credits across 9 numeric responses. Five additional
  provider attempts did not report numeric credits: two review calls in correctness
  guard-core, the deep boundary review, and two verification calls that hit case deadlines.
  The correctness guard-core case has `providerCredits: null` because the staged credit
  monitor rejected nonnumeric provider responses; actual credits for the failed calls are
  unknown and are not included in the reported total.
- No live inference, purchases, or paid overages are performed by this archive step.
