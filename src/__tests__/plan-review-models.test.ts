import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import * as moduleExports from "../plan-review-models"
import {
  createPlanReviewModelsExecutor,
  PLAN_REVIEW_MODEL_MAX_LENGTH,
  PLAN_REVIEW_MODELS_CALLERS,
  PLAN_REVIEW_MODELS_OP,
  PLAN_REVIEW_MODELS_REASONS,
  PLAN_REVIEW_MODELS_TOOL,
} from "../plan-review-models"
import {
  A, A_TEXT, accessor, B, B_BARE, B_BARE_TEXT, B_TEXT, type Envelope, inheriting, KEY_ORDER, MARKER, model, PLANNER,
  REVIEWER, rowFixtures, type Row, secret, throwingAccessor,
} from "./fixtures/plan-review-models"

type Expected = Readonly<Record<string, string>>
type Build = () => unknown
type RowBuilder = (id: string) => unknown
type ModelState = "none" | "malformed" | { valid: string }

const MODES = ["cross-model", "same-model", "unverified"]
const REASONS = ["caller-not-allowed", "invalid-input", "host-read-failed", "agent-unavailable", "model-malformed", "one-model-unset"]
const CAP = 192

const failed = (reason: string, models: Expected = {}): Expected => ({ ...models, review_mode: "unverified", reason })
const mode = (review_mode: string, models: Expected = {}): Expected => ({ ...models, review_mode })

function expectOutput(output: string, expected: Expected): void {
  const keys = KEY_ORDER.filter(key => Object.hasOwn(expected, key))
  expect(keys.length).toBe(Object.keys(expected).length)
  const parsed: Record<string, unknown> = JSON.parse(output)
  expect(Object.keys(parsed)).toEqual(keys)
  for (const key of keys) expect(parsed[key]).toBe(expected[key])
  expect(output).toBe(JSON.stringify(Object.fromEntries(keys.map(key => [key, expected[key]]))))
  expect(MODES.some(known => known === parsed.review_mode)).toBe(true)
  expect(Object.hasOwn(parsed, "reason")).toBe(parsed.review_mode === "unverified")
  if (Object.hasOwn(parsed, "reason")) expect(REASONS.some(known => known === parsed.reason)).toBe(true)
  expect(output).not.toContain(MARKER)
  expect(output).not.toMatch(/error|exception|stack/i)
}

const validInput = (): unknown => ({ op: "check" })

async function call(read: () => unknown, input: unknown, caller: unknown): Promise<{ output: string; reads: number }> {
  let reads = 0
  const output = await createPlanReviewModelsExecutor(() => { reads++; return read() })(input, caller)
  return { output, reads }
}

const check = (answer: unknown) => call(() => answer, validInput(), "corvus")

const compose = (parts: Row): string => `${parts.providerID}/${parts.id}${parts.variant === undefined ? "" : `#${parts.variant}`}`
const MALFORMED = (): Row => model("anthropic", `claude ${secret("malformed-model")}`)
const { agentRow, withModel, snapshot, good } = rowFixtures({ color: secret("color"), action: "bash", request: headers => ({ headers }) })
const CROSS = mode("cross-model", { planner_model: A_TEXT, reviewer_model: B_TEXT })

const thrower = (label: string) => (): never => { throw new Error(secret(label)) }
const trapThrower = (trap: string, target: object, label: string): object =>
  new Proxy(target, { [trap]: thrower(label) } as ProxyHandler<object>)
