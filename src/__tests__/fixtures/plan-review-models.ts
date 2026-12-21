// Shared model-check fixture data and builders only: no assertions or bun:test.
export type Row = Record<string, unknown>
export interface Counter { count: number }
export interface Envelope { location: Row; data: unknown[] }
export interface RowVariant { color: string; action: string; request: (headers: Row) => Row }

export const PLANNER = "task-planner"
export const REVIEWER = "plan-reviewer"
export const KEY_ORDER = ["planner_model", "reviewer_model", "review_mode", "reason"] as const
export const MARKER = "S3CR3T"
export const secret = (label: string): string => `${MARKER}-${label}`

export const model = (providerID: unknown, id: unknown, variant?: unknown): Row =>
  variant === undefined ? { providerID, id } : { providerID, id, variant }
export const A = (): Row => model("anthropic", "claude-sonnet-4")
export const A_TEXT = "anthropic/claude-sonnet-4"
export const B = (): Row => model("openai", "gpt-5", "high")
export const B_TEXT = "openai/gpt-5#high"
export const B_BARE = (): Row => model("openai", "gpt-5")
export const B_BARE_TEXT = "openai/gpt-5"

export const OTHER_AGENTS = [
  "build", "plan", "general", "explore", "corvus", "corvus-auto", "corvus-review", "corvus-review-auto",
  "corvus-review-light", "code-explorer", "code-implementer", "code-quality", "researcher", "requirements-analyst",
  "ux-dx-quality", "security-reviewer", "pr-context-gatherer", "pr-code-reviewer", "pr-light-reviewer",
  "pr-comment-writer", "title", "summary", "compaction",
]

export function rowFixtures(variant: RowVariant) {
  const agentRow = (id: string, extra: Row = {}): Row => ({
    color: variant.color,
    description: secret("description"),
    hidden: false,
    id,
    mode: "subagent",
    name: id,
    permissions: [{ action: variant.action, resource: secret("permissions"), effect: "allow" }],
    request: variant.request({ authorization: secret("request") }),
    system: secret("system"),
    instructions: [secret("instructions")],
    ...extra,
  })
  const withModel = (id: string, value: unknown): Row => agentRow(id, { model: value })
  const snapshot = (...deciding: unknown[]): Envelope => ({
    location: { directory: secret("location") },
    data: [
      ...OTHER_AGENTS.slice(0, 12).map(id => id === "corvus" ? withModel(id, model("unrelated", secret("other-agent-model"))) : agentRow(id)),
      ...deciding,
      ...OTHER_AGENTS.slice(12).map(id => agentRow(id)),
    ],
  })
  const good = (): Row[] => [withModel(PLANNER, A()), withModel(REVIEWER, B())]
  return { agentRow, withModel, snapshot, good }
}

export const accessor = (target: object, key: PropertyKey, hits: Counter, value: unknown): object =>
  Object.defineProperty(target, key, { enumerable: true, configurable: true, get() { hits.count++; return value } })
export const throwingAccessor = (target: object, key: PropertyKey, hits: Counter): object =>
  Object.defineProperty(target, key, { enumerable: true, configurable: true, get() { hits.count++; throw new Error(secret("accessor")) } })
export const inheriting = (inherited: Row, own: Row): Row => Object.assign(Object.create(inherited), own)
