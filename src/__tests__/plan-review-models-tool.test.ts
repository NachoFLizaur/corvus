import { afterEach, describe, expect, test } from "bun:test"
import { evaluateRules } from "../evaluate-rules"
import { loadAgents } from "../load-agents"
import { agentDir } from "../paths"
import { PLAN_REVIEW_MODELS_OP, PLAN_REVIEW_MODELS_TOOL } from "../plan-review-models"
import plugin from "../server"
import { toV2Permissions } from "../to-v2-permissions"
import { enforceProtected } from "../v2/enforce-protected"
import { registerAgents } from "../v2/register-agents"
import { registerTools } from "../v2/register-tools"
import type { SetupContext } from "../v2/types"
import { createFakeContext, type FakeContext } from "./fake-context"
import {
  A, accessor, B, B_BARE, type Capture, captureOutput, CLOSED_SET, type Counter, CROSS, disclosureCases, failed, inheriting, MARKER,
  model, PLANNER, REVIEWER, rowFixtures, type Row, SAME, secret, secretShapes, settle, throwingAccessor,
} from "./fixtures/plan-review-models"

type Reader = () => unknown
type Call = (args: unknown, context: unknown) => Promise<string>

const ROSTER = ["corvus", "corvus-auto"]
const LIGHT = "corvus-review-light"

const REJECTED = failed("caller-not-allowed")
const INVALID = failed("invalid-input")
const HOST_FAILED = failed("host-read-failed")

function expectResult(raw: string, expected: string, label?: string): void {
  expect(CLOSED_SET, label).toContain(expected)
  expect(raw, label).toBe(expected)
  expect(CLOSED_SET, label).toContain(raw)
}

const checkInput = (): unknown => ({ op: "check" })
const as = (agent: unknown): unknown => ({ agent })

const fixtures = rowFixtures({ color: "#336699", action: "*", request: headers => ({ settings: {}, headers, body: {} }) })
const { agentRow, withModel, snapshot, good } = fixtures

const outcomes: { name: string; rows: () => Row[]; expected: string }[] = [
  { name: "cross-model for different models", rows: good, expected: CROSS },
  { name: "cross-model for different models whose names contain error words",
    rows: () => [withModel(PLANNER, model("openstack", "error-1")), withModel(REVIEWER, model("exception-cloud", "stack-2"))], expected: CROSS },
  { name: "cross-model when only the split between provider and model ID differs",
    rows: () => [withModel(PLANNER, model("a", "b/c")), withModel(REVIEWER, model("a/b", "c"))], expected: CROSS },
  { name: "same-model for equal models", rows: () => [withModel(PLANNER, A()), withModel(REVIEWER, A())], expected: SAME },
  { name: "same-model for a variant-only difference", rows: () => [withModel(PLANNER, B_BARE()), withModel(REVIEWER, B())], expected: SAME },
  { name: "same-model when neither agent has a model", rows: () => [agentRow(PLANNER), agentRow(REVIEWER)], expected: SAME },
  { name: "one-model-unset when only the planner has a model", rows: () => [withModel(PLANNER, A()), agentRow(REVIEWER)], expected: failed("one-model-unset") },
  { name: "one-model-unset when only the reviewer has a model", rows: () => [agentRow(PLANNER), withModel(REVIEWER, B())], expected: failed("one-model-unset") },
  { name: "agent-unavailable when the reviewer row is absent", rows: () => [withModel(PLANNER, A())], expected: failed("agent-unavailable") },
  { name: "agent-unavailable when the reviewer row is absent and the planner has no model", rows: () => [agentRow(PLANNER)], expected: failed("agent-unavailable") },
  { name: "host-read-failed when the planner model is uncomparable and the reviewer row is absent",
    rows: () => [withModel(PLANNER, model(secret("uncomparable-provider"), 7))], expected: HOST_FAILED },
  { name: "host-read-failed when the reviewer model is uncomparable and the planner has no model",
    rows: () => [agentRow(PLANNER), withModel(REVIEWER, model("", "gpt-5"))], expected: HOST_FAILED },
]