function revoked(target: object): object {
  const { proxy, revoke } = Proxy.revocable(target, {})
  revoke()
  return proxy
}
function descriptorOnly<T extends object>(target: T): T {
  const fail = thrower("plain-access")
  return new Proxy(target, { get: fail, has: fail, ownKeys: fail, getPrototypeOf: fail, set: fail, defineProperty: fail, deleteProperty: fail })
}
const label = (text: string): string =>
  [...text].map(char => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`).join(" ")

const outcomes: { name: string; rows: () => Row[]; expected: Expected }[] = [
  { name: "cross-model: both valid and different", rows: good, expected: CROSS },
  { name: "same-model: both valid and equal", rows: () => [withModel(PLANNER, A()), withModel(REVIEWER, A())],
    expected: mode("same-model", { planner_model: A_TEXT, reviewer_model: A_TEXT }) },
  { name: "same-model: variant-only difference", rows: () => [withModel(PLANNER, B_BARE()), withModel(REVIEWER, B())],
    expected: mode("same-model", { planner_model: B_BARE_TEXT, reviewer_model: B_TEXT }) },
  { name: "same-model: neither has a model", rows: () => [agentRow(PLANNER), agentRow(REVIEWER)], expected: mode("same-model") },
  { name: "one-model-unset: planner only", rows: () => [withModel(PLANNER, A()), agentRow(REVIEWER)],
    expected: failed("one-model-unset", { planner_model: A_TEXT }) },
  { name: "one-model-unset: reviewer only", rows: () => [agentRow(PLANNER), withModel(REVIEWER, B())],
    expected: failed("one-model-unset", { reviewer_model: B_TEXT }) },
  { name: "agent-unavailable: reviewer absent, planner valid", rows: () => [withModel(PLANNER, A())],
    expected: failed("agent-unavailable", { planner_model: A_TEXT }) },
  { name: "agent-unavailable: planner absent, reviewer valid", rows: () => [withModel(REVIEWER, B())],
    expected: failed("agent-unavailable", { reviewer_model: B_TEXT }) },
  { name: "agent-unavailable: reviewer absent, planner without a model", rows: () => [agentRow(PLANNER)], expected: failed("agent-unavailable") },
  { name: "agent-unavailable: planner absent, reviewer without a model", rows: () => [agentRow(REVIEWER)], expected: failed("agent-unavailable") },
  { name: "agent-unavailable: reviewer absent, planner malformed", rows: () => [withModel(PLANNER, MALFORMED())], expected: failed("agent-unavailable") },
  { name: "agent-unavailable: planner absent, reviewer malformed", rows: () => [withModel(REVIEWER, MALFORMED())], expected: failed("agent-unavailable") },
  { name: "agent-unavailable: both absent", rows: () => [], expected: failed("agent-unavailable") },
  { name: "model-malformed: planner malformed, reviewer valid", rows: () => [withModel(PLANNER, MALFORMED()), withModel(REVIEWER, B())],
    expected: failed("model-malformed", { reviewer_model: B_TEXT }) },
  { name: "model-malformed: reviewer malformed, planner valid", rows: () => [withModel(PLANNER, A()), withModel(REVIEWER, MALFORMED())],
    expected: failed("model-malformed", { planner_model: A_TEXT }) },
  { name: "model-malformed: planner malformed, reviewer without a model", rows: () => [withModel(PLANNER, MALFORMED()), agentRow(REVIEWER)],
    expected: failed("model-malformed") },
  { name: "model-malformed: reviewer malformed, planner without a model", rows: () => [agentRow(PLANNER), withModel(REVIEWER, MALFORMED())],
    expected: failed("model-malformed") },
  { name: "model-malformed: both malformed", rows: () => [withModel(PLANNER, MALFORMED()), withModel(REVIEWER, MALFORMED())],
    expected: failed("model-malformed") },
]

const REFERENCE = (): Row => model("reference-provider", "reference-model", "max")
const REFERENCE_TEXT = "reference-provider/reference-model#max"

async function expectState(build: RowBuilder, state: ModelState): Promise<void> {
  const roles = [[PLANNER, REVIEWER, "planner_model", "reviewer_model"], [REVIEWER, PLANNER, "reviewer_model", "planner_model"]]
  for (const [subject, other, subjectKey, otherKey] of roles) {
    const { output, reads } = await check(snapshot(build(subject), withModel(other, REFERENCE())))
    const expected = state === "none" ? failed("one-model-unset", { [otherKey]: REFERENCE_TEXT })
      : state === "malformed" ? failed("model-malformed", { [otherKey]: REFERENCE_TEXT })
      : mode("cross-model", { [subjectKey]: state.valid, [otherKey]: REFERENCE_TEXT })
    expectOutput(output, expected)
    expect(reads).toBe(1)
  }
}
const expectModel = (value: Build, state: ModelState) => expectState(id => withModel(id, value()), state)

describe("plan review models: exported contract", () => {
  test("name, operation, roster, reasons and cap hold the published values", () => {
    expect(PLAN_REVIEW_MODELS_TOOL).toBe("corvus_plan_review_models")
    expect(PLAN_REVIEW_MODELS_TOOL.startsWith("corvus_review_")).toBe(false)
    expect(PLAN_REVIEW_MODELS_OP).toBe("check")
    expect([...PLAN_REVIEW_MODELS_CALLERS]).toEqual(["corvus", "corvus-auto"])
    expect([...PLAN_REVIEW_MODELS_REASONS] as string[]).toEqual(REASONS)
    expect(PLAN_REVIEW_MODEL_MAX_LENGTH).toBe(CAP)
  })

  test("roster and reason set cannot be widened at run time", () => {
    expect(Object.isFrozen(PLAN_REVIEW_MODELS_CALLERS)).toBe(true)
    expect(Object.isFrozen(PLAN_REVIEW_MODELS_REASONS)).toBe(true)
    expect(() => (PLAN_REVIEW_MODELS_CALLERS as unknown as string[]).push("code-explorer")).toThrow(TypeError)
    expect([...PLAN_REVIEW_MODELS_CALLERS]).toEqual(["corvus", "corvus-auto"])
  })

  test("runtime surface is exactly the named exports", () => {
    expect(Object.keys(moduleExports).sort()).toEqual([
      "PLAN_REVIEW_MODELS_CALLERS", "PLAN_REVIEW_MODELS_OP", "PLAN_REVIEW_MODELS_REASONS", "PLAN_REVIEW_MODELS_TOOL",
      "PLAN_REVIEW_MODEL_MAX_LENGTH", "createPlanReviewModelsExecutor",
    ].sort())
  })
})

describe("plan review models: caller stage", () => {
  const spoof = { toString: () => "corvus", toJSON: () => "corvus", valueOf: () => "corvus", [Symbol.toPrimitive]: () => "corvus" }
  const rejectedCallers: [string, Build][] = [
    ["missing", () => undefined],
    ["null", () => null],
    ["empty string", () => ""],
    ["unknown agent", () => "unknown"],
    ["planner agent", () => PLANNER],
    ["reviewer agent", () => REVIEWER],
    ["another packaged agent", () => "code-explorer"],
    ["review orchestrator", () => "corvus-review"],
    ["autonomous review orchestrator", () => "corvus-review-auto"],
    ["light review orchestrator", () => "corvus-review-light"],
    ["different case", () => "Corvus"],
    ["leading space", () => " corvus"],
    ["trailing space", () => "corvus "],
    ["trailing newline", () => "corvus-auto\n"],
    ["trailing NUL", () => "corvus\0"],
    ["roster prefix", () => "corvus-"],
    ["joined roster", () => "corvus,corvus-auto"],
    ["toString", () => "toString"],
    ["__proto__", () => "__proto__"],
    ["constructor", () => "constructor"],
    ["hasOwnProperty", () => "hasOwnProperty"],
    ["array index", () => "0"],
    ["length", () => "length"],
    ["number", () => 0],
    ["boolean", () => true],
    ["bigint", () => 1n],
    ["symbol", () => Symbol("corvus")],
    ["array holding a roster name", () => ["corvus"]],
    ["wrapper String object", () => new String("corvus")],
    ["object coercing to a roster name", () => ({ ...spoof })],
    ["object coercing to a secret", () => ({ toString: () => secret("caller-toString"), toJSON: () => secret("caller-toJSON") })],
    ["object naming a roster agent", () => ({ agent: "corvus", caller: "corvus-auto", id: "corvus" })],
    ["function", () => () => "corvus"],
    ["throwing proxy", () => new Proxy({}, { get: thrower("caller-get"), has: thrower("caller-has"), ownKeys: thrower("caller-keys"), getPrototypeOf: thrower("caller-proto") })],
  ]

  function inputSpy(): { input: object; touches: () => number } {
    let touches = 0
    const input = new Proxy({ op: "check" }, {
      get(target, key, receiver) { touches++; return Reflect.get(target, key, receiver) },
      has(target, key) { touches++; return Reflect.has(target, key) },
      ownKeys(target) { touches++; return Reflect.ownKeys(target) },
      getOwnPropertyDescriptor(target, key) { touches++; return Reflect.getOwnPropertyDescriptor(target, key) },
      getPrototypeOf(target) { touches++; return Reflect.getPrototypeOf(target) },
    })
    return { input, touches: () => touches }
  }

  for (const caller of ["corvus", "corvus-auto"]) test(`admits roster caller ${caller} and reads the host once`, async () => {
    const { output, reads } = await call(() => snapshot(...good()), validInput(), caller)
    expectOutput(output, CROSS)
    expect(reads).toBe(1)
  })

  for (const [name, build] of rejectedCallers) test(`rejects caller without inspecting the input or reading the host: ${name}`, async () => {
    const spy = inputSpy()
    const { output, reads } = await call(() => snapshot(...good()), spy.input, build())
    expectOutput(output, failed("caller-not-allowed"))
    expect(reads).toBe(0)
    expect(spy.touches()).toBe(0)
  })

  test("the input spy is inspected and accepted once the caller is on the roster", async () => {
    const spy = inputSpy()
    const { output, reads } = await call(() => snapshot(...good()), spy.input, "corvus")
    expectOutput(output, CROSS)
    expect(reads).toBe(1)
    expect(spy.touches()).toBeGreaterThan(0)
  })

  test("arguments cannot supply or widen the caller identity", async () => {
    const inputs: Build[] = [
      () => ({ op: "check", caller: "corvus" }),
      () => ({ op: "check", agent: "corvus-auto" }),
      () => ({ op: "check", callers: ["code-explorer"], roster: ["code-explorer"] }),
    ]
    for (const input of inputs) {
      for (const caller of ["code-explorer", "", undefined, null, 7]) {
        const rejected = await call(() => snapshot(...good()), input(), caller)
        expectOutput(rejected.output, failed("caller-not-allowed"))
        expect(rejected.reads).toBe(0)
      }
      const admitted = await call(() => snapshot(...good()), input(), "corvus")
      expectOutput(admitted.output, failed("invalid-input"))
      expect(admitted.reads).toBe(0)
    }
  })

  test("a rejected caller wins over an invalid input and a failing host together", async () => {
    const { output, reads } = await call(thrower("caller-precedence"), { op: secret("input-op"), extra: secret("input-extra") }, "unknown")
    expectOutput(output, failed("caller-not-allowed"))
    expect(reads).toBe(0)
  })
})

describe("plan review models: input stage", () => {
  const acceptedInputs: [string, Build][] = [
    ["object literal", () => ({ op: "check" })],
    ["parsed JSON", () => JSON.parse('{"op":"check"}')],
    ["null-prototype object", () => Object.assign(Object.create(null), { op: "check" })],
    ["frozen object", () => Object.freeze({ op: "check" })],
    ["non-enumerable data property", () => Object.defineProperty({}, "op", { value: "check" })],
  ]
  const rejectedInputs: [string, Build][] = [
    ["missing", () => undefined],
    ["null", () => null],
    ["operation string", () => "check"],
    ["JSON text", () => '{"op":"check"}'],
    ["number", () => 0],
    ["boolean", () => true],
    ["bigint", () => 1n],
    ["symbol", () => Symbol("check")],
    ["function carrying op", () => Object.assign(() => undefined, { op: "check" })],
    ["empty array", () => []],
    ["array holding the operation", () => ["check"]],
    ["array carrying op", () => Object.assign([], { op: "check" })],
    ["empty object", () => ({})],
    ["other key only", () => ({ operation: "check" })],
    ["extra string key", () => ({ op: "check", extra: secret("input-extra") })],
    ["extra undefined key", () => ({ op: "check", extra: undefined })],
    ["extra symbol key", () => ({ op: "check", [Symbol("extra")]: secret("input-symbol") })],
    ["extra non-enumerable key", () => Object.defineProperty({ op: "check" }, "hidden", { value: secret("input-hidden") })],
    ["own toJSON", () => ({ op: "check", toJSON: () => ({ op: "check" }) })],
    ["own toString", () => ({ op: "check", toString: () => secret("input-toString") })],
    ["inherited toJSON and toString", () => inheriting({ toJSON: () => secret("input-toJSON"), toString: () => secret("input-toString") }, { op: "check" })],
    ["own op on a custom prototype", () => inheriting({ extra: secret("input-prototype") }, { op: "check" })],
    ["class instance", () => new (class { op = "check" })()],
    ["Map", () => new Map([["op", "check"]])],
    ["inherited op", () => Object.create({ op: "check" })],
    ["other operation", () => ({ op: "list" })],
    ["different case", () => ({ op: "Check" })],
    ["padded operation", () => ({ op: "check " })],
    ["operation with a newline", () => ({ op: "check\n" })],
    ["empty operation", () => ({ op: "" })],
    ["secret operation", () => ({ op: secret("input-op") })],
    ["null operation", () => ({ op: null })],
    ["undefined operation", () => ({ op: undefined })],
    ["numeric operation", () => ({ op: 1 })],
    ["boolean operation", () => ({ op: true })],
    ["array operation", () => ({ op: ["check"] })],
    ["wrapper String operation", () => ({ op: new String("check") })],
    ["operation object coercing to the operation", () => ({ op: { toString: () => "check", toJSON: () => "check", valueOf: () => "check" } })],
    ["proxy throwing on getPrototypeOf", () => trapThrower("getPrototypeOf", { op: "check" }, "input-proto-trap")],
    ["proxy throwing on ownKeys", () => trapThrower("ownKeys", { op: "check" }, "input-keys-trap")],
    ["proxy throwing on getOwnPropertyDescriptor", () => trapThrower("getOwnPropertyDescriptor", { op: "check" }, "input-descriptor-trap")],
    ["revoked proxy", () => revoked({ op: "check" })],
  ]

  for (const [name, build] of acceptedInputs) test(`accepts input: ${name}`, async () => {
    const { output, reads } = await call(() => snapshot(...good()), build(), "corvus-auto")
    expectOutput(output, CROSS)
    expect(reads).toBe(1)
  })

  for (const [name, build] of rejectedInputs) test(`rejects input before any host read: ${name}`, async () => {
    for (const caller of PLAN_REVIEW_MODELS_CALLERS) {
      const { output, reads } = await call(() => snapshot(...good()), build(), caller)
      expectOutput(output, failed("invalid-input"))
      expect(reads).toBe(0)
    }
  })

  test("an accessor operation is rejected without being invoked, throwing or not", async () => {
    const hits = { count: 0 }
    for (const input of [accessor({}, "op", hits, "check"), throwingAccessor({}, "op", hits)]) {
      const { output, reads } = await call(() => snapshot(...good()), input, "corvus")
      expectOutput(output, failed("invalid-input"))
      expect(reads).toBe(0)
    }
    expect(hits.count).toBe(0)
  })

  test("an invalid input wins over a failing host", async () => {
    const { output, reads } = await call(thrower("input-precedence"), { op: "check", force: true }, "corvus")
    expectOutput(output, failed("invalid-input"))
    expect(reads).toBe(0)
  })
})

describe("plan review models: host read stage", () => {
  const hostile = (): object => Object.defineProperties({}, {
    message: { get: thrower("hostile-message") },
    stack: { get: thrower("hostile-stack") },
    toString: { value: thrower("hostile-toString") },
  })
  const failingReaders: [string, () => unknown][] = [
    ["throws an Error", thrower("sync-throw")],
    ["throws a string", () => { throw secret("thrown-string") }],
    ["throws undefined", () => { throw undefined }],
    ["throws an object with throwing accessors", () => { throw hostile() }],
    ["rejects with an Error", () => Promise.reject(new Error(secret("rejection")))],
    ["rejects with a string", () => Promise.reject(secret("rejected-string"))],
    ["rejects with an object with throwing accessors", () => Promise.reject(hostile())],
    ["is an async function that throws", async () => { throw new TypeError(secret("async-throw")) }],
    ["returns a thenable that rejects", () => ({ then: (_resolve: unknown, reject: (reason: unknown) => void) => reject(new Error(secret("thenable-reject"))) })],
    ["returns a thenable whose then throws", () => ({ then: thrower("thenable-throw") })],
    ["returns an answer with a throwing then accessor", () => Object.defineProperty({ data: good() }, "then", { get: thrower("then-accessor") })],
  ]
  const notFunctions: [string, Build][] = [
    ["undefined", () => undefined],
    ["null", () => null],
    ["string", () => "list"],
    ["number", () => 42],
    ["boolean", () => true],
    ["plain object", () => ({})],
    ["object holding a list method", () => ({ list: () => snapshot(...good()) })],
    ["array", () => [() => snapshot(...good())]],
    ["well-formed answer instead of a reader", () => snapshot(...good())],
  ]
  const readerForms: [string, () => unknown][] = [
    ["a synchronous value", () => snapshot(...good())],
    ["a resolved promise", () => Promise.resolve(snapshot(...good()))],
    ["an async function", async () => snapshot(...good())],
    ["a later-resolving promise", () => new Promise(done => queueMicrotask(() => done(snapshot(...good()))))],
    ["a thenable", () => ({ then: (done: (value: unknown) => void) => done(snapshot(...good())) })],
  ]

  for (const [name, read] of failingReaders) test(`host-read-failed when the reader ${name}`, async () => {
    const { output, reads } = await call(read, validInput(), "corvus")
    expectOutput(output, failed("host-read-failed"))
    expect(reads).toBe(1)
  })

  for (const [name, build] of notFunctions) test(`host-read-failed when the reader is not a function: ${name}`, async () => {
    const execute = createPlanReviewModelsExecutor(build() as () => unknown)
    for (const caller of PLAN_REVIEW_MODELS_CALLERS) expectOutput(await execute(validInput(), caller), failed("host-read-failed"))
    expectOutput(await execute(validInput(), "unknown"), failed("caller-not-allowed"))
    expectOutput(await execute({}, "corvus"), failed("invalid-input"))
  })

  for (const [name, read] of readerForms) test(`awaits the reader's answer given as ${name}`, async () => {
    const { output, reads } = await call(read, validInput(), "corvus")
    expectOutput(output, CROSS)
    expect(reads).toBe(1)
  })

  test("creating an executor reads nothing and every call reads the host again", async () => {
    const answers = [snapshot(...good()), snapshot(withModel(PLANNER, A()), withModel(REVIEWER, A())), snapshot(withModel(PLANNER, A())), snapshot()]
    let reads = 0
    const execute = createPlanReviewModelsExecutor(() => answers[reads++])
    expect(reads).toBe(0)
    expectOutput(await execute(validInput(), "corvus"), CROSS)
    expect(reads).toBe(1)
    expectOutput(await execute(validInput(), "corvus-auto"), mode("same-model", { planner_model: A_TEXT, reviewer_model: A_TEXT }))
    expect(reads).toBe(2)
    expectOutput(await execute(validInput(), "unknown"), failed("caller-not-allowed"))
    expectOutput(await execute({}, "corvus"), failed("invalid-input"))
    expect(reads).toBe(2)
    expectOutput(await execute(validInput(), "corvus"), failed("agent-unavailable", { planner_model: A_TEXT }))
    expectOutput(await execute(validInput(), "corvus"), failed("agent-unavailable"))
    expect(reads).toBe(4)
  })

  test("a failed read is not remembered by the next call", async () => {
    let reads = 0
    const execute = createPlanReviewModelsExecutor(() => {
      if (reads++ === 0) throw new Error(secret("first-read"))
      return snapshot(...good())
    })
    expectOutput(await execute(validInput(), "corvus"), failed("host-read-failed"))
    expectOutput(await execute(validInput(), "corvus"), CROSS)
    expect(reads).toBe(2)
  })

  test("the reader receives no argument and no receiver", async () => {
    const seen: unknown[][] = []
    const execute = createPlanReviewModelsExecutor(function (this: unknown, ...args: unknown[]) {
      seen.push([this, ...args])
      return snapshot(...good())
    })
    expectOutput(await execute(validInput(), "corvus"), CROSS)
    expect(seen).toEqual([[undefined]])
  })

  test("the executor returns a promise and never throws or rejects on hostile arguments", async () => {
    const hostileValues: Build[] = [
      () => revoked({}),
      () => new Proxy({}, { get: thrower("hostile-get"), getPrototypeOf: thrower("hostile-proto"), ownKeys: thrower("hostile-keys"), getOwnPropertyDescriptor: thrower("hostile-descriptor") }),
      () => Symbol("hostile"),
      () => Object.create(null),
    ]
    for (const input of hostileValues) for (const caller of [...hostileValues, () => "corvus"]) {
      const pending = createPlanReviewModelsExecutor(thrower("hostile-read"))(input(), caller())
      expect(pending).toBeInstanceOf(Promise)
      const parsed: Record<string, unknown> = JSON.parse(await pending)
      expect(parsed.review_mode).toBe("unverified")
    }
  })
})

