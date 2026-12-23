---
id: ADR-0007
status: proposed
date: 2026-11-01
scope:
  - agent/corvus-review-light.md
  - agent/pr-light-reviewer.md
  - skill/corvus-review-light/SKILL.md
  - skill/corvus-review-extras/state.md
  - src/protected-agents.ts
  - src/review-callers.ts
  - src/review-storage-class.ts
  - src/fixed-denies.ts
  - src/review-pr.ts
  - src/review-worktree.ts
  - src/review-lock.ts
  - src/review-post.ts
  - src/review-sync.ts
  - src/review-persist.ts
  - src/review-payload.ts
  - src/v2/register-tools.ts
  - src/v2/enforce-protected.ts
  - agent/pr-comment-writer.md
  - scripts/smoke-review.sh
  - scripts/check-review-artifacts.ts
  - src/__tests__/review-light-contract.test.ts
  - src/__tests__/review-worktree.test.ts
  - src/__tests__/check-review-artifacts.test.ts
  - README.md
  - docs/CORVUS-REVIEW-SKILL-SET.md
  - AGENTS.md
  - CHANGELOG.md
  - docs/decisions/0007-light-review-single-detector-shared-namespace.md
---

# ADR-0007: Light Review Uses Concurrent Axis Briefs, a Tool-Owned Sibling Worktree and Local-Only Shared-Namespace Artifacts

Host scope: since [ADR-0011](0011-opencode-v2-only.md), Corvus supports OpenCode 2 only; host references below mean OpenCode 2.

Amended by [ADR-0012](0012-revision-bound-evidence-and-snapshot-workspaces.md) for common
read-only workspaces, full-review shell profiles and default-off sync refusal. The context's
checkout/default-sync observations describe the earlier full-review implementation.

## Context and Problem

`@corvus-review` rounds measured 27–74 min (avg ~43, ~69 orchestrator turns, ~$54) on a
multi-contributor repository, where competing reviews land and the contributor pushes
fixes before the Corvus review posts (maintainer measurement). The critical
path is model generation in serialized phases: R1 gatherer/researcher (~7 min), the
orchestrator building `review-input.json` (3–18 min), `pr-code-reviewer` (~11.5 min avg,
`skill/corvus-review-r2/SKILL.md:26,32`), and orchestrator-only R3 synthesis with ~44 staged
appends (~9 min, `skill/corvus-review-r3/SKILL.md:62-66`).
The full review also commits review state to the PR branch by default
(`skill/corvus-review-extras/state.md:27`, `README.md:393`) and checks the PR out
(`skill/corvus-review-r0/SKILL.md:39`); in repositories with other contributors those state
commits pollute their branches. The user asked for a light variant that keeps review files
local and publishes to GitHub autonomously.
A faster variant must keep the untrusted-content boundary (detectors are protected and
mechanically read-only, `src/protected-agents.ts:13-17`), the posting-integrity chain
(ADR-0003, ADR-0004) and the writer's fixed artifact layout (`agent/pr-comment-writer.md:39`).
R2 uses two parallel axis children (`skill/corvus-review-r2/SKILL.md`, Axis and Child Mapping); this record does not change R2.

The adaptive-scope follow-up delegated scope judgment to the detector rather than fixed
file/changed-line thresholds. The subsequent 0.11.0-beta.0 run on PR #15 recorded 35
orchestrator turns, 43 calls, 8m15s orchestrator elapsed and approximately $2.04 total cost
(measured bad run). Its output lacked a Corvus
opening/clear axis separation, copied verbose evidence and summary fields, and widened an
inline anchor before relocation. A 514,396-byte diff exceeded the
512,000-byte transport limit; the whole-file-list fallback spilled before anchor verification.
The user asked for clearer, shorter reviews, subagents and a PR-head worktree next to the
repository, cleaned up afterward.