const wrap = (fake: FakeContext, agent: unknown): SetupContext =>
  ({ ...(fake.ctx as unknown as Record<string, unknown>), agent }) as unknown as SetupContext

function reading(list: Reader): { calls: Counter; domain: (fake: FakeContext) => unknown } {
  const calls = { count: 0 }
  return { calls, domain: fake => ({ ...fake.ctx.agent, list: () => { calls.count++; return list() } }) }
}

const stock = (fake: FakeContext): unknown => fake.ctx.agent

function registered(fake: FakeContext): Call {
  const tool = fake.tools.get(PLAN_REVIEW_MODELS_TOOL)!
  return async (args, context) => {
    const output = await tool.execute(args, context as Parameters<typeof tool.execute>[1])
    expect(Object.keys(output)).toEqual(["content"])
    expect(typeof output.content).toBe("string")
    return output.content as string
  }
}

async function withTool(domain: (fake: FakeContext) => unknown, run: (call: Call, fake: FakeContext) => Promise<void>): Promise<void> {
  const fake = createFakeContext()
  const cleanup = await registerTools(wrap(fake, domain(fake)))
  try {
    await run(registered(fake), fake)
  } finally {
    await cleanup?.()
  }
}

async function check(list: Reader, caller: unknown = "corvus", args: unknown = checkInput()): Promise<{ raw: string; reads: number }> {
  const host = reading(list)
  let raw = ""
  await withTool(host.domain, async call => { raw = await call(args, as(caller)) })
  return { raw, reads: host.calls.count }
}
const checkRows = (...rows: unknown[]) => check(async () => snapshot(...rows))

describe("plan review models tool: registration", () => {
  test("is registered last among nine tools through the one transform, without a host read", async () => {
    const host = reading(async () => snapshot(...good()))
    await withTool(host.domain, async (_call, fake) => {
      const names = [...fake.tools.keys()]
      expect(fake.registrations.map(registration => registration.kind)).toEqual(["tool.transform"])
      expect(names).toHaveLength(9)
      expect(names.at(-1)).toBe(PLAN_REVIEW_MODELS_TOOL)
      expect(names.slice(0, -1).every(name => name.startsWith("corvus_review_"))).toBe(true)
      expect(PLAN_REVIEW_MODELS_TOOL.startsWith("corvus_review_")).toBe(false)
      fake.replay()
      fake.replay()
      expect([...fake.tools.keys()]).toEqual(names)
      expect(host.calls.count).toBe(0)
    })
  })

  test("the whole plugin setup and its reload replay read nothing from the host", async () => {
    const fake = createFakeContext()
    const host = reading(async () => snapshot(...good()))
    const cleanup = await plugin.setup(wrap(fake, host.domain(fake)))
    try {
      fake.replay()
      expect(host.calls.count).toBe(0)
      expect([...fake.tools.keys()].at(-1)).toBe(PLAN_REVIEW_MODELS_TOOL)
      expect(fake.tools.size).toBe(9)
      expectResult(await registered(fake)(checkInput(), as("corvus")), CROSS)
      expect(host.calls.count).toBe(1)
    } finally {
      await cleanup()
    }
  })

  test("the definition is the closed single-operation input with the direct-call option", async () => {
    await withTool(stock, async (_call, fake) => {
      const tool = fake.tools.get(PLAN_REVIEW_MODELS_TOOL)!
      expect(tool.name).toBe(PLAN_REVIEW_MODELS_TOOL)
      expect(tool.options).toStrictEqual({ codemode: false })
      expect(tool.input).toStrictEqual({
        type: "object",
        properties: { op: { type: "string", enum: [PLAN_REVIEW_MODELS_OP] } },
        required: ["op"],
        additionalProperties: false,
      })
      expect(structuredClone(tool.input)).toStrictEqual(tool.input)
      expect(typeof tool.description).toBe("string")
      for (const text of [PLANNER, REVIEWER, ...ROSTER, `"${PLAN_REVIEW_MODELS_OP}"`, "review_mode", "cross-model", "same-model", "unverified", "reason"])
        expect(tool.description).toContain(text)
      for (const text of ["_model", "provider/model", "variant"]) expect(tool.description).not.toContain(text)
      expect(typeof tool.execute).toBe("function")
    })
  })

  test("every admitted call reads the host once and reports the answer of that call", async () => {
    let rows = good
    const host = reading(async () => snapshot(...rows()))
    await withTool(host.domain, async call => {
      expect(host.calls.count).toBe(0)
      expectResult(await call(checkInput(), as("corvus")), CROSS)
      expect(host.calls.count).toBe(1)
      rows = () => [agentRow(PLANNER), agentRow(REVIEWER)]
      expectResult(await call(checkInput(), as("corvus-auto")), SAME)
      expect(host.calls.count).toBe(2)
      expectResult(await call(checkInput(), as("unknown")), REJECTED)
      expectResult(await call({}, as("corvus")), INVALID)
      expect(host.calls.count).toBe(2)
      rows = good
      expectResult(await call(checkInput(), as("corvus")), CROSS)
      expect(host.calls.count).toBe(3)
    })
  })
})

