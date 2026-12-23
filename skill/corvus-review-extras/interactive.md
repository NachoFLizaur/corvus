# Interactive Review Decision

Load only after R4 selects interactive mode and passes Preflight.

## Preview and Choose

Show the complete decoded `body` and `comments` returned by `corvus_review_payload` op `preview` for every part of R4's frozen artifact before asking for authorization. Preview via this op, not host file reads: escaped JSON body lines can be truncated there. Draw primary-axis inline previews only from that posted set, displaying the retained finding ID and axis/dimension with path/range. Label the full local REVIEW_DOCUMENT and its primary-axis totals/shared counts/key concerns as local evidence, not posted content. Show action_reasoning, exact previewed notices and, with several parts, how many posts the review becomes. Done when the complete proposed post is visible and distinct from the local report.

Before a question call, apply [Missing Question](state.md#missing-question) if the host does not advertise the tool; preserve the preview/saved round without authorizing a post.

Use question() with Post Review, Edit Comments, Save Locally, and Re-run Review buttons. Post describes the constrained action and actual previewed inline count. Post emits decision post only for this final preview's digest and event; Save Locally emits local_only and `This review was NOT posted to GitHub.` Done when the user has explicitly selected a route.

## Edit Within Axis Groups
In the detecting session, present findings in their primary Standards/Spec groups, addressable by stable retained ID; resolve merged/shared aliases locally through R3's merge log. Remove/edit overlays cover the represented members so replay cannot revive a removed copy. Support remove ID, edit ID, add, change action, and done. Additions require all Finding fields, including explicit axis and dimension, fresh collision-free ID, and cited evidence; a Spec addition requires its spec source/quote. Preserve tags on ordinary edits; an explicit user reclassification records both before/after identities rather than silently moving groups. Retain the original finding on an incomplete edit; leave incomplete additions unapplied and note the gap. After presentation resume, edit only saved identity blocks' text/anchors or remove them; resolve aliases through `read_generation` field `controls` under [Resume at R0](state.md#resume-at-r0), never infer original members. Requests gaining identities or changing inherited analysis/event need a fresh review (new round), not a revision. Done when edits respect the available evidence and saved identity set.
In that detecting session, store each operation in edit_history with full before/after values and identity. Apply the edit overlay before R3 filters so removal stays removed. A user action request becomes a trusted override under [configured-action/delivery precedence](SKILL.md#fail-closed-precedence), including its coverage constraints; state notices do not select the event. After resume retain the saved presentation only, not a fabricated edit history or source map. Done when modifications can be replayed in-session and resumed presentation stays identity-bounded.

Emit an intermediate edit decision with the non-empty edit list; route every candidate-changing edit through the [edit/save policy](state.md#stage-candidate) before R3 synthesis/save or seeded staging. In-session edits re-synthesize, while resume uses presentation only; that reference owns eligibility, unseeded delivery gaps, revision compute and invalidation. Restore derived notices and return through R4 Preflight for a fresh freeze, preview and authorization. Disclose save gaps under the [Delivery Principle](SKILL.md#delivery-principle), show the new complete preview and ask again; earlier approval never carries over.

## Dimension-Scoped Rerun
<!-- Rerun oracle: the user's choice and the live run's accepted plan precede new reviewers. A resumed presentation has no live run, so it gets a fresh review. The tool bounds sessions per unit. -->
After resume, refuse a rerun or re-merge and offer a fresh review (new round) under [Resume at R0](state.md#resume-at-r0). In the detecting session use the given scope or offer question(); without a selection keep the review and return to the preview.
| Option | rerun_scope | Units |
|--------|-------------|-------|
| Full Review | architecture, correctness, conventions, security | Both pass styles across all units |
| Architecture, Correctness or Conventions Dimension | that dimension | Every unit with a plan row for it, on either axis |
| Security Child | security | `plain/sec`, `v3/security` and the requirement units |

A rerun repeats whole units. A unit can have three sessions in total; on `retry-limit` offer a fresh review. Emit decision rerun with the selected list, empty edits and a reason. Begin with the history call of [Verdict History](state.md#verdict-history), because a rerun is a new round. Then call `state` with `retry: [<units>]`, start the lines it returns, and follow [R2](../corvus-review-r2/SKILL.md#follow-the-state) until every new reviewer has returned. A unit that was completed stays completed meanwhile. Run R3 and R4 again on all findings, old and new; keep edits whose findings are still presented. Done when the result reaches a fresh preview.