The detector still owns untrusted analysis; the orchestrator owns trusted axis/head controls
and validates reports (`agent/pr-light-reviewer.md`, Trust and Capability Boundary/Report
Format; `skill/corvus-review-light/SKILL.md`, steps 4–6). Shell deny patterns inspect command
text, not workdir: issuing `git read-tree -u --reset HEAD` in the wrong directory would reset
the user's index and overwrite tracked modifications. A regular checkout can run a
post-checkout hook or smudge/process filters chosen through PR attributes; materialized
symlinks can redirect reads to host secrets. The lifecycle therefore needs a tool-owned
boundary rather than trusting model-issued shell population (`src/review-worktree.ts`,
context/treeEntries/populate/worktree).

## Considered Options

- **Reuse both R2 detectors with short briefs** — rejected because `pr-code-reviewer` alone
  is the measured 11.5-min critical path and its contract expects R1/R2 evidence objects
  (`agent/pr-code-reviewer.md:18-24`).
- **Orchestrator-only detection** — rejected because the orchestrator holds write and
  posting authority; reading attacker-controlled diffs there removes the read-only
  detector boundary.
- **A `light` flag on `corvus-review-auto`** — rejected because Invocation Mode and caller
  policy key on fixed agent identity (`skill/corvus-review-extras/state.md:9`,
  `src/review-pr.ts:85-92`); a flag would keep the R0–R5 skill chain and leave state sync
  reachable through repository config (`skill/corvus-review-extras/config.md:11`).
- **Interactive preview gate** — rejected by the user: the approval wait delays a review
  whose value depends on landing before the contributor's next push.
- **Push state like the full review** — rejected by the user: state commits pollute
  contributors' branches.
- **Block sync calls from the light identity only** — rejected because synchronization
  snapshots, stages and commits the whole selected root except `.staging`
  (`src/review-sync.ts:97-108,188-203`), so a later or overlapping full review would still
  commit files a light run left behind.
- **Replace the light primary's whole permission object** — rejected because replacement
  discards user-supplied extra denials such as the harness's writer-dispatch deny;
  `src/v2/enforce-protected.ts` instead enforces a tighten-only boundary at request time.
- **Separate or self-ignoring light root** — rejected because the writer path check, sync
  root, verdict identity and v2 marker pattern accept only `pr<N>|local-<slug>`
  (`agent/pr-comment-writer.md:39`, `src/review-sync.ts:24`, `src/review-pr.ts:269`), a
  second root is not serialized by the shared lock, and silently editing ignore files
  changes the user's repository configuration.
- **Switch the user's checkout to the PR head** — still rejected because it changes their
  working context. A detached sibling worktree answers the earlier "check out the PR head"
  objection without switching their branch or overwriting their files.
- **Object-only PR-head reads** — retained as fallback, not the primary route, because
  `git show`/`git grep` give exact-head evidence but do not provide the requested navigable
  file tree. Creation/access/verification gaps still need disclosure, even when fallback
  recovers some context.
- **Model-issued `git worktree` plus shell `git read-tree -u --reset` population** — rejected
  because a wrong shell workdir can destroy uncommitted main-checkout changes, and text-based
  denies cannot prove directory ownership. Ordinary checkout also exposes hooks, filters and
  symlink redirects; a shell worktree prune would affect other owners' registrations.
- **Tool-owned detached sibling with raw-blob population and owned-only removal** — chosen
  because validated controls, canonical paths and an explicitly selected new-tree index keep
  those mutations out of the model's shell authority, while avoiding checkout/filter execution
  and storing symlink blobs as ordinary files.
- **Fixed file/changed-line thresholds with size-triggered risk focus and full-review advice** —
  rejected for light mode because size alone does not describe risk concentration, generated
  changes or reviewable complexity; the follow-up explicitly delegates that judgment to the
  detector. The existing transport limits remain evidence-retrieval limits, not scope policy.
- **Hard supplementary-read ceiling** — replaced by soft guidance because a fixed count can
  stop decisive context gathering while still spending reads on low-value evidence. Each
  brief records its reads and unresolved context; light is a judgment-bounded pass, not a
  thoroughness promise or numeric context budget.
