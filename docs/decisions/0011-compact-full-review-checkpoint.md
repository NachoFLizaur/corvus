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

# ADR-0011: Full Review Uses Candidate-Derived Findings, Small Controls and Reference-Only Input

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

The first compact design still required a second presentation write. In the 56-file
preview at implementation head 0f4b5d7, the reference input saved at 11,440 bytes but
the two document drafts were 2,085 and 2,803 bytes, omitted required fields and both
returned invalid-document; no head verdict was retained (task preview-1/REPORT.md
§§1–3, 8, supplied as implementation evidence). No append was size-rejected or aborted.
This is the fifth model refusal to retype large content reported by the caller, not
a demonstrated runtime byte limit. The candidate is the one write models reliably
complete according to these runs; this is an operational observation, not a guarantee
that candidate content is complete or a controlled quality/performance comparison.
Reference-only input still needs pinned retrieval because the live PR can move.

## Considered Options

- **Keep lossless persistence** — rejected because the bulk retype loses whole rounds
  when models abandon it, undermining the durability it was intended to provide.
- **Prompt-only “chunk harder”** — rejected because previews and real runs showed the
  same abandonment; smaller calls do not remove the total generation workload.
- **Tool-side copy from files** — deferred because it needs a separate trusted source
  artifact/ownership design, while detector reports currently arrive in-session.
- **Compact full-object checkpoint plus references** — initially chosen, then rejected
  after the preview because models still omit the second large serialization.
- **Candidate-derived findings plus a small control document and references** — chosen
  because tool-side head snapshots reuse the presentation write models already complete.

## Decision

- Whenever write_candidate or staged candidate finalize produces a full-review candidate,
  the tool writes a byte-identical `<review_root>/<commit_id>/candidate.json` copy,
  because later rounds must read the right head rather than mutable root-level evidence.
  Re-staging overwrites that head copy. Light, freeze, preview and post stay unchanged.
- Persist only the small [REVIEW_DOCUMENT controls](../../skill/corvus-review-extras/schemas.md#review_document--r3),
  because another findings serialization repeats the demonstrated failure. It contains
  synthesis_controls, review_context delta/coverage_gaps, unit_results status/reason,
  coverage_warning, action and verdict; other keys are ignored. Findings, summaries,
  aggregate statuses, merge/filter logs, edit history, inlines and rendered text stay
  in-session, with visible text/anchors durably captured in the candidate.
- Derive findings from `**<label>** (<axis>/<dimension>, <id>)` lines in head-candidate
  body/comments, because those are the round's actual presented identities. Reject
  missing/invalid candidates, duplicate IDs and identities without a completed planned
  unit. Every planned tuple still needs a row; unplanned rows reject. Counts,
  reviewability and full are tool-derived. Merged-away and filtered findings are no
  longer unit-checked because they are deliberately outside the presented record.
- Persist only small reference facts in review-input.json, because hunk text is
  independently retrievable. The checker rejects patch, hunk_lines and keys with
  a hunks word (`/(?:^|_)hunks(?:_|$)/`), and inputs over 64 KB.
- Use self-describing [Hunk Coordinates](../../skill/corvus-review-extras/dual-pass.md#hunk-coordinates),
  because another model-written lookup list reproduced the partial-retyping failure
  in preview-3/REPORT.md §§1–2, 6 despite valid assigned-ID resolution. IDs encode path
  and 1-based @@ ordinal from selected files/expected_head patches (API/local fallback),
  or LOCAL's default-context merge_base/code_head diff; ranges, #* and head-line slices
  keep unit_evidence compact. Literal-# paths use only the final #* form. Gatherer
  ranges stay in-session; no hunk list is persisted. Detectors select directly and
  reject out-of-range IDs as brief errors because guessing scope misstates coverage.
  Plain isolation stays intact. R2 reconciles changed_files against unit evidence or
  reasoned tier/skip rows because path coverage can be checked without retyping hunks;
  this does not establish completed analysis or erase honest error outcomes.
- Detectors self-fetch selected patches with files/paths (≤50 per call, whole-diff
  batching for plain) and expected_head equal to brief code_head, because findings
  must describe the assigned revision. head-moved stops analysis with an error.
  Selected files retrieval tries local fallback for missing patches; read-only git
  diff base/code_head is the next available route, otherwise disclose the gap.
  LOCAL uses read-only git against merge_base. Plain isolation is unchanged.
- R3 stages candidate first, then small controls, then computes one head verdict,
  because the verdict needs both durable inputs. Controls are about 2–6 KB, usually
  one append: a sizing target for small controls/tuple rows, not a hard cap or measured
  result for every PR. Normal bounded staging handles larger inventories. The candidate
  is the round's presented record. R3 owns one repair, re-staging candidate and/or
  controls; only changed bytes in either permit recomputation after an existing result.
- LOCAL also stages a candidate with commit_id code_head, because local rounds need the
  same evidence; it never freezes, previews-for-post or posts. Resume restores presentation
  from the head candidate plus controls, because originals and edit history are no
  longer durable. Compatibility compares base/config/code_head after identity/schema
  validation. Earlier 0.11 evidence still requires a fresh full review after upgrade.

## Consequences

**Good**: one presentation write rather than duplicated findings; durable head-specific
round evidence, small controls and completed-unit provenance. Existing candidate staging,
digest receipts and freeze → preview → authorization are reused.

**Bad**: omitted, filtered or merged-away findings no longer have mechanical unit-ID
accounting. Candidate-derived counts cannot prove no detector findings were lost, nor
restore structured Finding objects, edit history, merge aliases or filtered originals.
Malformed/omitted identity lines cannot establish those findings. The first upgraded
round loses delta/convergence admission from invalid old evidence. These losses are
accepted because preserving a useful round beats another abandoned second serialization.

**Neutral**: best-effort bookkeeping, action/coverage policy, protected detectors,
plain/v3 independence, presentation merging and light review remain unchanged.

## Verification

Focused pins cover reference-only input, pinned retrieval, small controls, head snapshots,
candidate-first order, candidate-derived IDs, pair-byte reuse, LOCAL and resume limits.
Runtime tests cover snapshot parity, candidate diagnostics, provenance/counts and plan
reconciliation. No new paid-run success is claimed. Budget caps stay fixed.
