---
id: ADR-0021
status: proposed
date: 2026-12-27
scope:
  - src/review-detection.ts
  - src/review-markdown.ts
  - src/review-round-evidence.ts
  - src/review-round-compute.ts
  - src/review-delivery.ts
  - src/review-payload.ts
  - scripts/review-round-audit.ts
  - agent/pr-code-reviewer.md
  - skill/corvus-review-r[3-5]/SKILL.md
  - skill/corvus-review-extras/*.md
---

# ADR-0021: Problems Already on the Base Do Not Block, and Only a Justified, Saved Approval Goes Out

Amends proposed ADR-0005 (configured action), ADR-0010 (event and convergence), ADR-0013 (origin counts, `clean`, freeze of unsaved candidates, unchangeable event) and ADR-0020 (refusals, event decision, confidence filter). ADR-0003, 0006, 0007, 0017 and 0018 are unaffected: posting integrity, best-effort bookkeeping, light review, shared state and split posts stay as they are.

## Context and Problem

With `default_action: auto` Corvus may approve, but it rarely could:

- Every retained major prevented approval and convergence, also one that was there before the change. The author could not remove it with this pull request.
- The reviewers stored an origin for each finding, but the saved verdict said `origin_available: false` ([ADR-0013](0013-durable-saved-rounds.md)). Only the text knew it.
- The event was the model's choice alone. An approval beside a shown major was saved and posted, and so was one that nobody had saved.

## Considered Options

- **The model decides what counts**: rejected because one wrong sentence about the origin would then approve a pull request.
- **A separate argument with the ids on the base**: rejected because the tool already holds the origins, the merges and the changed lines, and a second list could contradict them.
- **Leave base problems out of the review**: rejected because readers should still see them, with their real severity.
- **Count them all, as before**: rejected because it judges the author by code that the change did not touch.
- **The tool derives them and checks the approval**: chosen.

## Decision

- **On the base** is a finding only if five things hold: the reviewer stored `pre-existing`; so did the reviewers of everything merged into it; none of these places is on a line that the change added; every one of them exists in the reviewed files; and the review shows `Origin: already on the base`. Everything else counts as introduced, also what the captures cannot settle, because a wrong "introduced" only makes the review stricter, while a wrong "on the base" can give a false approval. The main session can therefore only make it stricter. The exception is a report that it wrongly drops, because the tool compares only merged reports.
- **What it changes.** Minors and majors on the base count neither for `clean` and convergence nor for the event. A blocker or critical on the base still prevents both, because nobody should approve over it, but gives COMMENT, because this change did not cause it. Counts keep the real severity.
- **Approval looks at the highest label** that a reviewer gave a shown finding or anything merged into it, because a major is often shown lower when an outside fact is unproven, and an open question is no approval. Counts, text, `clean` and convergence use the shown label. The verdict keeps the higher severity per finding ID in the optional `rated`, without any text, because the reports are deleted with the run. A later revision or a repeated save without the override is therefore refused too, also when the revision lowers a label itself. Rounds of older versions carry no reviewer ratings, so an approval among them is judged by the labels it shows.
- **The save refuses an unjustified `APPROVE`** (`approval-not-justified`), because a refused call can be repaired and a posted approval cannot. A trusted `action_override: APPROVE` lifts the severity part. It never lifts completeness, because nobody can judge what was not reviewed.
- **No save, no approval.** Freeze refuses an `APPROVE` that is not sealed (`approval-not-saved`), because only a saved round was checked. An approval that an older version saved lacks the mark of this check (`approval_checked` in the verdict), so it does not count as sealed (`approval-not-checked`) until a revision saves it again. The review still goes out as COMMENT with every finding and the reason, so a failed save never blocks delivery, as [ADR-0006](0006-best-effort-bookkeeping-audit.md) requires.
- **A revision may change the event** to COMMENT, or to exactly the action in `action_override`. Without that condition a revision could remove a major from the text and turn a COMMENT into an approval.
- **The saved format stays compatible.** The verdict gains the optional `on_base`, `rated` and `approval_checked`, and `by_origin` is filled when it is known. Older rounds keep their counts and `clean`. A revision can lose an id from the list, never gain one, because origins end with the run.
- **Lower ratings must not hide findings**, so the confidence filter keeps minors from 0.5, and `Unconfirmed` names those it removes.

## Consequences

**Good**: small and old problems no longer prevent a deserved approval, and no approval goes out that the tool did not check and save.

**Bad**: a wrong origin on an unchanged line remains a reviewer's judgement. The tool does not check whether a blocker on the base led to COMMENT or REQUEST_CHANGES. It cannot see whether an override came from the user. When saving fails, a deserved approval becomes a COMMENT.

**Neutral**: the light review counts and acts as before and never approves.