describe("plan review models tool: caller identity", () => {
  test("every registered agent outside the roster is rejected before any host read", async () => {
    const host = reading(async () => snapshot(...good()))
    await withTool(host.domain, async (call, fake) => {
      const cleanup = await registerAgents(fake.ctx)
      try {
        const ids = [...fake.agents.keys()]
        for (const id of [...ROSTER, PLANNER, REVIEWER, LIGHT]) expect(ids).toContain(id)
        const others = ids.filter(id => !ROSTER.includes(id))
        expect(others).toHaveLength(ids.length - ROSTER.length)
        for (const id of others) expectResult(await call(checkInput(), as(id)), REJECTED)
        expect(host.calls.count).toBe(0)
      } finally {
        await cleanup?.()
      }
    })
  })

  test("unknown, empty, missing and non-string identities are rejected before any host read", async () => {
    const host = reading(async () => snapshot(...good()))
    await withTool(host.domain, async call => {
      const identities: unknown[] = [
        "unknown", "", " ", "Corvus", "CORVUS", " corvus", "corvus ", "corvus\n", "corvus,corvus-auto", "corvus-auto-2", "auto",
        undefined, null, 0, 7, true, {}, [], ["corvus"], { agent: "corvus" }, { id: "corvus" },
        { toString: () => "corvus" }, { valueOf: () => "corvus-auto" }, new String("corvus"), Symbol("corvus"), () => "corvus",
      ]
      for (const identity of identities) expectResult(await call(checkInput(), as(identity)), REJECTED)
      for (const context of [undefined, null, {}, { caller: "corvus" }, { agentID: "corvus" }, { session: { agent: "corvus" } }, "corvus"])
        expectResult(await call(checkInput(), context), REJECTED)
      expect(host.calls.count).toBe(0)
    })
  })

  test("arguments cannot supply the caller identity", async () => {
    const host = reading(async () => snapshot(...good()))
    await withTool(host.domain, async call => {
      const spoofs = [
        { op: "check", agent: "corvus" },
        { op: "check", caller: "corvus" },
        { op: "check", ctx: { agent: "corvus" } },
        { op: "check", agent: "corvus-auto", caller: "corvus-auto", ctx: { agent: "corvus-auto" } },
      ]
      for (const args of spoofs) {
        for (const context of [as("unknown"), as("code-explorer"), as(LIGHT), as(""), as(undefined), {}, undefined])
          expectResult(await call(args, context), REJECTED)
        for (const caller of ROSTER) expectResult(await call(args, as(caller)), INVALID)
      }
      expect(host.calls.count).toBe(0)
    })
  })

  test("both roster identities are admitted, with and without a host read API", async () => {
    for (const caller of ROSTER) {
      const read = await check(async () => snapshot(...good()), caller)
      expectResult(read.raw, CROSS)
      expect(read.reads).toBe(1)
      await withTool(stock, async call => expectResult(await call(checkInput(), as(caller)), HOST_FAILED))
    }
  })
})

