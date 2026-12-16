import { existsSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"
import type { Plugin } from "@opencode-ai/plugin"
import { z } from "zod"
import { agentDir, commandDir, skillDir } from "./paths"
import { loadAgents } from "./load-agents"
import { buildFixedDenyPolicies, createLightShellWorkdirGuard, enforceFixedDenies, isFixedDenied } from "./fixed-denies"
import { loadCommands } from "./load-commands"
import { hostOmitsOutputLimit, resolveOutputBudget } from "./output-budget"
import { createReviewToolExecutors } from "./review-payload"
import { createPostExecutor } from "./review-post"
import { createPersistExecutor } from "./review-persist"
import { createLockExecutor } from "./review-lock"
import { createPrExecutor, isPrCallerAllowed } from "./review-pr"
import { createVerdictExecutor } from "./review-verdict"
import { createSyncExecutor } from "./review-sync"
import { createWorktreeExecutor, lightPrDirectory, lightReviewDirectory } from "./review-worktree"
import { isReviewCallerAllowed } from "./review-callers"
import {
  createTelemetryExecutor,
  TELEMETRY_ANOMALY_KINDS,
  TELEMETRY_EXECUTIONS,
  TELEMETRY_FINDING_CLASSES,
  TELEMETRY_GATES,
  TELEMETRY_OPS,
  TELEMETRY_OUTCOMES,
  TELEMETRY_REVIEW_MODES,
  TELEMETRY_TOOL_DESCRIPTION,
  TELEMETRY_VERDICTS,
} from "./telemetry"

/**
 * Extended config type that includes the `skills` field.
 *
 * The `skills` property exists at runtime and in newer SDK versions,
 * but may be absent from the installed SDK type definitions.
 * This interface bridges that gap without requiring a specific SDK version.
 */
interface ConfigWithSkills {
  skills?: {
    paths?: string[]
  }
}

type PlainObject = Record<string, unknown>

// Kept in a separate module: the opencode plugin loader rejects any
// non-function export on this entry module (see src/protected-agents.ts).
import { PROTECTED_AGENTS, PROTECTED_AGENT_KEYS } from "./protected-agents"

const isPlainObject = (value: unknown): value is PlainObject => {
  if (value === null || typeof value !== "object") return false

  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

const mergePlainObjects = (
  defaults: PlainObject,
  user: PlainObject,
): PlainObject =>
  Object.entries(user).reduce<PlainObject>((merged, [key, userValue]) => {
    if (userValue === undefined) return merged

    const defaultValue = defaults[key]
    const value =
      isPlainObject(defaultValue) && isPlainObject(userValue)
        ? mergePlainObjects(defaultValue, userValue)
        : userValue

    return { ...merged, [key]: value }
  }, { ...defaults })

/**
 * Deep-replace (never merge) the plugin's protected keys onto a merged agent,
 * so user config cannot inject even one widened sub-key under `permission`.
 */
const enforceProtectedKeys = (
  pluginAgent: PlainObject,
  mergedAgent: PlainObject,
): PlainObject =>
  PROTECTED_AGENT_KEYS.reduce<PlainObject>((agent, key) => {
    const { [key]: _dropped, ...rest } = agent
    return pluginAgent[key] === undefined
      ? rest
      : { ...rest, [key]: pluginAgent[key] }
  }, mergedAgent)

/**
 * After the general user-wins merge, re-assert the plugin's `permission` and
 * `prompt` for each protected agent present in the plugin's agent set.
 * Non-protected agents and non-protected keys are left untouched.
 */
const enforceProtectedAgents = (
  pluginAgents: PlainObject,
  merged: PlainObject,
): PlainObject =>
  PROTECTED_AGENTS.reduce<PlainObject>((result, name) => {
    const pluginAgent = pluginAgents[name]
    if (!isPlainObject(pluginAgent)) return result

    // A non-object user override cannot carry the guaranteed permission
    // block, so fall back to the plugin definition wholesale.
    const mergedAgent = result[name]
    const base = isPlainObject(mergedAgent) ? mergedAgent : { ...pluginAgent }

    return { ...result, [name]: enforceProtectedKeys(pluginAgent, base) }
  }, merged)

/**
 * Corvus AI plugin for OpenCode.
 *
 * Registers agents, commands, and skills from the corvus package
 * into OpenCode's configuration via the config hook.
 */
const plugin: Plugin = async (input) => {
  const directory = input.directory || input.worktree
  const review = createReviewToolExecutors(directory)
  const reviewStateRoot = typeof directory === "string" && isAbsolute(directory) ? resolve(directory, ".corvus") : ""
  const post = createPostExecutor(reviewStateRoot, directory)
  const persist = createPersistExecutor(reviewStateRoot)
  const lock = createLockExecutor(reviewStateRoot)
  const pr = createPrExecutor({ cwd: directory })
  const verdict = createVerdictExecutor(reviewStateRoot, {}, { cwd: directory })
  const sync = createSyncExecutor({ cwd: directory })
  const worktree = createWorktreeExecutor({ cwd: directory })
  const telemetry = createTelemetryExecutor({ directory })
  const corvusAgents = new Set(existsSync(agentDir) ? Object.keys(loadAgents(agentDir)) : [])
  const fixedPolicies = buildFixedDenyPolicies()
  const allowedShellWorkdir = createLightShellWorkdirGuard(directory)
  const sessionAgents = new Map<string, string>()
  return {
    /** Agent oracle: host chat.params records the current generation's agent
     * when available; tool.execute.before reads it before shell mutation. Only
     * recorded agents with a packaged fixed policy fail closed on missing commands
     * or fixed denies. Missing identity and other agents defer to host permissions;
     * v1 config maps still enforce the light policy. No user permission or prompt
     * changes disable an identified light check; plugin unload removes the hooks. */
    "tool.execute.before": async (request, output) => {
      const agent = sessionAgents.get(request.sessionID)
      if (!agent) return
      const policy = fixedPolicies.get(agent)
      if (!policy) return
      const shell = ["bash", "shell"].includes(request.tool)
      if (shell ? typeof output.args?.command !== "string" || isFixedDenied(policy, "shell", [output.args.command])
        || !allowedShellWorkdir(output.args?.workdir, output.args?.command) : isFixedDenied(policy, request.tool,
          request.tool === "task" ? [String(output.args?.subagent_type ?? "")] : ["*"]))
        throw new Error(`corvus: ${agent}; ${request.tool} is denied by the plugin's fixed-deny boundary.`)
    },
    /**
     * Scope oracle: packaged names read at plugin initialization, never user config.
     * Read the hook-visible budget before mutation; non-Corvus agents and defined
     * values bypass this default. v1 normally seeds the value, so this is a no-op;
     * only an unset value uses resolveOutputBudget's limit/fallback rule.
     * Check host model IDs before mutation so host-omitted limits stay unset.
     */
    "chat.params": async (input, output) => {
      sessionAgents.set(input.sessionID, input.agent)
      if (!corvusAgents.has(input.agent) || output.maxOutputTokens !== undefined) return
      if (hostOmitsOutputLimit({ providerID: input.model.providerID, modelID: input.model.api.id })) return
      const budget = resolveOutputBudget({ current: output.maxOutputTokens, modelLimit: input.model.limit.output })
      if (budget !== undefined) output.maxOutputTokens = budget
    },
    tool: {
      corvus_review_payload: {
        description: "Measure, freeze or preview under .corvus/reviews or .corvus/tasks/<task>/reviews. Paths are relative to the session directory or absolute. Supply only the op's fields: measure(candidatePath), freeze(candidatePath, artifactPath), preview(artifactPath, expectedSha256). Freeze fits over-budget candidates mechanically. Read-only preview verifies the digest and returns the JSON-decoded frozen artifact (commit_id, event, body, comments), sha256 and measurements. Only preview returns review text; failures never do. The module validates operation-specific arguments.",
        args: {
          op: z.enum(["measure", "freeze", "preview"]),
          candidatePath: z.string().min(1).optional(),
          artifactPath: z.string().min(1).optional(),
          expectedSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
        },
        /** Host ctx.agent is read before payload I/O; the shared review-callers roster admits orchestrators and fails closed for missing/unknown callers, without an argument bypass. */
        execute: async (args, ctx) => {
          if (!isReviewCallerAllowed("corvus_review_payload", ctx?.agent, args)) return JSON.stringify({ ok: false, reason: "caller-not-allowed" })
          const cwd = lightReviewDirectory(directory, args, ctx?.agent)
          return (cwd === directory ? review : createReviewToolExecutors(cwd)).payload(args, ctx?.agent)
        },
      },
      corvus_review_post: {
        description: "Post a frozen review artifact under .corvus/reviews or .corvus/tasks/<task>/reviews after verifying its digest and current PR code_head. Paths are relative to the session directory or absolute.",
        args: {
          artifactPath: z.string().min(1),
          expectedSha256: z.string().regex(/^[a-f0-9]{64}$/),
          repo: z.object({
            owner: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/),
            name: z.string().regex(/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/),
          }).strict(),
          prNumber: z.number().int().positive(),
          headSha: z.string().regex(/^[a-f0-9]{40}$/),
          event: z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT"]),
        },
        execute: async (args, ctx) => {
          return post(args, ctx?.agent)
        },
      },
      corvus_review_persist: {
        description: "Write or read review state under the host's .corvus/reviews or .corvus/tasks/<task>/reviews roots. Supply op and reviewRoot plus only that op's fields: write_document(headSha, sections, optional frontmatterYaml), write_input(input), write_meta(headSha, meta, optional name: meta.yaml/decision.yaml/completion.yaml/authorization.yaml/review-action.yaml/unit-plan.yaml), write_candidate(candidate), read_document(headSha), write_facts(facts), read_facts(), begin(target: document|input|candidate), append(staging_id; document: index/heading/body; input: key/value; candidate: field/text, optional comment/anchor; part/parts), finalize(staging_id; document: expected_sections; input: ordered expected_keys; candidate: expected_comments), abort(staging_id), status(staging_id). The module validates operation-specific arguments.",
        args: {
          op: z.enum(["write_document", "write_input", "write_meta", "write_candidate", "read_document", "write_facts", "read_facts", "begin", "append", "finalize", "abort", "status"]),
          reviewRoot: z.string(),
          headSha: z.string().optional(),
          sections: z.array(z.object({ heading: z.string(), body: z.string() }).passthrough()).optional(),
          frontmatterYaml: z.string().optional(),
          input: z.object({}).passthrough().optional(),
          meta: z.object({}).passthrough().optional(),
          name: z.string().optional(),
          facts: z.object({}).passthrough().optional(),
          candidate: z.object({}).passthrough().optional(),
          target: z.enum(["document", "input", "candidate"]).optional().describe("Begin document: headSha, optional expected_sections/frontmatterYaml. Begin candidate: commit_id/event, no document checkpoint needed. Split body and each comment's path/body into zero-based part/parts with a fixed parts count; concatenate text without separators. comment indexes define final order."),
          commit_id: z.string().regex(/^[a-f0-9]{40}$/).optional(),
          event: z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT"]).optional(),
          staging_id: z.string().optional(),
          expected_sections: z.number().int().positive().optional(),
          expected_keys: z.array(z.string()).optional(),
          expected_comments: z.number().int().nonnegative().optional(),
          comment: z.number().int().nonnegative().optional(),
          field: z.enum(["path", "body"]).optional(),
          text: z.string().optional().describe("Candidate string part. Keep complete JSON-serialized append arguments <=6,000 characters including escaping."),
          anchor: z.object({ line: z.number().int().positive(), side: z.enum(["LEFT", "RIGHT"]), start_line: z.number().int().positive().optional(), start_side: z.enum(["LEFT", "RIGHT"]).optional() }).strict().optional().describe("Required exactly on comment path part 0; supply line/side and optional start_line/start_side once."),
          index: z.number().int().nonnegative().optional(),
          part: z.number().int().nonnegative().optional(),
          parts: z.number().int().positive().optional(),
          heading: z.string().optional(),
          body: z.string().optional(),
          key: z.string().optional(),
          path: z.array(z.string()).optional(),
          value: z.json().optional(),
          chunk: z.json().optional(),
        },
        /** Host ctx.agent and op/target/ID are checked against review-callers before state I/O; light is candidate-only. Missing/unknown callers fail closed, without a bypass. */
        execute: async (args, ctx) => {
          if (!isReviewCallerAllowed("corvus_review_persist", ctx?.agent, args)) return JSON.stringify({ ok: false, reason: "caller-not-allowed" })
          const cwd = lightReviewDirectory(directory, args, ctx?.agent)
          return (cwd === directory ? persist : createPersistExecutor(resolve(cwd, ".corvus")))(args, ctx?.agent)
        },
      },
      corvus_review_lock: {
        description: "Manage review locks under the host's .corvus/reviews or .corvus/tasks/<task>/reviews roots. Supply op and reviewRoot; acquire also needs runId and optional force, release needs runId and mode (delete or complete), status needs no other fields. The module validates operation-specific arguments.",
        args: {
          op: z.enum(["acquire", "release", "status"]),
          reviewRoot: z.string(),
          runId: z.string().optional(),
          force: z.boolean().optional(),
          mode: z.enum(["delete", "complete"]).optional(),
        },
        /** Host ctx.agent is read before lock I/O; the shared review-callers roster admits orchestrators and fails closed for missing/unknown callers, without an argument bypass. */
        execute: async (args, ctx) => {
          if (!isReviewCallerAllowed("corvus_review_lock", ctx?.agent, args)) return JSON.stringify({ ok: false, reason: "caller-not-allowed" })
          const cwd = lightReviewDirectory(directory, args, ctx?.agent)
          return (cwd === directory ? lock : createLockExecutor(resolve(cwd, ".corvus")))(args, ctx?.agent)
        },
      },
      corvus_review_pr: {
        description: "Read PR data with fixed operations. metadata/head/diff/reviews/checks: owner/name/pr; files: paginate:true. paths selects intact patches, missing_paths and diff_anchor=diff-<SHA256(path)> (Files-tab #<diff_anchor>R<line> or R<start>-R<end>). anchors:[{path,line,start_line?}] verifies RIGHT added/context spans in one complete hunk; returns postable/reason/diff_anchor, source:api|local, complete_pagination, no patches or files unless paths also supplied. Missing patches: stable local PR diffs. Each selector <=50; normalized relative paths <=1,024 chars; paths deduplicated; both reject names_only/include_corvus true. include_corvus implies names-only; files/diffs exclude .corvus by default (excluded_corvus); local changed_files unfiltered. metadata/head/local: head_sha and code_head skipping state commits. config: owner/name/ref (base SHA); identity: no fields; repo: optional cwd, gh/origin; find: optional cwd/branch; local: optional cwd/base, bounded tracked diff. Callers: pr-comment-writer head/diff/files/reviews; pr-code-reviewer, security-reviewer, pr-light-reviewer metadata/head/files/diff/reviews/checks; corvus-review, corvus-review-auto, corvus-review-light, pr-context-gatherer all ops. Unknown: caller-not-allowed.",
        args: {
          op: z.enum(["metadata", "head", "files", "diff", "reviews", "checks", "identity", "config", "repo", "find", "local"]),
          cwd: z.string().optional(),
          branch: z.string().optional(),
          base: z.string().optional(),
          owner: z.string().optional(),
          name: z.string().optional(),
          pr: z.union([z.number(), z.string()]).optional(),
          paginate: z.literal(true).optional(),
          include_corvus: z.boolean().optional(),
          names_only: z.boolean().optional(),
          paths: z.array(z.string().min(1).max(1_024)).max(50).optional(),
          anchors: z.array(z.object({ path: z.string().min(1).max(1_024), line: z.number().int().min(1), start_line: z.number().int().min(1).optional() })).max(50).optional(),
          ref: z.string().optional(),
        },
        /**
         * Host ctx.agent is the caller oracle, read on every invocation before PR
         * I/O. Shared isPrCallerAllowed owns writer/detector operation subsets;
         * only orchestrators/gatherer get all ops. Missing/unknown identity rejects.
         * Tool arguments cannot override this check; no option disables it.
         */
        execute: async (args, ctx) => {
          const allowed = isPrCallerAllowed(ctx?.agent, args.op)
          if (!allowed) return JSON.stringify({ ok: false, reason: "caller-not-allowed", api_calls: 0 })
          const cwd = lightPrDirectory(directory, args, ctx?.agent)
          return (cwd === directory ? pr : createPrExecutor({ cwd }))(args)
        },
      },
      corvus_review_verdict: {
        description: "Compute review counts, round, convergence and delta refusal from persisted state. Supply code_head (or legacy headSha); omit both for history-only admission. New roots require invocation owner/name/pr, or name/pr:null/branch for LOCAL; legacy_root is an optional read-only resume source. PR history is fetched authoritatively; optional priorReviews is ignored, never a fetch-failure fallback. LOCAL uses empty history. Returns history_source (fetched/local/unavailable) and any history_diagnostic; unavailable history refuses delta with a fresh-full-review fallback. Only trusted invocation forceDelta overrides refusal, never config.force_delta.",
        args: {
          op: z.enum(["compute"]),
          reviewRoot: z.string(),
          headSha: z.string().optional(),
          code_head: z.string().optional(),
          owner: z.string().optional(),
          name: z.string().optional(),
          pr: z.number().nullable().optional(),
          branch: z.string().optional(),
          legacy_root: z.string().optional(),
          priorReviews: z.object({}).passthrough().optional(),
          config: z.object({}).passthrough(),
          forceDelta: z.boolean().optional(),
        },
        /** Host ctx.agent is read against review-callers before state I/O; unknown/non-review callers reject, with no argument bypass. */
        execute: async (args, ctx) => {
          if (!isReviewCallerAllowed("corvus_review_verdict", ctx?.agent, args)) return JSON.stringify({ ok: false, reason: "caller-not-allowed" })
          const cwd = lightReviewDirectory(directory, args, ctx?.agent)
          const prCwd = lightPrDirectory(directory, args, ctx?.agent)
          return (cwd === directory && prCwd === directory ? verdict : createVerdictExecutor(resolve(cwd, ".corvus"), {}, { cwd: prCwd }))(args)
        },
      },
      corvus_review_sync: {
        description: "Sync committed review state. resolve takes pr and unfiltered changed_files; pull takes branch and optional remote; push takes root, head_sha, pr, branch and optional remote. cwd defaults to the host workspace. pr is {owner,name,number,isCrossRepository} from metadata, or {name,number:null,branch} for LOCAL. resolve returns root/task/legacy_root/remote; pull/push return synced/reason/state_commit/git_calls. Legacy roots are read-only; sync failures are notes.",
        args: {
          op: z.enum(["resolve", "pull", "push"]),
          cwd: z.string().optional(),
          pr: z.object({}).passthrough().optional(),
          changed_files: z.array(z.string()).optional(),
          branch: z.string().optional(),
          remote: z.string().optional(),
          root: z.string().optional(),
          head_sha: z.string().optional(),
        },
        /** Host ctx.agent and op are checked against review-callers before sync I/O; light gets resolve only. Missing/unknown callers fail closed with zero git calls; no argument bypass. */
        execute: async (args, ctx) => {
          if (!isReviewCallerAllowed("corvus_review_sync", ctx?.agent, args)) return JSON.stringify({ synced: false, reason: "caller-not-allowed", git_calls: 0 })
          return sync(args)
        },
      },
      corvus_review_worktree: {
        description: "Light-only repo discovery and owned worktree lifecycle. locate(owner,name,pr) scans the session/top-level and descendants ≤3 deep (≤200 dirs, no hidden/vendor/symlink descent), matching GitHub fetch remotes. create/remove require repo_root,owner,name,pr,code_head,runId; root must be located. create safely fetches pull/N/head and verifies the commit, then populates raw blobs without hooks/filters/live symlinks. remove verifies owned detached HEAD; never prunes others.",
        args: {
          op: z.enum(["locate", "create", "remove"]),
          repo_root: z.string().optional(),
          owner: z.string(),
          name: z.string(),
          pr: z.number().int().positive(),
          code_head: z.string().regex(/^[a-f0-9]{40}$/).optional(),
          runId: z.string().min(1).optional(),
        },
        /** Host ctx.agent is checked before I/O by the shared executor; no input bypasses light-only admission. */
        execute: async (args, ctx) => worktree(args, ctx?.agent),
      },
      corvus_telemetry: {
        description: TELEMETRY_TOOL_DESCRIPTION,
        args: {
          op: z.enum(TELEMETRY_OPS),
          planPath: z.string().min(1),
          run_id: z.string().min(1).optional(),
          event_id: z.string().min(1).optional(),
          gate: z.enum(TELEMETRY_GATES).optional(),
          phase: z.string().min(1).optional(),
          iteration: z.number().int().min(1).optional(),
          review_cycle: z.number().int().min(1).optional(),
          verdict: z.enum(TELEMETRY_VERDICTS).optional(),
          stalled: z.boolean().optional(),
          execution: z.enum(TELEMETRY_EXECUTIONS).optional(),
          review_mode: z.enum(TELEMETRY_REVIEW_MODES).optional(),
          findings: z.array(z.object({
            key: z.string().min(1),
            class: z.enum(TELEMETRY_FINDING_CLASSES),
            blocking: z.boolean(),
          }).strict()).max(100).optional(),
          failing_tasks: z.array(z.string().min(1)).max(100).optional(),
          kind: z.enum(TELEMETRY_ANOMALY_KINDS).optional(),
          agent: z.string().min(1).optional(),
          recovered: z.boolean().optional(),
          outcome: z.enum(TELEMETRY_OUTCOMES).optional(),
          terminal_phase: z.string().min(1).optional(),
          tasks: z.number().int().min(0).optional(),
          phases: z.number().int().min(0).optional(),
        },
        /** Host ctx.agent is checked before argument parsing or I/O by src/telemetry.ts; only corvus and corvus-auto are admitted. */
        execute: async (args, ctx) => telemetry(args, ctx?.agent),
      },
    },
    config: async (config) => {
      // Load and register agents
      if (existsSync(agentDir)) {
        const agents = loadAgents(agentDir)
        const existingAgents = config.agent
        const merged = mergePlainObjects(
          agents,
          (existingAgents ?? {}) as PlainObject,
        )
        config.agent = enforceFixedDenies(
          agents,
          enforceProtectedAgents(agents, merged),
          (existingAgents ?? {}) as PlainObject,
        ) as NonNullable<typeof config.agent>
      }

      // Load and register commands
      if (existsSync(commandDir)) {
        const commands = loadCommands(commandDir)
        const existingCommands = config.command
        config.command = mergePlainObjects(
          commands,
          (existingCommands ?? {}) as PlainObject,
        ) as NonNullable<typeof config.command>
      }

      // Register skill directory
      // Cast needed: `skills` exists at runtime but may be absent from older SDK types
      const cfg = config as typeof config & ConfigWithSkills
      if (existsSync(skillDir)) {
        if (!cfg.skills) {
          cfg.skills = { paths: [] }
        }
        if (!cfg.skills.paths) {
          cfg.skills.paths = []
        }
        if (!cfg.skills.paths.includes(skillDir)) {
          cfg.skills.paths.push(skillDir)
        }
      }

      // Register the default MCP only when the user has not configured it
      if (!config.mcp) {
        config.mcp = {}
      }
      if (!Object.prototype.hasOwnProperty.call(config.mcp, "web-research")) {
        config.mcp["web-research"] = {
          type: "local",
          command: ["npx", "-y", "web-research-mcp@0.1.0"],
          enabled: true,
        }
      }
    },
  }
}

export default plugin
