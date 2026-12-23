---
id: ADR-0019
status: proposed
date: 2026-12-23
scope:
  - src/review-detection.ts
  - src/review-evidence-coverage.ts
  - src/review-unit-plan.ts
  - src/review-controls.ts
  - src/review-callers.ts
  - src/v2/register-hooks.ts
  - agent/pr-code-reviewer.md
  - agent/security-reviewer.md
  - skill/corvus-review-r2/SKILL.md
  - skill/corvus-review-r3/SKILL.md
  - skill/corvus-review-extras/*.md
---

# ADR-0019: The Tool Owns Briefs, Reports and Unit Status in Full Review

Amends proposed ADR-0008 (briefs, body labels, in-session reports), ADR-0010 (tier in the provenance list), ADR-0012 (`coverage` settlement, reviewer permissions) and ADR-0013 (who reports completion, compute arguments). Their other decisions stay.

## Context and Problem

Six live reviews of one 14,600-line pull request never sealed as full. Each failure was the main session doing something with a known right answer: it left a field out of all 16 briefs, turned a remark into "unit incomplete", sent 167 follow-ups, and lost every finding in a compaction because findings existed only in its conversation. In another run five reviewers had lost pages to their own compaction, and all counted as covered.

## Considered Options

- **More careful instructions**: rejected because each fix added text and the next run failed elsewhere.
- **Reports only in the conversation, repeated on request**: rejected because a compaction removes them, and asking again costs the reviewer's context too.
- **Findings in the saved round**: rejected because ADR-0013 keeps raw findings out of durable, shareable state.
- **Count a page when it is delivered**: rejected because a later compaction can remove it unread.
- **Use the host's compaction event**: rejected because it failed on OpenCode 2.6.7: it fires early, and old pages are cut later without a second event.
- **Compare the first message id of the session**: rejected because it fails when the provider compacts, and after a restart during a page read.
- **The tool briefs, stores and decides**: chosen.

## Decision

- **Brief.** The tool makes the plan's rows from the group names and enabled checks. An accepted plan write returns one dispatch line per unit, and the reviewer fetches its assignment with `brief`, because nothing is then left to assemble, measure or forget. The first `brief` ties the unit to one session; only an explicit `retry` admits another, three in total, because credit must not be pooled across sessions. A plan needs the run's lock and the shared input file, because every brief builds on both. Without an accepted plan the run ends without a post, and sealing captured evidence is refused, because nobody reviewed anything.
- **Report.** Reviewers hand in findings with `report` while they read, because an interrupted reviewer then loses only what it had not reported. The tool checks the shape, makes the IDs and derives the severity number. Pass, tier and body labels are retired, because the ID already carries pass and unit. Persistence still strips old labels.
- **Pages in view.** A page counts only if its full text was in the model request that led to a `report`, because that is the one fact that holds for every kind of compaction. A context hook for the two reviewers remembers the hashes of the tool results in the latest request; if it fails, nothing counts.
- **Status.** A plan row is completed when its unit is covered by one session, that session sent a valid `done` for its current brief, and the row is not `unfinished`. After a rerun the newest finished session counts, and earlier findings stay listed, marked `replaced`, because a rerun can miss what an earlier session found. The tool fills the saved coverage fields and rejects them as arguments, because a status that follows from facts must not depend on a judgement. A reviewer's limitations are text for the reader, never a status.
- **State.** `state` returns phase, units, findings and the next step from stored facts, because the main session must be able to continue after a compaction without remembering anything.
- **The reviewers' new write stays harmless**, because only the owning session of the responsible agent can use it, for its own unit, until release starts; shape, length and number are bounded; file names come from the checked unit and a counter, never from text; and the files stay private in the run's cache area, are never run, saved, synced or pushed, and are returned as untrusted data. It reaches neither repository, index, review state nor network.
- **Release** closes the run for reports and deletes them first, because a failed release must not leave private text behind. A later capture deletes reports older than seven days. Amended by [ADR-0020](0020-saved-review-decisions-and-notes.md): that cleanup closes the run too.

## Consequences

**Good**: a compaction or a crashed reviewer costs no reported finding, and "full" means that every page was in view. A reviewer reads its agent file and one page of instructions.

**Bad**: a plugin loaded after Corvus that shortens results can hide part of a page that then counts. In view is not carefully read. Decisions to merge or drop findings do not survive a compaction before sealing; saving them is left to the next change. The hashes live in memory, so a host restart needs one more model request before pages count again.

**Neutral**: the saved-round format, light review, filtering, the event decision and posting are unchanged. The shared `review-input.json` stays until findings and merge decisions are saved together. Amended by [ADR-0020](0020-saved-review-decisions-and-notes.md): both are done; the file is gone and decisions survive a compaction.
