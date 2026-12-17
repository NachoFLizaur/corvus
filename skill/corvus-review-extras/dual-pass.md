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

`REVIEW_CONTEXT.module_map` contains `chunks`, `requirements`, `boundaries`, `units`, `producer_contexts`, `spec_sources`, `probe_tasks`, `gaps`, `coverage_ledger`, `unit_results`, `raw_reports` and `brief_measurements`. Empty inventories are explicit arrays/maps with reasons. Each unit has its own key, not a compressed range of IDs.

| Record | Fields |
|--------|--------|
| Hunk | Stable `h0001`-up ID, normalized path, base/head ranges, side, optional slice ranges, provenance and gap; order by path/old-start/new-start/source order, including deletions, binary and metadata-only rows |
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

## Named Invariant Probes

<!-- Probe oracle: pinned contract/version, actual producer definitions and consuming decisions are read before finite case construction. Missing proof yields a named gap, never a checked claim. An evidenced irrelevance reason disables assignment only; no mode authorizes repository execution. -->
These are bounded static tasks inside relevant module/Spec units, not additional sessions. A receipt names task ID, subject/cases, expected and traced outcomes, evidence chain and result/gap; `checked, no issue` names the actual fields, orderings or inputs inspected. Missing evidence stays a gap, not a finding quota.

- **Contract completeness:** enumerate one response/record projection's required fields from the pinned schema, conditional prose and consumers. Trace producer → transformations/allowlists/defaults → output → consumer, comparing type, nullability and absence conditions. Deliberately invalid negative fixtures are not presumed valid outputs. Done when every expected field has a produced value/condition or an evidenced omission/mismatch.
- **Temporal and causal order:** derive one linked record/transition's required timestamp/sequence partial order, including upstream copied/calculated values. Trace existence, triggering events and later decisions; compare finite values. Distinguish independent clocks and intentionally invalid scenarios rather than inventing global monotonicity. Done when values are mutually possible under the contract or a contradiction/gap is shown.
- **One-sided and absent inputs:** trace both producers' present/absent/null/default/sentinel forms through a comparator or differ. Evaluate both-present control, left-only, right-only and neither, plus distinct null/empty forms required by the contract. Done when every case has an expected contract/consumer outcome and a traced implementation outcome or precise gap.

## Coverage Ledger

Each row is `{pass_style, tier, path, hunk_ids, slice_ranges, q_ids, boundary_ids, semantic_delta_ids, unit_id, kind, axis, dimension, report_id, attempt, executed, self_assessed_complete, parent_checked, coverage_mode, evidence, exclusions, gaps}`. Modes are `full`, `semantic`, `light`, `spot`. `parent_checked` means revision/ID/pointer consistency, not independent proof of semantic completeness. Include zero-finding work, unavailable evidence, verified skips and sampled scopes.

Receipts enumerate full-mode hunks/slices, requirement scenarios, boundary provider/consumer checks, semantic deltas and family consumers, light-area assertions/fixture schemas, or inventory members/sampled shapes/ranges/validator locators. File names or empty finding arrays alone do not establish coverage. Sampling is never exhaustive line-by-line review. Coverage unions overlapping regions rather than summing pass counts.

Preserve coverage rows, raw reports, probe receipts and measurements in `review_context.module_map`. Keep every `module_map.unit_results` row complete in the document; rows reference finding IDs, while full original Finding objects remain in `source_findings.axis_results`. Write unit rows and Finding objects explicitly, with no YAML anchors, aliases or `<<` merge keys in the checkpoint; the runtime JSON_SCHEMA decoder does not expand merge keys.
If practical checkpoint size prevents full ledger/raw-report materialization, only coverage-ledger rows, raw reports and probe receipts may live outside the document. Retain resolvable immutable source/report references and set `review_context.ledger_condensed: true` plus a non-empty `ledger_limitation` naming exactly which coverage rows/reports/receipts are external or condensed, never treating missing unit rows or status records as a storage allowance. Copy `ledger_limitation` verbatim into Review limits. This is a storage limitation, not clean coverage or permission to abbreviate Finding objects.

## Unit Contributions

