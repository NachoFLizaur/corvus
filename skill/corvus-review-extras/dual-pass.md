# Dual-Pass Review Contracts

Full review combines an independent plain pair with module/contract (v3) units; [ADR-0008](../../docs/decisions/0008-full-review-dual-pass-detection.md) explains the trade-off, and [ADR-0019](../../docs/decisions/0019-tool-owned-briefs-reports-and-status.md) why the tool owns briefs, reports and unit status. Read only the sections a phase names when building the decomposition or the merge log. [Reviewing One Unit](reviewing.md) owns what reviewers do, and [R2](../corvus-review-r2/SKILL.md) the order of steps. Source records remain evidence until validated against the trusted revision and scope.

## Glossary

- **q/b IDs:** stable references to requirement (`q`) and boundary (`b`) records, linking obligations and provider/consumer edges to units.
- **Slice:** a capture-qualified hunk-side selection under [Coordinate Selectors](#coordinate-selectors), or a source-qualified obligation range; neither claims whole-file coverage.
- **Delivery:** evidence pages that a reviewer still had in view when it reported. The tool works this out; it does not prove careful reading.
- **Semantic delta:** an old/new change in a contract's meaning, such as a field condition or compatibility obligation, tracked separately from raw line changes.

## Triage

`REVIEW_CONTEXT.triage` contains:
- `files`: path-keyed `{tier, rule, reason, evidence, family_or_area, ambiguity, validators}`.
- `validators`: static `{path, symbol_or_script, evidence, not_executed: true}` locators, never execution results.

Tier values are `production`, `tests`, `fixtures`, `contracts`, `config`, `docs`, `generated_vendor_data`. The gatherer classifies by content: executable logic is `production` wherever it lives, also in mixed test or data files; only assertions and declarative data are lighter. Give `reason` and `evidence` only for ambiguous files.

## Decomposition Map

`REVIEW_CONTEXT.module_map` contains `chunks`, `requirements`, `boundaries`, `units`, `producer_contexts`, `spec_sources`, `probe_tasks` and `gaps`. Empty inventories are explicit arrays/maps with reasons. Each unit has its own key, not a compressed range of IDs, and distinct units have distinct IDs: one unit is one assignment and one reviewer, also across axes.

| Record | Fields |
|--------|--------|
| Coordinate Group | `{capture, coordinates: ["<path>#<selector>"]}` bound to frozen inventory; use [Coordinate Selectors](#coordinate-selectors) |
| Chunk | `id`, responsibility, plan selectors, related units, producer/caller/dependency/consumer/contract pointers |
| Unit | `unit_id`, `kind`, tiers, [plan selectors](#unit-contributions), q/b/semantic-delta IDs, source/context pointers, producer_context IDs, probe_task IDs, exclusions and gaps |
| Requirement | q ID, exact quote, source ID/version/lines, condition, scope, implementation/producers/consumers/tests, affected units and conflicts/gaps |
| Boundary | b ID, provider/symbol, old/new contract/expectation, located changed/unchanged consumers, searched roots, compatibility evidence, dynamic/external gaps |
| Producer Context | ID, consumed field/type/nullability/absence/sentinel, producer symbol with base/head path:line, transformation/default/projection chain, consuming decision, callers/dependencies/downstream consumers and gaps |
| Spec Source | ID, source kind (fetched PR/issue or repository contract), locator, fetched revision or resolver/pin → selected version/blob, exact quote/lines/condition, affected operation and producer/consumer links; conflicting/unknown sources explicit |
| Probe Task | ID, full [probe](reviewing.md#named-invariant-probes) name, one subject/operation, producer/contract/consumer pointers, finite cases, expected outcomes, assigned unit IDs and done-when |

Normative repository sources include schemas, OpenAPI/AsyncAPI prose, operation catalogues, API contracts and consumer expectations at the resolved version. A source may impose a Spec obligation on any tier without changing that tier's Standards method.

## Coordinate Selectors
Split a coordinate at the last `#`: everything before it is the literal repository-relative path, everything after it the selector (file `a#1` becomes `a#1#*`). Use positive safe decimal integers without leading zeros. Renames use the new path.
| Form | Selection |
|------|-----------|
| `path#n` | 1-based hunk ordinal within that path's captured section |
| `path#a-b` | Inclusive hunk ordinal range |
| `path#*` | Whole file record; required for binary, mode-only, rename-only, gitlink and empty records |
| `path#n:L<a>-<b>` | Base-side line slice of hunk n: deleted and context lines only; no added lines |
| `path#n:R<a>-<b>` | Head-side line slice of hunk n: added and context lines only; no deleted lines |
| `#*` | Empty path: whole reviewable scope of one capture, excluding excluded records and retaining unavailable records |
Get hunk counts from `inventory`; get ordinals and base/head line ranges from `evidence` with `resolve_only: true`, derived from captured hunk headers. Slices clip to the hunk's selected side range; no intersection or a zero-count side is out-of-range. For a mixed hunk, cover both sides: L slices covering the full base range and R slices covering the full head range, or assign the whole hunk `path#n`. Paths are ≤1,024 characters, with no controls, backslashes, drive prefix, empty, dot or dot-dot segments.
When several errors apply, one is reported and any is a gap: `malformed` = invalid selector/number syntax; `unknown-path` = path absent from capture; `excluded` = record excluded, with reason; `out-of-range` = missing hunks or empty side intersection; `reversed-range` = start exceeds end; `unsupported-path` = path violates the literal-path rules; `unavailable` = record cannot be read, with reason.

## Unit Contributions

<!-- Plan-write oracle: the tool reads the capture inventory before it saves a plan; a refused write leaves no plan in force. No mode skips the check for a readable captured patch. -->
[R2](../corvus-review-r2/SKILL.md#plan-the-units) sends the plan before the first dispatch: `meta: {unit_plan: [[pass_style, unit_id, axis, dimension, …]], evidence_id, groups: {m001: ["src/a.ts#*", "src/b.ts#2", "docs/#*"]}, focus: {q001: "…"}, exclusions?: [{pattern, dimensions}], final?: true, delta_base?: "<40-hex>"}`. The tool saves it as `<review_root>/<code_head>/unit-plan.yaml`; reviewers get only their own part, through their brief. Writes are never merged, so each carries all rows, groups and focus texts. Unit-plan rows use unit IDs, not R1 record IDs.
- Plan few, full groups. Keep a file with its tests, which the tool cannot do for you, so pair them before the final write; fold small contract, boundary, test or docs work into the module group it belongs to, and aim near the upper bound: 800 changed lines of code and 3,200 in total for a group of several files. The reply's `groups` and `suggested` counts are only a note: when `groups` is far above `suggested`, also for an accepted plan, merge and write once more before starting anyone, one time only and never required.
- Always send `groups`, even `{}`, without capture IDs; they serve both LOCAL views. Omit `plain/std`, `plain/sec` and `v3/security` there: the tool gives them everything, unless the reply says `whole_scope: "code"` (large changes): then only code, contracts and configuration, which R3 discloses. A requirement (`q`) group lists the implementation, callers and proving tests its requirements need, up to 3,200 changed lines, and `#*` only on a smaller change; it does not count as detailed review.
- Select `path#*` or a hunk `path#n`; a detailed group may not use `#*`. `folder/#*`, valid only here, takes every required file below it that no other detailed group names; a narrower folder wins. In a `q` group it means everything below. Folders keep the call within 6,000 characters; with many units shorten the focus texts.
- Send `delta_base` only in PR delta scope, after `lineage` ran without `path`, and seal with the same value. Unchanged files then need no detailed group; with `whole_scope: "code"`, that holds for code only.
- `plan-incomplete` lists `items`: `missing`, `oversized`, `unresolved`, `empty`, `no-focus` (a `q` unit without focus: add it or leave the unit out) or `no-enabled-check` (no `plain/std` rows). A malformed write (`invalid-field`) names index, field and expected value, and does not use up the correction.
- On the final write the tool puts everything still missing into extra units (`m`, `t` or `x`, from 900) with their own dispatch lines. An oversized `q` group keeps only its code files (`kept: "code"`), and an `empty` unit is dropped. These items are notes, not gaps. `no-focus` and `no-enabled-check` refuse a final write too.

## Cross-Pass Merge Log

`review_context.cross_pass_merge_log` is an in-session array of `{axes, kind, finding_ids, disposition, retained_id, reason}`. `axes` lists standards and/or spec; `kind` is `same_axis | cross_axis`; dispositions are merged, ambiguous or distinct, with retained_id null unless merged. Record every merged or shared ID here as an alias, never in posted bodies, and use it for earlier-feedback and suppression matching. Sealing saves only the alias pairs, so a compaction before then repeats this work from `state`, and resume cannot restore originals. R3 owns same-axis identity/representatives and cross-axis presentation under [ADR-0010](../../docs/decisions/0010-full-review-distinct-defect-presentation.md).
