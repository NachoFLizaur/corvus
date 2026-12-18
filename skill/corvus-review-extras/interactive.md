# Interactive Review Decision

Load only after [R4](../corvus-review-r4/SKILL.md) selects interactive mode and passes Preflight. The autonomous branch never loads this procedure.

## Preview and Choose

Show the complete decoded `body` and `comments` returned by `corvus_review_payload` op `preview` for R4's frozen descriptor before asking for authorization. Preview via this op, not host file reads: escaped JSON body lines can be truncated there. Draw primary-axis inline previews only from that posted set, displaying the retained finding ID and axis/dimension with path/range; fitted artifacts have zero inline comments. Label the full local REVIEW_DOCUMENT and its primary-axis totals/shared counts/key concerns as local evidence, not posted content. Show action_reasoning, exact previewed notices and fitted omission counts. Done when the complete proposed post is visible and distinct from the local report.

Before a question call, apply [Missing Question](state.md#missing-question) if the host does not advertise the tool; preserve the preview/checkpoint without authorizing a post.

Use question() with Post Review, Edit Comments, Save Locally, and Re-run Review buttons. Post describes the constrained action and actual previewed inline count. Post emits decision post only for this final preview's digest and event; Save Locally emits local_only and `This review was NOT posted to GitHub.` Done when the user has explicitly selected a route.

## Edit Within Axis Groups
Present findings in their primary Standards/Spec groups, addressable by stable retained ID; resolve merged/shared aliases locally through R3's merge log. Remove/edit overlays cover the represented members so replay cannot revive a removed copy. Support remove ID, edit ID, add, change action, and done. Additions require all Finding fields, including explicit axis and dimension/pass, fresh collision-free ID, and cited evidence; a Spec addition requires its spec source/quote. Preserve tags on ordinary edits; an explicit user reclassification records both before/after identities rather than silently moving groups. Retain the original finding on an incomplete edit; leave incomplete additions unapplied and note the gap. Done when valid edits proceed and incomplete requests remain visible.
Store operations in edit_history with full applicable before/after values and identity. Keep unit_results/status coverage unchanged; apply the overlay so removal stays removed without inventing completion. Raw originals remain in-session only; resume edits retained presentation and cannot revive dropped originals. Action requests use [configured-action/delivery precedence](SKILL.md#fail-closed-precedence), including coverage constraints; state notices do not select the event. Done when edits can be replayed after resume.

Emit an intermediate edit decision with the non-empty edit list, then run R3's full distinct-defect synthesis and `corvus_review_persist` checkpoint/candidate ops against unchanged coverage; restore derived notices and re-run R4 Preflight. Disclose gaps under the [Delivery Principle](SKILL.md#delivery-principle), show the new complete preview and ask again. Earlier approval never carries over.

## Dimension-Scoped Rerun
<!-- Rerun oracle: trusted user scope, retained presentation/ID rows and available in-session sources are read before replacement. Missing evidence preserves existing review with a limitation. User scope disables only unselected work; no rerun revives dropped originals without new detection evidence. -->
Use supplied scope or offer question(); without a selection retain the existing review, note that no rerun occurred, and return to the preview without a replacement dispatch. Retain dimension names as the wire vocabulary:
| Option | rerun_scope | Work via R2 |
|--------|-------------|-------------|
| Full Review | architecture, correctness, conventions, security | Both pass styles across all eligible units |
| Architecture Dimension | architecture | Standards child plus eligible Spec work |
| Correctness Dimension | correctness | Standards child plus eligible Spec work |
| Conventions Dimension | conventions | Standards child plus eligible Spec work |
| Security Child | security | Specialist only: independent security plus eligible Spec security |

Emit decision rerun with scope, empty edits and reason. Retain untouched presented findings, axis_status/pass_results and unit_results byte-for-byte; replace selected tuples through R2, preserving untouched unit_plan tuples/IDs. Keep raw axis_results when still in-session; after resume merge new results against retained presentation only. Retire overlays tied to replaced findings with an audit note, preserving independent additions. Done when no unrelated result is lost.

Run R3/R4 again, recomputing presented counts, ID accounting, coverage, action and compact persistence. Retry with progress; retain user scope and disclose stalled results. Done when rerun output and limits reach a fresh preview.