- **One protected detector covering both axes** — replaced because the observed review carried
  all detection context in one child and failed the presentation requirements. The evidence
  does not prove topology alone caused that output; separate axis briefs plus a compact
  rendering contract are the chosen improvement, with extra child cost explicitly accepted.
- **Exactly two same-identity axis briefs with detector-led omission** — replaced after the
  beta.1 PR #15 run reviewed 31 of 58 files on Standards and omitted tests/checker/docs
  (measured on 2026-11-01). Size-driven sampling did not meet the user's
  coverage expectation; that observation does not establish quality parity or a benchmark.
- **Adaptive cohesive file shards, all axes in one foreground batch** — chosen because it
  scales coverage through parallel context rather than dropping reviewable files, while
  preserving the protected identity and shorter orchestration path. Additional cost is accepted.
- **Autonomous light orchestration + tool-owned sibling tree + local-only shared-namespace
  state** — chosen, retaining the existing writer and integrity chain.

## Decision

- Prior-review awareness reuses the shared reviews/marker/disposition machinery and adds
  all-reviewer `prior_threads` without changing full-review fields, because prior comments
  are part of the PR evidence rather than a delta-only scope filter. Each shard independently
  fetches reviews and filters its own focus-path/PR-level untrusted feedback, then
  adjudicates it with current-head evidence, because per-shard parent feedback assembly
  serializes dispatch. Trusted control blocks contain no prior_feedback; reports retain
  source metadata/classifications, while parent history serves rounds/no-new-findings.
  Synthesis links earlier
  open/fixed Corvus findings and confirmed major-or-higher concerns from others instead of
  reposting duplicates. Complete same-head results with zero new findings and unchanged known
  statuses finish locally as `no-new-findings`, because another identical review adds no new
  information; unknown history/statuses cannot establish that predicate. Fixed-status and
  skip history require authenticated author login AND a valid Corvus marker, because copied
  marker text from another reviewer cannot establish Corvus lineage. For feedback only, a part key by that author counts as the marker ([ADR-0018](0018-split-large-reviews-into-posts.md)). Cleanup remains mandatory.
- Light defaults to denying all tools with authored exceptions for required review tools,
  skill/reference reads, restricted shell and the two children, because direct Code Mode,
  web or mutation tools otherwise bypass the orchestration boundary. OpenCode 2 keeps the
  packaged capability ceiling tighten-only, preserving user restrictions/model choices.
  Shell workdir must realpath to the session, its Git top-level, a tool-located repo
  or run-owned worktree, because a workspace can contain the reviewed clone. The
  shared grammar permits read-only Git/utilities, not shell fetch or mutations;
  status requires a located repo and owned trees permit only the Git HEAD check.
  v2 `tool.execute.before`
  exposes host identity and input; permission evaluation lacks workdir, and shell.create
  lacks identity (`src/v2/enforce-protected.ts`). Unknown paths/discovery fail closed;
  external concurrent directory replacement remains a realpath TOCTOU residual.
  The light checker accepts sourced review-body IDs as well as thread-comment IDs and
  parses only trusted brief controls, because feedback text is not a control oracle.
- Literal shell expansions are rejected by the shared fixed-policy predicate during OpenCode 2
  request-time permission evaluation and the `tool.execute.before` hook, because wildcard maps
  cannot express literal `*`/`?` denials. Only an entire exact cat-file command may retain `^{commit}`.
  Host denies and asks are never relaxed (`src/v2/enforce-protected.ts`, `src/fixed-denies.ts`).

- All foreground `pr-light-reviewer` shards of both axes run in one batch per attempt,
  because distinct trusted briefs separate context without weakening the protected identity.
  `axis: standards` covers architecture/correctness/conventions; `axis: spec_security` covers
  Spec across eligible dimensions plus independent security attributed Standards/security.
  IDs include the axis brief and one-based shard (`ls<k>-…`, `lsp<k>-…`), findings keep
  axis/dimension attribution, and a failed shard preserves other valid evidence with one
  Review-limits gap naming uncovered paths, not a repair detection pass. Movement re-plans
  shards (`skill/corvus-review-light/SKILL.md`, step 5).
