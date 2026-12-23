---
id: ADR-0012
status: proposed
date: 2026-12-20
scope:
  - src/review-evidence-*.ts
  - src/review-code-head.ts
  - src/review-git.ts
  - src/review-git-index.ts
  - src/review-local-snapshot.ts
  - src/review-run-area.ts
  - src/review-workspace.ts
  - src/review-worktree.ts
  - src/review-input-schema.ts
  - src/review-unit-plan.ts
  - src/review-pr.ts
  - src/review-persist.ts
  - src/review-sync.ts
  - src/review-post.ts
  - src/review-callers.ts
  - src/review-shell-profiles.ts
  - src/protected-agents.ts
  - src/v2/enforce-protected.ts
  - src/v2/register-tools.ts
  - agent/corvus-review*.md
  - agent/pr-context-gatherer.md
  - agent/pr-code-reviewer.md
  - agent/security-reviewer.md
  - skill/corvus-review-r*/SKILL.md
  - skill/corvus-review-extras/*.md
  - package.json
  - README.md
  - AGENTS.md
  - CHANGELOG.md
  - docs/CORVUS-REVIEW-SKILL-SET.md
  - src/__tests__/review-*.test.ts
  - src/__tests__/build.test.ts
---

# ADR-0012: Full Review Uses Revision-Bound Evidence and Read-Only Snapshot Workspaces

Host scope: since [ADR-0011](0011-opencode-v2-only.md), Corvus supports OpenCode 2 only; host references below mean OpenCode 2.

Partially amends proposed ADR-0003's tool inventory, ADR-0006's sync wording,
ADR-0007's light-only worktree/shell scope and unchanged-full-review clauses,
ADR-0008's single R1 evidence envelope, and ADR-0014's product-sync expectations.
Accepted records remain unchanged.
The action precedence of ADR-0005, presentation-only merging of ADR-0010 and host
contract of ADR-0011 remain in force.

## Context and Problem

Reviewing a moving endpoint repeatedly can mix revisions. Copying hunks through the
orchestrator also spends input space on transport rather than analysis. Switching
the invoking checkout or synchronizing state through it changes the user's working
context. A head SHA alone cannot distinguish dirty LOCAL views.

The implementation separates evidence, surrounding-code access and saved review
state: capture and reference operations live in `src/review-evidence-ops.ts:120-240`,
workspace ownership in `src/review-workspace.ts:229-335`, input enforcement in
`src/review-input-schema.ts:179-207` and `src/review-persist.ts:577-605`, and sync
refusal in `src/review-sync.ts:132-159`. Shell Git can run configured helpers on
untrusted content; the model shell cannot inherit the tool runner's controlled
environment (`src/review-git.ts:19-59`, `src/review-shell-profiles.ts:81-108`).

## Considered Options

- **Fetch into the user's repository** — rejected because refs, fetch metadata,
  shallow state or maintenance can change even without switching branches.
- **Embed hunk IDs in patch headers** — rejected because headers vary by source;
  coordinates should select frozen records without rewriting source evidence.
- **Use API bracketing as the guarantee** — rejected because live listings can
  move A→B→A between checks and omit patches. Retain it only as degraded evidence.
- **Copy complete identities into review input** — rejected because model
  reserialization can drift; let persistence resolve an opaque reference instead.
- **Model-authored page-chain receipts** — rejected because verbose model reports cannot independently prove delivery and serial chains waste retrieval turns.
- **Add a new evidence tool** — rejected because operations on the existing PR
  tool retain one caller-policy and registration surface.
- **Allow reader shell Git with neutralizing flags, `-c` overrides or an `env`
  prefix** — rejected because flags do not close all helper/promisor paths,
  custom helper names cannot be enumerated, and shell grammar cannot reliably
  enforce a complete environment across launchers.
- **Keep in-place state sync** — rejected because making opt-in appear functional
  is not worth merging or committing through the user's checkout.
- **Capture exact objects in a separate store, retrieve by coordinates and use
  owned read-only workspaces** — chosen because one frozen evidence set can serve
  every detector without giving it mutation authority.

## Decision

- Capture once per run in a private tool-owned area under the user cache home,
  because evidence storage must not repurpose the user's repository. A separate
  bare store borrows readable objects through alternates; fetches, new LOCAL
  objects, captures, identities and snapshot registrations stay tool-owned.
  Acquisition tries readable exact objects, exact fetch, a verified PR head ref,
  then a compare-selected merge base with exact-object fetch before degraded API
  capture, because no step may substitute a newer head. Capture/workspace
  operations write nothing to the user's repository, index or working files.
- Bind `evidence/1` to repository/mode, observed raw head, verified code head,
  requested base, effective merge base and its source, LOCAL snapshot identity,
  and `canonical-patch/1` capture handle/digest/counts, because source and revision
  are part of evidence identity. SHA-256 covers canonical sorted-key JSON.
  Run-scoped capture handles expire on release, because saved provenance must not
  imply that cached patches remain available for later reads.
  `local-snapshot/1` binds captured HEAD, staged tree and disk tree, because dirty
  content at one HEAD must remain distinguishable. State-only classification
  requires the subject prefix, one parent and complete non-empty review-namespace
  paths; incomplete verification yields unavailable identity, because a subject
  alone cannot prove a commit contains no code.
- Freeze bounded PR description and linked closing-issue text beside, not inside,
  the evidence identity, because requirements need stable provenance without changing
  the identity digest. Keep at most 32,768 description bytes and 16,384 issue bytes
  across at most 10 issues; disclose truncation and unavailable issues as gaps.
  Store text only in a line-safe, untrusted run-area artifact, read before requirement
  and decomposition work; persistence resolves reference records, never copied text.
- Resolve `<path>#n`, `<path>#a-b`, `<path>#*`, `<path>#n:L<a>-<b>` and
  `<path>#n:R<a>-<b>` against an explicit capture, because hunk ordinals and side
  ranges belong to captured bytes. Split at the last `#`; `#*` selects one
  reviewable scope, rename records use the new path, and base-side slices address
  deletions. Derive ranges from hunk headers, clip slices to their side and report
  explicit errors, because a second hand-maintained range table would drift.
  Preserve binary/metadata and unavailable records and exclusion reasons.
  Verify GitHub inline anchors independently, because canonical and GitHub hunks
  need not be identical.
- Put `capture`, `inventory`, `evidence`, `content`, `history`, `blame` and
  `lineage` on `corvus_review_pr`, because the existing tool can enforce operation
  callers. Full orchestrators capture; the gatherer and full detectors retrieve
  their own evidence. Context operations use a hardened Git runner in the store,
  with scrubbed `GIT_*`, fixed configuration and literal paths, because reader
  shell Git cannot enforce that environment. Spawn PATH-resolved `git` while
  retaining non-Git environment variables, because host guards and tracing must
  observe tool processes. Context reads do not establish hunk coverage; indexed
  evidence pages use a tool-owned ledger for labelled non-resolve detector reads, because
  assignments alone do not prove retrieval. Retrieve page 1 then remaining pages
  in parallel. Reads by unit label and `coverage` take coordinates from the checked
  unit plan, because sending them once avoids copying errors. The `coverage` operation
  settles supplied-detector-session delivery and
  per-capture hunk/side coverage into an immutable record; detector reports describe
  analysis limitations without authoring receipts. Recover host-spilled pages by
  complete reads before relying on them, because generated output may be truncated.
  Amended by [ADR-0019](0019-tool-owned-briefs-reports-and-status.md): `brief`, `report` and `state` replace `coverage`, and a page counts
  only when it is in view at a report.
- Freeze LOCAL disk as primary and staged as secondary when different, including
  eligible non-ignored untracked files, because either view can contain changes
  absent from the other. Read/copy index bytes in process and use only tool-owned
  indexes for Git plumbing; support split/sparse indexes and sparse checkouts,
  because preserving the user's index is mandatory. Refuse unmerged entries with
  paths; disclose unsupported file/filter cases, because omissions must not look
  like clean coverage. Both views need coverage or an explicit omitted-view gap.
- Use `workspace_mode: auto | isolated`, default auto, because safe exact-state
  reads avoid unnecessary population while forced isolation supports parallel
  work. Auto admits in-place only after a mutation-free exact-clean check;
  otherwise populate a read-only raw-blob snapshot in the store, without hooks,
  filters or live symlinks. Without a local repository, use the store or report no
  workspace. Expose common `acquire`/`release` to review orchestrators and
  non-review Corvus agents, not evidence readers, because tool ownership must
  govern creation and removal. Recheck drift before detection and synthesis;
  release only receipt-matching snapshots/run areas after final state writes,
  before lock release, because stale context and foreign cleanup must fail closed.
- Enforce full-orchestrator and evidence-reader shell profiles in both
  `permission.evaluate` and `tool.execute.before`, because widened user rules or
  workdir-free permission checks alone cannot preserve the boundary. Evidence
  readers are the gatherer and two full detectors: closed literal utilities,
  `rg --no-config` first and exactly `git rev-parse HEAD`; object/history reads
  belong to capture-bound operations. Full orchestrators retain only auth status,
  HEAD, UTC timestamp and artifact-digest forms. Check realpath roots before
  execution, retain user models/additional denies or asks and reject pattern and
  expansion characters even when quoted, because source text is data, not shell
  authority. Add the gatherer to the protected file-mutation roster for the same
  reason. Amended by [ADR-0019](0019-tool-owned-briefs-reports-and-status.md): the two full detectors may store their own report. Light keeps its separate evidence and shell policy.
  Amended by [ADR-0020](0020-saved-review-decisions-and-notes.md): the gatherer may store notes for the reviewers.
- Keep `review-input/1` reference-only with a 65,536-byte serialized ceiling,
  because copied evidence does not belong in a shared dispatch envelope. Validate
  direct writes and staged appends/finalization, rejecting legacy and chunk-key
  transport; check containment before content. Resolve the supplied `evidence_id`
  from the live run record, because models must not copy authoritative identities.
  Keep decomposition planning out of common input and briefs controls-only,
  because plain detection must remain independent of module/contract planning.
  Amended by [ADR-0020](0020-saved-review-decisions-and-notes.md): the input file is gone; `notes` and `brief` carry its content.
- Default `state_sync` to false and require explicit valid true, because saving
  local state does not authorize Git delivery. Keep resolution and local
  persistence; valid pull/push calls return `isolated-sync-unavailable` with zero
  Git calls for every checkout shape, because isolated sync is not available yet.
  Remove in-place sync rather than retain an unsafe fallback. This does not change
  planning/implementation project-memory policy or writer authorization.
  Amended by [ADR-0017](0017-shared-review-state-hidden-ref.md): explicit opt-in now syncs through a hidden ref.

## Consequences

**Good**: detectors share frozen revision-bound evidence without copied patches or
PR checkout. Dirty LOCAL identity retains both views. Context reads and workspace
cleanup have explicit tool ownership; configuration cannot widen shell profiles.
The limit is explicit: delivered is not read — the coverage record proves that every
page reached one detector session's context, not that the model considered every hunk.

**Bad**: captures and snapshots cost cache space and object reads. Git 2.29.0 is
the shared floor; full LOCAL snapshots (disk, staged and untracked content) and in-place workspace verification require 2.36.0, while Git 2.29.0–2.35.x supports an explicit committed-range LOCAL review with omitted staged, unstaged and untracked work disclosed. Light LOCAL retains a bounded live tracked-file diff on these versions, without frozen snapshot guarantees or untracked-file patches.
Opted-in state sync currently refuses (amended by ADR-0017). The [known limits](../../README.md#full-review-known-limits)
include later plugin/shell-hook changes, unrestricted non-shell host tools and
researcher, device/FIFO reads, ignored global LOCAL attributes, force-pushed object
availability, API-selected merge-base ambiguity, API listing/patch limits, drift
and realpath races, borrowed-object timestamp refresh and bounded stale-area
pruning. These are disclosed boundaries, not sandbox guarantees.

**Neutral**: light retains locate/create/remove and its existing detector reads;
the shared `diff` correction keeps code-side boundary-crossing renames/copies.
Eight review tools remain. Action precedence, axis-separated detection,
presentation merging, verdict/history and freeze → preview → authorization →
writer-only posting retain their existing owners.

## Verification

Evidence, input, workspace and shell-profile tests cover frozen reads, two LOCAL
views, containment-before-content rejection, user-checkout/index preservation,
ownership-bound release, hostile configuration and tighten-only hook decisions.
Sync guard tests require refusal with zero Git calls (amended by ADR-0017). Documentation/packaging
checks require this proposed record and linked decision records in the package.
