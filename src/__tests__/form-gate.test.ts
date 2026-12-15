import { describe, expect, test } from "bun:test"
import { createFormGateExecutor, validateGateAnswers, type GateField } from "../v2/form-gate"
import { registerTools } from "../v2/register-tools"
import { createFakeContext, FAKE_DIRECTORY } from "./fake-context"

const asCleanup = (cleanup: Awaited<ReturnType<typeof registerTools>>) => {
  if (typeof cleanup !== "function") throw new Error("Expected cleanup")
  return cleanup
}

const waitFor = async (predicate: () => boolean, timeoutMs = 1000) => {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const call = async (
  fake: ReturnType<typeof createFakeContext>,
  args: unknown,
  agent: unknown,
  sessionID: unknown = "ses_a",
) => {
  const tool = fake.tools.get("corvus_phase_gate")!
  const output = await tool.execute(args, { agent, sessionID } as Parameters<typeof tool.execute>[1])
  return JSON.parse(output.content as string)
}

const gateFields = [
  { key: "decision", type: "string", required: true, options: [{ value: "start", label: "Start" }, { value: "changes", label: "Changes" }] },
  { key: "detail", type: "string", when: [{ key: "decision", op: "eq", value: "changes" }] },
]

describe("corvus_phase_gate", () => {
  test("registers one V2-only tool in the existing tool transform with a closed schema", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await registerTools(fake.ctx))
    try {
      expect(fake.registrations.map((registration) => registration.kind)).toEqual(["tool.transform"])
      expect([...fake.tools.keys()]).toContain("corvus_phase_gate")
      const tool = fake.tools.get("corvus_phase_gate")!
      expect(tool.options).toEqual({ codemode: false })
      expect(tool.input).toMatchObject({
        type: "object",
        properties: {
          op: { type: "string", enum: ["ask", "decide"] },
          title: { type: "string" },
          metadata: { type: "object" },
          fields: { type: "array" },
          mode: { type: "string", enum: ["interactive", "autonomous"] },
          reviewStatus: { type: "string", enum: ["OK", "REJECT", "STALLED"] },
          answer: { type: "string" },
        },
        required: ["op"],
        additionalProperties: false,
      })
      for (const combinator of ["oneOf", "anyOf", "allOf"]) expect(tool.input).not.toHaveProperty(combinator)
      expect(tool.description).toContain("host forms")
      expect(tool.description).toContain("Start Implementation")
      expect(tool.description).toContain("form.replied/form.cancelled")
    } finally {
      await cleanup()
    }
  })

  test("enforces caller policy on every invocation and fails closed", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await registerTools(fake.ctx))
    try {
      const askArgs = { op: "ask", title: "Gate", fields: [{ key: "decision", type: "string", required: true }] }
      const decideArgs = { op: "decide", mode: "interactive", reviewStatus: "OK", answer: "start" }
      const askRejected = { status: "unavailable", reason: "caller-not-allowed" }
      const decideRejected = { authorize: false, reason: "caller-not-allowed" }
      for (const agent of ["corvus-auto", "corvus-review", "corvus-review-auto", "code-quality", "unknown", "", undefined, null, { agent: "corvus" }]) {
        expect(await call(fake, askArgs, agent)).toEqual(askRejected)
      }
      for (const agent of ["corvus-review", "corvus-review-auto", "code-quality", "unknown", "", undefined, null, { agent: "corvus" }]) {
        expect(await call(fake, decideArgs, agent)).toEqual(decideRejected)
      }
      const tool = fake.tools.get("corvus_phase_gate")!
      const missing = await tool.execute(askArgs, undefined as unknown as Parameters<typeof tool.execute>[1])
      expect(JSON.parse(missing.content as string)).toEqual(askRejected)
      const spoofed = await tool.execute({ ...askArgs, agent: "corvus", caller: "corvus" }, { agent: "corvus-auto" } as Parameters<typeof tool.execute>[1])
      expect(JSON.parse(spoofed.content as string)).toEqual(askRejected)
      expect(fake.forms.size).toBe(0)
      expect(fake.formCalls).toEqual([])
      expect(fake.eventSubscriptions).toEqual([])
      expect(await call(fake, decideArgs, "corvus")).toEqual({ authorize: true, reason: "explicit-start" })
      expect(await call(fake, { op: "decide", mode: "autonomous", reviewStatus: "OK" }, "corvus-auto")).toEqual({ authorize: true, reason: "autonomous-ok" })
    } finally {
      await cleanup()
    }
  })

  test("ask round-trips a validated answer, correlates by session and form, and aborts its subscription", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await registerTools(fake.ctx))
    try {
      const pending = call(fake, { op: "ask", title: "Reviewed Implementation Plan", fields: gateFields }, "corvus", "ses_a")
      await waitFor(() => fake.forms.size === 1)
      const form = [...fake.forms.values()][0]
      expect(fake.eventSubscriptions).toHaveLength(1)
      expect(fake.eventSubscriptions[0].types).toEqual(["form.replied", "form.cancelled"])
      expect(fake.formCalls.slice(0, 2).map((entry) => entry.method)).toEqual(["create", "get"])
      fake.emitEvent({ type: "form.replied", data: { id: form.id, sessionID: "ses_b", answer: { decision: "start" } } })
      fake.emitEvent({ type: "form.replied", data: { id: "form_other", sessionID: "ses_a", answer: { decision: "start" } } })
      await fake.replyForm(form.id, { decision: "start" })
      expect(await pending).toEqual({ status: "answered", answers: { decision: "start" } })
      expect(fake.eventSubscriptions[0].closed).toBe(true)
    } finally {
      await cleanup()
    }
  })

  test("ask cancellation returns cancelled and never authorizes", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await registerTools(fake.ctx))
    try {
      const pending = call(fake, { op: "ask", title: "Gate", fields: [{ key: "decision", type: "string", required: true }] }, "corvus", "ses_a")
      await waitFor(() => fake.forms.size === 1)
      const form = [...fake.forms.values()][0]
      await fake.cancelForm(form.id, "user cancelled")
      expect(await pending).toEqual({ status: "cancelled", reason: "form-cancelled" })
      expect(fake.eventSubscriptions[0].closed).toBe(true)
      expect(await call(fake, { op: "decide", mode: "interactive", reviewStatus: "OK", answer: "cancelled" }, "corvus"))
        .toEqual({ authorize: false, reason: "cancelled" })
    } finally {
      await cleanup()
    }
  })

  test("ask rejects unknown, missing, inactive, and malformed answers without authorizing", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await registerTools(fake.ctx))
    try {
      const fields = [
        ...gateFields,
        { key: "count", type: "integer", minimum: 1 },
      ]
      for (const answer of [
        { decision: "bogus" },
        { decision: "start", extra: "x" },
        {},
        { decision: "start", detail: "inactive" },
        { decision: "start", count: 1.5 },
        { decision: "start", count: 0 },
      ]) {
        const pending = call(fake, { op: "ask", title: "Gate", fields }, "corvus", "ses_a")
        await waitFor(() => [...fake.forms.values()].some((form) => form.state.status === "pending"))
        const form = [...fake.forms.values()].find((candidate) => candidate.state.status === "pending")!
        await fake.replyForm(form.id, answer)
        expect(await pending).toEqual({ status: "invalid", reason: "invalid-answers" })
      }
      const pending = call(fake, { op: "ask", title: "Gate", fields }, "corvus", "ses_a")
      await waitFor(() => [...fake.forms.values()].some((form) => form.state.status === "pending"))
      const form = [...fake.forms.values()].find((candidate) => candidate.state.status === "pending")!
      await fake.replyForm(form.id, { decision: "changes", detail: "fix", count: 2 })
      expect(await pending).toEqual({ status: "answered", answers: { decision: "changes", detail: "fix", count: 2 } })
    } finally {
      await cleanup()
    }
  })

  test("ask reconciles a missed reply event by polling form state", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await registerTools(fake.ctx))
    try {
      fake.state.onFormCreate = (form) => {
        form.state = { status: "answered", answer: { decision: "start" } }
      }
      const result = await call(fake, { op: "ask", title: "Gate", fields: [{ key: "decision", type: "string", required: true }] }, "corvus", "ses_a")
      expect(result).toEqual({ status: "answered", answers: { decision: "start" } })
      expect(fake.eventSubscriptions[0].closed).toBe(true)
    } finally {
      await cleanup()
    }
  })

  test("ask buffers a reply event emitted before create resolves", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await registerTools(fake.ctx))
    try {
      fake.state.onFormCreate = (form) => {
        fake.emitEvent({ type: "form.replied", data: { id: form.id, sessionID: form.sessionID, answer: { decision: "start" } } })
      }
      const result = await call(fake, { op: "ask", title: "Gate", fields: [{ key: "decision", type: "string", required: true }] }, "corvus", "ses_a")
      expect(result).toEqual({ status: "answered", answers: { decision: "start" } })
    } finally {
      await cleanup()
    }
  })

  test("ask polls form state when events are suppressed", async () => {
    const fake = createFakeContext()
    const gate = createFormGateExecutor({
      getFormApi: () => fake.ctx.session.form,
      getEventApi: () => fake.ctx.event,
      pollIntervalMs: 5,
    })
    try {
      fake.state.suppressFormEvents = true
      const pending = gate.ask({ op: "ask", title: "Gate", fields: [{ key: "decision", type: "string", required: true }] }, "ses_a")
      await waitFor(() => fake.forms.size === 1)
      const form = [...fake.forms.values()][0]
      await fake.replyForm(form.id, { decision: "start" })
      expect(await pending).toEqual({ status: "answered", answers: { decision: "start" } })
    } finally {
      gate.dispose()
    }
  })

  test("ask signals fallback when forms or events are unavailable or creation fails", async () => {
    const fields = [{ key: "decision", type: "string", required: true }]
    const missingForms = createFakeContext(FAKE_DIRECTORY, { forms: false })
    const cleanupMissingForms = asCleanup(await registerTools(missingForms.ctx))
    try {
      expect(await call(missingForms, { op: "ask", title: "Gate", fields }, "corvus", "ses_a"))
        .toEqual({ status: "fallback", reason: "forms-unavailable" })
      expect(missingForms.formCalls).toEqual([])
    } finally {
      await cleanupMissingForms()
    }
    const missingEvents = createFakeContext(FAKE_DIRECTORY, { events: false })
    const cleanupMissingEvents = asCleanup(await registerTools(missingEvents.ctx))
    try {
      expect(await call(missingEvents, { op: "ask", title: "Gate", fields }, "corvus", "ses_a"))
        .toEqual({ status: "fallback", reason: "events-unavailable" })
      expect(missingEvents.formCalls).toEqual([])
    } finally {
      await cleanupMissingEvents()
    }
    const failing = createFakeContext()
    const cleanupFailing = asCleanup(await registerTools(failing.ctx))
    try {
      failing.state.formsFail = true
      expect(await call(failing, { op: "ask", title: "Gate", fields }, "corvus", "ses_a"))
        .toEqual({ status: "fallback", reason: "form-create-failed" })
      expect(failing.eventSubscriptions).toHaveLength(1)
      expect(failing.eventSubscriptions[0].closed).toBe(true)
      failing.state.formsFail = false
      failing.state.eventsFail = true
      expect(await call(failing, { op: "ask", title: "Gate", fields }, "corvus", "ses_a"))
        .toEqual({ status: "fallback", reason: "events-unavailable" })
    } finally {
      await cleanupFailing()
    }
  })

  test("decide enforces interactive explicit start, autonomous OK-only approval, and stalled rejection", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await registerTools(fake.ctx))
    try {
      const cases: [Record<string, unknown>, { authorize: boolean; reason: string }][] = [
        [{ mode: "interactive", reviewStatus: "OK", answer: "start" }, { authorize: true, reason: "explicit-start" }],
        [{ mode: "interactive", reviewStatus: "OK" }, { authorize: false, reason: "approval-required" }],
        [{ mode: "interactive", reviewStatus: "OK", answer: "changes" }, { authorize: false, reason: "changes-requested" }],
        [{ mode: "interactive", reviewStatus: "OK", answer: "override" }, { authorize: false, reason: "depth-override" }],
        [{ mode: "interactive", reviewStatus: "OK", answer: "cancelled" }, { authorize: false, reason: "cancelled" }],
        [{ mode: "interactive", reviewStatus: "OK", answer: "bogus" }, { authorize: false, reason: "invalid-answer" }],
        [{ mode: "interactive", reviewStatus: "REJECT", answer: "start" }, { authorize: false, reason: "review-rejected" }],
        [{ mode: "interactive", reviewStatus: "STALLED", answer: "start" }, { authorize: false, reason: "stalled-review" }],
        [{ mode: "autonomous", reviewStatus: "OK" }, { authorize: true, reason: "autonomous-ok" }],
        [{ mode: "autonomous", reviewStatus: "OK", answer: "start" }, { authorize: true, reason: "autonomous-ok" }],
        [{ mode: "autonomous", reviewStatus: "OK", answer: "cancelled" }, { authorize: false, reason: "cancelled" }],
        [{ mode: "autonomous", reviewStatus: "OK", answer: "changes" }, { authorize: false, reason: "changes-requested" }],
        [{ mode: "autonomous", reviewStatus: "REJECT" }, { authorize: false, reason: "review-rejected" }],
        [{ mode: "autonomous", reviewStatus: "STALLED" }, { authorize: false, reason: "stalled-review" }],
      ]
      for (const [args, expected] of cases) {
        expect(await call(fake, { op: "decide", ...args }, "corvus")).toEqual(expected)
        expect(await call(fake, { op: "decide", ...args }, "corvus-auto")).toEqual(expected)
      }
      for (const args of [
        { op: "decide" },
        { op: "decide", mode: "interactive" },
        { op: "decide", reviewStatus: "OK" },
        { op: "decide", mode: "bogus", reviewStatus: "OK" },
        { op: "decide", mode: "interactive", reviewStatus: "OK", title: "cross-op" },
        { op: "decide", mode: "interactive", reviewStatus: "OK", fields: [] },
      ]) {
        expect(await call(fake, args, "corvus")).toEqual({ authorize: false, reason: "invalid-arguments" })
      }
      expect(fake.forms.size).toBe(0)
      expect(fake.formCalls).toEqual([])
      expect(fake.eventSubscriptions).toEqual([])
    } finally {
      await cleanup()
    }
  })

  test("ask rejects malformed arguments and missing session without creating a form", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await registerTools(fake.ctx))
    try {
      for (const args of [
        { op: "ask" },
        { op: "ask", title: "Gate" },
        { op: "ask", fields: [{ key: "decision", type: "string" }] },
        { op: "ask", title: "Gate", fields: [] },
        { op: "ask", title: "Gate", fields: [{ key: "decision", type: "string" }, { key: "decision", type: "string" }] },
        { op: "ask", title: "Gate", fields: [{ key: "decision", type: "multiselect" }] },
        { op: "ask", title: "Gate", fields: [{ key: "decision", type: "external" }] },
        { op: "ask", title: "Gate", fields: [{ key: "decision", type: "string" }], mode: "interactive" },
        { op: "ask", title: "Gate", fields: [{ key: "decision", type: "string" }], extra: true },
      ]) {
        expect(await call(fake, args, "corvus", "ses_a")).toEqual({ status: "unavailable", reason: "invalid-arguments" })
      }
      expect(await call(fake, { op: "ask", title: "Gate", fields: [{ key: "decision", type: "string" }] }, "corvus", ""))
        .toEqual({ status: "unavailable", reason: "missing-session" })
      expect(fake.forms.size).toBe(0)
      expect(fake.formCalls).toEqual([])
      expect(fake.eventSubscriptions).toEqual([])
    } finally {
      await cleanup()
    }
  })

  test("dispose aborts an in-flight ask subscription and resolves unavailable", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await registerTools(fake.ctx))
    try {
      const pending = call(fake, { op: "ask", title: "Gate", fields: [{ key: "decision", type: "string", required: true }] }, "corvus", "ses_a")
      await waitFor(() => fake.forms.size === 1)
      expect(fake.eventSubscriptions).toHaveLength(1)
      expect(fake.eventSubscriptions[0].closed).toBe(false)
      await cleanup()
      expect(await pending).toEqual({ status: "unavailable", reason: "disposed" })
      expect(fake.eventSubscriptions[0].closed).toBe(true)
    } finally {
      await cleanup()
    }
  })

  test("replay and cleanup keep one tool and remove it after disposal", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await registerTools(fake.ctx))
    fake.replay()
    fake.replay()
    expect([...fake.tools.keys()].filter((name) => name === "corvus_phase_gate")).toHaveLength(1)
    await cleanup()
    expect(fake.registrations.every((registration) => registration.disposed)).toBe(true)
    fake.tools.clear()
    fake.replay()
    expect(fake.tools.size).toBe(0)
  })

  test("validateGateAnswers rejects unknown, inactive, missing required, and unacknowledged external answers", () => {
    const fields: GateField[] = [
      { key: "decision", type: "string", required: true, options: [{ value: "start", label: "Start" }, { value: "changes", label: "Changes" }] },
      { key: "detail", type: "string", when: [{ key: "decision", op: "eq", value: "changes" }] },
      { key: "external", type: "external", url: "https://example.com" },
    ]
    expect(validateGateAnswers(fields, { decision: "start", external: true })).toEqual({ decision: "start", external: true })
    expect(validateGateAnswers(fields, { decision: "changes", detail: "fix", external: true })).toEqual({ decision: "changes", detail: "fix", external: true })
    expect(validateGateAnswers(fields, { decision: "start" })).toBeUndefined()
    expect(validateGateAnswers(fields, { decision: "start", detail: "inactive", external: true })).toBeUndefined()
    expect(validateGateAnswers(fields, { decision: "start", external: "x" })).toBeUndefined()
    expect(validateGateAnswers(fields, { decision: "bogus", external: true })).toBeUndefined()
    expect(validateGateAnswers(fields, { external: true })).toBeUndefined()
  })

  test("validateGateAnswers treats unanswered referenced fields as false for both eq and neq", () => {
    const fields: GateField[] = [
      { key: "mode", type: "string", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] },
      { key: "detail", type: "string", required: true, when: [{ key: "mode", op: "neq", value: "a" }] },
    ]
    expect(validateGateAnswers(fields, {})).toEqual({})
    expect(validateGateAnswers(fields, { mode: "a" })).toEqual({ mode: "a" })
    expect(validateGateAnswers(fields, { mode: "b" })).toBeUndefined()
    expect(validateGateAnswers(fields, { mode: "b", detail: "fix" })).toEqual({ mode: "b", detail: "fix" })
    expect(validateGateAnswers(fields, { detail: "fix" })).toBeUndefined()
  })

  test("validateGateAnswers matches multiselect eq as includes and neq as excludes", () => {
    const fields: GateField[] = [
      { key: "tags", type: "multiselect", options: [{ value: "x", label: "X" }, { value: "y", label: "Y" }] },
      { key: "detail", type: "string", when: [{ key: "tags", op: "eq", value: "x" }] },
      { key: "other", type: "string", when: [{ key: "tags", op: "neq", value: "x" }] },
    ]
    expect(validateGateAnswers(fields, { tags: ["x"], detail: "d" })).toEqual({ tags: ["x"], detail: "d" })
    expect(validateGateAnswers(fields, { tags: ["x", "y"], detail: "d" })).toEqual({ tags: ["x", "y"], detail: "d" })
    expect(validateGateAnswers(fields, { tags: ["x"], other: "o" })).toBeUndefined()
    expect(validateGateAnswers(fields, { tags: ["y"], other: "o" })).toEqual({ tags: ["y"], other: "o" })
    expect(validateGateAnswers(fields, { tags: ["y"], detail: "d" })).toBeUndefined()
    expect(validateGateAnswers(fields, { tags: [], other: "o" })).toEqual({ tags: [], other: "o" })
    expect(validateGateAnswers(fields, { tags: [], detail: "d" })).toBeUndefined()
    expect(validateGateAnswers(fields, { tags: ["x", "y"], other: "o" })).toBeUndefined()
  })

  test("validateGateAnswers uses strict scalar equality and inequality", () => {
    const fields: GateField[] = [
      { key: "flag", type: "boolean" },
      { key: "count", type: "number" },
      { key: "flagNote", type: "string", when: [{ key: "flag", op: "eq", value: true }] },
      { key: "countNote", type: "string", when: [{ key: "count", op: "neq", value: 1 }] },
    ]
    expect(validateGateAnswers(fields, { flag: true, flagNote: "on" })).toEqual({ flag: true, flagNote: "on" })
    expect(validateGateAnswers(fields, { flag: false, flagNote: "on" })).toBeUndefined()
    expect(validateGateAnswers(fields, { flag: false })).toEqual({ flag: false })
    expect(validateGateAnswers(fields, { count: 1, countNote: "n" })).toBeUndefined()
    expect(validateGateAnswers(fields, { count: 2, countNote: "n" })).toEqual({ count: 2, countNote: "n" })
    expect(validateGateAnswers(fields, { count: 1 })).toEqual({ count: 1 })
  })

  test("validateGateAnswers treats hidden fields as active and validates supplied answers", () => {
    const fields: GateField[] = [
      { key: "token", type: "string", hidden: true, required: true },
      { key: "note", type: "string", hidden: true },
    ]
    expect(validateGateAnswers(fields, {})).toBeUndefined()
    expect(validateGateAnswers(fields, { token: "t" })).toEqual({ token: "t" })
    expect(validateGateAnswers(fields, { token: "t", note: "n" })).toEqual({ token: "t", note: "n" })
    expect(validateGateAnswers(fields, { token: 1 })).toBeUndefined()
    expect(validateGateAnswers(fields, { token: "" })).toBeUndefined()
    const conditional: GateField[] = [
      { key: "mode", type: "string" },
      { key: "secret", type: "string", hidden: true, required: true, when: [{ key: "mode", op: "eq", value: "a" }] },
    ]
    expect(validateGateAnswers(conditional, { mode: "b" })).toEqual({ mode: "b" })
    expect(validateGateAnswers(conditional, { mode: "a" })).toBeUndefined()
    expect(validateGateAnswers(conditional, { mode: "a", secret: "s" })).toEqual({ mode: "a", secret: "s" })
  })

  test("ask rejects invalid field conditions: ordering, value types, and closed options", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await registerTools(fake.ctx))
    try {
      const invalidFields = [
        [{ key: "detail", type: "string", when: [{ key: "decision", op: "eq", value: "start" }] }, { key: "decision", type: "string" }],
        [{ key: "detail", type: "string", when: [{ key: "missing", op: "eq", value: "start" }] }],
        [{ key: "flag", type: "boolean" }, { key: "detail", type: "string", when: [{ key: "flag", op: "eq", value: "true" }] }],
        [{ key: "count", type: "number" }, { key: "detail", type: "string", when: [{ key: "count", op: "eq", value: "1" }] }],
        [{ key: "decision", type: "string" }, { key: "detail", type: "string", when: [{ key: "decision", op: "eq", value: 1 }] }],
        [{ key: "decision", type: "string", options: [{ value: "start", label: "Start" }] }, { key: "detail", type: "string", when: [{ key: "decision", op: "eq", value: "other" }] }],
        [{ key: "tags", type: "multiselect", options: [{ value: "x", label: "X" }] }, { key: "detail", type: "string", when: [{ key: "tags", op: "eq", value: "y" }] }],
        [{ key: "ext", type: "external", url: "https://example.com" }, { key: "detail", type: "string", when: [{ key: "ext", op: "eq", value: "x" }] }],
      ]
      for (const fields of invalidFields) {
        expect(await call(fake, { op: "ask", title: "Gate", fields }, "corvus", "ses_a"))
          .toEqual({ status: "unavailable", reason: "invalid-arguments" })
      }
      expect(fake.forms.size).toBe(0)
      expect(fake.formCalls).toEqual([])
      expect(fake.eventSubscriptions).toEqual([])
      const pending = call(fake, {
        op: "ask",
        title: "Gate",
        fields: [
          { key: "decision", type: "string", options: [{ value: "start", label: "Start" }], custom: true },
          { key: "detail", type: "string", when: [{ key: "decision", op: "eq", value: "other" }] },
        ],
      }, "corvus", "ses_a")
      await waitFor(() => fake.forms.size === 1)
      const form = [...fake.forms.values()][0]
      await fake.cancelForm(form.id, "done")
      expect(await pending).toEqual({ status: "cancelled", reason: "form-cancelled" })
    } finally {
      await cleanup()
    }
  })
})
