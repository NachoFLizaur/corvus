---
id: ADR-0013
status: proposed
date: 2026-12-21
scope:
  - src/review-markdown.ts
  - src/review-generation-store.ts
  - src/review-receipts.ts
  - src/review-generation-contract.ts
  - src/review-state-io.ts
  - src/review-controls.ts
  - src/review-coverage.ts
  - src/review-evidence-coverage.ts
  - src/review-evidence-binding.ts
  - src/review-round-evidence.ts
  - src/review-round-compute.ts
  - src/review-history.ts
  - src/review-saved-candidate.ts
  - src/review-delivery.ts
  - src/review-storage-class.ts
  - src/review-verdict.ts
  - src/review-persist.ts
  - src/review-payload.ts
  - src/review-post.ts
  - src/review-split.ts
  - src/review-presentation.ts
  - src/review-finding-id.ts
  - src/review-callers.ts
  - src/v2/register-tools.ts
  - scripts/probe-tools.ts
  - scripts/check-review-artifacts.ts
  - scripts/review-round-audit.ts
  - agent/corvus-review*.md
  - skill/corvus-review-r0/SKILL.md
  - skill/corvus-review-r3/SKILL.md
  - skill/corvus-review-r4/SKILL.md
  - skill/corvus-review-r5/SKILL.md
  - skill/corvus-review-light/SKILL.md
  - skill/corvus-review-extras/*.md
  - src/__tests__/review-*.test.ts
  - src/__tests__/review-coverage.test.ts
  - src/__tests__/review-sealed-coverage-e2e.test.ts
  - src/__tests__/readme.test.ts
  - src/__tests__/prompt-structure.test.ts
  - src/__tests__/server-setup.test.ts
  - src/__tests__/check-review-artifacts.test.ts
  - README.md
  - AGENTS.md
  - CHANGELOG.md
  - docs/CORVUS-REVIEW-SKILL-SET.md
---

# ADR-0013: Full Review Saves Immutable Candidate-Backed Rounds with Receipt-Based History

Amends proposed ADR-0004's candidate/checkpoint clauses, ADR-0006's saved-state row
semantics, ADR-0007's verdict-history clause, ADR-0008's persisted-source clauses and
ADR-0010's persisted-original/alias clauses. Detection topology, distinct-defect
presentation, filtering authority and freeze → preview → authorization stay with
their existing owners because changing storage does not change those decisions.
Amended by [ADR-0018](0018-split-large-reviews-into-posts.md): nothing is fitted or capped any more, so the pre-fit candidate below is simply the saved candidate, and the clauses on fitting, `presentation-caps-exceeded` and `revision-analysis-mismatch` no longer apply. The delivery `reason` can also start with a note that a review is only partly posted.
Amended by [ADR-0021](0021-base-problems-do-not-block.md): origin counts exist for problems on the base, `clean` leaves majors on the base out, freeze refuses an unsaved `APPROVE`, and a revision may change the event to COMMENT or to the one in `action_override`.

## Context and Problem

A saved review must bind its presentation, coverage claims and verdict without
overwriting the previous usable review because delivery and later delta admission
depend on different evidence. The sealing compute assembles candidate, controls,
plan, evidence and verdict members together (`src/review-round-compute.ts:370`).
The delivery record is separate (`src/review-generation-contract.ts:55`) because
posting truth can change after the analysis has been sealed.

Branch-carried state cannot establish who published a round because a contributor
can replace both a body and its digests. The independent publication receipt and
current-revision predicate (`src/review-generation-contract.ts:20`) provide that
binding here. Posted bodies alone could not do so because fitting, since retired, removed inline
comments and finding detail; the pre-fit candidate remains the counted evidence
(`src/review-round-evidence.ts:37`, [ADR-0004](0004-freeze-fits-before-preview.md)).

Saved evidence identities must not promise future patch access because capture
handles expire on release under [ADR-0012](0012-revision-bound-evidence-and-snapshot-workspaces.md).
Resume therefore compares stable content/revision fields, not the run-specific
identity digest (`src/review-evidence-binding.ts:78`).

## Considered Options

- **Per-head overwrite snapshots, with or without digests** — rejected because
  digests detect a torn pair but independent overwrites cannot preserve the prior pair.
- **A second per-head candidate beside the document** — rejected because two
  independent renames still permit mixed state and overwrite earlier rounds.
- **Persist original findings in a side archive** — rejected because the saved
  review is the presented review; retaining detector objects recreates the large
  serialization and resume contract.
- **Model-staged controls record** — rejected because carrying large derived records
  through repeated model calls is unreliable transport and re-sends data the tool
  already holds; only the review and bounded analysis decisions need to travel.
- **Seal nothing when coverage inputs are missing** — rejected because it loses
  numbering and recoverable presentation even when the candidate itself is valid.
- **Full-scope-only chaining** — rejected because a push → review loop alternates
  full and delta rounds and cannot converge or reach the polish stop, unlike the
  released behaviour where delta rounds chained and counted.
- **Infer a format boundary or introduce an epoch** — rejected because deleting
  the first readable round would move the boundary, and unreadable evidence needs
  one rule rather than an upgrade exception.
- **Pure round-keyed directory** — rejected because independently allocated equal
  numbers would collide on one pointer; allocation suffixes preserve both entries
  so history can disclose the conflict.
- **Posted-body corroboration** — rejected because an equal fitted body binds
  neither omitted candidate detail nor controls or the unit plan.
- **In-repository publication ledger** — rejected because it can be forged or
  deleted with the state it is meant to witness.
- **Trust branch-carried state after integrity checking** — rejected because a
  consistent digest is not an independent publication witness.
- **Pointer-selected current revision** — rejected because an older genuinely
  published generation remains internally valid after a pointer rollback.
- **Add a posted fingerprint now** — deferred because local receipts are the
  trust anchor in this record; the stable manifest digest and single trust
  predicate permit a later authenticated posted binding without a format change.

## Decision

### Immutable Publication and Current Revision

Each reviewed head contains numbered round entries with unique allocation suffixes;
each entry contains immutable generations and one pointer because fresh rounds
and presentation revisions need separate identities. A generation binds the
pre-fit candidate, compact controls, optional unit plan, evidence identity and
verdict through member digests and a canonical manifest. The manifest includes
ordered ancestry references to earlier published revisions because descent should
remain checkable without their bodies (`src/review-generation-store.ts:34`,
`src/review-generation-store.ts:231`, `src/review-generation-store.ts:633`).

Publication requests member/directory flushes, writes a pending receipt before
installation and a published receipt afterward, because a rename sequence alone
does not witness publication. Fresh entries install whole; revisions install a
generation then replace the pointer (`src/review-generation-store.ts:687`).
Readers select once from a receipt snapshot and validate the selected manifest,
members and ancestry because the highest published receipt revision, not the
pointer, chooses currentness (`src/review-generation-store.ts:240`,
`src/review-generation-store.ts:419`). A disagreeing pointer is diagnostic;
a missing/invalid current revision is a gap, never fallback to an older revision.

Recovery settles pending receipts under fresh lock ownership because an interrupted
call may already have become visible. A valid fresh entry completes publication;
a pending revision completes only when its pointer replacement is visible,
otherwise that revision is abandoned and the prior published revision remains
current (`src/review-generation-store.ts:461`). A receipted fresh allocation with
no valid entry remains a publication-outcome-unknown gap and consumes its number;
failure before a durable receipt consumes no number. A visible publication is
never rolled back and reports indeterminate durability when necessary because a
reported error cannot prove that readers never saw it
(`src/review-generation-store.ts:673`, `src/review-generation-store.ts:700`).

### Local Publication Receipts and Stable Identity

Amended by [ADR-0017](0017-shared-review-state-hidden-ref.md): an unedited posted review can also prove a round, in memory.
The only trust anchor here is the local tool's publication receipt because state
arriving with a checkout is writable independently of this tool. The shared
`isTrustedGeneration` predicate requires a verified generation matching the
highest published revision's receipt and manifest digest; history, resume and
seeded revisions use this selection (`src/review-generation-contract.ts:20`,
`src/review-generation-store.ts:343`).

All platforms use `$XDG_STATE_HOME/corvus/review-receipts`, otherwise
`~/.local/state/corvus/review-receipts`, with the absolute host override
`CORVUS_REVIEW_RECEIPT_DIR` because CI must be able to preserve the independent
witness. Lexical and resolved ancestor checks reject a directory inside any
repository working tree before receipt mutation (`src/review-receipts.ts:83`).
Tools report the effective directory. Receipts hold publication identifiers,
round/revision numbers, digests, states and timestamps, not review bodies or
credentials (`src/review-receipts.ts:31`). Pull-request receipt keys use repository,
number and namespace rather than checkout location because restored CI caches must
match at another checkout location; LOCAL keys include the canonical state directory
(`src/review-receipts.ts:110`). Receipts are not transported with review state.

Each manifest is written once as canonical bytes containing seal-time fields only,
and its SHA-256 is the single stable manifest digest because posting data must not
change a generation's identity. Compute returns it; publication receipts, generation
reads and delivery records carry it (`src/review-generation-store.ts:167`,
`src/review-round-compute.ts:219`, `src/review-saved-candidate.ts:111`,
`src/review-generation-contract.ts:107`). This makes a later binding to a review
posted by the authenticated account possible without a saved-format change.
No additional hidden line is emitted and the round marker is unchanged because
that later binding is not implemented by this decision. Amended by ADR-0017, which adds it.

### Candidate Counts, Controls and Coverage

Counts derive from identity lines across the saved pre-fit body and inline bodies
through one CommonMark-style block scanner shared with fitting and provenance
projection because every consumer must agree about examples and hidden text.
Unbalanced blocks fail counting closed and duplicate identities reject sealing;
origin counts are unavailable (`origin_available: false`, `by_origin: null`), not
zero (`src/review-markdown.ts:95`, `src/review-markdown.ts:147`,
`src/review-round-evidence.ts:37`). Every retained unsuppressed finding has one
identity line, including concise reviews, because delivery must not lower
saved counts ([Stage Candidate](../../skill/corvus-review-extras/state.md#stage-candidate)).

The sealing tool assembles the closed `controls/5` member from the candidate,
saved unit plan, live evidence of the sealing run, its own history, invocation
identity/config and a coverage record because re-sending derived state through
model-staged controls is unreliable and unnecessary (`src/review-controls.ts:204`).
Only `input` and `candidate` are staging targets. One fresh compute takes small
decisions: `evidence`, `scope`, optional 40-hex `delta_base` only with delta scope,
`sampled`, `reduced_scope`, `aliases` (at most 64
`[alias_id, presented_id]` pairs plus `aliases_omitted`), `incomplete_units` (at most
16 pair labels without an axis or `#<n>`, plus `incomplete_units_omitted`),
`coverage_gaps` (at most 4 strings of at most 160 characters), and
`ledger_limitation` (at most 160 characters or null). Empty lists and zero counters
are explicit because missing decisions cannot mean completed analysis.
Amended by [ADR-0019](0019-tool-owned-briefs-reports-and-status.md): only `evidence`, `scope`, `delta_base` and the aliases remain arguments. Amended by [ADR-0020](0020-saved-review-decisions-and-notes.md): aliases come from saved decisions, without a cap, and an open finding is refused, not degraded. The tool
derives alias kinds, unit statuses, presentation and all already-held fields;
controls never contain original findings (`src/review-controls.ts:165`,
`src/review-controls.ts:241`). Controls seal nullable `analysis.delta_base` because
continuation must bind the analysed base. Full scope rejects `delta_base`; a delta
without it seals incomplete. The `round-verdict/2` member seals `full`, `complete`
and `clean`, with `full` implying `complete`; compute and the generation index return
`complete` beside strict `full` (`src/review-generation-contract.ts:13`,
`src/review-saved-candidate.ts:133`). Older saved markers are unreadable records (gaps)
because their contracts cannot establish current completeness (`src/review-history.ts:35`).
Revisions inherit analysis, plan, evidence
and strict `full`, but re-derive `complete` against current history because a new
gap can invalidate delta continuation without changing saved analysis
(`src/review-round-compute.ts:345`).

Full coverage requires the sealing run's tool-issued `coverage/1` record from
`readRunCoverage`, reconciled with every capture, including zero-hunk records and
both LOCAL views when staged content differs, because delivery must be proved
from the run's settled tool record, not model-authored receipts
(`src/review-evidence-coverage.ts:435`, `src/review-coverage.ts:124`). Labels are
`<pass_style>/<unit_id>`, without an axis, plus `#<n>` on new-session re-dispatch.
Each planned tuple maps to its pair's highest settled label. Its unit must be
`covered`, and its settled session must be covered under the responsible detector:
`security-reviewer` for `plain/sec`, `v3/security` and every `v3/q…`, otherwise
`pr-code-reviewer`. The seal checks this identity because the delivery layer accepts
either protected detector identity regardless of pair routing
(`src/review-evidence-coverage.ts:42`, `src/review-coverage.ts:39`). An absent planned
pair gives `unit-not-covered:<pair>:not-in-record` because the coverage tool makes
no completeness claim against the plan. Any incomplete dimension withholds every
tuple of the pair. Unplanned/superseded covered labels never complete a planned
tuple; `unplanned-coverage` and `superseded-coverage` remain conservative certification
refusals, not alternate completion paths (`src/review-coverage.ts:76`,
`src/review-controls.ts:230`). Every capture must have
Git-object source, proven sealing-run ownership and no uncovered hunks or records
because a primary-only or unverified union cannot certify the run
(`src/review-coverage.ts:102`). Delivery of evidence
is proven by the tool; completion of analysis is reported by the orchestrator.
The record proves that a page reached a detector session, not that every hunk was
considered, because transport is not analysis; this preserves
[ADR-0012's delivery and analysis distinction](0012-revision-bound-evidence-and-snapshot-workspaces.md#decision).
The stable sealed projection contains `coverage_id`; per planned label, its
settled label, status and gap counts; per view, its view, patch digest, reviewable
file count, total/covered/uncovered hunk counts and uncovered record count. It
omits sessions, capture IDs and coordinate lists because saved provenance must
survive the run (`src/review-coverage.ts:19`, `src/review-coverage.ts:126`). A full round
also requires a valid nonempty plan, every unit completed, no unplanned units or
unmapped identities, no gaps/sampling/reduced scope, full scope and complete
Git-object-backed evidence because successful saving alone proves none of those
conditions (`src/review-round-evidence.ts:53`).

A full round needs the sealing run's tool-issued coverage record to certify every planned unit and every capture, including a differing LOCAL staged view, with no incomplete unit reported by the orchestrator; delivery is proven by the tool, while completion of analysis is reported by the orchestrator — delivered is not read.
Amended by [ADR-0019](0019-tool-owned-briefs-reports-and-status.md): both follow from the reviewers' reads and reports; labels have no `#<n>`, and settlement is gone.

A valid countable candidate within presentation caps and with a matching marker
still seals when coverage inputs are missing or invalid because partial evidence
must not erase a saved presentation (`src/review-round-compute.ts:343`). That is a
saved, receipted incomplete round (`complete: false`): numbering continues, presentation recovery remains
available, the next review is full (`incomplete-previous-round`, unless another
history gap/unavailability takes precedence), and it never counts toward convergence.
The complete named reasons stay in the verdict; compute returns a deterministic
`delivery_summary` of at most 170 characters because delivery should carry a
bounded pointer to those details, not a model-retyped reason list
(`src/review-round-evidence.ts:103`). Its forms are `Full coverage; details in saved coverage.`,
`Delta coverage complete; details in saved coverage.` and
`Degraded:<n> …; details in saved coverage.` A complete delta is never described as degraded.
Reasons include:

- `plan-absent`, `plan-invalid`, `plan-empty`, `plan-too-large`;
- `coverage-unknown`, `coverage-released`, `coverage-invalid`,
  `coverage-incomplete` and `coverage-incomplete:<code>`; codes are
  `hunks-uncovered:<n>`, `records-uncovered:<n>`, `view-missing:<view>`,
  `view-uncovered:<view>`, `capture-degraded`, `capture-foreign`,
  `capture-evidence-mismatch`, `capture-primary-mismatch`, `capture-unavailable`,
  `inventory-mismatch`, `unplanned-coverage` and `superseded-coverage`;
  `coverage-unavailable` applies only to a
  host-disabled source or missing state directory;
- `unit-not-covered:<pair>:<gap>`, `unit-not-completed:<tuple>`,
  `unplanned-unit:<tuple>`, `unmapped-finding:<id>`; unit gaps are `not-in-record`,
  `no-delivery`, `identity-mismatch`, `unavailable`, `coordinate-error`, `limitation` or `not-retrieved`;
- `evidence-absent`, `evidence-unknown`, `evidence-released`, `invalid-evidence`,
  `evidence-run-unverified`, `evidence-run-mismatch`, and the identity/patch
  unavailable reasons in `src/review-evidence-identity.ts`, including `api-bracketed`
  degradation; `review-input-too-large` is accepted as an explicit unavailable
  reason, not inferred by reading review input;
- `decisions-absent`, `aliases-absent`, `aliases-over-bound:<n>`,
  `incomplete-units-over-bound:<n>`, `coverage-gaps-over-bound`,
  `ledger-limitation-over-bound`, `sampled`, `reduced-scope`,
  `coverage-gap:<text>`, `coverage-warning:<text>` and `reviewability:<status>`.
- `delta-scope` withholds strict `full` but alone is compatible with `complete`;
  `delta-not-admitted` means history refusal or divergent/unavailable lineage;
  `delta-base-mismatch` means a missing/wrong analysed base or no eligible complete
  predecessor; `delta-scope-changed` means a changed merge base or expanded plan
  `(axis, dimension)` pairs; `delta-same-head` defensively rejects an unchanged head.

Except for `delta-scope` alone, these reasons degrade completeness rather than publication because the candidate
remains usable evidence of what was presented (`src/review-controls.ts:240`,
`src/review-evidence-binding.ts:9`). Invalid arguments/candidates, unbalanced
Markdown, duplicate identities, `presentation-caps-exceeded`, marker mismatch,
lock/identity/storage errors, stale generations, changed inputs under a published
attempt, `attempt-required`, and revision `event-action-mismatch`,
`revision-gains-identities` or `revision-analysis-mismatch` still save nothing
because they cannot establish a safe, consistent publication.

Unit-plan writes accept `[pass_style, unit_id, axis, dimension, ...dimensions]`,
store canonical four-field tuples and permit at most 512 tuples because compact
transport must retain the pre-dispatch inventory. An over-limit write returns
`plan-too-large` with count/limit and records that rejection for sealing when no
valid plan exists; a plan that never reaches the tool can only be `plan-absent`
(`src/review-persist.ts:133`, `src/review-persist.ts:688`).
Size/count rejections are not retried and also travel as authored coverage gaps
because a previously valid plan can take precedence over the rejection marker.

Count complete delta rounds because full-scope-only chaining prevents a push → review
loop from converging. Strict `full` requires full scope and no not-full reason.
A delta is complete only with sole reason `delta-scope`, whole-current-capture certification,
an analysed base equal to the previous backed complete round's different head after
the last gap, tool-proven ancestry, the same effective merge base and no expanded
`(axis, dimension)` pairs (`src/review-round-evidence.ts:89`). Trusted `forceDelta`
bypasses refusal only, never these proofs. Changes to exclusions (path rules, skipped
passes, suppressions) cannot be compared from sealed data; this remains a known limit.

### Intent, Attempts and History

Every verdict call declares `history`, `fresh` or `revision` intent because
admission, new detection and presentation editing have different mutation rules.
History with the run's `runId` and owned lock issues a tool-kept pending attempt
in root `attempts.json`; history without `runId`, including light reads, writes
nothing because observation alone must not start a detection attempt
(`src/review-round-compute.ts:132`, `src/review-round-compute.ts:143`). Fresh compute
may omit `attempt_id` and use the pending attempt; without one it returns
`attempt-required`, never silently minting a new detection. Retries use identical
arguments without another history call and recover that attempt's published result
because a lost response must not count one detection twice. Changed inputs for a sealed
attempt refuse with `attempt-already-published`; only eligible presentation-only
changes use revision intent, not another fresh publication (`src/review-round-compute.ts:86`,
`src/review-round-compute.ts:332`, [Persist at R3](../../skill/corvus-review-extras/state.md#persist-at-r3)).
A fresh review of the same commit is a new round and selects full scope; only presentation-only changes
to saved finding identities (text/anchors, comment removal/reordering and
label/wording edits), with the same action/event and no added identities, are
revisions of that round because analysis and event are immutable within a round.
A revision names the receipted current base and cannot gain identities or acknowledge
or clear a gap; a newly discovered gap makes a delta revision incomplete because
completeness is re-derived against current history, not inherited.
Identical revision inputs/history may reuse its result. Allocation skips every
known or observed round number, including deleted or untrusted entries, because
numbers must never be reused (`src/review-round-compute.ts:129`,
`src/review-round-compute.ts:361`). Amended by ADR-0017: numbers far above the series are ignored.

History uses one last-gap rule over authenticated-account markers and receipted
allocations because foreign markers and unbacked state cannot grant coverage.
Only the running account's markers count; positional v1 markers retain their
existing numbering. Unavailable identity or incomplete history is unavailable,
never empty (`src/review-history.ts:89`, `src/review-history.ts:213`,
[Verdict History](../../skill/corvus-review-extras/state.md#verdict-history)).
Posted light reviews share numbering but are gaps without saved full-review
evidence. Closed gap reasons distinguish saved elsewhere without a local receipt,
missing/corrupt evidence, receipt-store unavailability, unknown publication outcome,
posted-without-saved-evidence, duplicate/contradictory records, missing numbers,
read errors, over-limit records and truncated scans (`src/review-history.ts:20`,
`src/review-history.ts:178`). Full scope seeds and recovers the chain; a delta is
never first after a gap. Delta requires the previous backed complete round after
the last gap; history returns its code head as `delta_base`, or null. An incomplete
round remains backed but forces full scope next with `incomplete-previous-round`
and never counts toward convergence. Two consecutive clean complete rounds after
the last gap establish convergence, with clean meaning no blocker, critical or major.
The round-five polish stop follows that convergence; trusted override cannot prove
base, ancestry, scope continuity or predecessor completeness because refusal and
proof are distinct (`src/review-history.ts:262`).

Old-format head/legacy-root records and unreceipted entries are detected and
identified opaquely, never parsed as review evidence, because there is no trusted
binding to their coverage. First observation records a stable record identity and
frontier. Only a fresh receipted full round acknowledges it; revisions carry prior
acknowledgements without clearing or repositioning new observations. Unacknowledged
records remain a gap after the newest round (`src/review-history.ts:104`,
`src/review-history.ts:200`, `src/review-history.ts:236`). This same rule handles
0.10/0.11 checkpoints without an inferred boundary, epoch, marker change or
upgrade-specific behavior.

### Evidence Lifetime and Presentation Resume

The sealed evidence member is canonical JSON of the validated identity, or its
explicit unavailable reason, because model-rewritten identities cannot establish
provenance. Unavailable reason values are sealed verbatim. Fresh sealing resolves
the small `evidence` argument against the sealing run's live record and verifies
ownership because matching repository/head alone does not prove the run.
Unproved ownership seals unavailable as `evidence-run-unverified`; a different run
gives `evidence-run-mismatch`. It never reads saved review input, so that input's
size ceiling cannot degrade a seal. Completeness requires an available Git-object
patch; API-bracketed patches remain degraded
(`src/review-evidence-binding.ts:18`, `src/review-evidence-binding.ts:42`).

Resume compares stable mode/repository/revision/base, patch digest/source and LOCAL
snapshot fields because `evidence_id` embeds a per-run capture handle and differs
across runs (`src/review-evidence-binding.ts:78`). This preserves ADR-0012's
[capture-handle expiry, reference-only input, release-after-final-writes and sync-default clauses](0012-revision-bound-evidence-and-snapshot-workspaces.md#decision):
saved identity is provenance, not retained patch availability.

Resume restores only presentation through lossless, generation-bound string parts,
including controls; stale selection rejects rather than mixing parts. Seeded
candidate staging copies unchanged strings and permits bounded replacements and
comment removal/reordering because large saved reviews must not be re-sent whole
(`src/review-saved-candidate.ts:47`, `src/review-saved-candidate.ts:96`,
`src/review-saved-candidate.ts:200`). Raw-finding reruns, re-merges or matching an
original member's location/message need a fresh review because originals are not
saved. Automatic resume requires matching evidence. The saved-generation index
also reports `presentation_recovery: {eligible, reason}`: unavailable/unknown,
released or run-unverified evidence permits eligible presentation recovery only on
an explicit choice, with compatible identity/code head/config/mode and no newer
gap, because missing evidence cannot authorize automatic reuse. It restores
neither analysis nor authorization and refuses an unknown or different dirty LOCAL
snapshot (`src/review-saved-candidate.ts:121`). Each revision renews preview/authorization because a saved decision is not
posting authority ([Resume at R0](../../skill/corvus-review-extras/state.md#resume-at-r0)).

### Delivery and Transport Boundaries

Delivery uses only the root `candidate.json` and `post-request.json` for the full
storage class; generation members are not delivery inputs/outputs because immutable
evidence must not be rewritten by delivery. Freeze replaces the artifact atomically,
reports `candidate_sha256` and `sealed: sealed | unsealed | unknown`, and does not
enforce sealing because bookkeeping remains best-effort under
[ADR-0006](0006-best-effort-bookkeeping-audit.md) (`src/review-payload.ts:260`,
`src/review-payload.ts:392`, `src/review-payload.ts:474`). R4 attempts one revision save
on a candidate mismatch only for eligible presentation-only differences, then discloses unresolved sealing status rather than
vetoing delivery ([R4 Preflight](../../skill/corvus-review-r4/SKILL.md#preflight)).
An in-session action/event change or added finding identity keeps the sealed round
unchanged and delivers the current candidate with `sealed: unsealed`, neither as a
revision nor as a new round, because no new detection happened, the round's analysis
and event are immutable, and bookkeeping never blocks delivery under ADR-0006.
Review limits states `saved round reflects the review before this edit`, and the
delivery record's `reason` states that the delivered review differs from the saved
round because of the in-session action change or addition, because saved evidence
must not be represented as the edited delivery.
After resume, action/event changes and added identities remain refused with the
offer of a fresh review because only saved presentation, not original findings,
is available ([Stage Candidate](../../skill/corvus-review-extras/state.md#stage-candidate)).
A mutable per-round delivery record carries status, posted truth, URL/time,
artifact digest, generation/manifest binding and history provenance because
remote outcome is distinct from analysis. Its `reason` is compute's bounded
`delivery_summary`, prefixed only when needed by the fixed in-session edit note,
because at most 70 plus 170 characters fits the 240-character reason ceiling.
`posted_at` accepts UTC `Z` with seconds or milliseconds and stores millisecond
form because shell/GitHub timestamps can omit fractional seconds
(`src/review-state-io.ts:16`, `src/review-generation-contract.ts:105`). Writes require fresh lock ownership
(`src/review-generation-store.ts:541`). LOCAL saves the same candidate-backed
rounds and delivery records, may measure, and never freezes, previews or posts
because it has no PR delivery target (`src/review-payload.ts:262`, `src/review-post.ts:103`).

Review-state transport is outside this record's scope because immutable local
saving does not authorize or implement synchronization. State stays local;
`state_sync` default-off behavior and explicit opt-in refusal remain
[ADR-0012's decision](0012-revision-bound-evidence-and-snapshot-workspaces.md#decision).
Amended by ADR-0017, which adds the transport.

## Consequences

**Good**: coherent candidate-backed evidence survives interrupted revisions because
published generations are immutable; bounded reads and seeded edits avoid copying
raw findings; degraded saves preserve numbering/presentation; the history rule
uses full scope to seed/recover, then permits complete delta chaining and two
consecutive clean complete rounds for convergence and the polish stop; future authenticated posted binding can
reuse the stable manifest digest without a format change.

**Bad**: original findings and full merge provenance are unavailable after resume
because only aliases and presented content persist. After an in-session action/event
change or added identity, the saved round reflects the review before the edit
because that edit is delivered unsealed rather than changing immutable analysis.
Failed `coverage` settlement, including `coverage-result-limit`, is visible to
the seal only through the orchestrator's authored `coverage_gaps` because the
failed operation does not become a record (`src/review-evidence-coverage.ts:606`,
`src/review-evidence-coverage.ts:610`, `src/review-controls.ts:250`). Amended by [ADR-0019](0019-tool-owned-briefs-reports-and-status.md): there is no settlement call any more. Sealing must
precede release because a released run cannot certify live coverage. Alias maps
over 64 pairs seal incomplete. A plan lost before reaching the tool is only observable
as absent. Skipping compute leaves no saved round and freeze reports its seal
as unknown, because freeze does not publish round evidence.
Rounds saved on another machine
or arriving with a checkout are gaps here. CI continuity requires persisting both
the review-state directory and the receipt directory; full scope seeds and recovers
the chain, a complete predecessor permits the next delta, and convergence needs two
consecutive clean complete rounds after the last gap.
Without both directories, each run starts with a full review. Losing receipts makes every local round a
gap until a fresh full review. Unposted 0.10/0.11 checkpoints cannot be resumed.
Installation-token identities may be unavailable, which makes history unavailable.
Superseded generations and orphaned temporaries are not deleted automatically
because cleanup ownership and retention need their own design; same-call failure
cleanup is best-effort.

**Neutral**: flush is requested and indeterminate durability is reported, not
power-loss certification, because filesystem acknowledgements cannot certify every
storage stack. Detection and in-session synthesis retain their existing contracts;
light retains its own counting/delivery class; synchronization remains owned by
ADR-0012 rather than this record.

## Verification

Conformance coverage lives in `src/__tests__/review-generation-store.test.ts`
(publication faults, recovery, receipts/current selection and ancestry),
`src/__tests__/review-receipts.test.ts` (location, override and identity keys),
`src/__tests__/review-history.test.ts` (authenticated history, gaps and opaque older state),
`src/__tests__/review-round-compute.test.ts` and `src/__tests__/review-round-evidence.test.ts` (attempts, revisions, counts and coverage),
`src/__tests__/review-coverage.test.ts` (pair labels, staged views and
certification),
`src/__tests__/review-sealed-coverage-e2e.test.ts` (real capture, indexed delivery,
coverage settlement and sealing, including retries, LOCAL staged views, released
runs and metadata-only omissions),
`src/__tests__/review-markdown.test.ts` and
`src/__tests__/review-presentation.test.ts` (shared scanner and fitting),
`src/__tests__/review-evidence-binding.test.ts` and
`src/__tests__/review-saved-candidate.test.ts` (stable comparison and
lossless resume), `src/__tests__/review-delivery.test.ts`,
`src/__tests__/review-payload.test.ts` and `src/__tests__/review-post.test.ts`
(delivery separation, atomic freeze and root-only paths).
The scope includes `scripts/check-review-artifacts.ts` and
`src/__tests__/check-review-artifacts.test.ts` because saved-state audit alignment
concerns this format; inclusion is not a guarantee of current checker conformance.
