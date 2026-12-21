import { afterEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import * as moduleExports from "../plan-review-models"
import {
  createPlanReviewModelsExecutor,
  PLAN_REVIEW_MODELS_CALLERS,
  PLAN_REVIEW_MODELS_OP,
  PLAN_REVIEW_MODELS_REASONS,
  PLAN_REVIEW_MODELS_TOOL,
} from "../plan-review-models"
import {
  A, accessor, B, B_BARE, type Capture, captureOutput, CLOSED_SET, CROSS, disclosureCases, type Envelope, failed, inheriting, MARKER,
  model, PLANNER, type Reason, REVIEWER, rowFixtures, type Row, SAME, secret, secretShapes, settle, throwingAccessor,
} from "./fixtures/plan-review-models"

type Build = () => unknown
type RowBuilder = (id: string) => unknown
type ModelState = "none" | "uncomparable" | "comparable"

const MODES = ["cross-model", "same-model", "unverified"]
const REASONS = ["caller-not-allowed", "invalid-input", "host-read-failed", "agent-unavailable", "one-model-unset"]
const HOST_FAILED = failed("host-read-failed")

function expectOutput(output: string, expected: string): void {
  expect(CLOSED_SET).toContain(expected)
  expect(output).toBe(expected)
  expect(CLOSED_SET).toContain(output)
}

const validInput = (): unknown => ({ op: "check" })

async function call(read: () => unknown, input: unknown, caller: unknown): Promise<{ output: string; reads: number }> {
  let reads = 0
  const output = await createPlanReviewModelsExecutor(() => { reads++; return read() })(input, caller)
  return { output, reads }
}

const check = (answer: unknown) => call(() => answer, validInput(), "corvus")

const UNCOMPARABLE = (): Row => model(secret("uncomparable-provider"), 7)
const fixtures = rowFixtures({ color: secret("color"), action: "bash", request: headers => ({ headers }) })
const { agentRow, withModel, snapshot, good } = fixtures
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

const outcomes: { name: string; rows: () => Row[]; expected: string }[] = [
  { name: "cross-model: both comparable and different", rows: good, expected: CROSS },
  { name: "same-model: both comparable and equal", rows: () => [withModel(PLANNER, A()), withModel(REVIEWER, A())], expected: SAME },
  { name: "same-model: variant-only difference", rows: () => [withModel(PLANNER, B_BARE()), withModel(REVIEWER, B())], expected: SAME },
  { name: "same-model: neither has a model", rows: () => [agentRow(PLANNER), agentRow(REVIEWER)], expected: SAME },
  { name: "one-model-unset: planner only", rows: () => [withModel(PLANNER, A()), agentRow(REVIEWER)], expected: failed("one-model-unset") },
  { name: "one-model-unset: reviewer only", rows: () => [agentRow(PLANNER), withModel(REVIEWER, B())], expected: failed("one-model-unset") },
  { name: "agent-unavailable: reviewer absent, planner comparable", rows: () => [withModel(PLANNER, A())], expected: failed("agent-unavailable") },
  { name: "agent-unavailable: planner absent, reviewer comparable", rows: () => [withModel(REVIEWER, B())], expected: failed("agent-unavailable") },
  { name: "agent-unavailable: reviewer absent, planner without a model", rows: () => [agentRow(PLANNER)], expected: failed("agent-unavailable") },
  { name: "agent-unavailable: planner absent, reviewer without a model", rows: () => [agentRow(REVIEWER)], expected: failed("agent-unavailable") },
  { name: "agent-unavailable: both absent", rows: () => [], expected: failed("agent-unavailable") },
  { name: "host-read-failed: reviewer absent, planner uncomparable", rows: () => [withModel(PLANNER, UNCOMPARABLE())], expected: HOST_FAILED },
  { name: "host-read-failed: planner absent, reviewer uncomparable", rows: () => [withModel(REVIEWER, UNCOMPARABLE())], expected: HOST_FAILED },
  { name: "host-read-failed: planner uncomparable, reviewer comparable", rows: () => [withModel(PLANNER, UNCOMPARABLE()), withModel(REVIEWER, B())], expected: HOST_FAILED },
  { name: "host-read-failed: reviewer uncomparable, planner comparable", rows: () => [withModel(PLANNER, A()), withModel(REVIEWER, UNCOMPARABLE())], expected: HOST_FAILED },
  { name: "host-read-failed: planner uncomparable, reviewer without a model", rows: () => [withModel(PLANNER, UNCOMPARABLE()), agentRow(REVIEWER)], expected: HOST_FAILED },
  { name: "host-read-failed: reviewer uncomparable, planner without a model", rows: () => [agentRow(PLANNER), withModel(REVIEWER, UNCOMPARABLE())], expected: HOST_FAILED },
  { name: "host-read-failed: both uncomparable", rows: () => [withModel(PLANNER, UNCOMPARABLE()), withModel(REVIEWER, UNCOMPARABLE())], expected: HOST_FAILED },
]

const REFERENCE = (): Row => model("reference-provider", "reference-model", "max")
const STATES: Record<ModelState, { reference: string; none: string; absent: string; itself: string }> = {
  none: { reference: failed("one-model-unset"), none: SAME, absent: failed("agent-unavailable"), itself: SAME },
  uncomparable: { reference: HOST_FAILED, none: HOST_FAILED, absent: HOST_FAILED, itself: HOST_FAILED },
  comparable: { reference: CROSS, none: failed("one-model-unset"), absent: failed("agent-unavailable"), itself: SAME },
}

async function expectState(build: RowBuilder, state: ModelState): Promise<void> {
  for (const [subject, other] of [[PLANNER, REVIEWER], [REVIEWER, PLANNER]]) {
    const others: [unknown[], string][] = [
      [[withModel(other, REFERENCE())], STATES[state].reference],
      [[agentRow(other)], STATES[state].none],
      [[], STATES[state].absent],
      [[build(other)], STATES[state].itself],
    ]
    for (const [rest, expected] of others) {
      const { output, reads } = await check(snapshot(build(subject), ...rest))
      expectOutput(output, expected)
      expect(reads).toBe(1)
    }
  }
}
const expectModel = (value: Build, state: ModelState) => expectState(id => withModel(id, value()), state)

describe("plan review models: exported contract", () => {
  test("name, operation, roster and reasons hold the published values", () => {
    expect(PLAN_REVIEW_MODELS_TOOL).toBe("corvus_plan_review_models")
    expect(PLAN_REVIEW_MODELS_TOOL.startsWith("corvus_review_")).toBe(false)
    expect(PLAN_REVIEW_MODELS_OP).toBe("check")
    expect([...PLAN_REVIEW_MODELS_CALLERS]).toEqual(["corvus", "corvus-auto"])
    expect([...PLAN_REVIEW_MODELS_REASONS] as string[]).toEqual(REASONS)
  })

  test("the closed output set is the two verified forms and one form per reason, in reason order", () => {
    expect(CLOSED_SET).toHaveLength(7)
    expect(new Set(CLOSED_SET).size).toBe(7)
    expect(CLOSED_SET).toEqual([
      JSON.stringify({ review_mode: "cross-model" }),
      JSON.stringify({ review_mode: "same-model" }),
      ...PLAN_REVIEW_MODELS_REASONS.map(reason => JSON.stringify({ review_mode: "unverified", reason })),
    ])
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
      "createPlanReviewModelsExecutor",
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
    expectOutput(await execute(validInput(), "corvus-auto"), SAME)
    expect(reads).toBe(2)
    expectOutput(await execute(validInput(), "unknown"), failed("caller-not-allowed"))
    expectOutput(await execute({}, "corvus"), failed("invalid-input"))
    expect(reads).toBe(2)
    expectOutput(await execute(validInput(), "corvus"), failed("agent-unavailable"))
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
      const admitted = caller() === "corvus"
      const pending = createPlanReviewModelsExecutor(thrower("hostile-read"))(input(), caller())
      expect(pending).toBeInstanceOf(Promise)
      expectOutput(await pending, failed(admitted ? "invalid-input" : "caller-not-allowed"))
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
    ["duplicate planner with one uncomparable model", () => [withModel(PLANNER, A()), withModel(PLANNER, UNCOMPARABLE()), withModel(REVIEWER, B())]],
    ["duplicate reviewer, planner without a model", () => [agentRow(PLANNER), withModel(REVIEWER, B()), withModel(REVIEWER, A())]],
  ]

  test("the observed host shape yields the four observed outcomes", async () => {
    expect(snapshot(...good()).data.length).toBe(25)
    expect(snapshot(withModel(PLANNER, A())).data.length).toBe(24)
    expectOutput((await check(snapshot(agentRow(PLANNER), agentRow(REVIEWER)))).output, SAME)
    expectOutput((await check(snapshot(...good()))).output, CROSS)
    expectOutput((await check(snapshot(withModel(PLANNER, A())))).output, failed("agent-unavailable"))
    expectOutput((await check(snapshot(withModel(PLANNER, A()), agentRow(REVIEWER)))).output, failed("one-model-unset"))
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

  for (const [name, rows] of duplicates) test(`host-read-failed for ${name}`, async () => {
    expectOutput((await check({ data: rows() })).output, failed("host-read-failed"))
    expectOutput((await check(snapshot(...rows()))).output, failed("host-read-failed"))
  })

  test("only deciding rows are counted and only their models are read", async () => {
    const hits = { count: 0 }
    const others = [
      agentRow("ghost"), agentRow("ghost"), agentRow(""), agentRow("toString"), agentRow("__proto__"), agentRow("constructor"),
      agentRow("Task-Planner"), agentRow(`${PLANNER} `), agentRow(`${REVIEWER}\n`), agentRow("task-planner/plan-reviewer"),
      withModel("ghost", UNCOMPARABLE()), withModel("ghost", secret("other-model-string")),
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

  test("every form of the closed output set is produced by some case, and nothing else is", async () => {
    const produced = new Set<string>()
    for (const { rows } of outcomes) produced.add((await check(snapshot(...rows()))).output)
    produced.add((await call(() => snapshot(...good()), validInput(), "unknown")).output)
    produced.add((await call(() => snapshot(...good()), {}, "corvus")).output)
    produced.add((await call(thrower("coverage"), validInput(), "corvus")).output)
    expect([...produced].sort()).toEqual([...CLOSED_SET].sort())
    const parsed = [...produced].map(output => JSON.parse(output) as Record<string, unknown>)
    expect([...new Set(parsed.map(result => result.review_mode))].sort()).toEqual([...MODES].sort())
    for (const result of parsed) expect(Object.keys(result)).toEqual(result.review_mode === "unverified" ? ["review_mode", "reason"] : ["review_mode"])
  })

  test("comparison uses provider and model ID exactly, part by part, and ignores the variant", async () => {
    const pairs: [Row, Row, string][] = [
      [model("p", "m", "high"), model("p", "m"), SAME],
      [model("p", "m"), model("p", "m", "high"), SAME],
      [model("p", "m", "high"), model("p", "m", "low"), SAME],
      [model("p", "m", "high"), model("p", "m", "high"), SAME],
      [model("p", "m"), model("p", "m"), SAME],
      [model("p", "a/b"), model("p", "a/b", "max"), SAME],
      [model("p", "m"), model("q", "m"), CROSS],
      [model("p", "m"), model("p", "n"), CROSS],
      [model("p", "m", "high"), model("q", "m", "high"), CROSS],
      [model("p", "m", "high"), model("p", "n", "high"), CROSS],
      [model("p", "m"), model("p", "M"), CROSS],
      [model("p", "m"), model("P", "m"), CROSS],
      [model("p", "m"), model("p", "~m"), CROSS],
      [model("p", "m"), model("p", "m/m"), CROSS],
      [model("p", "m"), model("p", "m@1"), CROSS],
      [model("p", "m"), model("p", "m "), CROSS],
      [model("p", "m"), model("m", "p"), CROSS],
      [model("a", "b/c"), model("a/b", "c"), CROSS],
      [model("a/b", "c"), model("a", "b/c"), CROSS],
      [model("a", "b#c"), model("a", "b", "c"), CROSS],
    ]
    for (const [planner, reviewer, expected] of pairs)
      expectOutput((await check(snapshot(withModel(PLANNER, planner), withModel(REVIEWER, reviewer)))).output, expected)
  })

  test("names containing error words are compared like any other and never echoed", async () => {
    const planner = model("openstack", "error-1")
    const reviewer = model("exception-cloud", "stack-2")
    const different = (await check(snapshot(withModel(PLANNER, planner), withModel(REVIEWER, reviewer)))).output
    const equal = (await check(snapshot(withModel(PLANNER, planner), withModel(REVIEWER, { ...planner, variant: "error" })))).output
    expectOutput(different, CROSS)
    expectOutput(equal, SAME)
    for (const word of ["openstack", "exception", "error", "stack"]) for (const output of [different, equal]) expect(output).not.toContain(word)
  })

  const intruder = "plan-reviewer"
  const badInput = (): unknown => ({ op: "check", force: true })
  const pairs: { earlier: Reason; later: Reason; caller: unknown; input: Build; read: () => unknown; reads: number }[] = [
    { earlier: "caller-not-allowed", later: "invalid-input", caller: intruder, input: badInput, read: () => snapshot(...good()), reads: 0 },
    { earlier: "caller-not-allowed", later: "host-read-failed", caller: intruder, input: validInput, read: thrower("pair-read"), reads: 0 },
    { earlier: "caller-not-allowed", later: "agent-unavailable", caller: intruder, input: validInput, read: () => snapshot(withModel(PLANNER, A())), reads: 0 },
    { earlier: "caller-not-allowed", later: "one-model-unset", caller: intruder, input: validInput, read: () => snapshot(withModel(PLANNER, A()), agentRow(REVIEWER)), reads: 0 },
    { earlier: "invalid-input", later: "host-read-failed", caller: "corvus", input: badInput, read: thrower("pair-read"), reads: 0 },
    { earlier: "invalid-input", later: "agent-unavailable", caller: "corvus", input: badInput, read: () => snapshot(withModel(PLANNER, A())), reads: 0 },
    { earlier: "invalid-input", later: "one-model-unset", caller: "corvus", input: badInput, read: () => snapshot(withModel(PLANNER, A()), agentRow(REVIEWER)), reads: 0 },
    { earlier: "host-read-failed", later: "agent-unavailable", caller: "corvus", input: validInput, read: () => snapshot(withModel(PLANNER, UNCOMPARABLE())), reads: 1 },
    { earlier: "host-read-failed", later: "one-model-unset", caller: "corvus", input: validInput, read: () => snapshot(withModel(PLANNER, UNCOMPARABLE()), agentRow(REVIEWER)), reads: 1 },
    { earlier: "agent-unavailable", later: "one-model-unset", caller: "corvus", input: validInput, read: () => snapshot(withModel(REVIEWER, B())), reads: 1 },
  ]

  test("the precedence table names every ordered pair of reasons once", () => {
    const expected = PLAN_REVIEW_MODELS_REASONS.flatMap((earlier, index) => PLAN_REVIEW_MODELS_REASONS.slice(index + 1).map(later => `${earlier} > ${later}`))
    expect(expected.length).toBe(10)
    expect(pairs.map(pair => `${pair.earlier} > ${pair.later}`)).toEqual(expected)
  })

  for (const pair of pairs) test(`${pair.earlier} wins over ${pair.later}`, async () => {
    const { output, reads } = await call(pair.read, pair.input(), pair.caller)
    expectOutput(output, failed(pair.earlier))
    expect(reads).toBe(pair.reads)
  })

  test("a snapshot defect wins over an absent row and an unset model", async () => {
    expectOutput((await check(snapshot(withModel(PLANNER, A()), withModel(PLANNER, A())))).output, HOST_FAILED)
    expectOutput((await check(snapshot(withModel(PLANNER, A()), withModel(PLANNER, A()), agentRow(REVIEWER)))).output, HOST_FAILED)
    expectOutput((await check(snapshot(withModel(PLANNER, A()), { name: "row without an id" }))).output, HOST_FAILED)
  })

  test("with every condition present the earliest reason still wins", async () => {
    const everything = (): Envelope => snapshot(withModel(PLANNER, UNCOMPARABLE()), withModel(PLANNER, A()), null)
    expectOutput((await call(everything, badInput(), intruder)).output, failed("caller-not-allowed"))
    expectOutput((await call(everything, badInput(), "corvus")).output, failed("invalid-input"))
    expectOutput((await call(everything, validInput(), "corvus")).output, HOST_FAILED)
  })
})

describe("plan review models: model contract", () => {
  const TEXT = "anthropic/claude-sonnet-4"
  const noModel: [string, RowBuilder][] = [
    ["missing key", id => agentRow(id)],
    ["own undefined", id => agentRow(id, { model: undefined })],
    ["own null", id => agentRow(id, { model: null })],
    ["inherited only", id => inheriting({ model: A() }, agentRow(id))],
  ]
  const uncomparableModels: [string, Build][] = [
    ["reference string", () => TEXT],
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
    ["wrapper String", () => new String(TEXT)],
    ["other part names", () => ({ provider: "anthropic", providerId: "anthropic", model: "claude-sonnet-4", modelID: "claude-sonnet-4", name: TEXT })],
    ["object coercing to a reference", () => ({ toString: () => TEXT, toJSON: () => TEXT, valueOf: () => TEXT })],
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
  const anyVariant: [string, Build][] = [
    ["own undefined", () => undefined],
    ["null", () => null],
    ["empty string", () => ""],
    ["a plain name", () => "high"],
    ["punctuation and spaces", () => "hi/gh#x y"],
    ["a secret", () => secret("variant")],
    ["number", () => 5],
    ["zero", () => 0],
    ["false", () => false],
    ["true", () => true],
    ["array", () => ["high"]],
    ["wrapper String", () => new String("high")],
    ["object with throwing toString", () => ({ toString: thrower("variant-toString"), toJSON: thrower("variant-toJSON"), [Symbol.toPrimitive]: thrower("variant-toPrimitive") })],
    ["symbol", () => Symbol("high")],
    ["bigint", () => 2n],
    ["function", () => () => "high"],
  ]
  const anyText: [string, Build][] = [
    ["spaces", () => model("pro vider", "mo del")],
    ["a hash in the model ID", () => model("provider", "model#fast")],
    ["a slash in the provider", () => model("anthropic/claude", "sonnet-4")],
    ["placeholder text", () => model("{env:PROVIDER}", "{file:./model.txt}")],
    ["non-ASCII letters and a combining mark", () => model("provider", "mod\u00e8l\u0301\uff4d")],
    ["control characters", () => model("pro\nvider", "mo\0del\x1b")],
    ["single punctuation characters", () => model("~", "#")],
    ["a very long provider and model ID", () => model("p".repeat(4096), "m".repeat(4096))],
    ["secrets in every part", () => model(secret("provider"), secret("id"), secret("variant"))],
  ]

  for (const [name, build] of noModel) test(`no model: ${name}`, async () => {
    await expectState(build, "none")
    for (const [, other] of noModel) expectOutput((await check(snapshot(build(PLANNER), other(REVIEWER)))).output, SAME)
  })

  for (const [name, build] of uncomparableModels) test(`uncomparable model value: ${name}`, async () => {
    await expectModel(build, "uncomparable")
  })

  test("an accessor model is uncomparable and never invoked, throwing or not", async () => {
    const hits = { count: 0 }
    await expectState(id => accessor(agentRow(id), "model", hits, A()), "uncomparable")
    await expectState(id => throwingAccessor(agentRow(id), "model", hits), "uncomparable")
    expect(hits.count).toBe(0)
  })

  for (const part of ["providerID", "id"]) {
    for (const [name, build] of badParts) test(`uncomparable ${part}: ${name}`, async () => {
      await expectModel(() => ({ ...A(), [part]: build() }), "uncomparable")
      await expectModel(() => ({ ...B(), [part]: build() }), "uncomparable")
    })

    test(`uncomparable ${part}: missing or inherited only`, async () => {
      const { [part]: inherited, ...rest } = A()
      expect(inherited).toBeString()
      await expectModel(() => ({ ...rest }), "uncomparable")
      await expectModel(() => inheriting({ [part]: inherited }, rest), "uncomparable")
      await expectModel(() => inheriting(A(), {}), "uncomparable")
    })

    test(`uncomparable ${part}: an accessor, never invoked, throwing or not`, async () => {
      const hits = { count: 0 }
      await expectModel(() => accessor(A(), part, hits, "anthropic"), "uncomparable")
      await expectModel(() => throwingAccessor(A(), part, hits), "uncomparable")
      expect(hits.count).toBe(0)
    })
  }

  for (const [name, build] of anyVariant) test(`the variant changes nothing: ${name}`, async () => {
    const withVariant = (): Row => ({ ...A(), variant: build() })
    await expectModel(withVariant, "comparable")
    expectOutput((await check(snapshot(withModel(PLANNER, withVariant()), withModel(REVIEWER, A())))).output, SAME)
    expectOutput((await check(snapshot(withModel(PLANNER, model("anthropic", "claude-sonnet-4", "other")), withModel(REVIEWER, withVariant())))).output, SAME)
    expectOutput((await check(snapshot(withModel(PLANNER, withVariant()), withModel(REVIEWER, B())))).output, CROSS)
  })

  test("an inherited variant changes nothing", async () => {
    await expectModel(() => inheriting({ variant: "high" }, A()), "comparable")
    expectOutput((await check(snapshot(withModel(PLANNER, inheriting({ variant: "high" }, A())), withModel(REVIEWER, A())))).output, SAME)
  })

  test("a variant-only difference is same-model and the variant is never read", async () => {
    const hits = { count: 0 }
    const seen: PropertyKey[] = []
    const watched = (target: object): object => new Proxy(target, {
      getOwnPropertyDescriptor(inner, key) { seen.push(key); return Reflect.getOwnPropertyDescriptor(inner, key) },
      get(inner, key, receiver) { seen.push(key); return Reflect.get(inner, key, receiver) },
      has(inner, key) { seen.push(key); return Reflect.has(inner, key) },
      ownKeys(inner) { seen.push("ownKeys"); return Reflect.ownKeys(inner) },
    })
    const trapped: Build[] = [
      () => accessor(B_BARE(), "variant", hits, "high"),
      () => throwingAccessor(B_BARE(), "variant", hits),
      () => watched(throwingAccessor(B_BARE(), "variant", hits)),
      () => watched(B()),
    ]
    for (const build of trapped) {
      expectOutput((await check(snapshot(withModel(PLANNER, build()), withModel(REVIEWER, B())))).output, SAME)
      expectOutput((await check(snapshot(withModel(PLANNER, B_BARE()), withModel(REVIEWER, build())))).output, SAME)
      expectOutput((await check(snapshot(withModel(PLANNER, build()), withModel(REVIEWER, build())))).output, SAME)
      expectOutput((await check(snapshot(withModel(PLANNER, build()), withModel(REVIEWER, A())))).output, CROSS)
    }
    expect(hits.count).toBe(0)
    expect([...new Set(seen)]).toEqual(["providerID", "id"])
  })

  for (const [name, build] of anyText) test(`provider and model ID are compared as given, with no character or length rule: ${name}`, async () => {
    await expectModel(build, "comparable")
  })

  test("unknown model keys are ignored", async () => {
    await expectModel(() => ({ ...B(), name: secret("model-name"), options: { apiKey: secret("model-options") }, modelID: secret("model-alias") }), "comparable")
  })
})

describe("plan review models: disclosure", () => {
  let capture: Capture | undefined
  afterEach(() => {
    capture?.restore()
    capture = undefined
  })

  test("fixtures carry secrets in unrelated agent fields and in another agent's model", () => {
    const text = JSON.stringify(snapshot(...good()))
    for (const field of ["color", "description", "permissions", "request", "system", "instructions", "location", "other-agent-model"])
      expect(text).toContain(secret(field))
    expect(JSON.stringify(UNCOMPARABLE())).toContain(MARKER)
  })

  test("no outcome carries a secret from unrelated fields or uncomparable models", async () => {
    for (const { rows, expected } of outcomes) {
      const answer = snapshot(...rows())
      expect(JSON.stringify(answer)).toContain(MARKER)
      const { output } = await check(answer)
      expect(output).not.toContain(MARKER)
      expectOutput(output, expected)
    }
  })

  test("no output, verified or not, carries a model name the host holds", async () => {
    const holdsModels = (): Envelope => snapshot(...good())
    const outputs = [
      ...await Promise.all(outcomes.map(async ({ rows }) => (await check(snapshot(...rows()))).output)),
      (await call(holdsModels, validInput(), "unknown")).output,
      (await call(holdsModels, { op: "check", extra: "anthropic" }, "corvus")).output,
      (await check(snapshot(...good(), withModel(PLANNER, A())))).output,
      (await check(snapshot(...good(), { name: "row without an id" }))).output,
      (await check({ rows: good() })).output,
    ]
    for (const output of outputs) {
      expect(CLOSED_SET).toContain(output)
      for (const name of ["anthropic", "claude", "openai", "gpt", "high", "_model"]) expect(output).not.toContain(name)
    }
  })

  test("a model string is absent whether or not the model is comparable, whichever part carries the secret", async () => {
    const comparable: Build[] = [
      () => model(`${secret("provider")} key`, "model"),
      () => model("provider", `model ${secret("id")}`),
      () => model("provider", "model", `${secret("variant")}!`),
      () => model("provider", secret("long").repeat(40)),
      () => model("provider", "model", secret("long-variant").repeat(20)),
      () => model(secret("long-provider").repeat(20), "model"),
    ]
    const uncomparable: Build[] = [
      () => secret("model-as-string"),
      () => [secret("model-as-array")],
      () => model(secret("provider-beside-a-missing-id"), undefined),
      () => model({ toString: () => secret("coerced-provider"), toJSON: () => secret("serialized-provider") }, secret("id")),
    ]
    for (const build of [...comparable, ...uncomparable]) expect(JSON.stringify(build())).toContain(MARKER)
    for (const build of comparable) await expectModel(build, "comparable")
    for (const build of uncomparable) await expectModel(build, "uncomparable")
  })

  test("inherited values never reach the output or the comparison", async () => {
    const inherited = (id: string): Row => inheriting({ model: model("inherited", secret("inherited-model")), id: secret("inherited-id") }, agentRow(id))
    expectOutput((await check(snapshot(inherited(PLANNER), inherited(REVIEWER)))).output, SAME)
    await expectModel(() => inheriting({ variant: secret("inherited-variant") }, A()), "comparable")
    await expectModel(() => inheriting({ providerID: secret("inherited-provider"), id: secret("inherited-id") }, {}), "uncomparable")
  })

  test("thrown and rejected host values never reach the output", async () => {
    const readers: (() => unknown)[] = [
      thrower("thrown-message"),
      () => { throw Object.assign(new Error(secret("thrown-cause")), { cause: secret("cause"), code: secret("code") }) },
      () => Promise.reject(new Error(secret("rejected-message"))),
      () => { throw { message: secret("thrown-object"), toJSON: () => secret("thrown-toJSON"), toString: () => secret("thrown-toString") } },
    ]
    for (const read of readers) expectOutput((await call(read, validInput(), "corvus")).output, HOST_FAILED)
  })

  test("the secret-shaped values are a long hex token, a JWT-like value and a key-like prefixed value", () => {
    const [[, hex], [, jwt], [, key]] = secretShapes()
    expect(hex).toMatch(/^[0-9a-f]{64}$/)
    expect(jwt.split(".").map(part => part.length > 20)).toEqual([true, true, true])
    expect(JSON.parse(Buffer.from(jwt.split(".")[0], "base64url").toString())).toEqual({ alg: "none", typ: "JWT" })
    expect(key).toMatch(/^sk-[A-Za-z0-9_-]{40,}$/)
    for (const [, value] of secretShapes()) for (const output of CLOSED_SET) expect(output).not.toContain(value)
  })

  test("the capture records every console method and both output streams, and restores them", () => {
    const methods = ["log", "error", "warn", "info", "debug", "trace", "dir", "table"] as const
    const before = [...methods.map(method => console[method]), process.stdout.write, process.stderr.write]
    capture = captureOutput()
    const { lines } = capture
    for (const method of methods) (console[method] as (...parts: unknown[]) => void)(new Error(secret(`console-${method}`)))
    process.stdout.write(`${secret("stdout")}\n`)
    process.stderr.write(`${secret("stderr")}\n`)
    capture.restore()
    for (const label of [...methods.map(method => `console-${method}`), "stdout", "stderr"])
      expect(lines.filter(line => line.includes(secret(label))), label).toHaveLength(1)
    const after = [...methods.map(method => console[method]), process.stdout.write, process.stderr.write]
    for (const [index, restored] of after.entries()) expect(restored === before[index], String(index)).toBe(true)
  })

  for (const [shape, value] of secretShapes()) test(`a ${shape} in any model position, argument or failure message reaches no result and no output line`, async () => {
    const cases = disclosureCases(fixtures, value)
    expect(new Set(cases.map(item => item.expected))).toEqual(new Set(CLOSED_SET))
    capture = captureOutput()
    const { lines } = capture
    const settled: PromiseSettledResult<string>[] = []
    for (const item of cases)
      settled.push(await settle(() => createPlanReviewModelsExecutor(item.read)(item.input ?? validInput(), item.caller ?? "corvus")))
    capture.restore()
    for (const [index, result] of settled.entries()) {
      expect(result.status, cases[index].name).toBe("fulfilled")
      const output = (result as PromiseFulfilledResult<string>).value
      expectOutput(output, cases[index].expected)
      expect(output.includes(value), cases[index].name).toBe(false)
    }
    expect(lines.filter(line => line.includes(value))).toEqual([])
    expect(lines).toEqual([])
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
    ["console or a logger", /\bconsole\b|\blog(?:ger|ging)?\b/i],
    ["the variant", /variant/i],
    ["a template placeholder or string concatenation", /\$\{|(?<!\+)\+(?![+=])|\bconcat\b|\bjoin\b/],
    ["a pattern or length rule", /RegExp|\.(?:test|match|exec)\(|\.length\s*[<>]/],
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
