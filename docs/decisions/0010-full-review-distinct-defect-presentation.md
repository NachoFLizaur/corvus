---
id: ADR-0010
status: proposed
date: 2026-12-16
scope:
  - skill/corvus-review-r2/SKILL.md
  - skill/corvus-review-r3/SKILL.md
  - skill/corvus-review-r4/SKILL.md
  - skill/corvus-review-r5/SKILL.md
  - skill/corvus-review-extras/*.md
  - agent/corvus-review.md
  - agent/corvus-review-auto.md
  - README.md
  - docs/CORVUS-REVIEW-SKILL-SET.md
  - AGENTS.md
  - src/__tests__/review-dual-pass-contract.test.ts
  - src/__tests__/review-documentation.test.ts
  - src/__tests__/review-verdict.test.ts
supersedes: "ADR-0001 (axis clause, posted presentation only)" # Partially supersedes ADR-0001 (axis clause, posted presentation only)
---

# ADR-0010: Full Review Merges Duplicate Findings Across Passes, Dimensions and Axes in the Posted Review

Partially supersedes ADR-0001 (axis clause, posted presentation only). Amends
ADR-0008's merge decision; its detection topology is unchanged.

## Context and Problem

Repeated reports of one defect inflated the counts and the work for PR authors.
Full review's independent plain/v3 passes can describe one defect across dimensions,
producer/consumer locations and axes. The former same-dimension merge and posted-axis
separation kept those reports apart (ADR-0008, Decision; ADR-0001:136–140).

The runtime already distinguishes lossless evidence from presentation: unit references
resolve against source axes (`src/review-document-shape.ts:216`), while presented findings
retain a source ID and axis/dimension/pass/tier/origin provenance (`:236–241`).
Amended by [ADR-0019](0019-tool-owned-briefs-reports-and-status.md): the tier is retired; the pass is in the ID.
Posted identity grammar and per-axis count parity remain compatibility constraints:
`src/review-finding-id.ts` recognizes only standards/spec identity prefixes,
`src/review-pr.ts:556–558` requires exactly one ID per inline root, and
[ADR-0013](0013-durable-saved-rounds.md) owns saved-candidate count parity because persisted raw documents are no longer the counting source.

## Considered Options

- **Keep the separation** — rejected because reporting one correction several times
  inflates distinct-defect counts and repeats author work.
- **Reuse light's standards+spec label** — rejected because full-review fit and label
  grammar parse standards/spec, not a combined axis.
- **Count shared defects in both axes** — rejected because primary-axis presented
  findings then disagree with the checker's per-axis verdict-count parity.
- **Primary axis plus (+k shared)** — chosen because it presents one actionable
  finding while preserving the other axis's obligation and informational attribution.

## Decision

- Keep R2, detector prompts, identities and `axis_results` lossless and axis-separated in-session ([ADR-0013](0013-durable-saved-rounds.md) owns saved presentation),
  because unit-reference checks and detection independence need every original. Merging
  and sharing change only `document.findings`, not source evidence or coverage.
- Merge across passes and dimensions within an axis before configured filters, because
  dimension is classification rather than defect identity. Require the same normalized
  path, overlapping evidenced lines and equivalent defect/fix: same trigger/preconditions,
  violated obligation, observable failure and compatible correction. Different-path
  producer/consumer copies additionally require one explicitly naming the other's location
  or both citing the same trigger and same fix, because root-cause resemblance alone
  cannot prove that one correction addresses both reports.
- Keep comparisons non-transitive and retain ambiguous pairs linked by `related_to`,
  because similar titles, nearby lines or a shared root cause do not establish equivalence.
  Keep the highest-severity original, then stable R2 order, because severity must survive.
  Preserve its fields except append an `Also at: path:line, …` body line with plain-text
  merged locations and no finding IDs, because authors need locations, not alias noise.
  Amended 2026-12-24: the tool writes this list, with place and title, at the first save.
  A list of places alone lost causes that only the merged finding named, and what the tool
  knows is not left to the model. Exact duplicates are left out. Not covered: a text that
  is sent again after the save, and a review posted without a successful save.
- After each axis's filters/suppressions, share surviving Standards/Spec
  equivalents under that same rule, because suppressed copies must not revive and one
  defect should be reported once. Choose higher severity, with Standards winning ties.
  Render once under that primary axis using `**<label>** (<axis>/<dimension>, <id>)`,
  because the existing identity grammar must remain parseable. Append
  `Also breaks (Spec): <requirement quote>` or, for Spec-primary,
  `Also breaks (Standards): <cited obligation quote>` with source attribution, because
  sharing must preserve the other axis's obligation.
- Count once in the primary axis and in the distinct-defect grand total; show
  `(+k shared)` on the other axis's headline, because stats must still match verdict
  per-axis counts. Keep informational shared counts outside stats and derive them from
  visible representatives, because hidden copies are not posted work.
- Widen the local `cross_pass_merge_log`: replace `axis` with `axes` and add
  `kind: same_axis | cross_axis`, because one audit now covers merging and sharing.
  Resolve earlier-feedback and suppression matches through merge-log aliases/originals in-session; [ADR-0013](0013-durable-saved-rounds.md) persists only alias-to-presented-ID mappings because resume cannot reconstruct originals.
  Keep alias IDs out of posted bodies, because an inline root must expose exactly one ID.
  Amended by [ADR-0020](0020-saved-review-decisions-and-notes.md): the tool stores merges and drops as decisions; there is no log in the conversation.
- Preserve event decision and convergence rules, because the representative retains the
  maximum severity. R5 notes shared counts separately from primary-axis series trends.
  Light's behavior stays unchanged, because its own label/count contract is not this decision.
  Amended by [ADR-0021](0021-base-problems-do-not-block.md): a merge now matters for the event and convergence, because one copy with another origin makes the finding count as introduced, and approval looks at the highest reported label.

## Consequences

**Good**: one defect yields one presented finding and one counted correction; additional
locations and requirement context remain visible, with complete in-session provenance; [ADR-0013](0013-durable-saved-rounds.md) limits saved provenance to compact aliases because raw originals are not saved.

**Bad**: evidence-based equivalence remains a synthesis judgment; ambiguous pairs can
still repeat work, and primary-axis trends can move when the higher-severity axis changes.

**Neutral**: detection, unit receipts, raw totals, filtering authority, coverage, event
selection, convergence and freeze → preview → authorization remain unchanged.

## Verification

Contract pins cover same-axis identity, cross-dimension and producer/consumer equivalence,
non-transitivity, representative preservation, filter/share ordering, primary-axis
counts, unchanged label grammar and local aliases. [ADR-0013](0013-durable-saved-rounds.md) moves saved verdict coverage to candidate-derived counts and duplicate-ID rejection because persisted originals are no longer available; these checks do not prove model deduplication behavior.
