# Dual-Pass Review Contracts

Full review combines an independent whole-diff plain pair with module/contract (v3) units; [ADR-0008](../../docs/decisions/0008-full-review-dual-pass-detection.md) explains the trade-off. Read this reference when building or auditing decomposition, coverage and provenance records. [Schemas](schemas.md) owns the surrounding phase objects, [R2](../corvus-review-r2/SKILL.md) owns routing, isolation and settlement, and the sections below own decomposition shapes, probes and merge-log fields. Source records remain evidence until validated against the trusted revision and scope.

## Glossary

- **q/b IDs:** stable references to requirement (`q`) and boundary (`b`) records, linking obligations and provider/consumer edges to units and coverage.
- **Slice:** a source-qualified subrange of a hunk or obligation assigned to a unit, not a whole-file coverage claim.
- **Receipt:** an evidence-backed account of what a unit or probe inspected and what remains unverified; the ledger and probe sections define its required contents.
- **Semantic delta:** an old/new change in a contract's meaning, such as a field condition or compatibility obligation, tracked separately from raw line changes.

## Triage

`REVIEW_CONTEXT.triage` contains:
- `files`: path-keyed `{tier, rule, reason, evidence, additions, deletions, base_lines, head_lines, executable_changed_lines, family_or_area, ambiguity, validators}`.
- `totals`: tier-keyed `{files, additions, deletions, changed_lines, executable_changed_lines, base_lines, head_lines}`; unknown measurements are null with reasons, never zero.
- `validators`: static `{path, symbol_or_script, evidence, not_executed: true}` locators, never execution results.