describe("plan review models tool: host answers", () => {
  test("a host without a usable read API degrades to host-read-failed", async () => {
    const domains: ((fake: FakeContext) => unknown)[] = [
      stock,
      () => undefined,
      () => null,
      () => ({}),
      fake => ({ ...fake.ctx.agent, list: undefined }),
      fake => ({ ...fake.ctx.agent, list: secret("not-a-function") }),
      fake => ({ ...fake.ctx.agent, get: async () => snapshot(...good()) }),
    ]
    for (const domain of domains) await withTool(domain, async call => {
      for (const caller of ROSTER) expectResult(await call(checkInput(), as(caller)), HOST_FAILED)
      expectResult(await call(checkInput(), as("unknown")), REJECTED)
      expectResult(await call({}, as("corvus")), INVALID)
    })
  })

  test("the fixture has the observed host shape and a secret in every field the tool must not read", () => {
    const full = snapshot(...good())
    expect(Object.keys(full).sort()).toEqual(["data", "location"])
    expect(full.data).toHaveLength(25)
    expect(snapshot(withModel(PLANNER, A())).data).toHaveLength(24)
    const rows = full.data as Row[]
    expect(new Set(rows.map(row => row.id)).size).toBe(25)
    expect(rows.findIndex(row => row.id === PLANNER)).toBeGreaterThan(0)
    expect(rows.findIndex(row => row.id === REVIEWER)).toBeLessThan(24)
    for (const row of rows) {
      expect(Object.getPrototypeOf(row)).toBe(Object.prototype)
      expect(Object.keys(row).filter(key => key !== "model").sort()).toEqual(
        ["color", "description", "hidden", "id", "instructions", "mode", "name", "permissions", "request", "system"])
      for (const key of ["description", "permissions", "request", "system", "instructions"])
        expect(JSON.stringify(row[key])).toContain(MARKER)
    }
    expect(JSON.stringify(rows.find(row => row.id === "corvus")!.model)).toContain(MARKER)
    expect(JSON.stringify(full.location)).toContain(MARKER)
  })

  for (const { name, rows, expected } of outcomes) test(`the observed host shape yields ${name}`, async () => {
    for (const caller of ROSTER) {
      const { raw, reads } = await check(async () => snapshot(...rows()), caller)
      expectResult(raw, expected)
      expect(reads).toBe(1)
    }
  })
})