describe("plan review models: snapshot contract", () => {
  const defectiveAnswers: [string, Build][] = [
    ["undefined", () => undefined],
    ["null", () => null],
    ["string", () => secret("answer-string")],
    ["number", () => 1],
    ["boolean", () => true],
    ["bigint", () => 1n],
    ["symbol", () => Symbol("answer")],
    ["function carrying data", () => Object.assign(() => undefined, { data: good() })],
    ["bare row array", () => good()],
    ["array carrying data", () => Object.assign([], { data: good() })],
    ["empty object", () => ({})],
    ["location only", () => ({ location: { directory: secret("location") } })],
    ["rows under other keys", () => ({ agents: good(), rows: good(), Data: good() })],
    ["inherited data", () => Object.create({ data: good() })],
    ["null data", () => ({ data: null })],
    ["undefined data", () => ({ data: undefined })],
    ["string data", () => ({ data: secret("data-string") })],
    ["numeric data", () => ({ data: 2 })],
    ["object data", () => ({ data: {} })],
    ["array-like data", () => ({ data: { 0: good()[0], 1: good()[1], length: 2 } })],
    ["row map data", () => ({ data: { [PLANNER]: good()[0], [REVIEWER]: good()[1] } })],
    ["Set data", () => ({ data: new Set(good()) })],
    ["iterator data", () => ({ data: good().values() })],
    ["nested envelope", () => ({ data: { data: good() } })],
    ["JSON text data", () => ({ data: JSON.stringify(good()) })],
  ]
  const defectiveRows: [string, Build][] = [
    ["null", () => null],
    ["undefined", () => undefined],
    ["number", () => 0],
    ["string naming a deciding agent", () => PLANNER],
    ["boolean", () => true],
    ["bigint", () => 1n],
    ["symbol", () => Symbol("row")],
    ["function carrying an id", () => Object.assign(() => undefined, { id: "ghost" })],
    ["empty object", () => ({})],
    ["array", () => ["ghost"]],
    ["other identifier keys", () => ({ name: "ghost", agentID: "ghost", ID: "ghost" })],
    ["inherited id", () => inheriting({ id: "ghost" }, { name: "ghost" })],
    ["inherited deciding id", () => inheriting({ id: PLANNER }, { model: A() })],
    ["numeric id", () => ({ id: 7 })],
    ["null id", () => ({ id: null })],
    ["undefined id", () => ({ id: undefined })],
    ["boolean id", () => ({ id: true })],
    ["array id", () => ({ id: ["ghost"] })],
    ["symbol id", () => ({ id: Symbol("ghost") })],
    ["wrapper String id", () => ({ id: new String("ghost") })],
    ["id object coercing to a string", () => ({ id: { toString: () => "ghost", toJSON: () => "ghost" } })],
    ["id object coercing to a secret", () => ({ id: { toString: () => secret("id-toString"), toJSON: () => secret("id-toJSON") } })],
  ]
  const trapped: [string, Build][] = [
    ["envelope descriptor trap", () => trapThrower("getOwnPropertyDescriptor", { data: good() }, "envelope-trap")],
    ["envelope get trap", () => trapThrower("get", { data: good() }, "envelope-get")],
    ["revoked envelope", () => revoked({ data: good() })],
    ["row array descriptor trap", () => ({ data: trapThrower("getOwnPropertyDescriptor", good(), "data-trap") })],
    ["revoked row array", () => ({ data: revoked(good()) })],
    ["deciding row descriptor trap", () => ({ data: [trapThrower("getOwnPropertyDescriptor", withModel(PLANNER, A()), "row-trap"), withModel(REVIEWER, B())] })],
    ["other row descriptor trap", () => ({ data: [...good(), trapThrower("getOwnPropertyDescriptor", agentRow("ghost"), "other-row-trap")] })],
    ["revoked row", () => ({ data: [...good(), revoked(agentRow("ghost"))] })],
    ["model descriptor trap", () => ({ data: [withModel(PLANNER, trapThrower("getOwnPropertyDescriptor", A(), "model-trap")), withModel(REVIEWER, B())] })],
    ["revoked model", () => ({ data: [withModel(PLANNER, A()), withModel(REVIEWER, revoked(B()))] })],
  ]
  const duplicates: [string, () => unknown[]][] = [
    ["two identical planner rows", () => [withModel(PLANNER, A()), withModel(PLANNER, A()), withModel(REVIEWER, B())]],
    ["two identical reviewer rows", () => [withModel(PLANNER, A()), withModel(REVIEWER, B()), withModel(REVIEWER, B())]],
    ["planner rows with different models", () => [withModel(PLANNER, A()), withModel(PLANNER, B()), withModel(REVIEWER, B())]],
    ["three planner rows", () => [withModel(PLANNER, A()), withModel(PLANNER, A()), withModel(PLANNER, A()), withModel(REVIEWER, B())]],
    ["non-adjacent duplicate", () => [withModel(PLANNER, A()), withModel(REVIEWER, B()), agentRow("ghost"), withModel(PLANNER, A())]],
    ["both deciding agents duplicated", () => [...good(), ...good()]],
    ["duplicate rows without models", () => [agentRow(PLANNER), agentRow(PLANNER), agentRow(REVIEWER)]],
    ["duplicate planner, reviewer absent", () => [withModel(PLANNER, A()), withModel(PLANNER, A())]],
    ["duplicate planner with one malformed model", () => [withModel(PLANNER, A()), withModel(PLANNER, MALFORMED()), withModel(REVIEWER, B())]],
    ["duplicate reviewer, planner without a model", () => [agentRow(PLANNER), withModel(REVIEWER, B()), withModel(REVIEWER, A())]],
  ]

  test("the observed host shape yields the four observed outcomes", async () => {
    expect(snapshot(...good()).data.length).toBe(25)
    expect(snapshot(withModel(PLANNER, A())).data.length).toBe(24)
    expectOutput((await check(snapshot(agentRow(PLANNER), agentRow(REVIEWER)))).output, mode("same-model"))
    expectOutput((await check(snapshot(...good()))).output, CROSS)
    expectOutput((await check(snapshot(withModel(PLANNER, A())))).output, failed("agent-unavailable", { planner_model: A_TEXT }))
    expectOutput((await check(snapshot(withModel(PLANNER, A()), agentRow(REVIEWER)))).output, failed("one-model-unset", { planner_model: A_TEXT }))
  })

  test("a minimal envelope holding only the two rows is enough", async () => {
    const { output, reads } = await check({ data: good() })
    expectOutput(output, CROSS)
    expect(reads).toBe(1)
  })

  for (const [name, build] of defectiveAnswers) test(`host-read-failed for answer: ${name}`, async () => {
    const { output, reads } = await check(build())
    expectOutput(output, failed("host-read-failed"))
    expect(reads).toBe(1)
  })

  test("accessor data is host-read-failed and never invoked, throwing or not", async () => {
    const hits = { count: 0 }
    for (const answer of [accessor({}, "data", hits, good()), throwingAccessor({}, "data", hits)])
      expectOutput((await check(answer)).output, failed("host-read-failed"))
    expect(hits.count).toBe(0)
  })

  for (const [name, build] of defectiveRows) test(`host-read-failed for row at any position: ${name}`, async () => {
    for (const position of [0, 1, 2]) {
      const rows: unknown[] = good()
      rows.splice(position, 0, build())
      expectOutput((await check({ data: rows })).output, failed("host-read-failed"))
      expectOutput((await check(snapshot(...rows))).output, failed("host-read-failed"))
    }
    expectOutput((await check({ data: [build()] })).output, failed("host-read-failed"))
  })

  test("an accessor id is host-read-failed and never invoked, even on a deciding row", async () => {
    const hits = { count: 0 }
    const rows: Build[] = [
      () => accessor({}, "id", hits, "ghost"),
      () => throwingAccessor({}, "id", hits),
      () => accessor({ model: A() }, "id", hits, PLANNER),
    ]
    for (const build of rows) {
      expectOutput((await check({ data: [...good(), build()] })).output, failed("host-read-failed"))
      expectOutput((await check({ data: [build(), withModel(REVIEWER, B())] })).output, failed("host-read-failed"))
    }
    expect(hits.count).toBe(0)
  })

  test("a hole, an inherited index and an accessor index are not rows", async () => {
    const hits = { count: 0 }
    const sparse = (): unknown[] => {
      const rows: unknown[] = []
      rows[0] = withModel(PLANNER, A())
      rows[2] = withModel(REVIEWER, B())
      return rows
    }
    const trailing = good()
    trailing.length = 3
    const inherited = Object.setPrototypeOf(sparse(), Object.assign(Object.create(Array.prototype), { 1: agentRow("ghost") }))
    expect(Array.isArray(inherited)).toBe(true)
    expect(inherited[1].id).toBe("ghost")
    const reviewerBehindAccessor = accessor([withModel(PLANNER, A())], 1, hits, withModel(REVIEWER, B()))
    for (const data of [sparse(), trailing, inherited, accessor(sparse(), 1, hits, agentRow("ghost")), throwingAccessor(sparse(), 1, hits), reviewerBehindAccessor])
      expectOutput((await check({ data })).output, failed("host-read-failed"))
    expect(hits.count).toBe(0)
  })

  for (const [name, build] of trapped) test(`host-read-failed when reading throws: ${name}`, async () => {
    const { output, reads } = await check(build())
    expectOutput(output, failed("host-read-failed"))
    expect(reads).toBe(1)
  })

  for (const [name, rows] of duplicates) test(`host-read-failed without model keys for ${name}`, async () => {
    expectOutput((await check({ data: rows() })).output, failed("host-read-failed"))
    expectOutput((await check(snapshot(...rows()))).output, failed("host-read-failed"))
  })

  test("only deciding rows are counted and only their models are read", async () => {
    const hits = { count: 0 }
    const others = [
      agentRow("ghost"), agentRow("ghost"), agentRow(""), agentRow("toString"), agentRow("__proto__"), agentRow("constructor"),
      agentRow("Task-Planner"), agentRow(`${PLANNER} `), agentRow(`${REVIEWER}\n`), agentRow("task-planner/plan-reviewer"),
      withModel("ghost", MALFORMED()), withModel("ghost", secret("other-model-string")),
      accessor(agentRow("ghost"), "model", hits, A()), throwingAccessor(agentRow("ghost"), "model", hits),
      withModel("ghost", trapThrower("getOwnPropertyDescriptor", A(), "other-model-trap")), withModel("ghost", revoked(A())),
    ]
    expectOutput((await check({ data: [...others, ...good(), ...others] })).output, CROSS)
    expectOutput((await check({ data: others })).output, failed("agent-unavailable"))
    expect(hits.count).toBe(0)
  })

  test("unknown keys, null prototypes, frozen values and non-enumerable own data change nothing", async () => {
    const extras = { options: { apiKey: secret("model-options") }, name: secret("model-name"), limit: { context: 1 } }
    const bare = <T extends object>(value: T): T => Object.assign(Object.create(null), value)
    const hidden = (id: string, value: Row): object =>
      Object.defineProperties({}, { id: { value: id }, model: { value: Object.defineProperties({}, { providerID: { value: value.providerID }, id: { value: value.id }, variant: { value: value.variant } }) } })
    const answers: Build[] = [
      () => ({ data: [withModel(PLANNER, { ...A(), ...extras }), withModel(REVIEWER, { ...B(), ...extras })], extra: secret("envelope-extra"), version: 3 }),
      () => bare({ data: [bare(withModel(PLANNER, bare(A()))), bare(withModel(REVIEWER, bare(B())))] }),
      () => Object.freeze({ data: Object.freeze([Object.freeze(withModel(PLANNER, Object.freeze(A()))), Object.freeze(withModel(REVIEWER, Object.freeze(B())))]) }),
      () => ({ data: [hidden(PLANNER, A()), hidden(REVIEWER, B())] }),
      () => ({ data: Object.assign(good(), { total: 2, next: secret("array-extra") }) }),
    ]
    for (const answer of answers) expectOutput((await check(answer())).output, CROSS)
  })

  test("the envelope, row array, rows and models are read through own-property descriptors only", async () => {
    const fail = thrower("envelope-plain-access")
    const data = descriptorOnly([
      descriptorOnly(withModel(PLANNER, descriptorOnly(A()))),
      descriptorOnly(agentRow("ghost")),
      descriptorOnly(withModel(REVIEWER, descriptorOnly(B()))),
    ])
    const envelope = new Proxy({ data }, { get: (_target, key) => key === "then" ? undefined : fail(), has: fail, ownKeys: fail, getPrototypeOf: fail })
    expectOutput((await check(envelope)).output, CROSS)
  })

  for (const placement of ["own", "inherited"]) for (const { name, rows, expected } of outcomes)
    test(`${placement} toJSON, toString and valueOf on host values change nothing and are never called: ${name}`, async () => {
      const hits = { count: 0 }
      const hooks = (): Row => ({
        toJSON: () => { hits.count++; return secret("toJSON") },
        toString: () => { hits.count++; return secret("toString") },
        valueOf: () => { hits.count++; return secret("valueOf") },
        [Symbol.toPrimitive]: () => { hits.count++; return secret("toPrimitive") },
      })
      const hooked = <T extends object>(value: T): T => placement === "own"
        ? Object.assign(value, hooks())
        : Object.setPrototypeOf(value, Object.assign(Object.create(Object.getPrototypeOf(value)), hooks()))
      const answer = snapshot(...rows())
      for (const row of answer.data as Row[]) {
        if (typeof row.model === "object" && row.model !== null) hooked(row.model)
        hooked(row)
      }
      hooked(answer.data)
      hooked(answer)
      const { output, reads } = await check(answer)
      expectOutput(output, expected)
      expect(output).toBe((await check(snapshot(...rows()))).output)
      expect(reads).toBe(1)
      expect(hits.count).toBe(0)
    })
})