- Sharding/index follow-up: plan from trusted file names and available per-file sizes, without
  parent code reads; use one shard per axis when comfortably reviewable, otherwise cohesive
  directory/module groups, tests beside code and docs together. Every changed file belongs to
  exactly one shard per axis, because parallel coverage replaces size-driven omission. Each
  shard reviews every eligible assigned hunk; only generated/vendor/lock/binary/snapshot/minified
  content is omitted with reasons, and risk focus/sampling require unavailable evidence. Union
  findings per axis and deduplicate same-path, overlapping-line, same-dimension/title-intent copies,
  then cross-axis copies with the same root cause/fix under light's own contract (full-review presentation follows ADR-0010),
  keeping first ID, highest severity/confidence and both axes, indexed once under Standards with Spec shared counts. Each inline gets one linked axis-index
  line from tool-verified `anchors` results' `diff_anchor` (`diff-` + sha256(path)) and exact RIGHT coordinates;
  relocation replaces its index with the unchanged compact body finding, because the body must
  expose every finding without duplicating inline detail. LOCAL has no links. Light acquisition
  rejects `force: true` on OpenCode 2 and uses default-deny shell and child-dispatch allowlists, because
  held-lock ownership and the no-delivery authority boundary must survive config overrides
  (`src/review-lock.ts`, `agent/corvus-review-light.md`, `src/__tests__/fixtures/review-light.ts`).
- Each shard has no fixed file/changed-line/shard maxima, review time limit or supplementary-read
  ceiling, because useful context varies by complexity. `all_diff_files` means every assigned
  path/hunk; advisory size config cannot force omission/no-post. Soft guidance prioritizes enclosing code,
  decisive callers and tests, ending low-value investigation while recording all beyond-diff
  read attempts, including failures. Inventory/diff/patch retrieval is not supplementary context.
  Reports retain discovered/selected/reviewed/omitted/unavailable scope, reasons and null unknown
  counts; validation reconciles inventories/regions/read accounts without parent code analysis.
  Combined coverage uses path/region unions rather than summed overlapping counts, because
  independent briefs can inspect the same files (`agent/pr-light-reviewer.md`, steps 3–5/Report
  Format; `skill/corvus-review-light/SKILL.md`, step 5).
- PR mode creates one disposable detached sibling worktree after successful lock acquisition
  and tool-side repository location, because navigable exact-head files answer the user's request
  without changing their checkout. Locate searches the session/top-level and descendants
  at depth ≤3 with a 200-directory/deadline bound, skipping hidden/vendor/symlink dirs.
  The tool verifies GitHub HTTPS/SSH fetch remotes, then create revalidates and fetches
  the PR head using argv, scrubbed Git environment, disabled hooks and HTTPS/SSH-only
  protocols before checking the exact commit. This replaces model-shell preparation,
  because remote matching and mutation belong to the tool's ownership boundary.
  No matching repo/remote skips creation with a disclosed GitHub API /
  available-object fallback (`agent/corvus-review-light.md`; light skill, step 4).
  Only `corvus_review_worktree` owns locate/fetch/create/remove, and those operations remain
  callable only by light. ADR-0012 adds separate common acquire/release operations. The light route derives the canonical sibling path from the
  tool-located repo_root, validated PR/code_head/runId (`runid6` = SHA-256(runId) prefix); the skill uses the returned
  path verbatim, never a PR-selected cwd. Raw-blob population avoids hooks/filter execution,
  disables fsmonitor, selects only the new worktree index, validates tree paths, stores symlinks
  as regular files and reports skipped submodules. Detectors verify HEAD before read/grep/glob;
  no other Git command runs inside the unstatted-index tree, because status/diff can re-hash
  files through clean filters. They never execute PR code, builds or tests. Failure falls back
  to outside-tree object reads with a disclosed gap (`src/review-worktree.ts`, context through
  worktree; `agent/pr-light-reviewer.md`, step 5).
