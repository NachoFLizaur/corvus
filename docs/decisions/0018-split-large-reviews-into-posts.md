---
id: ADR-0018
status: proposed
date: 2026-12-22
scope:
  - src/review-split.ts
  - src/review-payload.ts
  - src/review-post.ts
  - skill/corvus-review-*/*.md
supersedes: "ADR-0004 (fitting rule, omission counts and size footer only)"
---

# ADR-0018: A Review Too Large for One Post Becomes Several Posts

Partially supersedes ADR-0004 (fitting rule, omission counts and size footer only). Freeze before preview stays.

## Context and Problem

Freeze shortened a large review to a summary. Two reviews only slightly over the old 24,000-character body limit lost nearly everything: one kept none of its 57 findings, the other kept 2 and reported 0 omitted. Users want every finding reported.

## Considered Options

- **Raise the limit and refuse above it**: the cheapest; rejected because a larger review would not be posted at all.
- **Several artifacts, digests and writer calls**: rejected because it needs several approvals or a manifest that binds them, and adds more half-finished states.
- **Split inside the existing tools**: chosen.

## Decision

- **One artifact, one approval.** Only the total of 48,000 characters or bytes limits a post, because it stays below GitHub's observed 65,536 and OpenCode's tool-output cut. One function (`splitReview` in `src/review-split.ts`) derives the parts for preview, posting and proof, because the approved text must be the sent text.
- **Verdict last.** Parts keep the reading order. Earlier parts are COMMENT posts with a hidden key; the last one carries the event and, when the review has them, the round marker and the digest line, because a marker on GitHub then means that the whole review arrived and history needs no new rule.
- **Safe continuation.** The post tool skips parts it already confirmed, or that the complete review list shows from the own account. A part without a clear answer is not sent again, and later parts wait until the list shows it, because GitHub offers no idempotency key. A stop reports how many parts are posted.

## Consequences

**Good**: no finding is lost to size. **Bad**: a stopped delivery leaves posts without a verdict on the PR. An edit before the next attempt can post a changed part twice. The record of unanswered parts lives only in memory: after an OpenCode restart GitHub's review list decides, so a list that lags could cause one duplicate post. A block larger than a post may render badly where it is cut.