describe("plan review models tool: fail-closed host reads", () => {
  const duplicates: [string, () => Row[]][] = [
    ["planner", () => [withModel(PLANNER, A()), withModel(PLANNER, A()), withModel(REVIEWER, B())]],
    ["reviewer", () => [withModel(PLANNER, A()), withModel(REVIEWER, B()), withModel(REVIEWER, A())]],
    ["both agents", () => [...good(), ...good()]],
    ["planner without models", () => [agentRow(PLANNER), agentRow(PLANNER), agentRow(REVIEWER)]],
    ["planner while the reviewer is absent", () => [withModel(PLANNER, A()), withModel(PLANNER, A())]],
  ]
  for (const [name, rows] of duplicates) test(`duplicate rows for ${name} return only host-read-failed`, async () => {
    const { raw, reads } = await checkRows(...rows())
    expectResult(raw, HOST_FAILED)
    expect(reads).toBe(1)
  })

  test("an accessor in place of a row id or of the row array returns only host-read-failed and is never invoked", async () => {
    const hits = { count: 0 }
    const answers: (() => unknown)[] = [
      () => snapshot(...good(), throwingAccessor(agentRow("ghost"), "id", hits)),
      () => snapshot(throwingAccessor(withModel(PLANNER, A()), "id", hits), withModel(REVIEWER, B())),
      () => snapshot(...good(), accessor(agentRow("ghost"), "id", hits, "ghost")),
      () => throwingAccessor({ location: { directory: secret("location") } }, "data", hits),
      () => accessor({ location: { directory: secret("location") } }, "data", hits, snapshot(...good()).data),
    ]
    for (const build of answers) {
      const { raw, reads } = await check(async () => build())
      expectResult(raw, HOST_FAILED)
      expect(reads).toBe(1)
    }
    expect(hits.count).toBe(0)
  })

  test("a row or row array that throws while it is read returns only host-read-failed", async () => {
    const hits = { count: 0 }
    const trap = <T extends object>(target: T): T =>
      new Proxy(target, { getOwnPropertyDescriptor() { hits.count++; throw new Error(secret("trap")) } })
    const answers: (() => unknown)[] = [
      () => snapshot(trap(withModel(PLANNER, A())), withModel(REVIEWER, B())),
      () => snapshot(...good(), trap(agentRow("ghost"))),
      () => ({ ...snapshot(), data: trap(snapshot(...good()).data) }),
      () => snapshot(withModel(PLANNER, trap(A())), withModel(REVIEWER, B())),
    ]
    for (const build of answers) {
      const before = hits.count
      const { raw, reads } = await check(async () => build())
      expectResult(raw, HOST_FAILED)
      expect(reads).toBe(1)
      expect(hits.count).toBeGreaterThan(before)
    }
  })

  test("a rejected, thrown or shapeless host read returns only host-read-failed and none of its text", async () => {
    const readers: Reader[] = [
      () => Promise.reject(new Error(secret("rejected"))),
      () => Promise.reject(secret("rejected-text")),
      () => Promise.reject({ message: secret("rejected-object"), stack: secret("stack") }),
      () => { throw new Error(secret("thrown")) },
      () => { throw new TypeError(secret("thrown-type")) },
      () => { throw secret("thrown-text") },
      async () => undefined,
      async () => null,
      async () => secret("text-answer"),
      async () => snapshot(...good()).data,
      async () => ({ location: { directory: secret("location") } }),
      async () => ({ ...snapshot(), data: { 0: withModel(PLANNER, A()), 1: withModel(REVIEWER, B()), length: 2 } }),
      async () => snapshot(...good(), null),
      async () => snapshot(...good(), secret("text-row")),
      async () => snapshot(...good(), { ...agentRow("ghost"), id: undefined }),
      async () => snapshot(...good(), { ...agentRow("ghost"), id: 7 }),
    ]
    for (const [index, read] of readers.entries()) for (const caller of ROSTER) {
      const label = `reader ${index} as ${caller}`
      const { raw, reads } = await check(read, caller)
      expectResult(raw, HOST_FAILED, label)
      expect(reads, label).toBe(1)
    }
  })

  test("an inherited model is no model", async () => {
    const inherited = (id: string, value: Row): Row => inheriting({ model: value }, agentRow(id))
    expect(inherited(PLANNER, A()).model).toEqual(A())
    expectResult((await checkRows(inherited(PLANNER, A()), withModel(REVIEWER, B()))).raw, failed("one-model-unset"))
    expectResult((await checkRows(withModel(PLANNER, A()), inherited(REVIEWER, B()))).raw, failed("one-model-unset"))
    expectResult((await checkRows(inherited(PLANNER, A()), inherited(REVIEWER, B()))).raw, SAME)
  })

  test("an accessor in place of a model or model part is host-read-failed, whatever the other row, and is never invoked", async () => {
    const hits = { count: 0 }
    const models: ((id: string) => Row)[] = [
      id => accessor(agentRow(id), "model", hits, A()) as Row,
      id => throwingAccessor(agentRow(id), "model", hits) as Row,
      id => withModel(id, accessor({ id: "claude-sonnet-4" }, "providerID", hits, "anthropic")),
      id => withModel(id, throwingAccessor({ id: "claude-sonnet-4" }, "providerID", hits)),
      id => withModel(id, accessor({ providerID: "anthropic" }, "id", hits, "claude-sonnet-4")),
    ]
    for (const build of models) {
      expectResult((await checkRows(build(PLANNER), withModel(REVIEWER, B()))).raw, HOST_FAILED)
      expectResult((await checkRows(withModel(PLANNER, A()), build(REVIEWER))).raw, HOST_FAILED)
      expectResult((await checkRows(build(PLANNER), build(REVIEWER))).raw, HOST_FAILED)
      expectResult((await checkRows(build(PLANNER), agentRow(REVIEWER))).raw, HOST_FAILED)
      expectResult((await checkRows(build(PLANNER))).raw, HOST_FAILED)
      expectResult((await checkRows(build(REVIEWER))).raw, HOST_FAILED)
    }
    expect(hits.count).toBe(0)
  })

  test("a variant-only difference is same-model and an accessor in place of the variant is never invoked", async () => {
    const hits = { count: 0 }
    const models: (() => Row)[] = [
      () => accessor(B_BARE(), "variant", hits, "high") as Row,
      () => throwingAccessor(B_BARE(), "variant", hits) as Row,
    ]
    for (const build of models) {
      expectResult((await checkRows(withModel(PLANNER, build()), withModel(REVIEWER, B()))).raw, SAME)
      expectResult((await checkRows(withModel(PLANNER, B_BARE()), withModel(REVIEWER, build()))).raw, SAME)
      expectResult((await checkRows(withModel(PLANNER, build()), withModel(REVIEWER, A()))).raw, CROSS)
    }
    expect(hits.count).toBe(0)
  })

  test("an inherited provider or model ID is host-read-failed", async () => {
    const models: (() => Row)[] = [
      () => inheriting({ providerID: "anthropic" }, { id: "claude-sonnet-4" }),
      () => inheriting({ id: "claude-sonnet-4" }, { providerID: "anthropic" }),
      () => inheriting(A(), {}),
    ]
    for (const build of models) {
      expect(build().providerID).toBe("anthropic")
      expect(build().id).toBe("claude-sonnet-4")
      expectResult((await checkRows(withModel(PLANNER, build()), withModel(REVIEWER, B()))).raw, HOST_FAILED)
      expectResult((await checkRows(withModel(PLANNER, A()), withModel(REVIEWER, build()))).raw, HOST_FAILED)
    }
  })

  for (const placement of ["own", "inherited"]) for (const { name, rows, expected } of outcomes)
    test(`${placement} toJSON on the envelope, row array, rows and models changes no byte: ${name}`, async () => {
      const hits = { count: 0 }
      const hook = { toJSON: () => { hits.count++; return secret("toJSON") } }
      const hooked = <T extends object>(value: T): T => placement === "own"
        ? Object.assign(value, hook)
        : Object.setPrototypeOf(value, Object.assign(Object.create(Object.getPrototypeOf(value)), hook))
      const build = (): unknown => {
        const value = snapshot(...rows())
        for (const row of value.data as Row[]) {
          if (typeof row.model === "object" && row.model !== null) hooked(row.model)
          hooked(row)
        }
        hooked(value.data)
        hooked(value.location)
        return hooked(value)
      }
      expect(JSON.stringify(build())).toBe(JSON.stringify(secret("toJSON")))
      hits.count = 0
      const plain = await check(async () => snapshot(...rows()))
      const { raw, reads } = await check(async () => build())
      expect(raw).toBe(plain.raw)
      expectResult(raw, expected)
      expect(reads).toBe(1)
      expect(hits.count).toBe(0)
    })

  test("malformed input from a roster caller is invalid-input before any host read", async () => {
    const host = reading(async () => snapshot(...good()))
    await withTool(host.domain, async call => {
      const inputs = [
        {}, { op: "other" }, { op: "check", extra: 1 }, null, "check", undefined, 0, true, [], ["check"], [{ op: "check" }],
        { op: "" }, { op: "Check" }, { op: " check" }, { op: ["check"] }, { op: { op: "check" } }, { op: null }, { OP: "check" },
        { op: "check", reviewRoot: "" }, { op: "check", agent: "corvus" }, { operation: "check" },
        inheriting({ op: "check" }, {}), accessor({}, "op", { count: 0 }, "check"), new String("check"),
        { op: secret("operation") }, { op: "check", [secret("key")]: secret("value") },
      ]
      for (const input of inputs) for (const caller of ROSTER) expectResult(await call(input, as(caller)), INVALID)
      expect(host.calls.count).toBe(0)
      expectResult(await call(checkInput(), as("corvus")), CROSS)
      expect(host.calls.count).toBe(1)
    })
  })
})

