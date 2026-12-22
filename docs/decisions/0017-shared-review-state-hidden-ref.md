---
id: ADR-0017
status: proposed
date: 2026-12-22
scope:
  - src/review-sync.ts
  - src/review-payload.ts
  - src/review-posted-proof.ts
  - src/review-verdict.ts
  - src/review-history.ts
  - src/review-round-compute.ts
  - src/review-receipts.ts
  - src/review-generation-store.ts
  - src/review-pr.ts
  - src/v2/register-tools.ts
  - scripts/smoke-review.sh
  - scripts/check-review-artifacts.ts
  - skill/corvus-review-r0/SKILL.md
  - skill/corvus-review-r5/SKILL.md
  - skill/corvus-review-extras/*.md
---

# ADR-0017: Saved Rounds Travel Through a Hidden Ref and Count Only When a Posted Review Proves Them

Amends these proposed records: [ADR-0004](0004-freeze-fits-before-preview.md) (in-budget artifact equals the candidate), [ADR-0006](0006-best-effort-bookkeeping-audit.md), [ADR-0007](0007-light-review-single-detector-shared-namespace.md), [ADR-0012](0012-revision-bound-evidence-and-snapshot-workspaces.md) and [ADR-0014](0014-smoke-mutation-attestation.md) (sync refuses; sync-on smoke), and [ADR-0013](0013-durable-saved-rounds.md) (receipts as the only trust anchor, no hidden line, every observed number is skipped).

## Context and Problem

A review session can be short-lived: it starts on a clean machine, reviews a PR and disappears. ADR-0013 keeps rounds and their receipts on one machine, so the next session cannot read earlier findings and starts with a full review. Sharing the files is not enough, because anyone who can push could write a round. A shared round needs a witness that its writer cannot forge.

## Considered Options

- **Commits on the PR branch** (the first design): rejected because every sync moved the PR head, could dismiss approvals and leave required checks pending, brought the files into the merge, and needed branch, base and protection checks.
- **GitHub's API instead of Git**: rejected because it needs about the same code, input support in the `gh` executor and a simulated object store in tests, and because its plain ref update accepted a non-fast-forward change without force.
- **Trust every account with write access**: rejected because those are exactly the accounts that can write the ref. Any of them could save a round, post it as their own review and become the next review's base.
- **Store receipts for imported rounds**: rejected because lasting trust in foreign rounds needs its own write order, recovery and resume rules.
- **A hidden ref, plus proof in memory by the own account or a short list**: chosen.

## Decision

- **Transport.** Rounds live in `refs/corvus/pr<N>` in the PR's base repository, because a ref outside the branches changes no PR, starts no workflow and works for stacked PRs. Git runs in a private temporary repository, because the user's repository must stay untouched. Each push is one commit with a lease on the fetched tip. After a failed push the tool fetches again and retries only if the ref moved or was locked, at most ten pushes, because two sessions may save at once and neither may lose a round (`src/review-sync.ts`).
- **Content.** Only manifests and generation members travel, because they never change once written. Push sends only rounds with a receipt on this machine, because unproven rounds must not be republished. Pull adds whole generations and skips existing ones, because an added file would spoil a valid local round. A listing over 4,096 entries, 16 MiB per file or 64 MiB in total is refused.
- **Interface.** Pull and push take the working directory, the root and the PR, because everything else follows from them. Each refusal has a fixed reason and none blocks posting, because bookkeeping never does (ADR-0006). LOCAL is refused without a Git call, because it has no PR.
- **Hidden line.** Freeze writes `<!-- corvus-review round-digest=<64 hex> -->` on body line 2 of a sealed full review, because a posted digest binds the whole saved round. In a review sent in parts it moves with the round marker to the last part ([ADR-0018](0018-split-large-reviews-into-posts.md)). When freeze adds no line, it replaces a planted one with `[removed]`, for light too, because a line posted by this version must always come from freeze. The line also appears with sync off, because freeze does not know the config.
- **Proof.** With sync on, each full-review verdict call accepts a pulled round if a submitted, unedited review from a trusted account, on this PR and made on that head, has its exact marker and equals the delivered form of the saved candidate, or its last part. An extra read of the last 100 reviews, made only when a pulled round has a matching post, supplies the bodies and edit times, and a failed or incomplete read proves nothing. Nothing is stored, because a proof that is repeated cannot go stale. A local receipt always wins. An imported round is never resumed, revised (`stale-generation`) or delivered, because those need a stored receipt. One proven round is not enough to continue: the full round that starts its chain and every round since must be proven or receipted here, because a delta covers only what changed after it (`chained` in `src/review-history.ts`).
- **Trusted accounts.** These are the session's own account and `trusted_reviewers`, default empty. The tool reads the list from the default branch, also for a PR into another branch, because a PR author must not supply it. Whoever can change that branch can already merge code without review. Do not list accounts that write PRs, nor `github-actions[bot]`, because any writer can drive it through a workflow. If the session's account wrote the PR, own-account trust is self-trust.
- **Numbering.** Directories and own markers move the numbering only when they are at most 100 above the highest number accepted so far, because one absurd number must not block a series. A directory further away stays a gap and forces one full review; such a marker is ignored. History looks at the latest 1,000 numbers only.
- **Smoke.** The sync-on mode is removed and any pull or push call fails a run, because a smoke run must never write to GitHub.

## Consequences

**Good**: a clean machine can read every shared round and continue a chain that is proven back to its full round. The PR, its checks and its merge are unaffected.

**What a forged round can do**: only accounts that can push to the base repository can write the ref, but forged files can also arrive with a checkout, also from a fork. A forged round can force full reviews, use up round numbers and put hostile text in a file someone may read. Deleting rounds costs a full review. **It cannot** become a base, hide findings, produce convergence, be resumed or authorize a post, except through the limitation below.

**Bad**:
- Accepted limitation: older versions do not clean line 2. Someone who predicts the complete body of such a post, and gets the hidden line into it, could prove a forged round. Upgrade every trusted session before turning sync on.
- Everyone who can read the repository can read the records, including reviews that were never posted. An opt-in on the PR's base branch is enough to publish them.
- A round is not proven when it was not posted, its post was edited or is older than the last 100 reviews, or the PR moved to another task folder. When this hits the full round of a chain, the next review is full. After a change to how reviews are split, older reviews sent in parts are not continued.
- If the proof read fails at sealing after a delta review, that round is saved as incomplete and the next review is full.

**Neutral**: the default stays off, and light and LOCAL reviews stay local. Refs outlive the PR until someone deletes them.

## Verification

- `src/__tests__/review-sync.test.ts` and its neighbours cover the transport, proof, numbering and freeze against a local bare repository and a fake `gh`.
- Measured on GitHub during design, with scripts rather than this tool: creating and updating the ref, stale pushes, six writers at once, and no change to the PR or its workflows.
- Not tested on GitHub: fork heads, organization rulesets that cover hidden refs, a read-only token and a real stack of PRs. Each should at worst end in a refusal and a full review.