describe("plan review models: mapping and precedence", () => {
  for (const { name, rows, expected } of outcomes) test(`maps ${name}`, async () => {
    for (const caller of PLAN_REVIEW_MODELS_CALLERS) {
      const { output, reads } = await call(() => snapshot(...rows()), validInput(), caller)
      expectOutput(output, expected)
      expect(reads).toBe(1)
    }
    expectOutput((await check({ data: rows().reverse() })).output, expected)
  })

  test("every mode and every reason is produced by some case", async () => {
    const produced = { modes: new Set<unknown>(), reasons: new Set<unknown>() }
    const record = (output: string): void => {
      const parsed: Record<string, unknown> = JSON.parse(output)
      produced.modes.add(parsed.review_mode)
      if (Object.hasOwn(parsed, "reason")) produced.reasons.add(parsed.reason)
    }
    for (const { rows } of outcomes) record((await check(snapshot(...rows()))).output)
    record((await call(() => snapshot(...good()), validInput(), "unknown")).output)
    record((await call(() => snapshot(...good()), {}, "corvus")).output)
    record((await call(thrower("coverage"), validInput(), "corvus")).output)
    expect([...produced.modes].sort()).toEqual([...MODES].sort())
    expect([...produced.reasons].sort()).toEqual([...PLAN_REVIEW_MODELS_REASONS].sort())
  })

  test("comparison uses provider and model ID exactly and ignores the variant", async () => {
    const pairs: [Row, Row, string][] = [
      [model("p", "m", "high"), model("p", "m"), "same-model"],
      [model("p", "m"), model("p", "m", "high"), "same-model"],
      [model("p", "m", "high"), model("p", "m", "low"), "same-model"],
      [model("p", "m", "high"), model("p", "m", "high"), "same-model"],
      [model("p", "m"), model("p", "m"), "same-model"],
      [model("p", "a/b"), model("p", "a/b", "max"), "same-model"],
      [model("p", "m"), model("q", "m"), "cross-model"],
      [model("p", "m"), model("p", "n"), "cross-model"],
      [model("p", "m", "high"), model("q", "m", "high"), "cross-model"],
      [model("p", "m", "high"), model("p", "n", "high"), "cross-model"],
      [model("p", "m"), model("p", "M"), "cross-model"],
      [model("p", "m"), model("P", "m"), "cross-model"],
      [model("p", "m"), model("p", "~m"), "cross-model"],
      [model("p", "m"), model("p", "m/m"), "cross-model"],
      [model("p", "m"), model("p", "m@1"), "cross-model"],
      [model("a", "b/c"), model("a/b", "c"), "malformed"],
    ]
    for (const [planner, reviewer, outcome] of pairs) {
      const { output } = await check(snapshot(withModel(PLANNER, planner), withModel(REVIEWER, reviewer)))
      if (outcome === "malformed") expectOutput(output, failed("model-malformed", { planner_model: compose(planner) }))
      else expectOutput(output, mode(outcome, { planner_model: compose(planner), reviewer_model: compose(reviewer) }))
    }
    expect(compose(model("p", "m", "high"))).toBe("p/m#high")
    expect(compose(model("p", "m"))).toBe("p/m")
  })

  const intruder = "plan-reviewer"
  const badInput = (): unknown => ({ op: "check", force: true })
  const pairs: { earlier: string; later: string; caller: unknown; input: Build; read: () => unknown; expected: Expected; reads: number }[] = [
    { earlier: "caller-not-allowed", later: "invalid-input", caller: intruder, input: badInput, read: () => snapshot(...good()), expected: failed("caller-not-allowed"), reads: 0 },
    { earlier: "caller-not-allowed", later: "host-read-failed", caller: intruder, input: validInput, read: thrower("pair-read"), expected: failed("caller-not-allowed"), reads: 0 },
    { earlier: "caller-not-allowed", later: "agent-unavailable", caller: intruder, input: validInput, read: () => snapshot(withModel(PLANNER, A())), expected: failed("caller-not-allowed"), reads: 0 },
    { earlier: "caller-not-allowed", later: "model-malformed", caller: intruder, input: validInput, read: () => snapshot(withModel(PLANNER, MALFORMED()), withModel(REVIEWER, B())), expected: failed("caller-not-allowed"), reads: 0 },
    { earlier: "caller-not-allowed", later: "one-model-unset", caller: intruder, input: validInput, read: () => snapshot(withModel(PLANNER, A()), agentRow(REVIEWER)), expected: failed("caller-not-allowed"), reads: 0 },
    { earlier: "invalid-input", later: "host-read-failed", caller: "corvus", input: badInput, read: thrower("pair-read"), expected: failed("invalid-input"), reads: 0 },
    { earlier: "invalid-input", later: "agent-unavailable", caller: "corvus", input: badInput, read: () => snapshot(withModel(PLANNER, A())), expected: failed("invalid-input"), reads: 0 },
    { earlier: "invalid-input", later: "model-malformed", caller: "corvus", input: badInput, read: () => snapshot(withModel(PLANNER, MALFORMED()), withModel(REVIEWER, B())), expected: failed("invalid-input"), reads: 0 },
    { earlier: "invalid-input", later: "one-model-unset", caller: "corvus", input: badInput, read: () => snapshot(withModel(PLANNER, A()), agentRow(REVIEWER)), expected: failed("invalid-input"), reads: 0 },
    { earlier: "host-read-failed", later: "agent-unavailable", caller: "corvus", input: validInput, read: () => snapshot(withModel(PLANNER, A()), withModel(PLANNER, A())), expected: failed("host-read-failed"), reads: 1 },
    { earlier: "host-read-failed", later: "model-malformed", caller: "corvus", input: validInput, read: () => snapshot(withModel(PLANNER, MALFORMED()), withModel(REVIEWER, B()), { name: "row without an id" }), expected: failed("host-read-failed"), reads: 1 },
    { earlier: "host-read-failed", later: "one-model-unset", caller: "corvus", input: validInput, read: () => snapshot(withModel(PLANNER, A()), withModel(PLANNER, A()), agentRow(REVIEWER)), expected: failed("host-read-failed"), reads: 1 },
    { earlier: "agent-unavailable", later: "model-malformed", caller: "corvus", input: validInput, read: () => snapshot(withModel(PLANNER, MALFORMED())), expected: failed("agent-unavailable"), reads: 1 },
    { earlier: "agent-unavailable", later: "one-model-unset", caller: "corvus", input: validInput, read: () => snapshot(withModel(REVIEWER, B())), expected: failed("agent-unavailable", { reviewer_model: B_TEXT }), reads: 1 },
    { earlier: "model-malformed", later: "one-model-unset", caller: "corvus", input: validInput, read: () => snapshot(withModel(PLANNER, A()), withModel(REVIEWER, MALFORMED())), expected: failed("model-malformed", { planner_model: A_TEXT }), reads: 1 },
  ]

  test("the precedence table names every ordered pair of reasons once", () => {
    const expected = PLAN_REVIEW_MODELS_REASONS.flatMap((earlier, index) => PLAN_REVIEW_MODELS_REASONS.slice(index + 1).map(later => `${earlier} > ${later}`))
    expect(expected.length).toBe(15)
    expect(pairs.map(pair => `${pair.earlier} > ${pair.later}`)).toEqual(expected)
    for (const pair of pairs) expect(pair.expected.reason).toBe(pair.earlier)
  })

  for (const pair of pairs) test(`${pair.earlier} wins over ${pair.later}`, async () => {
    const { output, reads } = await call(pair.read, pair.input(), pair.caller)
    expectOutput(output, pair.expected)
    expect(reads).toBe(pair.reads)
  })

  test("with every condition present the earliest reason still wins", async () => {
    const everything = (): Envelope => snapshot(withModel(PLANNER, MALFORMED()), withModel(PLANNER, A()), null)
    expectOutput((await call(everything, badInput(), intruder)).output, failed("caller-not-allowed"))
    expectOutput((await call(everything, badInput(), "corvus")).output, failed("invalid-input"))
    expectOutput((await call(everything, validInput(), "corvus")).output, failed("host-read-failed"))
  })
})