`module_map.unit_results` stores one row per planned tuple, keyed by the canonical JSON string `JSON.stringify([pass_style, unit_id, axis, dimension])`, with `{status, reason, summary, report_id, attempt, supersedes, finding_ids}` and no `findings` key. Status uses the shared Result enum; non-completed rows have `finding_ids: []`. Undispatched control-gap or failed-separation tuples remain planned, with `status: error`, `attempt: 0`, `report_id: null`, `supersedes: null`, `finding_ids: []` and explicit reasons/summaries. The verdict resolves IDs against `source_findings.axis_results`: every `pass_style` axis Finding is referenced by exactly one completed row whose tuple matches its ID stem and body label. Dangling, repeated or wrong-tuple references are `invalid-unit-contributions`. Preserve superseded reports and untouched rows for scoped reruns; incomplete observations stay in reports/summaries. [R2 settlement](../corvus-review-r2/SKILL.md#assemble-and-hand-off) owns the four-slot reduction.
<!-- Plan-write oracle: serialize the complete arguments and measure before the call. Unavailable or over-budget measurement takes the failed-plan-write coverage-gap route below, retaining the complete tuple list; no invocation mode disables the bound. -->
Immediately before each batch, R2 writes `unit_plan`, an array of `[pass_style, unit_id, axis, dimension]` tuples, to `<review_root>/<code_head>/unit-plan.yaml` via `write_meta` under [Prepare the Dispatch](../corvus-review-r2/SKILL.md#prepare-the-dispatch). Write the complete plan in a single `write_meta` call whose entire serialized arguments, including JSON escaping, are ≤6,000 characters. If it does not fit, treat it as a failed plan write under the coverage-gap rule below and disclose the size limitation, preserving the full tuple list. Include dispatched contributions and undispatched errors; recovery/rerun units extend the complete list before dispatch. This file is parent-only: detectors never receive or read it, and shared detector input remains byte-unchanged. For the current head, the verdict requires a row for every planned tuple: a missing tuple yields `missing-unit-contributions`; an unplanned row or bad reference yields `invalid-unit-contributions`.
On a rejected plan write, correct the named tuple or field from the tool's `index`, `field`, `value` and `expected` diagnostic and retry once with the complete plan. Only if that corrected retry also fails, R2 or R3 adds a non-empty `review_context.coverage_gaps` entry naming the failed plan write and its diagnostic before checkpointing; coverage is not full. Unavailable calls or unmeasurable/over-budget arguments take the same gap route with the actual limitation, not an invented rejection or retry. Preserve this gap even when the verdict falls back to a document without plan evidence. A prose-only storage disclosure does not replace this coverage record or justify clean coverage.
Unit-plan rows use unit IDs, not R1 record IDs. Boundary records may share one unit, or each get their own numbered `bNNN` unit; record-to-unit links remain explicit.

## Pass Provenance

Trusted `pass_style` is `plain | v3`; the compatibility `pass` remains the dimension. Plain kind is whole_diff with unit IDs `std` (Standards) and `sec` (Spec/security); v3 kinds/namespaces are module/mNNN, requirement/qNNN (group namespace first q ID), contract_diff/cNNN, contract_consumers/kNNN, boundary/bNNN, test_area/tNNN, config_docs/xNNN, inventory/iNNN and security/security. NNN means three or more decimal digits in every numbered namespace.

Use IDs `<dimension-prefix>-<axis>-<pass_style>-<unit_id>-NNN`, with prefixes arch/logic/conv/sec and collision-free sequences across attempts. Each original body starts `[pass:<pass_style>][unit:<kind>:<unit_id>]`; v3 additionally records `[tier:<tier>]`. Structural pass_style/tier and these labels survive local synthesis, relocation and merge audits; candidate presentation follows the [POST_REQUEST mapping](schemas.md#post_request-and-post_result--r5writer). Manual edits preserve provenance; additions record their edit-history source rather than inventing a detector receipt.

## Cross-Pass Merge Log

`review_context.cross_pass_merge_log` is an array of `{axes, kind, finding_ids, origins, disposition, retained_id, reason, evidence, related_to}`. `axes` lists standards and/or spec; `kind` is `same_axis | cross_axis`. Origins retain each original's pass_style, unit_id/kind, report/attempt, dimension, tier, code origin and ID. Dispositions are merged, singleton, ambiguous or distinct; retained_id is null for an unmerged pair. Record every merged/shared ID as an alias here only, never in posted bodies; resolve aliases to the final retained ID for earlier-feedback and suppression matching, preserving original objects/links. [R3](../corvus-review-r3/SKILL.md#merge-across-passes-within-each-axis) owns same-axis identity/representatives and [sharing](../corvus-review-r3/SKILL.md#share-across-axes) owns cross-axis presentation under [ADR-0010](../../docs/decisions/0010-full-review-distinct-defect-presentation.md).

## Document Shape

Serialize one section headed `REVIEW_DOCUMENT` with one fenced yaml body containing the complete `REVIEW_DOCUMENT` wrapper. Pretty-printed JSON is valid YAML; compare decoded values, not serialization style. `findings` is a flat array of complete Finding objects, never an axis-to-ID index, lookup, reference or title table. Each source axis map has exactly four Result records with finding arrays; `pass_results` has exactly four status-only `{status, reason, summary}` records, with no `findings` key. Full original fields/body strings remain in `source_findings.axis_results`; unit rows hold only ID references, and the verdict derives dimension findings from the axes. Audited merges/sharing/filters/edits change only presented `findings`, never source axes or unit references; each representative retains its original ID/provenance. Ledger condensation does not change these requirements. Shape validation is best-effort bookkeeping under the Delivery Principle, not an additional freeze or posting prerequisite. Done when the wrapped decoded document preserves these shapes or its precise bookkeeping failure is disclosed.
