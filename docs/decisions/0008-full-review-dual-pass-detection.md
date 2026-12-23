---
id: ADR-0008
status: proposed
date: 2026-12-14
scope:
  - src/review-verdict.ts
  - src/review-document-shape.ts
  - src/review-finding-id.ts
  - src/review-presentation.ts
  - src/review-persist.ts
  - src/review-unit-plan.ts
  - scripts/check-review-artifacts.ts
  - agent/pr-context-gatherer.md
  - agent/pr-code-reviewer.md
  - agent/security-reviewer.md
  - agent/corvus-review.md
  - agent/corvus-review-auto.md
  - skill/corvus-review-r1/SKILL.md
  - skill/corvus-review-r2/SKILL.md
  - skill/corvus-review-r3/SKILL.md
  - skill/corvus-review-extras/*.md
  - src/__tests__/prompt-structure.test.ts
  - src/__tests__/review-dual-pass-contract.test.ts
  - prompt-budgets.json
  - README.md
  - docs/CORVUS-REVIEW-SKILL-SET.md
---

# ADR-0008: Full Review Runs a Plain Pass and a Module/Contract Pass Concurrently, Merged Per Axis

## Context and Problem

Full review (`corvus-review`, `corvus-review-auto`) dispatched one Standards child and one
Spec/security child over the whole PR (`skill/corvus-review-r2/SKILL.md:9-19` and `:26`
at `96bbe3e`). Assembly kept axes separate and removed only exact duplicates (`:123-131`
at `96bbe3e`).
Defects that depend on absent producer context, on field, ordering or one-sided input
reasoning, or on repository contracts the PR never restates are found inconsistently by that
whole-PR pass. An internal (unpublished) evaluation compared it with a decomposition into
cohesive code packets with producer, caller, consumer and contract context, plus bounded
invariant probes. The decomposition found defects the plain pass missed, and the plain pass
still found some that the decomposition missed. Neither pass dominated the other.

Constraints: the detectors are protected, read-only identities (`src/protected-agents.ts:13-20`);
detection axes stay separate (ADR-0001; posted presentation narrowed by ADR-0010); prompt budgets and stated-once
ownership apply (ADR-0002); posting integrity runs freeze → preview → authorization (ADR-0003,
ADR-0004); bookkeeping is best-effort (ADR-0006). The plugin ships no model default
(`src/to-v2-agent.ts:28-29,144-146`), so model choice stays user configuration.

## Considered Options

- **Keep the plain pass only** — rejected because it repeats the observed blind spots.
- **Replace it with the module/contract (v3) pass** — rejected because the plain pass
  contributed distinct true findings. Dropping it trades one set of misses for another.
- **Run v3 twice (serial or repeated runs with majority voting)** — rejected because repeats of
  one decomposition correlate in what they miss. Majority filters also drop true singletons.
- **A new high-risk reviewer identity (hybrid routing)** — rejected because it widens the
  protected-identity, caller-policy and model-configuration surface. A trusted control on the
  existing identities gives the same routing.
- **Plain pass and v3 units in one concurrent batch, merged per axis (chosen).**

## Decision

- R2 launches the plain Standards/Spec pair and every v3 unit in one initial concurrent batch.
  Because the passes are independent, the critical path stays one detection round.
- Both passes use the existing `pr-code-reviewer` and `security-reviewer` identities with a
  trusted `pass_style: plain|v3` control. Because identity drives protection, caller policy and
  user model configuration, both passes inherit one configured model per identity with no
  dispatch-time override.
  Amended by [ADR-0019](0019-tool-owned-briefs-reports-and-status.md): the tool writes the briefs, and the pass is part of the unit name.
- The plain pass does not see v3 packets or findings. Both passes get the same revision, scope,
  dimensions, exclusions and prior-review controls from one common reference input.
  Amended by [ADR-0020](0020-saved-review-decisions-and-notes.md): notes and the brief replace that input; the passes stay independent.
  [ADR-0012](0012-revision-bound-evidence-and-snapshot-workspaces.md) moves capture to R0,
  R1 maps capture-qualified coordinates, and detectors retrieve indexed evidence pages
  with tool-recorded delivery settled by `coverage`, not model-authored receipts;
  briefs carry controls only, because independence must not depend on copied hunk transport.
  Amended by [ADR-0019](0019-tool-owned-briefs-reports-and-status.md): coverage follows from pages in view at a report.
  Independence makes the union worth its cost.
- R3 merges equivalent defects across passes and dimensions within an axis, then shares
  surviving cross-axis equivalents after each axis's filters/suppressions,
  under [ADR-0010](0010-full-review-distinct-defect-presentation.md). Only presented findings
  change; detection, source axis maps and unit references stay lossless and axis-separated in-session ([ADR-0013](0013-durable-saved-rounds.md) owns compact persistence),
  because distinct-defect counts should not discard either pass's evidence. Singletons,
  ambiguous pairs and distinct defects remain; filters retain their authority.
- Full-review candidate production mechanically strips line-start pass/unit and optional tier
  prefixes outside fenced blocks from review and inline bodies before measurement, because posted
  provenance noise need not duplicate the lossless labelled in-session findings; [ADR-0013](0013-durable-saved-rounds.md) saves the projected candidate because resume restores presentation only. Single-call
  and staged production and the offline audit share the projection; identities, anchors, mid-line
  evidence and light bytes stay unchanged. Amended by [ADR-0019](0019-tool-owned-briefs-reports-and-status.md): these labels are retired. Freeze → preview → authorization remains ADR-0004's flow.
- There is no repeat setting, finding cap or majority filter, because these lower recall
  without a measured precision need.
- In-session unit rows reference finding IDs in the source axis maps rather than duplicating
  Finding objects, and the four-slot projection is status-only. R2 writes `unit_plan` via
  `write_meta` to `<review_root>/<code_head>/unit-plan.yaml` immediately before dispatch;
  detectors never receive or read this parent-only file. Rerun units extend the plan,
  and undispatched errors retain error rows, because a pre-result inventory catches
  dropped units that self-consistency alone cannot. Amended by [ADR-0019](0019-tool-owned-briefs-reports-and-status.md): findings live
  in the run's temporary area, and without an accepted plan no reviewer starts and the review ends. The write also carries the file groups,
  because a model-made split can leave files out: the tool checks them against the capture,
  accepts one correction, then adds groups for whatever is missing;
  advisory validation and R3 save repair remain best effort. [ADR-0013](0013-durable-saved-rounds.md) seals the plan with compact unit-status controls because raw source findings are not persisted.

## Consequences

**Good**: higher-recall default with detection-axis separation, publication flow and posting rails unchanged;
models stay configurable per identity (for example a different requirement-check model on
`security-reviewer`).

**Bad**: more detector dispatches and tokens per review, and more in-session state: one ID-reference
row per planned unit plus a parent-only unit plan ([ADR-0013](0013-durable-saved-rounds.md) saves compact controls because resume does not restore detector objects), with honest coverage accounting and a disclosed
gap when the plan cannot be stored. A model set on
`security-reviewer` applies to both its Spec work and independent security, in both passes.

**Neutral**: light detection prompts are unchanged; it keeps its own cross-axis exception
(ADR-0007). [ADR-0013](0013-durable-saved-rounds.md) owns shared authenticated last-gap history, including light's round computation, because history admission is independent of this detection decision.

## Verification

`bun run build && bun test`, including `src/__tests__/review-dual-pass-contract.test.ts` pins
for the one-batch dual-pass launch, `pass_style`, plain-pass blindness, the axis-local merge
rule and ADR-0010 presentation sharing, the absence of dispatch model overrides and the absence of evaluation-only text.
`src/__tests__/prompt-structure.test.ts` retains the structural and budget checks.
