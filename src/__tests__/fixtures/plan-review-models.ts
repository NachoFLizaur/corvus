// Shared model-check fixture data and builders only: no assertions or bun:test.
import { createHash } from "node:crypto"
import { inspect } from "node:util"

export type Row = Record<string, unknown>
export interface Counter { count: number }
export interface Envelope { location: Row; data: unknown[] }
export interface RowVariant { color: string; action: string; request: (headers: Row) => Row }

export const PLANNER = "task-planner"
export const REVIEWER = "plan-reviewer"
export const CROSS = '{"review_mode":"cross-model"}'
export const SAME = '{"review_mode":"same-model"}'
export const FAILED = Object.freeze({
  "caller-not-allowed": '{"review_mode":"unverified","reason":"caller-not-allowed"}',
  "invalid-input": '{"review_mode":"unverified","reason":"invalid-input"}',
  "host-read-failed": '{"review_mode":"unverified","reason":"host-read-failed"}',
  "agent-unavailable": '{"review_mode":"unverified","reason":"agent-unavailable"}',
  "one-model-unset": '{"review_mode":"unverified","reason":"one-model-unset"}',
})
export type Reason = keyof typeof FAILED
export const failed = (reason: Reason): string => FAILED[reason]
export const CLOSED_SET: readonly string[] = Object.freeze([CROSS, SAME, ...Object.values(FAILED)])
export const MARKER = "S3CR3T"
export const secret = (label: string): string => `${MARKER}-${label}`

export const model = (providerID: unknown, id: unknown, variant?: unknown): Row =>
  variant === undefined ? { providerID, id } : { providerID, id, variant }
export const A = (): Row => model("anthropic", "claude-sonnet-4")
export const B = (): Row => model("openai", "gpt-5", "high")
export const B_BARE = (): Row => model("openai", "gpt-5")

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

const digest = (label: string, encoding: "hex" | "base64url"): string => createHash("sha256").update(label).digest(encoding)
const encoded = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url")

// Secret-shaped values are derived at run time, so the source holds no credential-looking literal.
export const secretShapes = (): [string, string][] => [
  ["long hex token", digest("hex-token", "hex")],
  ["JWT-like value", [encoded({ alg: "none", typ: "JWT" }), encoded({ sub: digest("subject", "hex") }), digest("signature", "base64url")].join(".")],
  ["key-like prefixed value", ["sk", digest("key", "base64url")].join("-")],
]

export interface Capture { lines: string[]; restore: () => void }

export function captureOutput(): Capture {
  const lines: string[] = []
  const record = (...parts: unknown[]): boolean => {
    lines.push(parts.map(part => typeof part === "string" ? part : inspect(part)).join(" "))
    return true
  }
  const undo: (() => void)[] = []
  const replace = (target: object, key: string): void => {
    const descriptor = Object.getOwnPropertyDescriptor(target, key)
    if (descriptor === undefined || typeof descriptor.value !== "function") return
    Object.defineProperty(target, key, { ...descriptor, value: record })
    undo.push(() => { Object.defineProperty(target, key, descriptor) })
  }
  for (const key of Object.getOwnPropertyNames(console)) replace(console, key)
  for (const stream of [process.stdout, process.stderr]) {
    const own = Object.getOwnPropertyDescriptor(stream, "write")
    const write = stream.write
    stream.write = record as typeof stream.write
    undo.push(() => {
      if (own === undefined) delete (stream as { write?: unknown }).write
      else Object.defineProperty(stream, "write", own)
      if (stream.write !== write) stream.write = write
    })
  }
  return { lines, restore: () => { while (undo.length > 0) undo.pop()!() } }
}

export const settle = async (run: () => Promise<string>): Promise<PromiseSettledResult<string>> =>
  (await Promise.allSettled([Promise.resolve().then(run)]))[0]

export interface DisclosureCase { name: string; read: () => unknown; expected: string; input?: unknown; caller?: unknown }

export function disclosureCases(fixtures: ReturnType<typeof rowFixtures>, value: string): DisclosureCase[] {
  const { agentRow, withModel, snapshot } = fixtures
  const loud = (target: object, key: PropertyKey): object =>
    Object.defineProperty(target, key, { enumerable: true, configurable: true, get() { throw new Error(value) } })
  const trapped = (target: object): object => new Proxy(target, { getOwnPropertyDescriptor() { throw new Error(value) } })
  const all = (): Row => model(value, value, value)
  return [
    { name: "provider", read: () => snapshot(withModel(PLANNER, model(value, "gpt-5")), withModel(REVIEWER, B())), expected: CROSS },
    { name: "model ID", read: () => snapshot(withModel(PLANNER, model("openai", value)), withModel(REVIEWER, B())), expected: CROSS },
    { name: "variant", read: () => snapshot(withModel(PLANNER, model("openai", "gpt-5", value)), withModel(REVIEWER, B())), expected: SAME },
    { name: "every position on both sides", read: () => snapshot(withModel(PLANNER, all()), withModel(REVIEWER, all())), expected: SAME },
    { name: "every position, other model unset", read: () => snapshot(withModel(PLANNER, all()), agentRow(REVIEWER)), expected: failed("one-model-unset") },
    { name: "every position, other row absent", read: () => snapshot(withModel(REVIEWER, all())), expected: failed("agent-unavailable") },
    { name: "a string in place of the model", read: () => snapshot(withModel(PLANNER, value), withModel(REVIEWER, B())), expected: failed("host-read-failed") },
    { name: "an unusable model, other row absent", read: () => snapshot(withModel(PLANNER, model(value, 7))), expected: failed("host-read-failed") },
    { name: "a throwing accessor provider", read: () => snapshot(withModel(PLANNER, loud({ id: value }, "providerID")), withModel(REVIEWER, B())), expected: failed("host-read-failed") },
    { name: "a throwing accessor model", read: () => snapshot(loud(agentRow(PLANNER), "model"), withModel(REVIEWER, all())), expected: failed("host-read-failed") },
    { name: "a throwing accessor variant", read: () => snapshot(withModel(PLANNER, loud(B_BARE(), "variant")), withModel(REVIEWER, B())), expected: SAME },
    { name: "a throwing descriptor read on a model", read: () => snapshot(withModel(PLANNER, trapped(all())), withModel(REVIEWER, B())), expected: failed("host-read-failed") },
    { name: "a throwing descriptor read on the answer", read: () => trapped(snapshot(withModel(PLANNER, all()))), expected: failed("host-read-failed") },
    { name: "a thrown host read", read: () => { throw new Error(value) }, expected: failed("host-read-failed") },
    { name: "a rejected host read", read: () => Promise.reject(new Error(value)), expected: failed("host-read-failed") },
    { name: "a thrown string", read: () => { throw value }, expected: failed("host-read-failed") },
    { name: "the caller", read: () => snapshot(withModel(PLANNER, all()), withModel(REVIEWER, B())), caller: value, expected: failed("caller-not-allowed") },
    { name: "the operation", read: () => snapshot(withModel(PLANNER, all()), withModel(REVIEWER, B())), input: { op: value }, expected: failed("invalid-input") },
    { name: "an extra input key", read: () => snapshot(withModel(PLANNER, all()), withModel(REVIEWER, B())), input: { op: "check", [value]: value }, expected: failed("invalid-input") },
  ]
}