- Every successful create retains its original tuple for removal on all terminal routes and
  before restart re-creation, because lock loss or posting failure must not leak an owned tree.
  Removal precedes lock release, verifies registration/head ownership and confirms directory
  and registration absence. LOCAL, intake CLOSED/MERGED and held/denied locks create none.
  Existing/stale-looking trees are reported, never removed/pruned; failed removal names the
  exact path and manual remedy, and unconfirmed-create rollback needs manual inspection before
  removal (`src/review-worktree.ts`, removeOwned/worktree; light skill, steps 4/6/10).
- The shared writer verifies comment coordinates through `corvus_review_pr` files `anchors`,
  because even one paths-filtered patch can spill and be line-truncated by the host. The tool
  paginates all records and verifies added/context RIGHT spans within one complete hunk,
  returning compact postability/reasons/diff anchors without patch text; unfiltered and
  paths-only calls stay unchanged. Light synthesis moves false/missing anchors body-only
  before freeze; only writer-reported unresolved anchors relocate afterward, and placements
  are never widened by the orchestrator (`src/review-pr.ts`, fileAnchors/verifyAnchors;
  `agent/pr-comment-writer.md`, step 3; light skill, steps 6/9).
- `corvus-review-light` is the autonomous orchestrator (question denied, Invocation Mode
  autonomous) and dispatches only that detector and the existing `pr-comment-writer`,
  because the writer and `corvus_review_post` remain the sole posting route (ADR-0003) and
  authorization binds the previewed frozen digest, event and code head (ADR-0004).
- Light coverage is always recorded as partial, because the existing fail-closed precedence
  then never approves (overrides included), permits severity-derived `REQUEST_CHANGES` only
  for a retained blocker/critical at the confidence floor and lets an eligible trusted
  `REQUEST_CHANGES` override apply inside the cap (`skill/corvus-review-extras/SKILL.md:61-63`).
  Candidate persistence, freeze and post also reject light-class APPROVE, because prompt
  rails alone cannot enforce the never-APPROVE contract at the mutation boundary; full-review
  APPROVE is unchanged (`src/review-persist.ts`, rejectLightApproval; `src/review-payload.ts`,
  freeze; `src/review-post.ts`, readArtifact).
  Fixed edit/write/patch denies, caller-routed `.light` persistence/freeze and
  packaged shell/child-dispatch allowlists enforced on OpenCode 2 close direct-tool,
  shell-write and alternate-child full-class artifact authoring because user allows
  cannot widen those capabilities, while additional user denials still hold.
  The marker leads directly into the literal Corvus opening: PR identity, action/head/statistics
  and axis counts, then Standards and Spec sections with one-line headlines. Each finding has
  its Conventional Comments identity, ≤3 short problem/impact lines and one suggestion/fix,
  because light output must remain legible without copying local evidence fields or detector
  summary filler. Inline-first findings have exact-diff index links, not duplicated body detail;
  relocation replaces the index with that compact finding in its own axis. Review limits use ≤3 short factual bullets for
  applicable scope/rationale, omissions/overflow and material gaps, without a generic banner.
  Full-review advice names consequential uncovered risk, material gaps or deeper complexity,
  because size or omission alone is not that evidence. Zero findings is neither approval nor
  complete coverage. Complete inventories, diagnostics and evidence fields stay in the local
  ledger, because actual coverage must remain auditable without bloating the post (light skill,
  steps 6/9/10). Every retained minor is fully detailed inline or body-only, because count-only
  overflow hides actionable findings; nitpicks remain excluded.
- Review state stays local: light candidates, staging and frozen artifacts live in a
  located repo's `.corvus` via absolute-path adapter routing (full-review routing unchanged), because
  a containing workspace's own Git repository is not the reviewed repository. Without a
  located repo, session-storage fallback is an explicit limitation. Artifacts use a
  tool-owned storage class inside the shared root, chosen by the tools from caller identity,
  which remains sync-ineligible along with `.staging` and namespace `lock.yaml`/`.lock`
  when `.light` exists, even when empty, because an overlapping full review must not
  transport light artifacts or active/deleted locks. The writer's artifact-path contract
  widens only for that class's PR post request. Under ADR-0012, pull/push now refuse with
  zero Git calls because isolated sync is not available yet; the exclusion policy remains
  a requirement for any synchronization implementation, not a claim of a current push.
  Amended by [ADR-0017](0017-shared-review-state-hidden-ref.md): full review can sync through a hidden ref; light stays local-only.
