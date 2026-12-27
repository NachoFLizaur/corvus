---
id: ADR-0020
status: proposed
date: 2026-12-23
scope:
  - src/review-detection.ts
  - src/review-decisions.ts
  - src/review-controls.ts
  - src/review-round-compute.ts
  - src/review-callers.ts
  - src/review-run-area.ts
  - agent/pr-context-gatherer.md
  - agent/pr-code-reviewer.md
  - agent/security-reviewer.md
  - skill/corvus-review-r*/SKILL.md
  - skill/corvus-review-extras/*.md
---

# ADR-0020: The Tool Keeps Review Decisions and Reviewer Context, and Sealing Refuses Open Findings

Amends proposed ADR-0008 (shared reference input), ADR-0010 (merge log), ADR-0012 (input file, gatherer permission), ADR-0013 (missing decisions, alias arguments and cap) and ADR-0019 (what stayed in the file and in the conversation, cleanup of old runs). Their other decisions stay.
Amended by [ADR-0021](0021-base-problems-do-not-block.md): sealing also refuses an unjustified `APPROVE`, stored origins and labels take part in that check, and the event decision and the confidence filter for minors changed.

## Context and Problem

[ADR-0019](0019-tool-owned-briefs-reports-and-status.md) moved briefs, reports and status into the tool. Three things were left:

- The decision to merge or drop a finding existed only in the main session until sealing. A compaction lost it, and nothing noticed when a finding was forgotten or an ID was wrong.
- The main session wrote a file for the reviewers, although the tool held most of its content. It lay in the review state, outlived the run, and had its own schema, staging and size limit.
- A reviewer's `unfinished` row could name anything. In a live review one missing outside fact was reported that way, and a complete review was saved as not full.

## Considered Options

- **Degrade the round when a decision is missing, as before**: rejected because a saved round cannot be repaired, while a refused call can.
- **Save the decisions in the round**: rejected because ADR-0013 keeps raw findings out of durable, shareable state, and 0.12.0 must still read new rounds.
- **Keep the file and let the tool fill more of it**: rejected because two copies of one fact can differ, and the brief already reaches every reviewer.
- **Let the tool merge near-duplicates**: rejected because equal meaning is a judgement. The tool merges only findings that are equal in every field.
- **The tool keeps decisions and notes in the run area, and sealing checks them**: chosen.

## Decision

- **Decisions.** `decide` stores for each finding: presented, merged into another, or dropped with a reason. The newest wins, because a review is revised. The tool follows chains, because they have one right answer. It also merges findings that are equal in every field, and a decision on one holds for all, because an equal copy has nothing unjudged in it. The same text with another label, confidence, dimension or origin needs its own decision, because the filters judge exactly those fields.
- **Sealing refuses instead of degrading.** A fresh `compute` refuses an undecided finding, a presented one that the review lacks, a merged or dropped one that it shows, and an ID that no reviewer reported, because each is a mistake with a known repair. The same attempt then succeeds. A refused save never blocks posting, as [ADR-0006](0006-best-effort-bookkeeping-audit.md) requires.
- **Aliases come from the decisions**, without a cap, and are rejected as arguments, because a second list could contradict the first. The saved format keeps its shape, so 0.12.0 and this version read each other's rounds.
- **Late activity never touches a saved round**: a repeated `compute` finds it before these checks. Resume and revision never read decisions, because they end with the run.
- **Notes replace the file.** The gatherer and the main session store what the reviewers should know beyond the change, and `brief` returns only the notes that concern the unit, because the tool knows the unit's files and checks. No kind exists for groups, units or probes, because the plain reviewers must stay independent of the plan.
- **No notes, no plan.** The plan needs a `notes` call of the main session itself, also an empty one, because only it knows when the context is complete. The old gate on the file had the same purpose.
- **The gatherer's first write stays harmless** for the reasons that ADR-0019 gives for `report`: a closed shape with three kinds, bounded length and number, file names from the evidence ID and a counter, no execution, and no reach to repository, index, review state or network. The caller must know the evidence ID. Every brief marks notes as untrusted data.
- **`unfinished` names files** of the unit's assignment, because only an unchecked file makes a review incomplete. `v3/security` may name any reviewable file, because its secret search covers them all. Everything else is a limitation.
- **A closed run accepts nothing.** Release and the seven-day cleanup close the run before they delete reports, notes and decisions, also when a snapshot keeps its folder. Otherwise a reviewer whose findings are gone could finish again, and an empty review would be saved as clean. The review then starts under a new run ID; a round that is already saved stays reachable.

## Consequences

**Good**: a review can lose its context at any point and finish with the same result. A forgotten finding or a wrong ID is named before the round is saved. Nothing of the reviewers' context is left in the repository.

**Bad**: the main session makes more calls, and a refused seal costs a repair. The tool cannot see that a custom rule of the config was not handed over. Two processes that release and write at the same moment can recreate a deleted folder until the next cleanup. A brief or `state` whose fixed part exceeds one page ends in an error. A run started under 0.12.0 needs a `notes` call before another reviewer can start or the review can be saved.

**Neutral**: filters, thresholds, the merge rule, the event decision, posting and light review are unchanged. A `review-input.json` left over from 0.12.0 is ignored.
