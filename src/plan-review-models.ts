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
  "model-malformed",
  "one-model-unset",
] as const)

export type PlanReviewModelsReason = (typeof PLAN_REVIEW_MODELS_REASONS)[number]

/** Longest accepted `provider/model[#variant]`; the grammar is ASCII, so characters equal bytes. */
export const PLAN_REVIEW_MODEL_MAX_LENGTH = 192

/** The one result shape. Serialized output omits absent keys and keeps this key order. */
export interface PlanReviewModelsResult {
  readonly planner_model?: string
  readonly reviewer_model?: string
  readonly review_mode: "cross-model" | "same-model" | "unverified"
  readonly reason?: PlanReviewModelsReason
}

const PLANNER_AGENT = "task-planner"
const REVIEWER_AGENT = "plan-reviewer"

const PROVIDER = /^[A-Za-z0-9_.:-]+$/
const MODEL_ID = /^~?[A-Za-z0-9_.:/@-]+$/
const VARIANT = /^[A-Za-z0-9_.:-]+$/

const ACCESSOR = Symbol("accessor")

interface ModelReference {
  readonly providerID: string
  readonly id: string
  readonly text: string
}

type AgentModel = ModelReference | "unavailable" | "none" | "malformed"

interface DecidingRows {
  planner?: object
  reviewer?: object
}

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null

const isReference = (model?: AgentModel): model is ModelReference => typeof model === "object"

const matches = (pattern: RegExp, value: unknown): value is string => typeof value === "string" && pattern.test(value)

function ownData(target: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(target, key)
  if (descriptor === undefined) return undefined
  return Object.hasOwn(descriptor, "value") ? descriptor.value : ACCESSOR
}

function serialize(result: PlanReviewModelsResult): string {
  return JSON.stringify(result)
}

function unverified(reason: PlanReviewModelsReason, planner?: AgentModel, reviewer?: AgentModel): string {
  return serialize({
    planner_model: isReference(planner) ? planner.text : undefined,
    reviewer_model: isReference(reviewer) ? reviewer.text : undefined,
    review_mode: "unverified",
    reason,
  })
}

function verified(planner: ModelReference, reviewer: ModelReference): string {
  const same = planner.providerID === reviewer.providerID && planner.id === reviewer.id
  return serialize({ planner_model: planner.text, reviewer_model: reviewer.text, review_mode: same ? "same-model" : "cross-model" })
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

function reference(providerID: string, id: string, text: string): AgentModel {
  return text.length <= PLAN_REVIEW_MODEL_MAX_LENGTH ? { providerID, id, text } : "malformed"
}

function agentModel(row: object | undefined): AgentModel {
  if (row === undefined) return "unavailable"
  const model = ownData(row, "model")
  if (model === undefined || model === null) return "none"
  if (!isObject(model) || Array.isArray(model)) return "malformed"
  const providerID = ownData(model, "providerID")
  const id = ownData(model, "id")
  const variant = ownData(model, "variant")
  if (!matches(PROVIDER, providerID) || !matches(MODEL_ID, id)) return "malformed"
  if (variant === undefined || variant === null) return reference(providerID, id, `${providerID}/${id}`)
  if (!matches(VARIANT, variant)) return "malformed"
  return reference(providerID, id, `${providerID}/${id}#${variant}`)
}

function decide(answer: unknown): string {
  const rows = decidingRows(answer)
  if (rows === undefined) return unverified("host-read-failed")
  const planner = agentModel(rows.planner)
  const reviewer = agentModel(rows.reviewer)
  const states = [planner, reviewer]
  if (states.includes("unavailable")) return unverified("agent-unavailable", planner, reviewer)
  if (states.includes("malformed")) return unverified("model-malformed", planner, reviewer)
  if (isReference(planner) && isReference(reviewer)) return verified(planner, reviewer)
  if (isReference(planner) || isReference(reviewer)) return unverified("one-model-unset", planner, reviewer)
  return serialize({ review_mode: "same-model" })
}

/** Checks the host caller identity, then the input, then reads the host agent list once per call.
 * Every failure is returned as an `unverified` result and nothing is thrown; only own data
 * properties are read, and no argument or host value except a validated model reference is output. */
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