describe("plan review models tool: disclosure", () => {
  let capture: Capture | undefined
  afterEach(() => {
    capture?.restore()
    capture = undefined
  })

  test("every outcome through the registered tool carries no name or secret the host holds", async () => {
    for (const { rows, expected } of outcomes) {
      const answer = snapshot(...rows())
      expect(JSON.stringify(answer)).toContain(MARKER)
      const { raw } = await check(async () => answer)
      expectResult(raw, expected)
      for (const text of [MARKER, "anthropic", "openai", "openstack", "exception", "error", "stack", "_model"]) expect(raw).not.toContain(text)
    }
  })

  for (const [shape, value] of secretShapes()) test(`a ${shape} in any model position, argument or failure message reaches no result and no output line`, async () => {
    const cases = disclosureCases(fixtures, value)
    expect(new Set(cases.map(item => item.expected))).toEqual(new Set(CLOSED_SET))
    let read: Reader = () => undefined
    const host = reading(() => read())
    await withTool(host.domain, async call => {
      capture = captureOutput()
      const { lines } = capture
      const settled: PromiseSettledResult<string>[] = []
      for (const item of cases) {
        read = item.read
        settled.push(await settle(() => call(item.input ?? checkInput(), as(item.caller ?? "corvus"))))
      }
      capture.restore()
      for (const [index, result] of settled.entries()) {
        expect(result.status, cases[index].name).toBe("fulfilled")
        const raw = (result as PromiseFulfilledResult<string>).value
        expectResult(raw, cases[index].expected, cases[index].name)
        expect(raw.includes(value), cases[index].name).toBe(false)
      }
      expect(lines.filter(line => line.includes(value))).toEqual([])
      expect(lines).toEqual([])
      expect(host.calls.count).toBe(cases.filter(item => item.input === undefined && item.caller === undefined).length)
    })
  })
})

