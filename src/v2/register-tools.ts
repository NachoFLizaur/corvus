import { resolve } from "node:path"
import { createReviewToolExecutors } from "../review-payload"
import { createPostExecutor } from "../review-post"
import { createPersistExecutor } from "../review-persist"
import { createLockExecutor } from "../review-lock"
import { createPrExecutor, isPrCallerAllowed } from "../review-pr"
import { EVIDENCE_COORDINATE_MAX_LENGTH } from "../review-evidence-ops"
import { createVerdictExecutor } from "../review-verdict"
import { createSyncExecutor } from "../review-sync"
import { createPlanReviewModelsExecutor, PLAN_REVIEW_MODELS_OP, PLAN_REVIEW_MODELS_TOOL } from "../plan-review-models"
import { createWorktreeExecutor, lightPrDirectory } from "../review-worktree"
import { isReviewCallerAllowed } from "../review-callers"
import { reviewStateDirectory, reviewStorageDirectory } from "../review-state-root"
import type { Registrar, SetupContext } from "./types"

type ToolDraft = Parameters<Parameters<SetupContext["tool"]["transform"]>[0]>[0]

/**
 * One transform contributes nine name-keyed tools. The host's draft.add upserts
 * by name, so replay replaces rather than duplicates them. codemode:false keeps
 * all directly callable under their own permission keys, even when execute is
 * denied. Host location is captured before registration; the shared executors
 * reject invalid context/args before I/O. Cleanup alone removes this transform.
 */