describe("plan review models: model contract", () => {
  const noModel: [string, RowBuilder][] = [
    ["missing key", id => agentRow(id)],
    ["own undefined", id => agentRow(id, { model: undefined })],
    ["own null", id => agentRow(id, { model: null })],
    ["inherited only", id => inheriting({ model: A() }, agentRow(id))],
  ]
  const malformedModels: [string, Build][] = [
    ["reference string", () => A_TEXT],
    ["empty string", () => ""],
    ["number", () => 1],
    ["zero", () => 0],
    ["NaN", () => Number.NaN],
    ["true", () => true],
    ["false", () => false],
    ["bigint", () => 1n],
    ["symbol", () => Symbol("model")],
    ["function carrying parts", () => Object.assign(() => undefined, A())],
    ["array of parts", () => ["anthropic", "claude-sonnet-4"]],
    ["array carrying parts", () => Object.assign([], A())],
    ["empty object", () => ({})],
    ["wrapper String", () => new String(A_TEXT)],
    ["other part names", () => ({ provider: "anthropic", providerId: "anthropic", model: "claude-sonnet-4", modelID: "claude-sonnet-4", name: A_TEXT })],
    ["object coercing to a reference", () => ({ toString: () => A_TEXT, toJSON: () => A_TEXT, valueOf: () => A_TEXT })],
    ["nested model", () => ({ model: A() })],
    ["secret string", () => secret("model-string")],
  ]
  const badParts: [string, Build][] = [
    ["empty string", () => ""],
    ["number", () => 7],
    ["boolean", () => true],
    ["null", () => null],
    ["undefined", () => undefined],
    ["array", () => ["anthropic"]],
    ["wrapper String", () => new String("anthropic")],
    ["object with toString", () => ({ toString: () => "anthropic", valueOf: () => "anthropic", [Symbol.toPrimitive]: () => "anthropic" })],
    ["object with throwing toString", () => ({ toString: thrower("part-toString"), [Symbol.toPrimitive]: thrower("part-toPrimitive") })],
    ["object with toJSON", () => ({ toJSON: () => "anthropic" })],
    ["symbol", () => Symbol("anthropic")],
    ["bigint", () => 4n],
    ["function", () => () => "anthropic"],
  ]
  const badVariants: [string, Build][] = [
    ["empty string", () => ""],
    ["number", () => 5],
    ["zero", () => 0],
    ["false", () => false],
    ["true", () => true],
    ["array", () => ["high"]],
    ["wrapper String", () => new String("high")],
    ["object with toString", () => ({ toString: () => "high", toJSON: () => "high", [Symbol.toPrimitive]: () => "high" })],
    ["symbol", () => Symbol("high")],
    ["bigint", () => 2n],
    ["function", () => () => "high"],
  ]

  for (const [name, build] of noModel) test(`no model: ${name}`, async () => {
    await expectState(build, "none")
    for (const [, other] of noModel) expectOutput((await check(snapshot(build(PLANNER), other(REVIEWER)))).output, mode("same-model"))
  })

  for (const [name, build] of malformedModels) test(`malformed model value: ${name}`, async () => {
    await expectModel(build, "malformed")
    expectOutput((await check(snapshot(withModel(PLANNER, build()), withModel(REVIEWER, build())))).output, failed("model-malformed"))
  })

  test("an accessor model is malformed and never invoked, throwing or not", async () => {
    const hits = { count: 0 }
    await expectState(id => accessor(agentRow(id), "model", hits, A()), "malformed")
    await expectState(id => throwingAccessor(agentRow(id), "model", hits), "malformed")
    expect(hits.count).toBe(0)
  })

  for (const part of ["providerID", "id"]) {
    for (const [name, build] of badParts) test(`malformed ${part}: ${name}`, async () => {
      await expectModel(() => ({ ...A(), [part]: build() }), "malformed")
      await expectModel(() => ({ ...B(), [part]: build() }), "malformed")
    })

    test(`malformed ${part}: missing or inherited only`, async () => {
      const { [part]: inherited, ...rest } = A()
      expect(inherited).toBeString()
      await expectModel(() => ({ ...rest }), "malformed")
      await expectModel(() => inheriting({ [part]: inherited }, rest), "malformed")
      await expectModel(() => inheriting(A(), {}), "malformed")
    })

    test(`malformed ${part}: an accessor, never invoked, throwing or not`, async () => {
      const hits = { count: 0 }
      await expectModel(() => accessor(A(), part, hits, "anthropic"), "malformed")
      await expectModel(() => throwingAccessor(A(), part, hits), "malformed")
      expect(hits.count).toBe(0)
    })
  }

  test("a missing, undefined, null or inherited-only variant is no variant", async () => {
    const absent: Build[] = [
      () => A(),
      () => ({ ...A(), variant: undefined }),
      () => ({ ...A(), variant: null }),
      () => inheriting({ variant: "high" }, A()),
    ]
    for (const build of absent) await expectModel(build, { valid: A_TEXT })
  })

  for (const [name, build] of badVariants) test(`malformed variant: ${name}`, async () => {
    await expectModel(() => ({ ...A(), variant: build() }), "malformed")
  })

  test("an accessor variant is malformed and never invoked, throwing or not", async () => {
    const hits = { count: 0 }
    await expectModel(() => accessor(A(), "variant", hits, "high"), "malformed")
    await expectModel(() => throwingAccessor(A(), "variant", hits), "malformed")
    expect(hits.count).toBe(0)
  })

  test("unknown model keys are ignored", async () => {
    await expectModel(() => ({ ...B(), name: secret("model-name"), options: { apiKey: secret("model-options") }, modelID: secret("model-alias") }), { valid: B_TEXT })
  })
})