describe("plan review models tool: permission rules", () => {
  const corpus = loadAgents(agentDir)
  const effects: [string, "allow" | "deny"][] = [["corvus", "allow"], ["corvus-auto", "allow"], [LIGHT, "deny"]]

  test("authored rules admit the tool for both orchestrators and deny it for the light orchestrator", () => {
    for (const [name, effect] of effects)
      expect(evaluateRules(toV2Permissions(corpus[name].permission), PLAN_REVIEW_MODELS_TOOL, "*")).toBe(effect)
  })

  test("host-registered rules give the same three answers", async () => {
    const fake = createFakeContext()
    const cleanup = await registerAgents(fake.ctx)
    try {
      for (const [name, effect] of effects)
        expect(evaluateRules(fake.agents.get(name)!.permissions, PLAN_REVIEW_MODELS_TOOL, "*")).toBe(effect)
    } finally {
      await cleanup?.()
    }
  })

  test("the permission hook denies the tool for the light orchestrator and leaves both orchestrators untouched", async () => {
    const fake = createFakeContext(process.cwd())
    const cleanup = await enforceProtected(fake.ctx)
    try {
      for (const resources of [["*"], []]) for (const effect of ["allow", "ask"] as const) {
        expect((await fake.evaluate({ agent: LIGHT, action: PLAN_REVIEW_MODELS_TOOL, resources, effect })).effect).toBe("deny")
        for (const agent of ROSTER)
          expect((await fake.evaluate({ agent, action: PLAN_REVIEW_MODELS_TOOL, resources, effect })).effect).toBe(effect)
      }
    } finally {
      await cleanup?.()
    }
  })

  test("no agent frontmatter names the tool", () => {
    expect(Object.keys(corpus).length).toBeGreaterThan(0)
    for (const config of Object.values(corpus)) {
      expect(Object.hasOwn(config.permission ?? {}, PLAN_REVIEW_MODELS_TOOL)).toBe(false)
      expect(toV2Permissions(config.permission).some(rule => rule.action === PLAN_REVIEW_MODELS_TOOL)).toBe(false)
    }
  })
})
