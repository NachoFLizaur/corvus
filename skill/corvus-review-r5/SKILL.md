---
name: corvus-review-r5
description: PR Review Phase R5 - Post review to GitHub and display completion summary
---

# Phase R5: Completion

Consume PR_CONTEXT, REVIEW_DOCUMENT, REVIEW_ACTION, and R4's POST_ARTIFACT for an authorized post. [Schemas](../corvus-review-extras/schemas.md) owns artifact/POST_RESULT shapes; [extras](../corvus-review-extras/SKILL.md#fail-closed-precedence) owns rails; [review state](../corvus-review-extras/state.md) owns checkpoint updates and lock cleanup. Only pr-comment-writer performs the approved atomic mutation.
Follow the [Delivery Principle](../corvus-review-extras/SKILL.md#delivery-principle) for all recovery and terminal decisions. Metadata, sync and verdict failures add Review limits and never suppress delivery.

## Route Before Preparing a Post

Carry `checkpoint_failed` into Review limits and continue from R4's in-memory candidate; do not require a persisted document or verdict to attempt delivery.
For PR_CONTEXT.mode local, force local_only regardless of any restored decision: dispatch no writer and perform no PR ops, payload preparation or POST. Print the review summary with both axes and `review_document_path` to chat, then use Complete Locally or Remotely for metadata and lifecycle cleanup, with remote_state not_posted. Done when LOCAL completion preserves the document and reports that nothing was posted.
Read decision first. Apply only Delivery Principle non-post reasons in autonomous mode; repair stale or malformed decisions through R4. Interactive edit/rerun returns to its owning phase; only current post/auto_post reaches final revalidation.
R0's already-posted resume goes directly to Complete Locally or Remotely with confirmed posted state and URL retained, without writer dispatch or changing posted to false.

<!-- No-post branches carry no publishing authority, including when an informational action is present. -->
You MUST NOT bypass the approved writer route or fabricate successful verification. Repair stale authorization through R4 under the Delivery Principle.

## Revalidate Immediately Before Dispatch

<!-- Dispatch invariant: trusted locator/mode, available synthesis and live metadata are read before writer dispatch. CLOSED/MERGED disables posting; code/base drift renews synthesis and authorization, unavailable metadata is disclosed. Invalid artifacts are repaired, never accepted; no override bypasses writer validation. -->
1. Require post in interactive mode with explicit authorization after the final frozen preview, or auto_post in autonomous mode; decision_reason and rails_applied are present, with no pending edit/rerun. Done when authorization refers to this exact artifact digest and event, not just the full local document.
2. Validate repository/number, base/head SHA, provenance, self_review, synthesis_controls, document schema, and available source_findings.axis_results maps plus the four pass_results. Repair presentation from known evidence and retain missing coverage/counts as disclosed unknowns; use R4's tool counts when available, otherwise its labelled synthesis counts. Done when findings, coverage and unavailable tool evidence remain distinct.
3. Apply canonical precedence and [Convergence and Continuation](../corvus-review-extras/SKILL.md#convergence-and-continuation); preserve notices and Review limits. Repair incompatible presentation through R4; unknown verdict stays unknown and informational, not a delivery veto.
4. Call `corvus_review_pr` op `metadata` with `{owner, name, pr}` before dispatch; compare ONLY code_head, base_sha, and state for posting-authorization revalidation (base_sha is metadata.baseRefOid). CLOSED/MERGED selects the Delivery Principle exception; code/base changes renew R0–R4 against current evidence, not terminal silence. On metadata failure, retry with progress then disclose and still dispatch using the last validated identity. Retain observed head_sha separately. Mergeability (mergeable/mergeStateStatus) never invalidates posting; record its changes and CI/check changes only as notes in the terminal summary, never as posting controls.

## Dispatch One Artifact

After revalidation, require only the current frozen [POST_ARTIFACT](../corvus-review-extras/schemas.md#post_request-and-post_result--r5writer) from R4 or Anchor Relocation below to match current identity/head and the approved event, with authorization bound to its previewed digest. Keep that descriptor's expected_sha256 unchanged for dispatch, including each permitted re-dispatch. Repair missing/invalid descriptors through [R4 Artifact Repair](../corvus-review-r4/SKILL.md#artifact-repair); incomplete analysis evidence stays in Review limits. If the writer is absent from host inventory, record `writer_capability_not_exposed` in `rails_applied`. Done when authorization binds the frozen bytes or the observed host exception applies.

Call `corvus_review_pr` op `reviews` before dispatch to retain available baseline review IDs; missing history is disclosed, not a delivery gate. Retain artifact bytes and descriptor unchanged during transport recovery; Anchor Relocation or R4 Artifact Repair owns replacement.

Dispatch literal `pr-comment-writer` with only this JSON object, substituting validated descriptor values:
```json
{
  "artifact_path": "<PR_CONTEXT.review_root>/post-request.json",
  "expected_sha256": "<current artifact SHA-256>",
  "repository": {"owner": "<owner>", "name": "<repo>"},
  "pr_number": <pr_number>,
  "head_sha": "<code_head>",
  "event": "<approved event>"
}
```
Include no review body text, comments, findings, TASK block, or extra controls in the dispatch. The writer validates the descriptor, reads artifact controls and current head/anchors, performs marker lookup before `corvus_review_post`, then maps TransportResult into POST_RESULT without retyping content. R3/R4 own payload measure/freeze/preview; the writer's `corvus_review_post` owns posting integrity. Done when one authorized artifact descriptor has been dispatched.

## Reconcile Writer Transport
<!-- Recovery invariant: writer output and remote listings are read after dispatch before repetition. A confirmed URL ends posting; uncertain outcomes stay unknown while reconciliation makes progress. Verified absence permits the same writer route; no recovery bypasses artifact verification or changes the approved event. -->
Classify the return:

| Result | Handling |
|--------|----------|
| Valid POST_RESULT posted | Require remote_state posted and usable review_url; complete without another dispatch |
| Valid POST_RESULT not_posted, reason anchors-unverifiable | Follow Anchor Relocation, not transport recovery |
| Valid POST_RESULT not_posted, reason verify: <diagnostic> (including artifact-verify-failed:<detail>) | Return to [R4 Artifact Repair](../corvus-review-r4/SKILL.md#artifact-repair), not transport recovery; retain the tool diagnostic and remote_state not_posted |
| Valid POST_RESULT not_posted, reason not-exposed: <inventory> | Report the observed host-capability exception, including which writer tool is missing |
| Valid POST_RESULT not_posted, reason head-moved | Renew R0–R4 for the current code head and continue delivery |
| Valid POST_RESULT local_only, remote_state not_posted | A confirmed GitHub POST rejection is the delivery exception; otherwise repair the reported prerequisite and retry with progress |
| Valid POST_RESULT local_only, remote_state unknown | Reconcile through read-only listings; disclose uncertainty rather than claiming rejection or absence |
| Empty/malformed/truncated/schema-invalid result | Child-transport failure; verify remote state using the listing below before considering recovery |

Call `corvus_review_pr` op `reviews` with `{owner, name, pr}`; match exact body_marker, commit_id equal to code_head, the approved event's API state and a usable html_url. A matching submitted review is delivery evidence even if it predates this run: marker lookup deliberately reuses prior delivery. Baseline/time gaps are notes, not disqualifiers. Require ok:true and complete_pagination:true to prove absence; partial listings can establish a matching review but not absence. Orchestrator shell remains limited to the shared exact forms, never substitute transport evidence.
- Matching review with usable URL: recover posted and the URL; if several match, select newest submitted_at then id and disclose duplicates without another POST.
- Complete evidence proving no matching review after unknown/malformed transport: make ONE more writer dispatch with the identical descriptor. Track `transport_repost_attempted` for the run and preserve it across re-dispatches; the writer checks pr.reviews for the marker before POST to avoid repeating visible delivery. Reconcile again after that dispatch, without another ambiguous-transport POST. R5 owns any additional dispatch after ambiguous transport.
- Failed/incomplete listing or missing URL: retry while progress is made; disclose the exact result and retain unknown remote truth. If reconciliation stalls after the authorized extra dispatch, report delivery unconfirmed with a recoverable checkpoint, never fabricate a URL or a GitHub rejection. This is unresolved delivery, not a new non-post exception.

Absence verification is not an idempotency guarantee against concurrent activity. Done when remote truth is established to available evidence under the Delivery Principle.

<!-- Alternate mutations can duplicate an accepted review or bypass its authorized event. -->
You MUST NOT use another agent, endpoint/event, direct posting command, interactive fallback, or body-first/comments-later sequence. Recovery stays with the same writer under the Delivery Principle.

## Anchor Relocation
<!-- Relocation invariant: not_posted anchor diagnostics and exact candidate matches are read before revision. Invalid child positions are corrected while progress is made; uncertain remote state uses reconciliation before replacement. Only matched comments move, preserving their full bodies. No mode bypasses authorization or artifact verification; relocation has no fixed attempt cap. -->
On `anchors-unverifiable`, match each unique `{path,line_start,line_end}` in `unverifiable_anchors` to the frozen artifact's previewed comments and REVIEW_DOCUMENT (start_line or line through line); reject unknown positions. Relocate ONLY those matching inline comments into their own axis's review body using the existing [identity-preserving Conventional Comments format](../corvus-review-extras/SKILL.md#conventional-comments), adding the original path/range while preserving each entire comment body, identity and suggestion unchanged. Keep all other inline comments, their order, findings, action, marker, notices and counts unchanged before freeze fitting; increment R5's cumulative `comments_moved_to_body` by the number moved, not the number of unique anchors, and retain it independently of the writer's zero count and freeze's `omitted` counts bound to the current artifact digest.
For this new presentation revision, invalidate the old descriptor and run stage → measure → freeze → `preview` → renew authorization (interactive: question on the previewed replacement; autonomous: re-emit `auto_post` bound to the new digest) → revalidate → dispatch.
Use R3 for the best-effort revised complete checkpoint and candidate staging/measurement, then [R4 Preflight](../corvus-review-r4/SKILL.md#preflight) for freeze/preview and the invoking mode's renewed authorization; a missing question follows the state procedure. This is not a transport retry. Retry while progress is made; each matched relocation removes those inline anchors while preserving their full evidence locally. The writer never edits artifacts. Artifact failures use R4 Artifact Repair; unknown transport uses reconciliation, preserving `transport_repost_attempted` and the separate relocation/omission accounting.

## Complete Locally or Remotely
For `checkpoint_failed`, retain stage, failed_op, index/key, part and reason in completion diagnostics without replacing confirmed remote truth. Follow [Workspace Lifecycle](../corvus-review-extras/state.md#workspace-lifecycle) on every terminal route: posted, local-only, not-posted, unknown, failures and early stops, including renewed intake after head/base movement. Invoke its cleanup only after all final state writes below have completed or their failed/unavailable outcomes are recorded. Its verified cleanup order applies even after failed capture/acquire or persistence; `.staging/` is never synced. Disclose workspace release outcomes released/absent/not-owned and exact errors, with no manual deletion fallback. Preserve older complete checkpoints and disclose that this run's report was not durably confirmed. Never repeat an accepted POST to repair metadata, verdict or sync.
Use [state completion](../corvus-review-extras/state.md#complete-at-r5) for every outcome. Retain existing metadata through `corvus_review_persist`: only after successful compute, the verdict tool persists `verdict.yaml`; `write_meta` records `code_head`, observed `head_sha`, `verdict_file: verdict.yaml` and decision/completion fields — never copy counts. Otherwise omit verdict_file under [Persist at R3](../corvus-review-extras/state.md#persist-at-r3). Never store state_commit in meta. For confirmed posted, a metadata-write failure reports the remote URL without repeating the post. For local-only/not-posted/unknown, retain posted false and disclose the exact uncertainty. Keep the full axis-preserving checkpoint path available for inspection.
<!-- Sync completion invariant: effective config, resolved root/remote, validated code_head and final metadata/lock outcomes are read before push. Refusal preserves local state with a C-class note, never another POST. Only effective state_sync true permits push; no outcome or invocation mode bypasses local persistence or reporting. -->
After lifecycle cleanup, only when effective [state_sync](../corvus-review-extras/config.md) is true, call `corvus_review_sync` with `{op: "push", cwd, root: review_root, head_sha: code_head, pr: <SyncPr>, branch: <headRefName or current LOCAL branch>, remote}` on every outcome: posted, local-only, not-posted, unknown and LOCAL. Otherwise skip push with a note, keeping local persistence and release; an unavailable resolved root/branch reports the reason without guessing. Record `isolated-sync-unavailable` as a C-class note: isolated sync is not available yet; keep local state. Report `synced` plus returned `state_commit` or the reason in every terminal summary, including metadata failures; sync refusals and failures never stop delivery.

Show the tool's round, counts and converged; missing_history stays unknown, never inferred zero. Use persisted tool counts for primary-axis Standards/Spec trends and first-zero-major state only where available; note each axis's informational `(+k shared)` from the final document separately, not added to tool counts. Retain findings and summary.by_axis, including successful axis evidence behind error statuses; pass_results carries status only. List all four projected statuses/reasons and both axes' contribution summaries/limitations, including skipped/no-spec and reduced coverage. Done when the summary uses tool evidence without a global concern ranking.

After Workspace Lifecycle and conditional sync, display:
- Posted: review URL, constrained action, coverage/notices, primary-axis totals/key concerns and `(+k shared)`, distinct-defect grand total, actual inline/moved counts, `size_fit` when applied and separate `omitted.comments`/`omitted.findings` from the delivered artifact, filters, and series evidence; distinguish full local counts from posted content.
- Local-only: full review plus inline comments grouped by axis, reason/rails, remote_state and checkpoint path; explicitly state posting was not performed or may have occurred when unknown.
- Autonomous: concise summary with both axes visible, caps/notices, URL or local-only reason, and series evidence; no request for input.

For every failed or unavailable operation, emit the literal terminal template `<Operation> failed: "<exact diagnostic>"` or `<Operation> failed: no diagnostic exists`. Operation names are `History verdict`, `Head verdict`, `Checkpoint <op>`, `Unit plan write (write_meta unit-plan.yaml)`, `Metadata write (write_meta <file>)`, `Workspace release`, `Lock release` and `State sync`. Replace `<file>` with the actual metadata file, defaulting to `meta.yaml` (for example, `Metadata write (write_meta meta.yaml)`). Head-verdict failures must use `Head verdict`; a generic checkpoint label does not disclose them. Even when compute succeeds with `history_source: unavailable`, emit `History verdict failed: "<history_diagnostic.reason>"`. Preserve the exact diagnostic, and name absent verdict persistence/counts explicitly rather than claiming success.
Mark todos with actual outcomes. Terminal summary always ends with the posted review URL or the applicable exact non-post reason from the Delivery Principle; never substitute a source gap, checkpoint failure or sync/verdict error. Report uncertainty truthfully if transport cannot establish either outcome. Done when remote truth, local persistence, coverage and cleanup are disclosed.
