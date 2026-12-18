---
id: ADR-0011
status: proposed
date: 2026-12-18
scope:
  - src/review-*.ts
  - src/index.ts
  - src/v2/register-tools.ts
  - scripts/check-review-artifacts.ts
  - src/__tests__/review-*.test.ts
  - src/__tests__/check-review-artifacts.test.ts
  - src/__tests__/prompt-structure.test.ts
  - src/__tests__/readme.test.ts
  - agent/pr-context-gatherer.md
  - agent/pr-code-reviewer.md
  - agent/security-reviewer.md
  - agent/corvus-review*.md
  - skill/corvus-review-r*/SKILL.md
  - skill/corvus-review-extras/*.md
  - README.md
  - docs/CORVUS-REVIEW-SKILL-SET.md
  - AGENTS.md
---

# ADR-0011: Full Review Persists a Compact Checkpoint and a Reference-Only Review Input

Amends the persistence clauses of proposed ADR-0008 and ADR-0010; their independent
detection topology and distinct-defect presentation rules remain unchanged.

## Context and Problem

The pre-0.12 workflow made the orchestrator retype full hunks into review-input.json
and raw axis findings into REVIEW_DOCUMENT through bounded append calls. The trusted
0.12 implementation dispatch reports about 2 MB of input and 476K of raw findings
on a large PR; previews and real runs showed models abandoning this bulk retyping,
so review rounds were lost despite available synthesis. These are reported workload
observations, not a controlled performance benchmark or measured savings claim.
The retained staging protocol has a 6,000-character serialized-call ceiling
([state.md, Persist at R3](../../skill/corvus-review-extras/state.md#persist-at-r3)).

The checkpoint serves resume, counts, coverage and unit-ID accountability, not a
permanent archive of every detector original. Reference-only input also requires
revision-pinned retrieval because the live PR head can move during detection.

## Considered Options

- **Keep lossless persistence** — rejected because the bulk retype loses whole rounds
  when models abandon it, undermining the durability it was intended to provide.
- **Prompt-only “chunk harder”** — rejected because previews and real runs showed the
  same abandonment; smaller calls do not remove the total generation workload.
- **Tool-side copy from files** — deferred because it needs a separate trusted source
  artifact/ownership design, while detector reports currently arrive in-session.
- **Compact checkpoint plus reference-only input** — chosen because presented synthesis
  and ID/status accounting retain useful resume and verdict evidence with less retyping.

## Decision

- Persist only the compact [REVIEW_DOCUMENT schema](../../skill/corvus-review-extras/schemas.md#review_document--r3),
  because durable presentation, coverage statuses and ID dispositions are the consumers'
  required state. Keep full presented Finding objects, including suppressed entries;
  never drop presented fields. Top-level unit_results and merge_log replace raw originals,
  source_findings/axis_results/totals and condensed-ledger fields. Raw axis findings,
  reports and coverage receipts remain in-session for R3, because synthesis still needs them.
- Check each row ID against presented findings, merge aliases, filtered/deduped IDs or
  edit removals, and each presented pass finding against exactly one completed owner
  (or an explicit edit source), because missing-ID accountability survives without raw
  object equality. Keep plan reconciliation and status reductions for coverage.
- Persist only small reference facts in review-input.json, because hunk text is
  independently retrievable. The checker rejects patch/hunk_lines/*hunks* keys and
  inputs over 64 KB. Gatherers return IDs/path/base/head ranges, side and has_patch;
  v3 unit_evidence carries explicit resolvable ranges, grouped per path within brief ceilings.
- Detectors self-fetch selected patches with files/paths (≤50 per call, whole-diff
  batching for plain) and expected_head equal to brief code_head, because findings
  must describe the assigned revision. head-moved stops analysis with an error.
  Selected files retrieval tries local fallback for missing patches; read-only git
  diff base/code_head is the next available route, otherwise disclose the gap.
  LOCAL uses read-only git against merge_base. Plain isolation is unchanged.
- Stage compact documents normally, because size alone is not a failed operation.
  A large-PR estimate is about 100–130K characters: roughly 30K unit rows (66 × ~450),
  36K findings (30 × ~1.2K), 15–20K rendered body, 2K anchors, 10–15K ID logs and
  6K controls/statuses, with variation from tuple expansion and serialization.
  That is roughly 20 ordered appends, not a cap or measured latency guarantee.
- Resume restores presented synthesis only, because dropped originals are deliberately
  unavailable. Compatibility compares base, config and code_head after identity/schema
  validation; it cannot re-filter or revive dropped originals. Earlier 0.11 checkpoints
  do not validate, so the first round after upgrade falls back to a fresh full review.

## Consequences

**Good**: less model retyping, useful durable synthesis and ID-based accountability;
existing staged writes, digest receipts and freeze → preview → authorization are reused.

**Bad**: no proof that rows include every detector-returned original, no field-level
comparison to dropped originals, no raw-label totals, and no revival after resume.
The first upgraded round loses delta/convergence admission from invalid old checkpoints.

**Neutral**: best-effort bookkeeping, action/coverage policy, protected detectors,
plain/v3 independence, presentation merging and light review remain unchanged.

## Verification

Focused prompt/documentation pins cover reference-only input, expected_head retrieval,
compact fields, ID ownership, normal size/staging and upgrade fallback. Runtime tests
cover shape/accounting, selected patch fallback and head movement. Budget caps stay fixed.