describe("plan review models: model references", () => {
  const ARN = "arn:aws:bedrock:us-east-1:123456789012:inference-profile/"
  const accepted: [string, number?][] = [
    ["anthropic/claude-sonnet-4"],
    ["amazon-bedrock/global.openai.gpt-6.1-terra#xhigh"],
    ["openrouter/anthropic/claude-sonnet-4"],
    ["provider/a.b:c-d_e#high.v_2:fast"],
    ["provider/nested/model#low"],
    ["provider/a/b/c"],
    ["fakeprov-a/model-one#high"],
    ["fakeprov-b/model-two"],
    ["fakeprov-c/legacy"],
    ["amazon-bedrock/anthropic.claude-sonnet-4-5-20250929-v1:0"],
    ["amazon-bedrock/global.anthropic.claude-sonnet-4-5-20250929-v1:0#xhigh", 69],
    ["thinkingmachines/nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-BF16:peft:262144", 79],
    ["google-vertex/claude-haiku-4-5@20251001", 39],
    ["google-vertex/claude-haiku-4-5@20251001#high", 44],
    [`amazon-bedrock/${ARN}us.anthropic.claude-sonnet-4-5-20250929-v1:0`, 116],
    [`amazon-bedrock/${ARN}us.anthropic.claude-sonnet-4-5-20250929-v1:0#xhigh`, 122],
    ["amazon-bedrock/arn:aws:bedrock:ap-northeast-1:123456789012:inference-profile/global.anthropic.claude-sonnet-4-5-20250929-v1:0#xhigh", 131],
    ["cloudflare-workers-ai/@cf/meta/llama-3.3-70b-instruct-fp8-fast", 62],
    ["requesty/claude-haiku-4-5@eu", 28],
    ["openrouter/~anthropic/claude-sonnet-latest", 42],
    ["provider/@model"],
    ["provider/mo@del"],
    ["provider/model@"],
    ["provider/a@b@c#high"],
    ["provider/~model"],
    ["provider/~a"],
    ["provider/~@a#max"],
    ["p/m", 3],
    ["p/m#v", 5],
    ["A.b_c:d-9/Model_1.2:3-x#V.a_b:c-9"],
  ]
  const rejected: [string, unknown, unknown, unknown?][] = [
    ["provider@x/model", "provider@x", "model"],
    ["provider/model#hi@gh", "provider", "model", "hi@gh"],
    ["provider/a~b", "provider", "a~b"],
    ["provider/~~a", "provider", "~~a"],
    ["provider/~", "provider", "~"],
    ["provider/model~", "provider", "model~"],
    ["provider/a/~b", "provider", "a/~b"],
    ["provider/~model~", "provider", "~model~"],
    ["pro~vider/model", "pro~vider", "model"],
    ["~provider/model", "~provider", "model"],
    ["provider/model#~v", "provider", "model", "~v"],
    ["provider/model#v~", "provider", "model", "v~"],
    ["google-vertex/claude+opus", "google-vertex", "claude+opus"],
    ["google+vertex/claude-opus", "google+vertex", "claude-opus"],
    ["google-vertex/claude-opus#hi+gh", "google-vertex", "claude-opus", "hi+gh"],
    ["provider/model#a#b", "provider", "model", "a#b"],
    ["provider/model=x", "provider", "model=x"],
    ["provider/model#fast inside the model ID", "provider", "model#fast"],
    ["provider#x/model", "provider#x", "model"],
    ["a whole reference as the provider", "anthropic/claude-sonnet-4", "claude-sonnet-4"],
    ["a slash in the variant", "provider", "model", "hi/gh"],
    ["an unsubstituted environment placeholder", "provider", "{env:PLAN_REVIEW_MODEL}"],
    ["an unsubstituted file placeholder", "provider", "{file:./model.txt}"],
    ["a placeholder provider", "{env:PROVIDER}", "model"],
    ["a placeholder variant", "provider", "model", "{env:EFFORT}"],
    ["a placeholder carrying a secret", "provider", `{env:${secret("placeholder")}}`],
    ["a non-ASCII letter", "provider", "modèl"],
    ["a full-width letter", "provider", "ｍodel"],
    ["a combining mark", "provider", "mode\u0301l"],
  ]
  const excluded = [
    " ", "\t", "\n", "\r", "\0", "\x1b", "\x7f", "\"", "'", "`", "\\", "{", "}", "$", "%", "+", "=", ",", ";", "<", ">", "#",
    "?", "&", "*", "(", ")", "[", "]", "|", "!", "^", "è", "ｍ", "\u0301", "\u00a0", "\u200b", "\u2028", "\u{1f600}",
  ]
  const BASE: Record<string, string> = { providerID: "prov", id: "model", variant: "fast" }
  const partOnly: Record<string, string[]> = { providerID: ["/", "@", "~"], variant: ["/", "@", "~"] }
  const placements: [string, (base: string, char: string) => string][] = [
    ["first", (base, char) => char + base],
    ["middle", (base, char) => base.slice(0, 2) + char + base.slice(2)],
    ["last", (base, char) => base + char],
  ]
  function split(reference: string): Row {
    const slash = reference.indexOf("/")
    const hash = reference.indexOf("#")
    return model(reference.slice(0, slash), reference.slice(slash + 1, hash === -1 ? reference.length : hash), hash === -1 ? undefined : reference.slice(hash + 1))
  }

  for (const [reference, length] of accepted) test(`accepts ${reference}`, async () => {
    if (length !== undefined) expect(reference.length).toBe(length)
    expect(reference.length).toBeLessThanOrEqual(CAP)
    expect(compose(split(reference))).toBe(reference)
    await expectModel(() => split(reference), { valid: reference })
    expectOutput((await check(snapshot(withModel(PLANNER, split(reference)), withModel(REVIEWER, split(reference))))).output,
      mode("same-model", { planner_model: reference, reviewer_model: reference }))
  })

  for (const [name, providerID, id, variant] of rejected) test(`rejects ${name}`, async () => {
    await expectModel(() => model(providerID, id, variant), "malformed")
    expectOutput((await check(snapshot(withModel(PLANNER, model(providerID, id, variant)), agentRow(REVIEWER)))).output, failed("model-malformed"))
  })

  test("the base reference of the character matrix is valid", async () => {
    await expectModel(() => ({ ...BASE }), { valid: "prov/model#fast" })
  })

  for (const char of excluded) test(`rejects ${label(char)} in every part and position`, async () => {
    for (const part of Object.keys(BASE)) for (const [, place] of placements)
      await expectModel(() => ({ ...BASE, [part]: place(BASE[part], char) }), "malformed")
    await expectModel(() => ({ ...BASE, id: char }), "malformed")
  })

  for (const part of Object.keys(partOnly)) for (const char of partOnly[part]) test(`rejects ${label(char)} anywhere in ${part}`, async () => {
    for (const [, place] of placements) await expectModel(() => ({ ...BASE, [part]: place(BASE[part], char) }), "malformed")
    await expectModel(() => ({ ...BASE, [part]: char }), "malformed")
  })

  test("the model ID takes a slash or an at sign anywhere and a tilde only first", async () => {
    for (const char of ["/", "@"]) for (const [, place] of placements) {
      const id = place(BASE.id, char)
      await expectModel(() => ({ ...BASE, id }), { valid: `prov/${id}#fast` })
    }
    await expectModel(() => ({ ...BASE, id: "~model" }), { valid: "prov/~model#fast" })
    for (const id of ["mo~del", "model~", "~~model", "~", "~mo~del", "model/~"]) await expectModel(() => ({ ...BASE, id }), "malformed")
  })

  test("allowed punctuation may lead or trail every part", async () => {
    for (const char of [".", "-", ":", "_"]) for (const part of Object.keys(BASE)) for (const [, place] of [placements[0], placements[2]]) {
      const parts = { ...BASE, [part]: place(BASE[part], char) }
      await expectModel(() => ({ ...parts }), { valid: `${parts.providerID}/${parts.id}#${parts.variant}` })
    }
  })

  const boundaries: [string, (total: number) => Row][] = [
    ["the provider", total => model("p".repeat(total - 2), "m")],
    ["the model ID", total => model("p", "m".repeat(total - 2))],
    ["the variant", total => model("p", "m", "v".repeat(total - 4))],
    ["an inference-profile ID with a variant", total => model("amazon-bedrock", ARN + "x".repeat(total - "amazon-bedrock/".length - ARN.length - "#xhigh".length), "xhigh")],
    ["a leading tilde and an at sign", total => model("openrouter", `~org/${"m".repeat(total - "openrouter/~org/@1".length)}@1`)],
  ]

  for (const [name, build] of boundaries) test(`cap boundary reached through ${name}`, async () => {
    for (const total of [CAP - 1, CAP]) {
      const text = compose(build(total))
      expect(text.length).toBe(total)
      await expectModel(() => build(total), { valid: text })
    }
    for (const total of [CAP + 1, CAP + 2, 4096]) {
      expect(compose(build(total)).length).toBe(total)
      await expectModel(() => build(total), "malformed")
    }
    expectOutput((await check(snapshot(withModel(PLANNER, build(CAP)), withModel(REVIEWER, build(CAP + 1))))).output,
      failed("model-malformed", { planner_model: compose(build(CAP)) }))
    expectOutput((await check(snapshot(withModel(PLANNER, build(CAP + 1)), withModel(REVIEWER, build(CAP + 1))))).output, failed("model-malformed"))
  })

  test("a variant alone can push a reference under the cap past it", async () => {
    const bare = model("p", "m".repeat(CAP - 2))
    expect(compose(bare).length).toBe(CAP)
    await expectModel(() => bare, { valid: compose(bare) })
    const withVariant = { ...bare, variant: "v" }
    expect(compose(withVariant).length).toBe(CAP + 2)
    await expectModel(() => withVariant, "malformed")
  })
})

