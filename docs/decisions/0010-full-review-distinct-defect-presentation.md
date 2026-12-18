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

The pre-0.12 runtime distinguished lossless source axes from presentation; [ADR-0011](0011-compact-full-review-checkpoint.md)
now keeps originals/logs in-session and derives findings from the head candidate with small controls.
Presented findings retain ID and axis/dimension/pass/tier/origin provenance.
Posted identity grammar and per-axis count parity remain compatibility constraints:
`src/review-fit.ts:44–49` recognizes only standards/spec identity prefixes,
`src/review-pr.ts:556–558` requires exactly one ID per inline root, and
`scripts/check-review-artifacts.ts:1000–1015` compares document stats to verdict counts.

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

- Keep R2's in-session `axis_results` lossless and axis-separated, because synthesis and
  detection independence need every original. Merging/sharing change presentation, not
  in-session source evidence or coverage. Persist only the compact checkpoint under
  ADR-0011, because ID accounting replaces durable original-field comparison.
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
- After each axis's filters/suppressions and before budgets, share surviving Standards/Spec
  equivalents under that same rule, because suppressed copies must not revive and one
  defect should consume one slot. Choose higher severity, with Standards winning ties.
  Render once under that primary axis using `**<label>** (<axis>/<dimension>, <id>)`,
  because the existing identity grammar must remain parseable. Append
  `Also breaks (Spec): <requirement quote>` or, for Spec-primary,
  `Also breaks (Standards): <cited obligation quote>` with source attribution, because
  sharing must preserve the other axis's obligation.
- Count once in the primary axis and in the distinct-defect grand total; show
  `(+k shared)` on the other axis's headline, because stats must still match verdict
  per-axis counts. Keep informational shared counts outside stats and derive them from
  visible representatives after budgets, because local-only overflow is not posted work.
- Keep `merge_log` in-session only under ADR-0011: replace `axis` with `axes` and add
  `kind: same_axis | cross_axis`, because one audit now covers merging and sharing.
  Record every merged/shared ID alias there only; resolve earlier-feedback and suppression
  matches through aliases/originals, because ID changes must not revive suppressed concerns.
  Keep alias IDs out of posted bodies, because an inline root must expose exactly one ID.
- Preserve event decision and convergence rules, because the representative retains the
  maximum severity. R5 notes shared counts separately from primary-axis series trends.
  Light's behavior stays unchanged, because its own label/count contract is not this decision.

## Consequences

**Good**: one defect yields one presented finding and one counted correction; additional
locations and requirement context remain visible in the candidate; merge aliases are in-session only.

**Bad**: evidence-based equivalence remains a synthesis judgment; ambiguous pairs can
still repeat work, and primary-axis trends can move when the higher-severity axis changes.

**Neutral**: detection, in-session receipts/totals, filtering authority, coverage, event
selection, convergence, fitting and freeze → preview → authorization remain unchanged;
ADR-0011 changes persistence and accepts fresh-full fallback for earlier checkpoints.

## Verification

Contract pins cover same-axis identity, cross-dimension and producer/consumer equivalence,
non-transitivity, representative preservation, filter/share/budget ordering, primary-axis
counts, unchanged label grammar and local aliases. Runtime verdict regression coverage
keeps both source copies/logs in-session with one presented primary, and rejects a repeated candidate identity
as `duplicate-finding`; it does not claim to prove model deduplication behavior.
