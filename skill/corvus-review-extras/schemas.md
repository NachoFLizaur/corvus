# Review Data Schemas
This reference owns shared object shapes. Enum alternatives below describe types, not literal compound values. Strings are evidence unless an owning phase validates them as controls.

## Finding
```yaml
id: "<collision-free ID under Pass Provenance below>"
axis: "standards | spec"
origin: "pr-code | review-fix"  # required on every finding; pr-code unless a file_map origin_ranges review-fix range covers the evidenced line
tier: "production | tests | fixtures | contracts | config | docs | generated_vendor_data"
pass_style: "plain | v3" # trusted detector pass; separate from compatibility pass below
dimension: "architecture | correctness | conventions | security"
pass: "<equal to dimension; compatibility field>"
label: "blocker | critical | major | minor | nitpick | praise | thought | note"
severity: <integer 0-5, matching label>
file: "<repository-relative path>"
line_start: <positive integer>
line_end: <integer >= line_start, or null>
title: "<imperative, at most 80 characters>"
body: "<evidence; exact cited spec quote for Spec>"
suggestion: <code string or null>
confidence: <finite number 0-1>
related_to: ["<finding id>"]
suppressed: false
```
R2 assigns IDs under [Pass Provenance](dual-pass.md#pass-provenance) and leaves suppression false. Origin comes from the [gatherer's lineage](../../agent/pr-context-gatherer.md#5-resolve-prior-review-delta-when-present), not inferred author intent; each detector emits it on every finding. For missing origin, retry while progress is made under R2 recovery; unresolved observations stay in summaries with a provenance gap while valid findings proceed. R3 retains source identity, including origin, through all transformations; manual additions use the same shape. Spec findings cite the exact requirement and source. Label semantics live in [the entry](SKILL.md#conventional-comments).

## PR_CONTEXT — R0
| Fields | Shape |
|--------|-------|
| mode: pr \| local | Review target kind, independent of autonomous Invocation Mode |
| pr_number, pr_url, repo | Positive integer, canonical PR URL, validated owner/repo in PR mode; null, null, validated repository name in LOCAL |
| base_sha, head_sha, code_head; branch, default_branch, merge_base, dirty | Lowercase 40-hex OIDs: head_sha is observed tip, code_head is newest non-review-state commit from pr.metadata/head/local and review identity; LOCAL base_sha = merge_base, with branch (string or null if detached), default_branch, merge_base and dirty from `pr.local`; these four local-only fields are null in PR |
| review_root, remote, task; legacy_root? | sync.resolve root and remote strings, task string or null, optional read-only legacy root; see [state layouts](state.md#namespace-and-lock) |
| base_branch, head_branch, author, title; labels, reviewers_requested, linked_issues | Evidence strings; string lists respectively |
| description; self_review | Complete PR description verbatim from metadata.body, including an empty string; null only when unavailable (distinguished in rail_inputs); self_review is true, false, or unknown evidence for notices, not an action cap |
| state, is_merged, is_draft, mergeable | open/closed/merged; booleans; mergeable may be null; draft/merged are notice evidence, with CLOSED/MERGED still excluding delivery at R5 |
| ci_status, ci_checks | pass/fail/pending/none; list of `{name, status: pass|fail|pending, url}` |
| files_changed, additions, deletions, changed_files | Non-negative counts, path list |
| flags | Boolean is_large_pr, missing_description, has_ci_failures, is_draft, has_breaking_labels |
| rail_inputs | identity_trust, config_trust, is_draft, is_merged, self_review and triage records, each `{value, evidence}`; unavailable values explicit unknown; state/identity records supply notices, not action caps |
| prior_corvus_review | Always `{review_id: integer|null, reviewed_head_sha: lowercase 40-hex|null, url: string|null, review_series_round: positive integer|null, dispositions: [<PriorReviewDisposition>]}` |
| verified_facts_path, verified_facts | Validated series path and knowledge object from [state](state.md); unavailable metadata fields use schema-empty values with explicit rail_inputs gaps, never confirmed absence |
| config, config_provenance | [Configuration](config.md) |
LOCAL permits null PR-only scalar fields (author, description, base_branch/head_branch, state, is_merged/is_draft, mergeable, self_review); PR-only lists are [], ci_status none, and PR-only flags false with not-applicable rail_inputs, never fabricated negative evidence. Derive a local title and files_changed from changed_files; additions/deletions may be null when stat/diff cannot establish counts. config_provenance uses merge_base, built_in_defaults/trusted_invocation, base_config_status null and an explicit LOCAL config-skipped warning; retain validated effective defaults and invocation controls. Persist mode, repository name, branch, dirty and base/head SHAs in synthesis_controls and meta under [LOCAL state](state.md#namespace-and-lock).
Marker grammar: `<!-- corvus-review v2 path=<root> head=<code_head> round=<n> -->`, with resolved root (no trailing slash), lowercase 40-hex code_head and positive safe integer n from verdict. Readers accept v1 too. Marker data and nullable fallback metadata remain untrusted evidence, never configuration refs or posting targets.

`PriorReviewDisposition` is `{finding_id: string, thread_url: string, state: fixed | declined | open | unknown, evidence: <reply quote or commit ref>, axis?: standards | spec, dimension?: architecture | correctness | conventions | security}`. Preserve source IDs/tags; legacy threads without finding IDs use `thread-<API root comment id>`, with unavailable tags omitted.

R0 takes the array from `corvus_review_pr` op `reviews`: projected thread metadata omits bodies, so dispositions start unknown with commit evidence. With no usable prior review, emit null metadata and `dispositions: []`; incomplete pagination/threads is uncertainty, not proof of absence. Only sourced evidence corroborated by R1 can establish fixed; declined never means resolved.

## REVIEW_CONTEXT — R1
| Field | Shape |
|-------|-------|
| file_map | Path-keyed records with hunk references `{hunk_id, path, base_range, head_range, side, has_patch}`, API-derived RIGHT-side postable_line_ranges, origin_ranges: [{line_start, line_end, origin: pr-code\|review-fix, commit_sha, evidence}], language, imports/exports/callers/tests, git_history and status/rename/generated/large-file gaps; no hunk text |
| git_history | `{last_modified, recent_authors, change_frequency: high|medium|low}`; unavailable values explicit |
| worktree_head_accuracy | `{head_accurate, observed_head_sha, expected_pr_head_sha, clean_tree, reason}` |
| head_excerpts | Optional path map of `{excerpt, reason, provenance}` verified at code_head |
| delta | Optional `{available, reviewed_head_sha, changed_files, changed_line_ranges}`; false/absent means full review |
| prior_review | Always `{findings: [<prior finding with source>], dispositions: [<PriorReviewDisposition>]}`; gatherer-verified copy of R0 evidence, both arrays [] without prior findings; unresolved remains unresolved |
| dependency_graph | Path map of `{depends_on: [], depended_by: []}` |
| conventions | naming, file_structure, error_handling, test_patterns, import_order with citations or explicit unavailable evidence |
| test_coverage | files_with_tests, files_without_tests, detected framework |
| linked_issues_detail | Issue identity, summary, labels, exact requirement/acceptance quotes and sources |
| dependency_advisories | Package/version, advisory, impact and source; unavailable distinct from none found |
| ci_failure_analysis, related_prs | Check/error/related-file records; PR identity/title/relevance records |
| verified_facts, open_questions | Cited fact entries and unresolved question strings |

Detectors retrieve revision-pinned patches from hunk references; local pointers require matching head plus a clean worktree. Unavailable anchors mean body-only rendering. [Dual-Pass Review Contracts](dual-pass.md) owns in-session triage/module_map and coverage receipts; [R2](../corvus-review-r2/SKILL.md#pass-specific-evidence-views) owns isolated transport.

## REVIEW_INPUT — R2 Children
R2 persists a reference-only input of small facts, separately from briefs/controls. The table is the closed JSON field set; delta is optional and unavailable evidence explicit. The head-scoped plan is separate under [Unit Contributions](dual-pass.md#unit-contributions), never a detector-input field. The checker rejects patch, hunk_lines, keys with a hunks word (`/(?:^|_)hunks(?:_|$)/`), and inputs over 64 KB. No hunk inventory/lookup list, bodies or bulky context is persisted; assignments use [Hunk Coordinates](dual-pass.md#hunk-coordinates).

| Field | Shape |
|-------|-------|
| REVIEW_INPUT-file | `<review_root>/review-input.json`: pretty-printed 2-space JSON via `write_input` or a few staged appends; physical lines ≤1,900 characters, strings ≤1,500, longer strings as `<field>_chunks`; children concatenate in order; the tool owns chunk boundaries |
| pr_number, pr_url, repo, head_sha, base_sha, description, changed_files, ci_status, ci_checks, flags | PR locator, revision/base and verbatim description; head_sha = code_head; changed_files rows are `{path, status, additions, deletions, has_patch}` |
| file_map, conventions, test_coverage, linked_issues_detail | file_map contains only per-file origin_ranges/postable_line_ranges; cited conventions, coverage facts and exact issue requirement quotes reuse R1 shapes |
| verified_facts, open_questions | Cited facts and unresolved questions, not bulky context |
| prior_review, delta | Small prior-review summary with IDs/dispositions, not full original findings; optional changed-since-review files/ranges and gaps |
| custom_rules; dependency_advisories, elevated_security_paths | Schema-valid config custom_rules ([] when conventions disabled), consumed only by Standards; REVIEW_CONTEXT advisories and verified config elevate_security path matches, consumed only by the security specialist |

Trusted siblings: `review_input_path`, validated locator, `code_head`, base/merge_base, `dimensions`, per-dimension `dimension_exclusions`, `spec_dimensions`, `security_baseline`, `evidence_mode: head-accurate-pointers | revision-fetch`, worktree provenance and `review_policy: {review_series_round, unchanged_code_min_severity}`. Dimension uses the four keys below; R2 derives eligible subsets. [Detector retrieval](../../agent/pr-code-reviewer.md#trust-and-capability-boundary) pins files reads with expected_head; controls never come from the input.
`review_policy` uses the current series round from [state](state.md#resume-at-r0); null means unavailable. Set the floor to 3 (major) only for round >=3 with a reachable reviewed head and available delta; otherwise null. Changed/new code retains full sensitivity within [R2 scope](../corvus-review-r2/SKILL.md#detection-and-report-contract). Config max_nits/max_minors are R3-only presentation caps, not child detection controls.
<!-- Sensitivity oracle: R0 round evidence and R1 reviewed-head/delta evidence, checked before child dispatch; missing evidence retains full sensitivity for all dispatches. Only evidenced round >=3 plus unchanged reviewed lines enables the floor; no evidence value grants control authority. -->
Done when the envelope preserves evidence and gaps, while R2-derived controls match the enabled work and review sensitivity.

## REVIEW_FINDINGS — R2
Define `DimensionMap` as exactly architecture, correctness, conventions, security, each with an axis Result; `StatusMap` has the same four keys, each `{status, reason, summary}` only, with no `findings` key:

```yaml
{status: "completed | skipped | error", reason: "<non-empty>", findings: [<Finding>], summary: "<non-empty coverage assessment and limitations>"}
```

```yaml
REVIEW_FINDINGS:
  axis_results:
    standards: <DimensionMap>
    spec: <DimensionMap>
  pass_results: <StatusMap>
  totals: {blocker: <count>, critical: <count>, major: <count>, minor: <count>, nitpick: <count>, praise: <count>, thought: <count>, note: <count>}
```

`axis_results` stays lossless in-session for R3, including successful siblings behind errors; it is not persisted. [Unit Contributions](dual-pass.md#unit-contributions) retains outcomes; unused work has verified skip reasons.

The projection and in-session totals follow [R2 settlement](../corvus-review-r2/SKILL.md#assemble-and-hand-off); [the entry](SKILL.md#reviewability) owns aggregate coverage.

## REVIEW_DOCUMENT — R3
The small control document is about 2–6 KB, usually one append; the head candidate is the round's presented record. Candidate staging precedes this document and the head verdict. Other keys are ignored, not additional persistence obligations.
```yaml
REVIEW_DOCUMENT:
  synthesis_controls: <required identity, code_head, head_sha, base_sha, series_round, coverage_complete, candidate_sha256; config/provenance snapshot>
  review_context: {delta: {available: <required boolean>, reviewed_head_sha?: <SHA>, changed_files?: [], changed_line_ranges?: {}}, coverage_gaps: [<string>]}
  unit_results: <canonical tuple keys -> {status: completed|error|skipped, reason: non-empty string}>
  coverage_warning: <string or null>
  action: "APPROVE | REQUEST_CHANGES | COMMENT_ONLY"
  verdict: "converged | not_converged"
```
Required synthesis_controls identity is mode/owner/repo/pr_number (plus branch for LOCAL); code_head is review identity, head_sha the raw observed tip, base_sha the verified base. series_round must equal the candidate marker's round; coverage_complete is an explicit boolean, false for incomplete work. candidate_sha256 is the sha256 returned by candidate write_candidate/finalize, never reconstructed; refresh controls after every candidate re-stage before compute. Required review_context.delta has available:boolean, including false for full scope. Validate before finalize; missing fields receive advisory warnings. The verdict reads the head candidate, checks the binding and parses identity lines for completed planned-unit ownership and duplicate-finding. Missing/invalid candidates yield missing-candidate/invalid-candidate; counts/reviewability/full are tool-derived. Missing plan means not full.
Findings, summary, pass_results, axis_status, merge_log, logs, edit_history, inline comments and review_body stay in-session; only presentation enters the candidate. Resume restores digest-bound candidate/controls, not merged/shared membership, edit history or filtered originals. Refuse scoped reruns after resume; require fresh full detection. Original-session scoped reruns use in-session originals to preserve unselected contributions. State notices remain rendered informational blockquotes: draft_pr for drafts, self_review for own PRs, identity_unknown for unavailable login/self-review evidence; state notices do not select the event.
In-session Stats contains total_findings, blockers, criticals, majors, minors, nits_shown, nits_suppressed, praises, thoughts, notes, actionable and suppressed. [Sharing](../corvus-review-r3/SKILL.md#share-across-axes) counts once under the primary axis; informational shared counts render as `(+k shared)` outside stats. Inline records retain identity/path/line/start_line?/RIGHT and derive labelled bodies from Findings; line ends the span. Filter/dedup logs keep IDs/reasons; EditEntry is `{operation, finding_id, axis, dimension, before?, after?}` with applicable full Finding values, in-session only. Verdict uses [convergence](SKILL.md#convergence-and-continuation), independently of posting.

## REVIEW_ACTION — R4
```yaml
REVIEW_ACTION:
  decision: "post | edit | local_only | rerun | auto_post" # authorization/route, separate from action and state_notices
  decision_reason: "<non-empty>"
  rails_applied: ["<delivery/coverage/override/configured-action rails in precedence order; size_fit when fitted>"]
  edits: [<EditEntry>]
  rerun_scope: ["<dimension name>"]
```

## POST_REQUEST and POST_RESULT — R5/Writer

POST_REQUEST is the API-ready JSON shape, not a dispatch envelope: `corvus_review_persist` produces candidate.json at R3 and each presentation revision via `write_candidate` or staged target `candidate` under [Persist at R3](state.md#persist-at-r3). For full PR and LOCAL, the tool also writes byte-identical `<review_root>/<commit_id>/candidate.json`, overwriting it on re-staging; light is unaffected. R4 freezes post-request.json before preview/authorization; LOCAL never freezes, previews-for-post or posts. Closed fields and key order:

```yaml
POST_REQUEST:
  commit_id: "<validated lowercase 40-hex head SHA>"
  event: "APPROVE | REQUEST_CHANGES | COMMENT"
  body: <opaque non-empty string>
  comments:
    - {path: "<repository-relative path>", line: <positive safe integer>, side: RIGHT, start_line?: <positive safe integer less than line>, start_side?: RIGHT, body: <opaque non-empty string>}
```

Multi-line comments include paired `start_line` and `start_side` before body; omit both for single-line comments. No wrapper, schema_version, repository, changed_files, or internal identity keys enter the JSON file. Preserve axis/dimension/ID in rendered strings and all labels in the full local document. For full-review roots only, persistence mechanically strips line-start `[pass:plain|v3][unit:<kind>:<id>]` plus optional `[tier:<tier>]` and following horizontal separators from review and inline bodies before measure; fenced blocks and mid-line text stay literal. Light bypasses this projection.

The tool serializes in the listed key order as UTF-8 JSON, two-space indentation, LF line endings, no BOM, and one final LF (equivalent to `JSON.stringify(payload, null, 2) + "\n"`). Both single-call and staged production apply that same body projection; mapping validation and presentation recovery compare against the transformed synthesis, preserving all other decoded values and array order (Standards then Spec). Escape strings as JSON data, never shell text. Map APPROVE→APPROVE, REQUEST_CHANGES→REQUEST_CHANGES, COMMENT_ONLY→COMMENT; commit_id is PR_CONTEXT.code_head, body projects review_body, comments project inline_comments with only the API keys above. Freeze may fit presentation, preserving commit_id/event; authorization binds its previewed artifact, not the candidate.

<!-- Size invariant: decoded bodies and canonical serialization are checked at R3 measurement, then fitted/measured by freeze before artifact writes and preview/authorization. Schema-valid size violations proceed to fitting, never a delivery veto. No config, approval, resume or empty comments disables tool limits; the Delivery Principle governs other failures. -->
Posting-size limits are owned by `corvus_review_payload` (`LIMITS`), reported with measurements/violations in code points and UTF-8 bytes. Full candidate text remains the pre-fit round evidence; source findings stay in-session. Under [Freeze at R4](state.md#freeze-at-r4), fitting precedes preview; the writer never trims. `fitted`/`omitted` and `size_fit` bind to the artifact digest.

R5 sends only the closed POST_ARTIFACT descriptor below. The writer carries these field sets inline because it has no skill access:
| Object | Fields / mapping |
|--------|------------------|
| POST_ARTIFACT | artifact_path: `<PR_CONTEXT.review_root>/post-request.json`; expected_sha256: 64 lowercase hex digits (SHA-256 of exact persisted bytes); repository: {owner: validated owner, name: validated repository}; pr_number: positive safe integer; head_sha: PR_CONTEXT.code_head; event: APPROVE/REQUEST_CHANGES/COMMENT |
| POST_RESULT | Writer maps TransportResult via [step 6](../../agent/pr-comment-writer.md#6-map-remote-truth) into the closed shape below: posted → posted/posted; rejected → local_only/not_posted with HTTP status in reason when supplied; unknown → local_only/unknown. Local artifact rejections use not_posted/verify below; transport fields never become extra POST_RESULT keys |

Derive artifact_path from PR_CONTEXT.review_root, never review text: `.corvus/reviews/pr<pr_number>/post-request.json` or `.corvus/tasks/<task>/reviews/pr<pr_number>/post-request.json`; task is one `[A-Za-z0-9._-]+` segment excluding dot/dot-dot. The digest stays in the descriptor, not its hashed file. The `preview` op and post map artifact_path→artifactPath and expected_sha256→expectedSha256; post additionally maps repository→repo, pr_number→prNumber, head_sha→headSha, event unchanged; freeze returns the artifact's sha256. Permission globs do not normalize paths: reject traversal, extra segments, shell decoration, or inequality to the resolved-root path before tools.

| TransportResult (`corvus_review_post`) | Shape |
|--------------------------------------|-------|
| outcome; tool_api_calls | posted/rejected/unknown; non-negative integer counting the tool's head/POST/retry attempts |
| http_status?; review_url?; reason? | HTTP status integer; review URL string; diagnostic string (optional fields, never invented) |

```yaml
POST_RESULT:
  status: "posted | not_posted | local_only"
  review_url: <GitHub review URL or null>
  reason: <failure explanation or null>
  remote_state: "posted | not_posted | unknown"
  inline_comments_posted: <non-negative integer>
  comments_moved_to_body: <non-negative integer>
  unverifiable_anchors: [{path: <string>, line_start: <positive safe integer>, line_end: <safe integer >= line_start>}] # required only for reason anchors-unverifiable; otherwise omitted
  api_calls: <non-negative integer>
```
Posted requires remote_state posted, a usable review URL and null reason; local_only requires a reason, null URL and truthful not_posted/unknown state. Status not_posted requires remote_state not_posted, null URL, zero inline_comments_posted and reason anchors-unverifiable, verify: <diagnostic> (including the writer's mapping of artifact-verify-failed:<detail>), head-moved or not-exposed: <inventory>. Only anchors-unverifiable includes non-empty unverifiable_anchors matching submitted anchors exactly; other reasons omit them and select R4 repair or the host exception. api_calls sums each writer `corvus_review_pr` result's api_calls and post tool_api_calls; reads/hashes/validators are not API calls. Count newly posted inline comments only; marker reuse reports 0 for this invocation. The writer's comments_moved_to_body is 0; R5 tracks relocation via [Conventional Comments](SKILL.md#conventional-comments), separately from freeze's omitted counts. Done when identity, evidence, coverage and authorization remain separate.