- In-place non-fast-forward replay and temporary tracked-lock restoration are removed
  under ADR-0012, because state synchronization must not commit or merge through the
  invoking checkout. Keep local state and disclose the safe refusal instead.
- The light identity may call `corvus_review_sync` only for `resolve` (pull/push rejected by
  the tool), its persist calls are limited to candidate operations, and its fixed
  `question`, edit/write/patch and Git-mutation denies are re-applied tighten-only at
  the OpenCode 2 host boundary, because these
  guarantees must survive repository config and user permission overrides while preserving
  the user's additional denials and model choice.
- Light runs share the root's lock and the standard v2 marker and write no `<code_head>/`
  records, because the writer, duplicate lookup and serialization depend on that layout while
  a full review must never resume a light synthesis as if it were full coverage.
- PR metadata is read state-first at intake, after detection, after preview immediately
  before every writer dispatch (including recovery), and after a writer `head-moved` result.
  CLOSED/MERGED stops before lock acquisition or detection at intake, and without further
  detection or posting at later checks; terminal state takes precedence over drift, because
  the post tool checks only the commit-derived head (`src/review-post.ts:279-283`) and R5's
  safeguard is not loaded on the light path (`skill/corvus-review-r5/SKILL.md:27`). Raw-head-only
  changes with unchanged code_head/base SHA neither restart nor stop; unknown transport and
  other posting failures retain their existing recovery routes, not a drift restart.
- Code-head or verified base-SHA drift starts a fresh bounded light pass, because stale
  findings and authorization cannot safely describe the new target. Keep invocation identity
  and the held shared lock; refresh metadata, files, diff, review history and head content,
  reload config if the base moved, and recompute the history-only round/marker. Abort open
  staging under fresh ownership, discard prior findings/descriptor/authorization, reset
  per-attempt recovery allowances, and regenerate candidate/freeze/preview/authorization.
  Admit at most three detection attempts (initial plus two restarts); further drift stops
  without posting. Re-resolve the namespace on refreshed files: unresolved or changed root
  also stops without mutating a new root under the old lock. The local summary records
  attempts, each attempt's code_head/base SHA, terminal reason and the latest observed head
  on exhaustion; retained superseded artifacts are inert, not current authorization
  (`skill/corvus-review-light/SKILL.md`, steps 3–10).
- Restart admission requires lock age ≤90 min from acquisition, because the shared lock
  is fresh only below two hours (`src/review-lock.ts:45,150-168`) and has no renew operation
  (`src/review-lock.ts:44-50`). Reacquiring even with the same runId returns `held` while
  fresh; keep the acquired lock across attempts without reacquisition or renewal. The
  90-min ceiling leaves 30 min before expiry, not a guarantee that a detector finishes in
  time: read fresh-ownership status after every detector return, at restart admission,
  before each presentation revision's first mutation and before every writer dispatch.
  Require the acquired path/runId, unchanged started_at, finite `0 <= age_s < 7200` and no
  other-run holder; missing, expired, changed or unreadable ownership stops shared-artifact
  mutation and posting. Age >90 min refuses restart, not a fresh acquisition. No override,
  attempt budget or LOCAL mode disables ownership checks. Every terminal branch releases
  once if acquired, in delete mode with the owner check; another run's lock is preserved
  (`skill/corvus-review-light/SKILL.md`, steps 2, 6–10).
- An authenticated account's posted light marker shares round numbering but is a gap without saved full-review evidence, because [ADR-0013](0013-durable-saved-rounds.md) applies one last-gap rule to verdict history.

## Consequences

