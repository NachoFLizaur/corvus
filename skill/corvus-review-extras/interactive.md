# Interactive Review Decision

Load only after [R4](../corvus-review-r4/SKILL.md) selects interactive mode and passes Preflight. The autonomous branch never loads this procedure.

## Preview and Choose

Show the complete decoded `body` and `comments` returned by `corvus_review_payload` op `preview` for R4's frozen descriptor before asking for authorization. Preview via this op, not host file reads: escaped JSON body lines can be truncated there. Draw primary-axis inline previews only from that posted set, displaying the retained finding ID and axis/dimension with path/range; fitted artifacts have zero inline comments. Label the full local REVIEW_DOCUMENT and its primary-axis totals/shared counts/key concerns as local evidence, not posted content. Show action_reasoning, exact previewed notices and fitted omission counts. Done when the complete proposed post is visible and distinct from the local report.

Before a question call, apply [Missing Question](state.md#missing-question) if the host does not advertise the tool; preserve the preview/saved round without authorizing a post.

Use question() with Post Review, Edit Comments, Save Locally, and Re-run Review buttons. Post describes the constrained action and actual previewed inline count. Post emits decision post only for this final preview's digest and event; Save Locally emits local_only and `This review was NOT posted to GitHub.` Done when the user has explicitly selected a route.

## Edit Within Axis Groups
In the detecting session, present findings in their primary Standards/Spec groups, addressable by stable retained ID; resolve merged/shared aliases locally through R3's merge log. Remove/edit overlays cover the represented members so replay cannot revive a removed copy. Support remove ID, edit ID, add, change action, and done. Additions require all Finding fields, including explicit axis and dimension/pass, fresh collision-free ID, and cited evidence; a Spec addition requires its spec source/quote. Preserve tags on ordinary edits; an explicit user reclassification records both before/after identities rather than silently moving groups. Retain the original finding on an incomplete edit; leave incomplete additions unapplied and note the gap. After presentation resume, edit only saved identity blocks' text/anchors or remove them; resolve aliases through `read_generation` field `controls` under [Resume at R0](state.md#resume-at-r0), never infer original members. Requests gaining identities or changing inherited analysis/event need a fresh review (new round), not a revision. Done when edits respect the available evidence and saved identity set.
In that detecting session, store each operation in edit_history with full before/after values and identity. Maintain source_findings unchanged as coverage evidence; apply the edit overlay before R3 filters so removal stays removed without fabricating review completion. A user action request becomes a trusted override under [configured-action/delivery precedence](SKILL.md#fail-closed-precedence), including its coverage constraints; state notices do not select the event. After resume retain the saved presentation only, not a fabricated edit history or source map. Done when modifications can be replayed in-session and resumed presentation stays identity-bounded.

Emit an intermediate edit decision with the non-empty edit list; route every candidate-changing edit through the [edit/save policy](state.md#stage-candidate) before R3 synthesis/save or seeded staging. In-session edits re-synthesize against unchanged coverage, while resume uses presentation only; that reference owns eligibility, unseeded delivery gaps, revision compute and invalidation. Restore derived notices and return through [R4 Preflight](../corvus-review-r4/SKILL.md#preflight) for a fresh freeze, preview and authorization. Disclose save gaps under the [Delivery Principle](SKILL.md#delivery-principle), show the new complete preview and ask again; earlier approval never carries over.

## Dimension-Scoped Rerun
<!-- Rerun invariant: session provenance, trusted user scope and original source_findings precede replacement. Resumed presentation or missing originals withholds rerun/re-merge and offers fresh review; user scope disables only unselected work. No mode restores originals, and in-session recovery follows progress without an attempt-count gate. -->
After resume, refuse scoped rerun, re-merge or any request needing original findings and offer a fresh review (new round) under [Resume at R0](state.md#resume-at-r0). In the detecting session, use supplied scope or offer question(); without selection retain the existing review, note no rerun and return to preview without replacement dispatch. Retain dimension names as the wire vocabulary:
| Option | rerun_scope | Work via R2 |
|--------|-------------|-------------|
| Full Review | architecture, correctness, conventions, security | Both pass styles across all eligible units |
| Architecture Dimension | architecture | Standards child plus eligible Spec work |
| Correctness Dimension | correctness | Standards child plus eligible Spec work |
| Conventions Dimension | conventions | Standards child plus eligible Spec work |
| Security Child | security | Specialist only: independent security plus eligible Spec security |

Emit decision rerun with the selected non-empty list, empty edits, and a reason; begin with [Verdict History](state.md#verdict-history) before replacement dispatch. Retain untouched dimensions byte-for-byte in BOTH source_findings.axis_results maps and status-only pass_results; replace only selected dimensions using R2's mapping, preserving untouched unit_plan tuples and ID-reference unit rows. Retain untouched IDs and edit overlays; retire overlays tied to replaced findings with an audit note, and preserve independent manual additions. Done when replacement has complete axis/status evidence and no unrelated result was lost.

Recompute totals from full axis_results, then run R3 and R4 again with fresh detection intent for a new round, recomputing synthesis, coverage warnings, action, persistence, and action caps; a rerun is analysis, not a presentation revision. Retry while progress is made; retain user-selected rerun scope and disclose stalled results rather than removing the option by count. Done when available rerun output and limits reach a fresh preview.
