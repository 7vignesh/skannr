# Independent adjudication queue: Qoder Sonus staged calibration (pending)

`pending-unmatched.json` preserves all 18 unmatched finding observations from the three
staged raw records (8 from correctness `clean-accuracy-harness`, 10 from deep
`clean-accuracy-harness`), grouped into 14 pending items by causal equivalence. The
correctness `guard-core-symbol-review` record contains no findings because its review
calls failed before producing output. Raw observations stay preserved under `../records/`
and are never edited.

Procedure:

1. Inspect each item against the case's candidate fixture/base snapshot and requirements
   listed in the item; do not rely on provisional agent labels.
2. Record decisions in a separate human sign-off artifact (not by editing this queue or any
   frozen oracle/protocol file): `true_defect` (map to an existing defect id or `null` for a
   new true defect), `false_positive`, `duplicate` (map to canonical defect/item), or
   `out_of_scope`.
3. Every item remains `pending-human-adjudication` with `humanConfirmed: false` until
   independent sign-off is recorded. Disagreements open follow-up issues; provisional labels
   and holdout labels are never silently changed.
4. Keep the reviewer blinded to provider/model/mode identity; use the opaque reviewer/item ids.