describe("plan review models: disclosure", () => {
  test("fixtures carry secrets in unrelated agent fields and in another agent's valid model", () => {
    const text = JSON.stringify(snapshot(...good()))
    for (const field of ["color", "description", "permissions", "request", "system", "instructions", "location", "other-agent-model"])
      expect(text).toContain(secret(field))
    expect(JSON.stringify(MALFORMED())).toContain(MARKER)
  })

  test("no outcome carries a secret from unrelated fields or malformed models", async () => {
    for (const { rows, expected } of outcomes) {
      const answer = snapshot(...rows())
      expect(JSON.stringify(answer)).toContain(MARKER)
      const { output } = await check(answer)
      expect(output).not.toContain(MARKER)
      expectOutput(output, expected)
    }
  })

  test("caller, input and host failures carry no model string the host holds", async () => {
    const holdsModels = (): Envelope => snapshot(...good())
    const outputs = [
      (await call(holdsModels, validInput(), "unknown")).output,
      (await call(holdsModels, { op: "check", extra: A_TEXT }, "corvus")).output,
      (await check(snapshot(...good(), withModel(PLANNER, A())))).output,
      (await check(snapshot(...good(), { name: "row without an id" }))).output,
      (await check({ rows: good() })).output,
    ]
    for (const output of outputs) {
      expect(output).not.toContain("anthropic")
      expect(output).not.toContain("openai")
      expect(Object.keys(JSON.parse(output))).toEqual(["review_mode", "reason"])
    }
  })

  test("a model that fails validation is absent, whichever part carries the secret", async () => {
    const carriers: Build[] = [
      () => model(`${secret("provider")} key`, "model"),
      () => model("provider", `model ${secret("id")}`),
      () => model("provider", "model", `${secret("variant")}!`),
      () => model("provider", secret("long").repeat(40)),
      () => model("provider", "model", secret("long-variant").repeat(20)),
      () => model(secret("long-provider").repeat(20), "model"),
      () => secret("model-as-string"),
      () => [secret("model-as-array")],
    ]
    for (const build of carriers) {
      expect(JSON.stringify(build())).toContain(MARKER)
      await expectModel(build, "malformed")
    }
  })

  test("inherited and coercible values never reach the output", async () => {
    const inherited = (id: string): Row => inheriting({ model: model("inherited", secret("inherited-model")), id: secret("inherited-id") }, agentRow(id))
    expectOutput((await check(snapshot(inherited(PLANNER), inherited(REVIEWER)))).output, mode("same-model"))
    await expectModel(() => inheriting({ variant: secret("inherited-variant") }, A()), { valid: A_TEXT })
    await expectModel(() => inheriting({ providerID: secret("inherited-provider"), id: secret("inherited-id") }, {}), "malformed")
    await expectModel(() => ({ providerID: { toString: () => secret("coerced-provider"), toJSON: () => secret("serialized-provider") }, id: "model" }), "malformed")
  })

  test("thrown and rejected host values never reach the output", async () => {
    const readers: (() => unknown)[] = [
      thrower("thrown-message"),
      () => { throw Object.assign(new Error(secret("thrown-cause")), { cause: secret("cause"), code: secret("code") }) },
      () => Promise.reject(new Error(secret("rejected-message"))),
      () => { throw { message: secret("thrown-object"), toJSON: () => secret("thrown-toJSON"), toString: () => secret("thrown-toString") } },
    ]
    for (const read of readers) expectOutput((await call(read, validInput(), "corvus")).output, failed("host-read-failed"))
  })
})

