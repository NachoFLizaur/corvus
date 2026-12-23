# Interactive Review Decision

Load only after R4 selects interactive mode and passes Preflight.

## Preview and Choose

Show the complete decoded `body` and `comments` returned by `corvus_review_payload` op `preview` for every part of R4's frozen artifact before asking for authorization. Preview via this op, not host file reads: escaped JSON body lines can be truncated there. Draw primary-axis inline previews only from that posted set, displaying the retained finding ID and axis/dimension with path/range. Label the full local REVIEW_DOCUMENT and its primary-axis totals/shared counts/key concerns as local evidence, not posted content. Show action_reasoning, exact previewed notices and, with several parts, how many posts the review becomes. Done when the complete proposed post is visible and distinct from the local report.

Before a question call, apply [Missing Question](state.md#missing-question) if the host does not advertise the tool; preserve the preview/saved round without authorizing a post.

Use question() with Post Review, Edit Comments, Save Locally, and Re-run Review buttons. Post describes the constrained action and actual previewed inline count. Post emits decision post only for this final preview's digest and event; Save Locally emits local_only and `This review was NOT posted to GitHub.` Done when the user has explicitly selected a route.

## Edit Within Axis Groups
In the detecting session, present findings in their primary Standards/Spec groups, addressable by ID; `state` shows for a merged ID into which presented finding it went. Support remove ID, edit ID, add, change action, and done.

**A removal is a decision.** Before you write the review again, save it with `corvus_review_pr` `{op: "decide", evidence_id, drop: [{reason: "removed-by-user", ids: [<presented id>]}]}`. It covers the merged copies and holds after a rerun; `present` brings the finding back. Use this reason for nothing else.

Additions require all Finding fields, including explicit axis and dimension, fresh collision-free ID, and cited evidence; a Spec addition requires its spec source/quote. Preserve tags on ordinary edits. When the user moves a finding to another axis or dimension, give it a new ID, record both identities and leave the decision about the reported finding as it is. Retain the original finding on an incomplete edit; leave incomplete additions unapplied and note the gap. After presentation resume, edit only saved identity blocks' text/anchors or remove them; resolve merged IDs through the saved aliases in `read_generation` field `controls` under [Resume at R0](state.md#resume-at-r0). Never call `decide` then: the decisions ended with the run that made them. Requests gaining identities or changing inherited analysis/event need a fresh review (new round), not a revision. Done when edits respect the available evidence and saved identity set.
In that detecting session, store each operation in edit_history with full before/after values and identity. A user action request becomes a trusted override under [configured-action/delivery precedence](SKILL.md#fail-closed-precedence), including its coverage constraints; state notices do not select the event. Done when edits can be replayed in-session.

Emit an intermediate edit decision with the non-empty edit list; route every candidate-changing edit through the [edit/save policy](state.md#stage-candidate) before R3 synthesis/save or seeded staging. In-session edits re-synthesize, while resume uses presentation only; that reference owns eligibility, unseeded delivery gaps, revision compute and invalidation. Restore derived notices and return through R4 Preflight for a fresh freeze, preview and authorization. Disclose save gaps under the [Delivery Principle](SKILL.md#delivery-principle), show the new complete preview and ask again; earlier approval never carries over.

## Dimension-Scoped Rerun
<!-- Rerun oracle: the user's choice and the live run's accepted plan precede new reviewers. A resumed presentation has no live run, so it gets a fresh review. The tool bounds sessions per unit. -->
After resume, refuse a rerun or re-merge and offer a fresh review (new round) under [Resume at R0](state.md#resume-at-r0). In the detecting session use the given scope or offer question(); without a selection keep the review and return to the preview.
| Option | rerun_scope | Units, among those `state` lists |
|--------|-------------|-------|
| Full Review | architecture, correctness, conventions, security | All |
| Architecture, Correctness or Conventions Dimension | that dimension | All except `v3/security` |
| Security Child | security | `plain/sec`, `v3/security` and the requirement units |

A rerun repeats whole units. A unit can be started three times in total; on `retry-limit` handle the other units as [R2](../corvus-review-r2/SKILL.md#follow-the-state) says and offer a fresh review for the named one. Emit decision rerun with the selected list, empty edits and a reason. Begin with the history call of [Verdict History](state.md#verdict-history), because a rerun is a new round. Then call `state` with `retry: [<units>]`, start the lines it returns, and follow R2 until every new reviewer has returned. Run R3 and R4 again on all findings: earlier decisions stand by default, and the open findings get theirs. If an open one is the same defect as a presented one under the [merge rule](../corvus-review-r3/SKILL.md#merge-across-passes-within-each-axis), merge it into that; if it is more severe, present it and merge the old one into it instead. If the user removed the defect, merge the open one into the removed one, whatever its label. Keep edits whose findings are still presented, and follow the [edit/save policy](state.md#stage-candidate) for the user's additions and new classifications. Done when the result reaches a fresh preview.
