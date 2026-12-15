import { describe, expect, test } from "bun:test"
import { PHASE_STATE_KEY } from "../v2/phase-state"
import { registerTools } from "../v2/register-tools"
import { createFakeContext, FAKE_DIRECTORY } from "./fake-context"

const asCleanup = (cleanup: Awaited<ReturnType<typeof registerTools>>) => {
  if (typeof cleanup !== "function") throw new Error("Expected cleanup")
  return cleanup
}

const state = {
  phase: "Phase 2",
  task: "T5",
  planPath: ".corvus/tasks/opencode-2.5.1-p0-p1/PLAN.md",
  requirements: ["R1", "R2", "R7"],
}

const call = async (
  fake: ReturnType<typeof createFakeContext>,
  args: unknown,
  agent: unknown,
  sessionID: unknown = "ses_a",
) => {
  const tool = fake.tools.get("corvus_phase_state")!
  const output = await tool.execute(args, { agent, sessionID } as Parameters<typeof tool.execute>[1])
  return JSON.parse(output.content as string)
}

describe("corvus_phase_state", () => {
  test("registers one V2-only tool in the existing tool transform with a closed schema", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await registerTools(fake.ctx))
    try {
      expect(fake.registrations.map((registration) => registration.kind)).toEqual(["tool.transform"])
      expect([...fake.tools.keys()]).toContain("corvus_phase_state")
      const tool = fake.tools.get("corvus_phase_state")!
      expect(tool.options).toEqual({ codemode: false })
      expect(tool.input).toMatchObject({
        type: "object",
        properties: {
          op: { type: "string", enum: ["get", "set", "clear"] },
          phase: { type: "string" },
          task: { type: "string" },
          planPath: { type: "string" },
          requirements: { type: "array", items: { type: "string" } },
        },
        required: ["op"],
        additionalProperties: false,
      })
      expect(tool.description).toContain("session-isolated")
      expect(tool.description).toContain("persisted:false")
    } finally {
      await cleanup()
    }
  })

  test("enforces caller policy on every invocation and fails closed", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await registerTools(fake.ctx))
    try {
      const rejected = { persisted: false, state: null, reason: "caller-not-allowed" }
      for (const agent of ["corvus-review", "corvus-review-auto", "code-quality", "unknown", "", undefined, null, { agent: "corvus" }]) {
        expect(await call(fake, { op: "get" }, agent)).toEqual(rejected)
        expect(await call(fake, { op: "set", ...state }, agent)).toEqual(rejected)
        expect(await call(fake, { op: "clear" }, agent)).toEqual(rejected)
      }
      const tool = fake.tools.get("corvus_phase_state")!
      const missing = await tool.execute({ op: "get" }, undefined as unknown as Parameters<typeof tool.execute>[1])
      expect(JSON.parse(missing.content as string)).toEqual(rejected)
      const spoofed = await tool.execute({ op: "get", agent: "corvus", caller: "corvus" }, { agent: "unknown" } as Parameters<typeof tool.execute>[1])
      expect(JSON.parse(spoofed.content as string)).toEqual(rejected)
      expect(await call(fake, { op: "get" }, "corvus")).toEqual({ persisted: true, state: null })
      expect(await call(fake, { op: "get" }, "corvus-auto")).toEqual({ persisted: true, state: null })
    } finally {
      await cleanup()
    }
  })

  test("persists, replaces, reads and clears state per session while preserving unrelated entries", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await registerTools(fake.ctx))
    try {
      fake.instructionEntries.set("ses_a", new Map([["unrelated.entry", { keep: true }]]))
      expect(await call(fake, { op: "set", ...state }, "corvus", "ses_a")).toEqual({ persisted: true, state })
      expect(await call(fake, { op: "get" }, "corvus-auto", "ses_a")).toEqual({ persisted: true, state })
      expect(await call(fake, { op: "get" }, "corvus", "ses_b")).toEqual({ persisted: true, state: null })
      expect(fake.instructionEntries.get("ses_a")?.get("unrelated.entry")).toEqual({ keep: true })
      expect(fake.instructionEntries.get("ses_a")?.get(PHASE_STATE_KEY)).toEqual(state)
      const replacement = { ...state, phase: "Phase 4", task: "T5", requirements: ["R1"] }
      expect(await call(fake, { op: "set", ...replacement }, "corvus", "ses_a")).toEqual({ persisted: true, state: replacement })
      expect(await call(fake, { op: "get" }, "corvus", "ses_a")).toEqual({ persisted: true, state: replacement })
      expect(await call(fake, { op: "clear" }, "corvus", "ses_a")).toEqual({ persisted: true, state: null })
      expect(await call(fake, { op: "get" }, "corvus", "ses_a")).toEqual({ persisted: true, state: null })
      expect(fake.instructionEntries.get("ses_a")?.get("unrelated.entry")).toEqual({ keep: true })
      expect(fake.instructionEntries.get("ses_a")?.has(PHASE_STATE_KEY)).toBe(false)
    } finally {
      await cleanup()
    }
  })

  test("rejects malformed arguments and malformed stored state without touching unrelated entries", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await registerTools(fake.ctx))
    try {
      fake.instructionEntries.set("ses_a", new Map([["unrelated.entry", { keep: true }]]))
      for (const args of [
        { op: "set" },
        { op: "set", phase: "Phase 2", task: "T5", planPath: ".corvus/tasks/x/PLAN.md" },
        { op: "set", phase: "", task: "T5", planPath: ".corvus/tasks/x/PLAN.md", requirements: [] },
        { op: "set", phase: "Phase 2", task: "T5", planPath: ".corvus/tasks/x/PLAN.md", requirements: [1] },
        { op: "set", phase: "Phase 2", task: "T5", planPath: ".corvus/tasks/x/PLAN.md", requirements: [], extra: true },
        { op: "unknown" },
        {},
      ]) {
        expect(await call(fake, args, "corvus")).toEqual({ persisted: false, state: null, reason: "invalid-arguments" })
      }
      expect(fake.instructionEntries.get("ses_a")?.get("unrelated.entry")).toEqual({ keep: true })
      expect(fake.instructionEntries.get("ses_a")?.has(PHASE_STATE_KEY)).toBe(false)
      fake.instructionEntries.set("ses_a", new Map([[PHASE_STATE_KEY, { bad: true }], ["unrelated.entry", { keep: true }]]))
      expect(await call(fake, { op: "get" }, "corvus")).toEqual({ persisted: true, state: null, reason: "invalid-stored-state" })
      expect(fake.instructionEntries.get("ses_a")?.get("unrelated.entry")).toEqual({ keep: true })
    } finally {
      await cleanup()
    }
  })

  test("reports unavailable instructions when the API is missing or throws and keeps operating", async () => {
    const missing = createFakeContext(FAKE_DIRECTORY, { instructions: false })
    const cleanupMissing = asCleanup(await registerTools(missing.ctx))
    try {
      expect(await call(missing, { op: "get" }, "corvus")).toEqual({ persisted: false, state: null, reason: "instructions-unavailable" })
      expect(await call(missing, { op: "set", ...state }, "corvus")).toEqual({ persisted: false, state: null, reason: "instructions-unavailable" })
      expect(await call(missing, { op: "clear" }, "corvus")).toEqual({ persisted: false, state: null, reason: "instructions-unavailable" })
    } finally {
      await cleanupMissing()
    }
    const failing = createFakeContext()
    const cleanupFailing = asCleanup(await registerTools(failing.ctx))
    try {
      failing.state.instructionsFail = true
      expect(await call(failing, { op: "get" }, "corvus")).toEqual({ persisted: false, state: null, reason: "instructions-unavailable" })
      expect(await call(failing, { op: "set", ...state }, "corvus")).toEqual({ persisted: false, state: null, reason: "instructions-unavailable" })
      expect(await call(failing, { op: "clear" }, "corvus")).toEqual({ persisted: false, state: null, reason: "instructions-unavailable" })
      failing.state.instructionsFail = false
      expect(await call(failing, { op: "set", ...state }, "corvus")).toEqual({ persisted: true, state })
    } finally {
      await cleanupFailing()
    }
  })

  test("stores a reconstructed plan path verbatim without parsing PLAN.md", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await registerTools(fake.ctx))
    try {
      const reconstructed = { phase: "Phase 4", task: "T5", planPath: "/nonexistent/PLAN.md", requirements: ["R1"] }
      expect(await call(fake, { op: "set", ...reconstructed }, "corvus")).toEqual({ persisted: true, state: reconstructed })
      expect(await call(fake, { op: "get" }, "corvus")).toEqual({ persisted: true, state: reconstructed })
    } finally {
      await cleanup()
    }
  })

  test("replay and cleanup keep one tool and remove it after disposal", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await registerTools(fake.ctx))
    fake.replay()
    fake.replay()
    expect([...fake.tools.keys()].filter((name) => name === "corvus_phase_state")).toHaveLength(1)
    await cleanup()
    expect(fake.registrations.every((registration) => registration.disposed)).toBe(true)
    fake.tools.clear()
    fake.replay()
    expect(fake.tools.size).toBe(0)
  })
})