describe("plan review models: module boundary", () => {
  const source = readFileSync(resolve(import.meta.dirname, "../plan-review-models.ts"), "utf-8")
  const forbidden: [string, RegExp][] = [
    ["an import statement or dynamic import", /\bimport\b/],
    ["require", /\brequire\b/],
    ["a built-in module specifier", /node:/],
    ["filesystem or child-process modules", /\b(?:fs|child_process|worker_threads)\b|readFile|writeFile|readdir|openSync/],
    ["the process object", /\bprocess\b/],
    ["environment variables", /\benv\b/i],
    ["runtime globals", /\b(?:Bun|Deno|globalThis|global|window|self)\b/],
    ["network access", /\b(?:fetch|XMLHttpRequest|WebSocket)\b/],
    ["timers", /\b(?:setTimeout|setInterval|setImmediate|queueMicrotask)\b/],
    ["code evaluation", /\beval\b|\bFunction\b/],
    ["an SDK or schema-library reference", /@opencode(?:-ai)?\/|zod/],
  ]

  test("the source is present and exports the executor factory", () => {
    expect(source).toContain("export function createPlanReviewModelsExecutor")
  })

  for (const [name, pattern] of forbidden) test(`the source has no ${name}`, () => {
    expect(source).not.toMatch(pattern)
  })

  test("creating an executor neither calls nor inspects the reader", () => {
    const hits = { count: 0 }
    const reader = new Proxy(() => { hits.count++ }, {
      apply() { hits.count++; return undefined },
      get() { hits.count++; return undefined },
    })
    expect(typeof createPlanReviewModelsExecutor(reader)).toBe("function")
    expect(hits.count).toBe(0)
  })
})
