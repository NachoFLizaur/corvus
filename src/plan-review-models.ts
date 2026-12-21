/** Tool name, kept outside the review-tool family and its inventories. */
export const PLAN_REVIEW_MODELS_TOOL = "corvus_plan_review_models"

/** The single operation; a valid input is a plain object whose only own property is this `op`. */
export const PLAN_REVIEW_MODELS_OP = "check"

/** Host identities that may call the tool; no argument widens this roster. */
export const PLAN_REVIEW_MODELS_CALLERS = Object.freeze(["corvus", "corvus-auto"] as const)

/** Closed reason set for `unverified`, in precedence order: the first match wins. */
export const PLAN_REVIEW_MODELS_REASONS = Object.freeze([
  "caller-not-allowed",
  "invalid-input",
  "host-read-failed",
  "agent-unavailable",
  "one-model-unset",
] as const)

export type PlanReviewModelsReason = (typeof PLAN_REVIEW_MODELS_REASONS)[number]

/** The one result shape: a mode alone, or `unverified` with its reason, in this key order. */
export type PlanReviewModelsResult =
  | { readonly review_mode: "cross-model" | "same-model" }
  | { readonly review_mode: "unverified"; readonly reason: PlanReviewModelsReason }

const PLANNER_AGENT = "task-planner"
const REVIEWER_AGENT = "plan-reviewer"

const ACCESSOR = Symbol("accessor")

interface ModelPair {
  readonly providerID: string
  readonly id: string
}

type AgentModel = ModelPair | "unavailable" | "none" | "uncomparable"

interface DecidingRows {
  planner?: object
  reviewer?: object
}

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null

const isPart = (value: unknown): value is string => typeof value === "string" && value !== ""

function ownData(target: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(target, key)
  if (descriptor === undefined) return undefined
  return Object.hasOwn(descriptor, "value") ? descriptor.value : ACCESSOR
}

function serialize(result: PlanReviewModelsResult): string {
  return JSON.stringify(result)
}

function unverified(reason: PlanReviewModelsReason): string {
  return serialize({ review_mode: "unverified", reason })
}

function isCallerAllowed(caller: unknown): boolean {
  return typeof caller === "string" && (PLAN_REVIEW_MODELS_CALLERS as readonly string[]).includes(caller)
}

function isCheckInput(input: unknown): boolean {
  try {
    if (!isObject(input)) return false
    const prototype = Object.getPrototypeOf(input)
    if (prototype !== Object.prototype && prototype !== null) return false
    const keys = Reflect.ownKeys(input)
    return keys.length === 1 && keys[0] === "op" && ownData(input, "op") === PLAN_REVIEW_MODELS_OP
  } catch {
    return false
  }
}

function decidingRows(answer: unknown): DecidingRows | undefined {
  if (!isObject(answer) || Array.isArray(answer)) return undefined
  const data = ownData(answer, "data")
  if (!Array.isArray(data)) return undefined
  const length = ownData(data, "length")
  if (typeof length !== "number") return undefined
  const rows: DecidingRows = {}
  for (let index = 0; index < length; index++) {
    const row = ownData(data, index)
    if (!isObject(row)) return undefined
    const id = ownData(row, "id")
    if (typeof id !== "string") return undefined
    if (id !== PLANNER_AGENT && id !== REVIEWER_AGENT) continue
    const role = id === PLANNER_AGENT ? "planner" : "reviewer"
    if (rows[role] !== undefined) return undefined
    rows[role] = row
  }
  return rows
}

function agentModel(row: object | undefined): AgentModel {
  if (row === undefined) return "unavailable"
  const model = ownData(row, "model")
  if (model === undefined || model === null) return "none"
  if (!isObject(model) || Array.isArray(model)) return "uncomparable"
  const providerID = ownData(model, "providerID")
  const id = ownData(model, "id")
  return isPart(providerID) && isPart(id) ? { providerID, id } : "uncomparable"
}

function decide(answer: unknown): string {
  const rows = decidingRows(answer)
  if (rows === undefined) return unverified("host-read-failed")
  const planner = agentModel(rows.planner)
  const reviewer = agentModel(rows.reviewer)
  if (planner === "uncomparable" || reviewer === "uncomparable") return unverified("host-read-failed")
  if (planner === "unavailable" || reviewer === "unavailable") return unverified("agent-unavailable")
  if (planner === "none" && reviewer === "none") return serialize({ review_mode: "same-model" })
  if (planner === "none" || reviewer === "none") return unverified("one-model-unset")
  const same = planner.providerID === reviewer.providerID && planner.id === reviewer.id
  return serialize({ review_mode: same ? "same-model" : "cross-model" })
}

/** Checks the host caller identity, then the input, then reads the host agent list once per call.
 * Every failure is returned as an `unverified` result and nothing is thrown; only own data
 * properties are read, and no argument or host value is ever output. */
export function createPlanReviewModelsExecutor(readAgents: () => unknown): (input: unknown, caller?: unknown) => Promise<string> {
  return async (input, caller) => {
    if (!isCallerAllowed(caller)) return unverified("caller-not-allowed")
    if (!isCheckInput(input)) return unverified("invalid-input")
    try {
      return decide(await readAgents())
    } catch {
      return unverified("host-read-failed")
    }
  }
}