**Good**: isolated adaptive axis shards plus the writer (three children when one shard per axis
suffices), without full-path gatherer/researcher or review-input/document staging. Eligible hunks
stay assigned on large PRs. Compact output indexes every inline without duplicating detail. Exact-head file navigation keeps
the user's checkout intact, while tool-owned population/removal neutralizes hook/filter/symlink
hazards. Existing posting integrity, lock, marker, action precedence and sync-ineligible storage
are reused; strategy and coverage accounts keep detector scope inspectable.

**Bad**: adaptive sharding can increase detector sessions without a fixed upper bound;
three attempts still bound head churn. Host overlap and any runtime/cost improvement remain
unmeasured for this revision. Worktree population costs disk/time and needs a writable parent;
creation failures fall back with gaps, while cleanup failures must expose the exact path and
manual remedy. The tool/caller/permission surface spans OpenCode 2; removal preflights cannot
prevent external concurrent directory replacement. Protected identity/fixed-deny/storage
complexity remains, and light posts still advance rounds without checkpoints. Artifacts may
appear untracked. Once `.light/` exists, shared lock bytes/deletions remain sync-excluded even
for full review. Judgment-based scope and soft read guidance are less deterministic; consistent
coverage accounts do not prove that every consequential defect was found or establish parity.

**Neutral**: light's procedure and shell forms stay unchanged; ADR-0012 changes full-review
R0–R5, adds workspace_mode and makes state_sync default-off with safe refusal. Common
read-only workspaces and full-review shell profiles are no longer light-only concerns.
The light class and its namespace locks remain sync-ineligible; compact tool-verified anchors and the shared writer's
primary verification path preserve unfiltered/paths-only output. Both axis instances
use the same identity/model override. Advisory light size settings do not change full-pipeline
large-PR semantics. The 21-turn read-through target includes the mandatory skill load and is structural, not a live measurement.

## Verification

- Structural prompt tests pin the light roster to `pr-light-reviewer` and `pr-comment-writer`,
  `question` denied, and the absence of head-record writes and sync pull/push in the light skill.
- Pin concurrent distinct axis/shard briefs per attempt, disjoint complete file assignment,
  collision-free IDs, partial-failure evidence preservation, no hard read/time ceiling and
  the literal compact render template against checker regexes, including exact single/range
  index links, relocation replacement, unwidened placements and no duplicated inline detail.
- Worktree tests cover canonical/relative/symlinked root spelling, raw-blob population,
  hooks/filter/symlink neutralization, owned-only removal, non-owned tree preservation and main
  HEAD/index/file bytes. Caller tests keep locate/create/remove light-only while ADR-0012
  grants common acquire/release to its explicit caller roster.
- Checker/harness fixtures cover create→dispatch→remove→release ordering on posted, failed,
  terminal, drift, ownership-loss and refusal routes, plus no creation for LOCAL/intake terminal/
  held lock, cleanup-failure disclosure and registration/sibling-directory leak snapshots.
- Files/writer tests cover selected intact patches, missing/invalid paths, unchanged unfiltered
  output and the oversized-diff fallback, without guessed anchors or writer artifact edits.
- Sync tests require safe pull/push refusal with zero Git calls (amended by ADR-0017: for light only); light-class transport
  remains prohibited. Permission probes show user config cannot re-allow the primary's fixed
  denies while a user writer-dispatch deny survives.
- Caller-policy tests show `pr-light-reviewer` limited to detector read operations,
  `corvus_review_sync` pull/push rejecting `corvus-review-light` with zero git calls, and
  `corvus_review_post` still rejecting every caller except `pr-comment-writer`.
- Verify metadata-first CLOSED/MERGED stops at intake and mid-run, code-head/base drift
  restarts (including writer `head-moved`), raw-head-only changes ignored, three-attempt
  exhaustion, root-change and >90-min lock-age refusal, and ownership loss after detection.
- Verify each artifact-producing attempt and presentation revision has fresh authorization and the
  required ownership checks; the lock is never reacquired and is released once if acquired.
  Check the summary ledger against attempts/heads/terminal evidence, and marker-first bodies
  for applicable factual Review limits without a mandatory banner; partial action precedence
  and every retained minor is detailed while nitpicks remain excluded.
