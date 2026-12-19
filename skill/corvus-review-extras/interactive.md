# Interactive Review Decision

Load only after [R4](../corvus-review-r4/SKILL.md) selects interactive mode and passes Preflight. The autonomous branch never loads this procedure.

## Preview and Choose

Show the complete decoded `body` and `comments` returned by `corvus_review_payload` op `preview` for R4's frozen descriptor before asking for authorization. Preview via this op, not host file reads: escaped JSON body lines can be truncated there. Inline previews come only from that posted set, with ID/axis/dimension/path/range; fitted artifacts have none. Label pre-fit head candidate counts/concerns as local round evidence, not posted bytes. Show action reasoning, notices and fitted omissions. Done when proposed post and local candidate are distinct.

Before a question call, apply [Missing Question](state.md#missing-question) if the host does not advertise the tool; preserve the preview/checkpoint without authorizing a post.

Use question() with Post Review, Edit Comments, Save Locally, and Re-run Review buttons. Post describes the constrained action and actual previewed inline count. Post emits decision post only for this final preview's digest and event; Save Locally emits local_only and `This review was NOT posted to GitHub.` Done when the user has explicitly selected a route.
After resume, explain on Re-run Review that only fresh full detection is available; scoped reruns cannot preserve unknown merged/shared membership. Do not offer dimension-only options on that route.

## Edit Within Axis Groups
Present findings in their primary Standards/Spec groups, addressable by stable retained ID; resolve merged/shared aliases locally through R3's merge log. Remove/edit overlays cover the represented members so replay cannot revive a removed copy. Support remove ID, edit ID, add, change action, and done. Additions require all Finding fields, including explicit axis and dimension/pass, fresh collision-free ID, and cited evidence; a Spec addition requires its spec source/quote. Preserve tags on ordinary edits; an explicit user reclassification records both before/after identities rather than silently moving groups. Retain the original finding on an incomplete edit; leave incomplete additions unapplied and note the gap. Done when valid edits proceed and incomplete requests remain visible.
Keep edit_history and before/after values in-session only; preserve unit outcome coverage and remove represented copies consistently. Resume restores candidate presentation plus controls, not edit history, aliases or filtered originals. Visible added/reclassified IDs still require a completed planned-unit owner; preserve valid provenance or rerun that scope, never invent a receipt. Action requests use [configured-action/delivery precedence](SKILL.md#fail-closed-precedence); state notices do not select the event. Done when this session's edits are auditable without promising durable edit replay.

Emit an intermediate edit decision, then R3 re-synthesizes: stage candidate → write controls → one head verdict compute for changed candidate/document bytes. Identical pair reuses the result; R3 stays sole verdict owner. Restore notices, measure/freeze and re-run R4 Preflight, disclose gaps and ask on the new complete preview. Earlier approval never carries over.

## Dimension-Scoped Rerun
<!-- Rerun oracle: trusted scope and original-session source/merge membership are read before replacement. Missing membership, including resume, disables scoped replacement and requires fresh full detection. User scope selects work, never proof of preservation; no mode revives dropped originals without new evidence. -->
Use supplied scope or offer question(); without a selection retain the existing review, note that no rerun occurred, and return to the preview without a replacement dispatch. Retain dimension names as the wire vocabulary:
| Option | rerun_scope | Work via R2 |
|--------|-------------|-------------|
| Full Review | architecture, correctness, conventions, security | Both pass styles across all eligible units |
| Architecture Dimension | architecture | Standards child plus eligible Spec work |
| Correctness Dimension | correctness | Standards child plus eligible Spec work |
| Conventions Dimension | conventions | Standards child plus eligible Spec work |
| Security Child | security | Specialist only: independent security plus eligible Spec security |

In the original session, emit rerun with scope, empty edits and reason; preserve unselected contributions from in-session originals/merge membership and untouched unit_plan tuples. Replace selected tuples only, retiring replaced overlays with a note. After resume refuse a scoped rerun and require fresh full detection: retained representatives do not reveal merged/shared membership, so preservation cannot be proved. Done when reruns preserve unselected work or select full detection.

Run R3/R4 again with candidate-first persistence and one recompute for the changed pair. Retry with progress; retain scope and disclose stalled results. Done when rerun output/limits reach a fresh preview.