Tier values are `production`, `tests`, `fixtures`, `contracts`, `config`, `docs`, `generated_vendor_data`. Classification and packet sizing are owned by [the gatherer](../../agent/pr-context-gatherer.md#file-triage). A Finding's tier describes its causal file, not its pass, axis or deployment status.

## Decomposition Map

In-session `REVIEW_CONTEXT.module_map` contains `chunks`, `requirements`, `boundaries`, `units`, `producer_contexts`, `spec_sources`, `probe_tasks`, `gaps`, `coverage_ledger`, `raw_reports` and `brief_measurements`. Empty inventories are explicit arrays/maps with reasons. Each unit has its own key, not a compressed range of IDs; only unit status/reason rows enter the control document.

| Record | Fields |
|--------|--------|
| Hunk | Self-describing hunk_id under Hunk Coordinates below, normalized path, inclusive base_range/head_range `[start,end]` or null for no lines on that side, side, has_patch and provenance/gap; gatherer handoff only, no persisted inventory or text |
| Chunk | `id`, responsibility, paths/hunk IDs/slices, related units, producer/caller/dependency/consumer/contract pointers, measurements and exceptions |
| Measurements | Added/deleted physical lines, added+deleted executable lines with counting basis, targeted context lines, total evidence lines, UTF-8 bytes; shared context counted per packet; exception `{bound, actual, reason, retained_scope}` |
| Unit | `unit_id`, `kind`, tiers, paths/hunk IDs/slices, q/b/semantic-delta IDs, source/context pointers, producer_context IDs, probe_task IDs, coverage_mode, measurements, exclusions and gaps |
| Requirement | q ID, exact quote, source ID/version/lines, condition, scope, implementation/producers/consumers/tests, affected units and conflicts/gaps |
| Boundary | b ID, provider/symbol, old/new contract/expectation, located changed/unchanged consumers, searched roots, compatibility evidence, dynamic/external gaps |
| Producer Context | ID, consumed field/type/nullability/absence/sentinel, producer symbol with base/head path:line, transformation/default/projection chain, consuming decision, callers/dependencies/downstream consumers and gaps |
| Spec Source | ID, source kind (fetched PR/issue or repository contract), locator, fetched revision or resolver/pin → selected version/blob, exact quote/lines/condition, affected operation and producer/consumer links; conflicting/unknown sources explicit |
| Probe Task | ID, full probe name below, one subject/operation, producer/contract/consumer pointers, finite cases, expected outcomes, assigned unit IDs and done-when |
| Brief Measurement | pass_style, unit/report/attempt, exact dispatched prompt or immutable reference, words, characters, q count and compliance/gaps |

Normative repository sources include schemas, OpenAPI/AsyncAPI prose, operation catalogues, API contracts and consumer expectations at the resolved version. A source may impose a Spec obligation on any tier without changing that tier's Standards method. R1 retains common source quotations/pointers separately from decomposition assignments so R2 can construct isolated views.
R2's unit_evidence is a compact list of Hunk Coordinates, preferring whole-file and ordinal ranges over enumerating every hunk. Coordinates encode optional slices directly; no separate lookup list is persisted. They are neutral diff coordinates, not conclusions; plain still reviews its whole eligible diff without v3 assignments.

## Hunk Coordinates
Use `<path>#<n>` for the 1-based order of `@@` hunk headers in that file's patch. PR source is corvus_review_pr files with paths/expected_head = code_head and expected_base = base_sha when accepted; check code/base before and after even without base-pin support. State-only raw-tip commits are not head movement. Manual fallback computes git merge-base base_sha/code_head before diffing merge_base/code_head, with default rename detection. Clean LOCAL uses `git diff <merge_base> <code_head> -- <path>`; dirty LOCAL uses `git diff <merge_base> -- <path>` (staged plus unstaged), and untracked #* paths are read directly from the worktree. Keep default context and worktree provenance; ordinals come from that same evidence source. API/raw/local segmentation may differ, so never mix their numbering.
- `<path>#<a>-<b>` selects inclusive ordinal range a through b, with 1 ≤ a ≤ b.
- `<path>#*` selects every changed hunk in that file; binary/metadata-only changes retain their explicit non-text receipt.
- `<path>#<n>:<startLine>-<endLine>` selects an inclusive head-line slice within the n-th hunk; require positive ordered lines inside that hunk, not deleted-only lines.
- `<path>#<n>:-<start>-<end>` selects an inclusive base-line slice within the n-th hunk, including deleted-only lines; require positive ordered bounds inside that hunk's base range.
- `#!all` is the whole-scope token: every eligible changed file, bound to code_head/base_sha and resolved through the paginated files inventory. Allow it only for plain whole-diff passes and the single security unit; use it by default for that security unit, not arbitrary v3 modules. LOCAL resolves its eligible worktree inventory without PR calls. Exclusions still apply; this is assignment, not proof of completed analysis.
Split at the final `#`. A path containing a literal `#` must use the final `#*` form only, for example `src/a#b.ts#*`; no escape encoding is needed. Invalid syntax, missing paths, out-of-range ordinals or invalid slices are brief errors reported to R2 for corrected recovery, not guessed scope. Missing patches remain evidence gaps, never resolved ordinals.

## Named Invariant Probes

<!-- Probe oracle: pinned contract/version, actual producer definitions and consuming decisions are read before finite case construction. Missing proof yields a named gap, never a checked claim. An evidenced irrelevance reason disables assignment only; no mode authorizes repository execution. -->
These are bounded static tasks inside relevant module/Spec units, not additional sessions. A receipt names task ID, subject/cases, expected and traced outcomes, evidence chain and result/gap; `checked, no issue` names the actual fields, orderings or inputs inspected. Missing evidence stays a gap, not a finding quota.

- **Contract completeness:** enumerate one response/record projection's required fields from the pinned schema, conditional prose and consumers. Trace producer → transformations/allowlists/defaults → output → consumer, comparing type, nullability and absence conditions. Deliberately invalid negative fixtures are not presumed valid outputs. Done when every expected field has a produced value/condition or an evidenced omission/mismatch.
- **Temporal and causal order:** derive one linked record/transition's required timestamp/sequence partial order, including upstream copied/calculated values. Trace existence, triggering events and later decisions; compare finite values. Distinguish independent clocks and intentionally invalid scenarios rather than inventing global monotonicity. Done when values are mutually possible under the contract or a contradiction/gap is shown.
- **One-sided and absent inputs:** trace both producers' present/absent/null/default/sentinel forms through a comparator or differ. Evaluate both-present control, left-only, right-only and neither, plus distinct null/empty forms required by the contract. Done when every case has an expected contract/consumer outcome and a traced implementation outcome or precise gap.

## Coverage Ledger

Each row is `{pass_style, tier, path, hunk_ids, slice_ranges, q_ids, boundary_ids, semantic_delta_ids, unit_id, kind, axis, dimension, report_id, attempt, executed, self_assessed_complete, parent_checked, coverage_mode, evidence, exclusions, gaps}`. Modes are `full`, `semantic`, `light`, `spot`. `parent_checked` means revision/ID/pointer consistency, not independent proof of semantic completeness. Include zero-finding work, unavailable evidence, verified skips and sampled scopes.

Receipts enumerate full-mode hunks/slices, requirement scenarios, boundary provider/consumer checks, semantic deltas and family consumers, light-area assertions/fixture schemas, or inventory members/sampled shapes/ranges/validator locators. File names or empty finding arrays alone do not establish coverage. Sampling is never exhaustive line-by-line review. Coverage unions overlapping regions rather than summing pass counts.

Coverage-ledger rows, raw reports, probe receipts and measurements stay in-session only, not in REVIEW_DOCUMENT. Persist actual coverage gaps and one status/reason row per planned tuple. Use explicit unit records without YAML anchors, aliases or `<<` merge keys; the JSON_SCHEMA decoder does not expand merge keys. Status reports account for incomplete/undispatched work; a candidate's finding count alone never establishes coverage.

## Unit Contributions

Top-level `unit_results` stores one row per planned tuple, keyed by canonical `JSON.stringify([pass_style, unit_id, axis, dimension])`, with only `{status, reason}`. Status is completed, error or skipped; reason is non-empty. Undispatched control-gap or failed-separation tuples remain planned as error rows with the actual reason. Raw reports, attempt history and finding IDs stay in-session, not in these rows.
The verdict reads identity lines from the head candidate's body/comments. Every presented ID must resolve to a completed planned unit with matching pass/unit/axis/dimension; otherwise invalid-finding-provenance. Repeated IDs yield duplicate-finding. Merged-away, filtered, deduped and suppressed originals are not checked against units; no edit-history exception supplies provenance. Preserve a valid completed-unit identity on edits/additions, or rerun the owning scope; never invent completion to admit a manual finding. Counts, reviewability and full are tool-derived from candidate identities, unit outcomes and coverage gaps. [R2 settlement](../corvus-review-r2/SKILL.md#assemble-and-hand-off) still retains raw evidence in-session, without proving dropped-original completeness after resume.
<!-- Plan-write oracle: serialize the complete arguments and measure before the call. Unavailable or over-budget measurement takes the failed-plan-write coverage-gap route below, retaining the complete tuple list; no invocation mode disables the bound. -->
Immediately before each batch, R2 writes `unit_plan`, an array of `[pass_style, unit_id, axis, dimension]` tuples, to `<review_root>/<code_head>/unit-plan.yaml` via `write_meta` under [Prepare the Dispatch](../corvus-review-r2/SKILL.md#prepare-the-dispatch). Write the complete plan in a single `write_meta` call whose entire serialized arguments, including JSON escaping, are ≤6,000 characters. If it does not fit, treat it as a failed plan write under the coverage-gap rule below and disclose the size limitation, preserving the full tuple list. Include dispatched contributions and undispatched errors; recovery/rerun units extend the complete list before dispatch. This file is parent-only: detectors never receive or read it, and shared detector input remains byte-unchanged. For the current head, the verdict requires a row for every planned tuple: a missing tuple yields `missing-unit-contributions`; an unplanned row or bad reference yields `invalid-unit-contributions`.
On a rejected plan write, correct the named tuple or field from the tool's `index`, `field`, `value` and `expected` diagnostic and retry once with the complete plan. Only if that corrected retry also fails, R2 or R3 adds a non-empty `review_context.coverage_gaps` entry naming the failed plan write and its diagnostic before checkpointing; coverage is not full. Unavailable calls or unmeasurable/over-budget arguments take the same gap route with the actual limitation, not an invented rejection or retry. Preserve this gap even when the verdict falls back to a document without plan evidence. A prose-only storage disclosure does not replace this coverage record or justify clean coverage.
Unit-plan rows use unit IDs, not R1 record IDs. Boundary records may share one unit, or each get their own numbered `bNNN` unit; record-to-unit links remain explicit.
The verdict enforces that an absent unit plan makes the round not full, even if every supplied row claims completed; missing plan evidence never proves planned-unit coverage.

## Pass Provenance

Trusted `pass_style` is `plain | v3`; the compatibility `pass` remains the dimension. Plain kind is whole_diff with unit IDs `std` (Standards) and `sec` (Spec/security); v3 kinds/namespaces are module/mNNN, requirement/qNNN (group namespace first q ID), contract_diff/cNNN, contract_consumers/kNNN, boundary/bNNN, test_area/tNNN, config_docs/xNNN, inventory/iNNN and security/security. NNN means three or more decimal digits in every numbered namespace.

Use IDs `<dimension-prefix>-<axis>-<pass_style>-<unit_id>-NNN`, with prefixes arch/logic/conv/sec and collision-free sequences across attempts. Each original body starts `[pass:<pass_style>][unit:<kind>:<unit_id>]`; v3 additionally records `[tier:<tier>]`. Structural pass_style/tier and these labels survive local synthesis, relocation and merge audits; candidate presentation follows the [POST_REQUEST mapping](schemas.md#post_request-and-post_result--r5writer). Manual edits preserve provenance; additions record their edit-history source rather than inventing a detector receipt.

## Cross-Pass Merge Log

In-session `merge_log` is an array of `{kind, axes, finding_ids, retained_id, disposition, reason}`. `axes` lists standards and/or spec; `kind` is `same_axis | cross_axis`. Dispositions are merged, singleton, ambiguous or distinct; retained_id is null for an unmerged pair. Record merged/shared aliases here only, never in posted bodies; resolve them for earlier-feedback/suppression matching during the session. Neither log nor originals are persisted or recoverable on resume. [R3](../corvus-review-r3/SKILL.md#merge-across-passes-within-each-axis) owns equivalence and [sharing](../corvus-review-r3/SKILL.md#share-across-axes) under [ADR-0010](../../docs/decisions/0010-full-review-distinct-defect-presentation.md).

## Document Shape

Serialize one section headed `REVIEW_DOCUMENT` with one fenced yaml body containing the small control wrapper in [schemas](schemas.md#review_document--r3), under [ADR-0011](../../docs/decisions/0011-compact-full-review-checkpoint.md). Pretty-printed JSON is valid YAML; compare decoded values, not style. About 2–6 KB, usually one append, is expected; bound serialized calls normally. The candidate is the round's presented record, not another document field. Only synthesis_controls, review_context delta/coverage_gaps, unit_results status/reason, coverage_warning, action and verdict are needed; other keys are ignored. Shape validation is best-effort bookkeeping under the Delivery Principle, not an additional freeze or posting prerequisite. Done when candidate presentation and small controls exist or their exact persistence limits are disclosed.
