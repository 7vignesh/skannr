# Independent human adjudication queue (Gate 0)

This directory prepares the 11 pilot cases for independent human review of the
provisional oracle labels. The queue is frozen by
[`../protocol.json`](../protocol.json) and is deliberately **pending**: every
case has `humanConfirmed: false` and an empty `independentReview` block until a
human reviewer records an independent decision.

## Procedure

1. Read `pending.json`. Each item lists the internal case id, the opaque
   reviewer id (`rv-...`), split, candidate-time title/requirements, changed
   paths and the provisional agent-adjudicated verdict with defect fields or
   clean rationale. Do not modify the frozen protocol or oracle files during
   review.
2. For each item, independently inspect the candidate diff and base snapshot
   (`../fixtures/<fixture-id>/base/`, `../fixtures/<fixture-id>/candidate.patch`,
   or the corresponding `cases/*.json` fixture pointers) against the
   requirements, without relying on the provisional verdict or on later fix
   commits.
3. Record a decision in a separate human sign-off artifact (not by editing the
   provisional oracle silently): whether the verdict is confirmed, whether each
   defect is a real ordinary functional defect with the stated causal flaw and
   consequence, and whether a clean case is genuinely clean. Any disagreement
   opens a follow-up issue rather than overwriting labels.
4. Only after independent human sign-off may an item's `humanConfirmed` become
   `true` and `independentReview` be populated. Until then all labels remain
   agent-adjudicated and provisional.
5. Reviewers are blinded to model/reviewer identity and mode; the reviewer id
   is opaque and must not be resolved to a case name or split outside this
   queue.

## Validation

`src/review-benchmark/adjudication.ts` validates that `pending.json` covers
every corpus case exactly once, matches opaque manifest ids, protocol identity
and provisional verdict/defect/clean labels, and contains no claim of human
confirmation or recorded independent human decision. The queue remains
pending by design; Gate 0 does not mark any label human-confirmed.
