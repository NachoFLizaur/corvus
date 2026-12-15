import { isReviewCallerAllowed, REVIEW_CALLER_POLICY, REVIEW_CALLERS, type ReviewToolName } from "./review-callers"

/**
 * Shared caller-policy predicates for every Corvus tool.
 *
 * Review tool admission delegates to `src/review-callers.ts` (the shared V1/V2
 * review caller oracle, covering full orchestrators, `corvus-review-light`,
 * detectors, gatherer, and writer); phase tools live here alongside it. Both
 * the V2 `execute.before` hook (`v2/enforce-tool-policy.ts`) and the
 * invocation-time checks in the tool wrappers/executors read these predicates,
 * so the hook and the executor cannot drift. Every predicate fails closed:
 * a missing, non-string, or unknown caller is rejected, and no tool argument or
 * option can widen the allowed set.
 */

export const REVIEW_ORCHESTRATORS = [
  ...REVIEW_CALLERS.fullOrchestrators,
  REVIEW_CALLERS.lightOrchestrator,
] as const
export const PHASE_ORCHESTRATORS = ["corvus", "corvus-auto"] as const

const isOneOf = (caller: unknown, allowed: readonly string[]): boolean =>
  typeof caller === "string" && allowed.includes(caller)

/** Review payload/lock/verdict are orchestrator-only (full and light). */
export function isReviewOrchestrator(caller: unknown): boolean {
  return isOneOf(caller, REVIEW_ORCHESTRATORS)
}

/** Posting is writer-only; no other agent may invoke the post executor. */
export function isPostCallerAllowed(caller: unknown): boolean {
  return isReviewCallerAllowed("corvus_review_post", caller)
}

/** Phase-state is available to both orchestrators only. */
export function isPhaseStateCallerAllowed(caller: unknown): boolean {
  return isOneOf(caller, PHASE_ORCHESTRATORS)
}

/**
 * Phase-gate `decide` is available to both orchestrators; `ask` is interactive
 * `corvus` only. Any other/missing op follows the stricter `ask` rule, matching
 * the invocation-time wrapper.
 */
export function isPhaseGateCallerAllowed(caller: unknown, op: unknown): boolean {
  if (op === "decide") return isOneOf(caller, PHASE_ORCHESTRATORS)
  return caller === "corvus"
}

/** PR operations keep their operation-specific caller subsets. */
export function isPrToolCallerAllowed(caller: unknown, op: unknown): boolean {
  return isReviewCallerAllowed("corvus_review_pr", caller, { op })
}

const REVIEW_TOOL_NAMES = Object.keys(REVIEW_CALLER_POLICY) as ReviewToolName[]

export const CORVUS_TOOL_NAMES = [
  "corvus_review_payload",
  "corvus_review_post",
  "corvus_review_persist",
  "corvus_review_lock",
  "corvus_review_pr",
  "corvus_review_verdict",
  "corvus_review_sync",
  "corvus_review_worktree",
  "corvus_phase_state",
  "corvus_phase_gate",
] as const

export type CorvusToolName = (typeof CORVUS_TOOL_NAMES)[number]

export function isCorvusTool(tool: unknown): tool is CorvusToolName {
  return typeof tool === "string" && (CORVUS_TOOL_NAMES as readonly string[]).includes(tool)
}

function isReviewTool(tool: CorvusToolName): tool is ReviewToolName {
  return (REVIEW_TOOL_NAMES as readonly string[]).includes(tool)
}

/** Read `op` from the current tool input without trusting its shape. */
export function toolOp(input: unknown): unknown {
  return input !== null && typeof input === "object"
    ? Object.getOwnPropertyDescriptor(input, "op")?.value
    : undefined
}

/**
 * Authorize one Corvus tool call from the caller identity and the current
 * input. Unknown tools are not Corvus's to authorize; callers check
 * `isCorvusTool` first.
 */
export function isToolCallerAllowed(tool: CorvusToolName, caller: unknown, input: unknown): boolean {
  if (isReviewTool(tool)) {
    return isReviewCallerAllowed(tool, caller, input)
  }
  const op = toolOp(input)
  switch (tool) {
    case "corvus_phase_state":
      return isPhaseStateCallerAllowed(caller)
    case "corvus_phase_gate":
      return isPhaseGateCallerAllowed(caller, op)
  }
}