export const registerTools: Registrar = async (ctx) => {
  const directory = ctx.location.directory
  const stateDirectory = await reviewStateDirectory(directory)
  const review = createReviewToolExecutors(stateDirectory)
  const reviewStateRoot = stateDirectory ? resolve(stateDirectory, ".corvus") : ""
  const post = createPostExecutor(reviewStateRoot, stateDirectory)
  const persist = createPersistExecutor(reviewStateRoot, { stateDirectory })
  const lock = createLockExecutor(reviewStateRoot)
  const verdict = createVerdictExecutor(reviewStateRoot, {}, { cwd: directory })
  const sync = createSyncExecutor({ cwd: directory })
  const worktree = createWorktreeExecutor({ cwd: directory, stateDirectory })
  const registration = await ctx.tool.transform((draft: ToolDraft) => {
    draft.add({
      name: "corvus_review_payload",
      description: "Measure, freeze or preview under .corvus/reviews or .corvus/tasks/<task>/reviews. Paths are relative to the main working tree (light: selected repository/session) or absolute. Supply only the op's fields: measure(candidatePath), freeze(candidatePath, artifactPath), preview(artifactPath, expectedSha256). Freeze fits over-budget candidates mechanically. Read-only preview verifies the digest and returns the JSON-decoded frozen artifact (commit_id, event, body, comments), sha256 and measurements. Only preview returns review text; failures never do. The module validates operation-specific arguments.",
      input: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["measure", "freeze", "preview"] },
          candidatePath: { type: "string", minLength: 1 },
          artifactPath: { type: "string", minLength: 1 },
          expectedSha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
        },
        required: ["op"],
        additionalProperties: false,
      },
      options: { codemode: false },
      /** Host ctx.agent is read before payload I/O; the shared review-callers roster admits orchestrators and fails closed for missing/unknown callers, without an argument bypass. */
      execute: async (args: unknown, ctx) => {
        if (!isReviewCallerAllowed("corvus_review_payload", ctx?.agent, args)) return { content: JSON.stringify({ ok: false, reason: "caller-not-allowed" }) }
        const cwd = reviewStorageDirectory(directory, stateDirectory, args, ctx?.agent)
        return { content: (cwd === stateDirectory ? review : createReviewToolExecutors(cwd)).payload(args, ctx?.agent) }
      },
    })
    draft.add({
      name: "corvus_review_post",
      description: "Post a frozen review artifact under .corvus/reviews or .corvus/tasks/<task>/reviews after verifying its digest and current PR code_head. Paths are relative to the main working tree (light: selected repository/session) or absolute.",
      input: {
        type: "object",
        properties: {
          artifactPath: { type: "string", minLength: 1 },
          expectedSha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
          repo: {
            type: "object",
            properties: {
              owner: { type: "string", pattern: "^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$" },
              name: { type: "string", pattern: "^(?!\\.{1,2}$)[A-Za-z0-9._-]{1,100}$" },
            },
            required: ["owner", "name"],
            additionalProperties: false,
          },
          prNumber: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
          headSha: { type: "string", pattern: "^[a-f0-9]{40}$" },
          event: { type: "string", enum: ["APPROVE", "REQUEST_CHANGES", "COMMENT"] },
        },
        required: ["artifactPath", "expectedSha256", "repo", "prNumber", "headSha", "event"],
        additionalProperties: false,
      },
      options: { codemode: false },
      execute: async (args: unknown, ctx) => {
        const cwd = reviewStorageDirectory(directory, stateDirectory, args, ctx?.agent)
        return { content: await (cwd === stateDirectory ? post : createPostExecutor(resolve(cwd, ".corvus"), cwd))(args, ctx?.agent) }
      },
    })
    draft.add({
      name: "corvus_review_persist",
      description: "Write or read review state under .corvus/reviews or .corvus/tasks/<task>/reviews in the main working tree (light keeps located-repo storage). Supply op and reviewRoot plus only that op's fields: write_document(headSha, sections, optional frontmatterYaml), write_input(input: closed review-input/1, <=65,536 serialized UTF-8 bytes, evidence: {evidence_id} resolved from the live run record or {unavailable: reason}), write_meta(headSha, meta, optional name: meta.yaml/decision.yaml/completion.yaml/authorization.yaml/review-action.yaml/unit-plan.yaml), write_candidate(candidate), read_document(headSha), write_facts(facts), read_facts(), begin(target: document|input|candidate), append(staging_id; document: index/heading/body; input: key/value; candidate: field/text, optional comment/anchor; part/parts), finalize(staging_id; document: expected_sections; input: ordered expected_keys; candidate: expected_comments), abort(staging_id), status(staging_id). Unit-plan invalid-field returns index (-1 without a row), field, bounded value and expected hint. Abort/status return target, appended_parts (staged receipt count) and missing parts; status also returns received. The module validates operation-specific arguments.",
      input: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["write_document", "write_input", "write_meta", "write_candidate", "read_document", "write_facts", "read_facts", "begin", "append", "finalize", "abort", "status"] },
          reviewRoot: { type: "string" },
          headSha: { type: "string" },
          sections: { type: "array", items: { type: "object", properties: { heading: { type: "string" }, body: { type: "string" } }, required: ["heading", "body"], additionalProperties: true } },
          frontmatterYaml: { type: "string" },
          input: { type: "object", additionalProperties: true },
          meta: { type: "object", additionalProperties: true },
          name: { type: "string" },
          facts: { type: "object", additionalProperties: true },
          candidate: { type: "object", additionalProperties: true },
          target: { type: "string", enum: ["document", "input", "candidate"], description: "Begin document: headSha, optional expected_sections/frontmatterYaml. Begin candidate: commit_id/event, no document checkpoint needed. Split body and each comment's path/body into zero-based part/parts with a fixed parts count; concatenate text without separators. comment indexes define final order." },
          commit_id: { type: "string", pattern: "^[a-f0-9]{40}$" },
          event: { type: "string", enum: ["APPROVE", "REQUEST_CHANGES", "COMMENT"] },
          staging_id: { type: "string" },
          expected_sections: { type: "integer", minimum: 1 },
          expected_keys: { type: "array", items: { type: "string" } },
          expected_comments: { type: "integer", minimum: 0 },
          comment: { type: "integer", minimum: 0 },
          field: { type: "string", enum: ["path", "body"] },
          text: { type: "string", description: "Candidate string part. Keep complete JSON-serialized append arguments <=6,000 characters including escaping." },
          anchor: { type: "object", properties: { line: { type: "integer", minimum: 1 }, side: { type: "string", enum: ["LEFT", "RIGHT"] }, start_line: { type: "integer", minimum: 1 }, start_side: { type: "string", enum: ["LEFT", "RIGHT"] } }, required: ["line", "side"], additionalProperties: false, description: "Required exactly on comment path part 0; supply line/side and optional start_line/start_side once." },
          index: { type: "integer", minimum: 0 },
          part: { type: "integer", minimum: 0 },
          parts: { type: "integer", minimum: 1 },
          heading: { type: "string" },
          body: { type: "string" },
          key: { type: "string" },
          value: {},
          chunk: {},
        },
        required: ["op", "reviewRoot"],
        additionalProperties: true,
      },
      options: { codemode: false },
      /** Host ctx.agent and op/target/ID are checked against review-callers before state I/O; light is candidate-only. Missing/unknown callers fail closed, without a bypass. */
      execute: async (args: unknown, ctx) => {
        if (!isReviewCallerAllowed("corvus_review_persist", ctx?.agent, args)) return { content: JSON.stringify({ ok: false, reason: "caller-not-allowed" }) }
        const cwd = reviewStorageDirectory(directory, stateDirectory, args, ctx?.agent)
        return { content: (cwd === stateDirectory ? persist : createPersistExecutor(resolve(cwd, ".corvus"), { stateDirectory: cwd }))(args, ctx?.agent) }
      },
    })
    draft.add({
      name: "corvus_review_lock",
      description: "Manage review locks under .corvus/reviews or .corvus/tasks/<task>/reviews in the main working tree (light: selected repository/session). Supply op and reviewRoot; acquire also needs runId and optional force, release needs runId and mode (delete or complete), status needs no other fields. The module validates operation-specific arguments.",
      input: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["acquire", "release", "status"] },
          reviewRoot: { type: "string" },
          runId: { type: "string" },
          force: { type: "boolean" },
          mode: { type: "string", enum: ["delete", "complete"] },
        },
        required: ["op", "reviewRoot"],
        additionalProperties: true,
      },
      options: { codemode: false },
      /** Host ctx.agent is read before lock I/O; the shared review-callers roster admits orchestrators and fails closed for missing/unknown callers, without an argument bypass. */
      execute: async (args: unknown, ctx) => {
        if (!isReviewCallerAllowed("corvus_review_lock", ctx?.agent, args)) return { content: JSON.stringify({ ok: false, reason: "caller-not-allowed" }) }
        const cwd = reviewStorageDirectory(directory, stateDirectory, args, ctx?.agent)
        return { content: (cwd === stateDirectory ? lock : createLockExecutor(resolve(cwd, ".corvus")))(args, ctx?.agent) }
      },
    })
    draft.add({
      name: "corvus_review_pr",
      description: "Read PR metadata and capture/retrieve revision-bound review evidence. metadata/head/diff/reviews/checks: owner/name/pr; files: paginate:true. paths selects intact patches, missing_paths and diff_anchor=diff-<SHA256(path)> (Files-tab #<diff_anchor>R<line> or R<start>-R<end>). anchors:[{path,line,start_line?}] verifies RIGHT added/context spans in one complete hunk; returns postable/reason/diff_anchor, source:api|local, complete_pagination; no patches or files unless paths also supplied. Missing anchor patches: stable local PR diffs. Each selector <=50; normalized relative paths <=1,024 chars; paths deduplicated; both reject names_only/include_corvus true. include_corvus implies names-only; files/diffs exclude .corvus by default (excluded_corvus); local changed_files unfiltered. metadata/head/local return head_sha and code_head skipping state commits. config: owner/name/ref (base SHA); identity: no fields; repo: optional cwd, gh/origin; find: optional cwd/branch; local: optional cwd/base, bounded diff. capture: runId/name plus owner/pr/head_sha/base_sha (raw PR tip/base OIDs), or mode:local/cwd?/base?/committed_range?:true; returns evidence_id/capture/staged_capture and context (PR frozen prose summary/path; LOCAL null). Capture-bound reads (untrusted): inventory(cursor?) pages records; evidence(coordinates[1..50],page?|cursor?,unit?,resolve_only?) returns frozen hunks/errors and indexed page/pages: fetch page 1 then the rest in one turn. Labelled detector reads are tool-recorded by host session/agent (unit: 1..128 chars); Complete first-label reads yield a stable receipt. Inventory and whole-file evidence expose old_mode/new_mode/old_oid/new_oid; unavailable UTF-8 is a non-utf8-content gap. coverage(units,page?)→coverage_id: full orchestrators only; 1..64 {unit,session?,assigned:[{capture,coordinates}]} units/call, <=65,536 argument bytes; plan <=256 coordinates/unit. Name the dispatched session; only its labelled reads settle that unit; omit session only when undispatched. Covered means complete labelled delivery to one detector session, never pooled; delivered is not read. Page 1 summary/run are settled; later pages only list details; API captures always have limitation gaps. Coordinates: path#n (hunk), path#a-b (inclusive hunks), path#* (file record), path#n:L<a>-<b>/path#n:R<a>-<b> (base/head slice, clipped), #* (one reviewable capture); split at last #, positive safe decimals without leading zeros, ordinals/lines from inventory/evidence resolve_only, renames by new path; content(path,side?:head|base,start_line?,end_line?,cursor?) pages frozen text or metadata; history(path,limit?:1..20) lists path commits; blame(path,side?:head|base,start_line,end_line) attributes <=400 lines at head commit/merge base (LOCAL head basis: HEAD, uncommitted lines marked), with complete/next_start_line continuation; lineage(reviewed_head,path?,cursor?) returns ancestry, commits_after and exact zero-context changed ranges. Pages <=32KiB: coverage page/pages/details_complete; others complete/next (evidence also page/pages); object reads unavailable for API captures/missing objects; .corvus paths refused. Callers: corvus-review/corvus-review-auto all; pr-context-gatherer all except capture/coverage; corvus-review-light metadata/head/files/diff/reviews/checks/identity/config/repo/find/local; pr-light-reviewer metadata/head/files/diff/reviews/checks; pr-code-reviewer/security-reviewer those six plus capture-bound reads; pr-comment-writer head/diff/files/reviews. Unknown: caller-not-allowed.",
      input: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["metadata", "head", "files", "diff", "reviews", "checks", "identity", "config", "repo", "find", "local", "capture", "inventory", "evidence", "content", "history", "blame", "lineage", "coverage"] },
          runId: { type: "string", minLength: 1 },
          head_sha: { type: "string", pattern: "^[a-f0-9]{40}$" },
          base_sha: { type: "string", pattern: "^[a-f0-9]{40}$" },
          mode: { type: "string", enum: ["pr", "local"] },
          capture: { type: "string", minLength: 1, maxLength: 256 },
          path: { type: "string", minLength: 1, maxLength: 1024 },
          side: { type: "string", enum: ["head", "base"] },
          start_line: { type: "integer", minimum: 1 },
          end_line: { type: "integer", minimum: 1 },
          limit: { type: "integer", minimum: 1, maximum: 20 },
          reviewed_head: { type: "string", pattern: "^[a-f0-9]{40}$" },
          coordinates: { type: "array", minItems: 1, maxItems: 50, items: { type: "string", minLength: 1, maxLength: EVIDENCE_COORDINATE_MAX_LENGTH } },
          cursor: { type: "string", minLength: 1, maxLength: 2048 },
          page: { type: "integer", minimum: 1 },
          unit: { type: "string", minLength: 1, maxLength: 128, pattern: "^[^\\u0000-\\u001f\\u007f-\\u009f]+$" },
          units: { type: "array", minItems: 1, maxItems: 64, items: { type: "object", properties: {
            unit: { type: "string", minLength: 1, maxLength: 128, pattern: "^[^\\u0000-\\u001f\\u007f-\\u009f]+$" },
            session: { type: "string", minLength: 1, maxLength: 256, pattern: "^[^\\u0000-\\u001f\\u007f-\\u009f]+$" },
            assigned: { type: "array", minItems: 1, items: { type: "object", properties: {
              capture: { type: "string", minLength: 1, maxLength: 256 },
              coordinates: { type: "array", minItems: 1, items: { type: "string", minLength: 1, maxLength: EVIDENCE_COORDINATE_MAX_LENGTH } },
            }, required: ["capture", "coordinates"], additionalProperties: false } },
          }, required: ["unit", "assigned"], additionalProperties: false } },
          resolve_only: { type: "boolean" },
          committed_range: { type: "boolean", const: true },
          cwd: { type: "string" },
          branch: { type: "string" },
          base: { type: "string" },
          owner: { type: "string" },
          name: { type: "string" },
          pr: { type: ["number", "string"] },
          paginate: { type: "boolean", const: true },
          include_corvus: { type: "boolean" },
          names_only: { type: "boolean" },
          paths: { type: "array", items: { type: "string", minLength: 1, maxLength: 1_024 }, maxItems: 50 },
          anchors: { type: "array", maxItems: 50, items: { type: "object", properties: {
            path: { type: "string", minLength: 1, maxLength: 1_024 }, line: { type: "integer", minimum: 1 }, start_line: { type: "integer", minimum: 1 },
          }, required: ["path", "line"], additionalProperties: false } },
          ref: { type: "string" },
        },
        required: ["op"],
        additionalProperties: true,
      },
      options: { codemode: false },
      /**
       * Host ctx.agent is the caller oracle, read on every invocation before PR
       * I/O. Shared isPrCallerAllowed owns writer/detector operation subsets;
       * only full orchestrators capture. Missing/unknown identity rejects.
       * Tool arguments cannot override this check; no option disables it.
       */
      execute: async (args: unknown, ctx) => {
        const op = args !== null && typeof args === "object" ? Object.getOwnPropertyDescriptor(args, "op")?.value : undefined
        const allowed = isPrCallerAllowed(ctx?.agent, op)
        if (!allowed) return { content: JSON.stringify({ ok: false, reason: "caller-not-allowed", api_calls: 0 }) }
        const cwd = lightPrDirectory(directory, args, ctx?.agent)
        return { content: await createPrExecutor({ cwd, stateDirectory, sessionId: ctx?.sessionID, agent: ctx?.agent })(args) }
      },
    })
    draft.add({
      name: "corvus_review_verdict",
      description: "Compute review counts, round, convergence and delta refusal from persisted state. Supply code_head (or legacy headSha); omit both for history-only admission. New roots require invocation owner/name/pr, or name/pr:null/branch for LOCAL; legacy_root is an optional read-only resume source. PR history is fetched authoritatively; optional priorReviews is ignored, never a fetch-failure fallback. LOCAL uses empty history. Returns history_source (fetched/local/unavailable) and any history_diagnostic; unavailable history refuses delta with a fresh-full-review fallback. Only trusted invocation forceDelta overrides refusal, never config.force_delta.",
      input: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["compute"] },
          reviewRoot: { type: "string" },
          headSha: { type: "string" },
          code_head: { type: "string" },
          owner: { type: "string" },
          name: { type: "string" },
          pr: { type: ["integer", "null"] },
          branch: { type: "string" },
          legacy_root: { type: "string" },
          priorReviews: { type: "object", additionalProperties: true },
          config: { type: "object", additionalProperties: true },
          forceDelta: { type: "boolean" },
        },
        required: ["op", "reviewRoot", "config"],
        additionalProperties: false,
      },
      options: { codemode: false },
      /** Host ctx.agent is read against review-callers before state I/O; unknown/non-review callers reject, with no argument bypass. */
      execute: async (args: unknown, ctx) => {
        if (!isReviewCallerAllowed("corvus_review_verdict", ctx?.agent, args)) return { content: JSON.stringify({ ok: false, reason: "caller-not-allowed" }) }
        const cwd = reviewStorageDirectory(directory, stateDirectory, args, ctx?.agent)
        const prCwd = lightPrDirectory(directory, args, ctx?.agent)
        return { content: await (cwd === stateDirectory && prCwd === directory ? verdict : createVerdictExecutor(resolve(cwd, ".corvus"), {}, { cwd: prCwd }))(args) }
      },
    })
    draft.add({
      name: "corvus_review_sync",
      description: "Resolve the review-state namespace. resolve takes pr and unfiltered changed_files; pull takes branch and optional remote; push takes root, head_sha, pr, branch and optional remote. cwd defaults to the host workspace. pr is {owner,name,number,isCrossRepository} from metadata, or {name,number:null,branch} for LOCAL. resolve returns root/state_directory/task/legacy_root/remote; full state_directory is the main working tree, light retains cwd. Relative state paths use state_directory. Pull/push validate arguments, then return isolated-sync-unavailable with git_calls: 0 without touching the checkout because isolated sync is not available yet; state stays local. Pull/push return synced/reason/state_commit/git_calls. Legacy roots are read-only; sync refusals are notes.",
      input: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["resolve", "pull", "push"] },
          cwd: { type: "string" },
          pr: { type: "object", additionalProperties: true },
          changed_files: { type: "array", items: { type: "string" } },
          branch: { type: "string" },
          remote: { type: "string" },
          root: { type: "string" },
          head_sha: { type: "string" },
        },
        required: ["op"],
        additionalProperties: false,
      },
      options: { codemode: false },
      /** Host ctx.agent and op are checked against review-callers before sync I/O; light gets resolve only. Missing/unknown callers fail closed with zero git calls; no argument bypass. */
      execute: async (args: unknown, ctx) => {
        if (!isReviewCallerAllowed("corvus_review_sync", ctx?.agent, args)) return { content: JSON.stringify({ synced: false, reason: "caller-not-allowed", git_calls: 0 }) }
        return { content: await sync(args, ctx?.agent) }
      },
    })
    draft.add({
      name: "corvus_review_worktree",
      description: "Acquire/release run-scoped read-only workspaces. Common acquire(runId, exactly one of evidence_id or commit, mode?:auto|isolated): auto reads in place only at the exact clean reviewed state, otherwise or with isolated uses a throwaway snapshot inside the tool-owned run area. Repeated acquire reports in-place drift. release(runId) removes only that run's owned snapshots and run area; never prunes others. Light-only locate(owner,name,pr) discovers GitHub repos; create/remove(repo_root,owner,name,pr,code_head,runId) manage PR-head sibling worktrees with raw blobs, no hooks/filters/live symlinks.",
      input: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["locate", "create", "remove", "acquire", "release"] },
          repo_root: { type: "string" },
          owner: { type: "string" },
          name: { type: "string" },
          pr: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
          code_head: { type: "string", pattern: "^[a-f0-9]{40}$" },
          runId: { type: "string", minLength: 1 },
          evidence_id: { type: "string", pattern: "^[a-f0-9]{64}$" },
          commit: { type: "string", pattern: "^[a-f0-9]{40}$" },
          mode: { type: "string", enum: ["auto", "isolated"] },
        },
        required: ["op"],
        additionalProperties: false,
      },
      options: { codemode: false },
      /** Host ctx.agent and operation are checked before I/O by the shared executor; no input bypasses the caller roster. */
      execute: async (args: unknown, ctx) => ({ content: await worktree(args, ctx?.agent) }),
    })
    const planReviewModels = createPlanReviewModelsExecutor(() => ctx.agent.list())
    draft.add({
      name: PLAN_REVIEW_MODELS_TOOL,
      description: "Report whether the planner (task-planner) and plan reviewer (plan-reviewer) resolve to different models, by reading the host's resolved agents at call time; it opens no files. Supply { op: \"check\" }; returns JSON that holds review_mode (cross-model | same-model | unverified), a reason code only with unverified, and nothing else: no model name and no other host or argument value. Any caller other than corvus and corvus-auto gets unverified with reason caller-not-allowed.",
      input: {
        type: "object",
        properties: {
          op: { type: "string", enum: [PLAN_REVIEW_MODELS_OP] },
        },
        required: ["op"],
        additionalProperties: false,
      },
      options: { codemode: false },
      /** Host ctx.agent is checked against the module's own roster before the input and before the one host agent read each call makes; no argument widens it. */
      execute: async (args: unknown, ctx) => ({ content: await planReviewModels(args, ctx?.agent) }),
    })
  })
  return async () => {
    try {
      await registration.dispose()
    } catch (error) {
      console.error(`corvus: failed to remove the tool transform — ${(error as Error).message}`)
    }
  }
}
