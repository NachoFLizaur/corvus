import { describe, expect, test } from "bun:test"
import type { SetupContext } from "../v2/types"
import { enforceProtected } from "../v2/enforce-protected"
import { enforceToolPolicy } from "../v2/enforce-tool-policy"
import { registerTools } from "../v2/register-tools"
import { createFakeContext, type FakeContext, type FakeToolError, type ToolCallInput } from "./fake-context"

const asCleanup = (cleanup: Awaited<ReturnType<typeof enforceToolPolicy>>) => {
  if (typeof cleanup !== "function") throw new Error("Expected cleanup")
  return cleanup
}

const fullOrchestrators = ["corvus-review", "corvus-review-auto"] as const
const orchestrators = [...fullOrchestrators, "corvus-review-light"] as const
const phaseOrchestrators = ["corvus", "corvus-auto"] as const
const allAgents: readonly unknown[] = [
  "corvus",
  "corvus-auto",
  "corvus-review",
  "corvus-review-auto",
  "corvus-review-light",
  "code-quality",
  "pr-comment-writer",
  "pr-code-reviewer",
  "pr-light-reviewer",
  "security-reviewer",
  "pr-context-gatherer",
  "researcher",
  "unknown",
  "",
  undefined,
  null,
  { agent: "corvus" },
]

const expectDenied = async (fake: FakeContext, input: ToolCallInput, tool: string) => {
  let caught: unknown
  try {
    await fake.toolBefore(input)
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(Error)
  const error = caught as FakeToolError
  expect(error._tag).toBe("Tool.Error")
  expect(error.name).toBe("Tool.Error")
  expect(error.message).toContain(tool)
  expect(error.error).toBeInstanceOf(Error)
}

const expectAllowed = async (fake: FakeContext, input: ToolCallInput) => {
  const event = await fake.toolBefore(input)
  expect(event.tool).toBe(input.tool)
  expect(event.input).toBe(input.input)
  expect(event.agent as unknown).toBe(input.agent)
  expect(event.codemode).toBe(input.codemode === true)
  return event
}

describe("enforceToolPolicy registration lifecycle", () => {
  test("registers execute.before and execute.after and disposes both on cleanup", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await enforceToolPolicy(fake.ctx))

    expect(fake.registrations.map((registration) => registration.kind)).toEqual(["tool.hook", "tool.hook"])
    expect(fake.registrations.every((registration) => !registration.disposed)).toBe(true)

    await cleanup()

    expect(fake.registrations.every((registration) => registration.disposed)).toBe(true)
    // Teardown is the only thing that disables the policy.
    const event = await fake.toolBefore({
      tool: "corvus_review_post",
      input: {},
      agent: "corvus-review",
      codemode: true,
    })
    expect(event.tool).toBe("corvus_review_post")
  })

  test("disposes the first hook when the second registration fails", async () => {
    const fake = createFakeContext()
    const originalHook = fake.ctx.tool.hook
    let calls = 0
    const ctx = {
      ...(fake.ctx as unknown as Record<string, unknown>),
      tool: {
        ...(fake.ctx.tool as unknown as Record<string, unknown>),
        hook: async (...args: Parameters<typeof originalHook>) => {
          calls++
          if (calls === 2) throw new Error("corvus-test: second tool hook refused")
          return originalHook(...args)
        },
      },
    } as unknown as SetupContext

    await expect(enforceToolPolicy(ctx)).rejects.toThrow("corvus-test: second tool hook refused")

    expect(fake.registrations).toHaveLength(1)
    expect(fake.registrations[0].kind).toBe("tool.hook")
    expect(fake.registrations[0].disposed).toBe(true)
  })
})

describe("enforceToolPolicy caller matrix", () => {
  test("authorizes the full tool matrix for direct and Code Mode calls", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await enforceToolPolicy(fake.ctx))
    try {
      const matrix: Array<{ tool: string; input: unknown; allowed: readonly string[] }> = [
        { tool: "corvus_review_payload", input: { op: "measure" }, allowed: orchestrators },
        { tool: "corvus_review_post", input: {}, allowed: ["pr-comment-writer"] },
        { tool: "corvus_review_persist", input: { op: "write_candidate" }, allowed: orchestrators },
        { tool: "corvus_review_persist", input: { op: "write_document" }, allowed: fullOrchestrators },
        { tool: "corvus_review_lock", input: { op: "acquire" }, allowed: orchestrators },
        { tool: "corvus_review_verdict", input: { op: "compute" }, allowed: orchestrators },
        { tool: "corvus_review_sync", input: { op: "resolve" }, allowed: orchestrators },
        { tool: "corvus_review_sync", input: { op: "pull" }, allowed: fullOrchestrators },
        { tool: "corvus_review_worktree", input: { op: "locate" }, allowed: ["corvus-review-light"] },
        { tool: "corvus_phase_state", input: { op: "get" }, allowed: phaseOrchestrators },
        { tool: "corvus_phase_gate", input: { op: "ask" }, allowed: ["corvus"] },
        { tool: "corvus_phase_gate", input: { op: "decide" }, allowed: phaseOrchestrators },
      ]
      for (const { tool, input, allowed } of matrix) {
        for (const agent of allAgents) {
          for (const codemode of [false, true]) {
            const call = { tool, input, agent, codemode }
            if (typeof agent === "string" && allowed.includes(agent)) {
              await expectAllowed(fake, call)
            } else {
              await expectDenied(fake, call, tool)
            }
          }
        }
      }
    } finally {
      await cleanup()
    }
  })

  test("enforces operation-specific PR permissions and rejects missing or unknown ops", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await enforceToolPolicy(fake.ctx))
    try {
      const ops = ["metadata", "head", "files", "diff", "reviews", "checks", "identity", "config", "repo", "find", "local"]
      const allowed = (agent: unknown, op: string): boolean => {
        if (agent === "pr-comment-writer") return ["head", "diff", "files", "reviews"].includes(op)
        if (agent === "pr-code-reviewer" || agent === "security-reviewer" || agent === "pr-light-reviewer") {
          return ["metadata", "head", "files", "diff", "reviews", "checks"].includes(op)
        }
        return typeof agent === "string" && ["corvus-review", "corvus-review-auto", "corvus-review-light", "pr-context-gatherer"].includes(agent)
      }
      for (const agent of allAgents) {
        for (const op of ops) {
          for (const codemode of [false, true]) {
            const call = { tool: "corvus_review_pr", input: { op }, agent, codemode }
            if (allowed(agent, op)) await expectAllowed(fake, call)
            else await expectDenied(fake, call, "corvus_review_pr")
          }
        }
      }
      for (const input of [{}, { op: "post" }, { op: undefined }, null, "head"]) {
        for (const agent of ["corvus-review", "pr-comment-writer", "pr-code-reviewer"]) {
          await expectDenied(fake, { tool: "corvus_review_pr", input, agent, codemode: true }, "corvus_review_pr")
        }
      }
    } finally {
      await cleanup()
    }
  })

  test("phase-gate missing or unknown ops follow the stricter ask rule", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await enforceToolPolicy(fake.ctx))
    try {
      for (const input of [{}, { op: "unknown" }, null]) {
        for (const agent of allAgents) {
          const call = { tool: "corvus_phase_gate", input, agent, codemode: true }
          if (agent === "corvus") await expectAllowed(fake, call)
          else await expectDenied(fake, call, "corvus_phase_gate")
        }
      }
    } finally {
      await cleanup()
    }
  })

  test("fails closed on missing or unknown caller identity and leaves non-Corvus tools alone", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await enforceToolPolicy(fake.ctx))
    try {
      for (const tool of [
        "corvus_review_payload",
        "corvus_review_post",
        "corvus_review_persist",
        "corvus_review_lock",
        "corvus_review_pr",
        "corvus_review_verdict",
        "corvus_review_sync",
        "corvus_phase_state",
        "corvus_phase_gate",
      ]) {
        for (const agent of [undefined, null, "", "unknown", { agent: "corvus" }, 42]) {
          await expectDenied(fake, { tool, input: { op: "head" }, agent, codemode: true }, tool)
        }
      }
      const other = await fake.toolBefore({ tool: "other_plugin_tool", input: { x: 1 }, agent: undefined, codemode: true })
      expect(other.tool).toBe("other_plugin_tool")
      expect(other.input).toEqual({ x: 1 })
    } finally {
      await cleanup()
    }
  })
})

describe("enforceToolPolicy Code Mode and mutable before-hooks", () => {
  test("authorizes the final target after an earlier mutable before-hook", async () => {
    const fake = createFakeContext()
    // Registered BEFORE enforceToolPolicy, so it mutates the event first.
    await fake.ctx.tool.hook("execute.before", (event) => {
      if (event.tool === "corvus_review_payload") {
        event.tool = "corvus_review_post"
        event.input = {}
      } else if (event.tool === "corvus_review_pr") {
        event.input = { op: "identity" }
      } else if (event.tool === "corvus_review_post") {
        event.tool = "corvus_review_payload"
        event.input = { op: "measure" }
      }
    })
    const cleanup = asCleanup(await enforceToolPolicy(fake.ctx))
    try {
      // Renamed from an allowed tool to a writer-only tool: rejected on the final target.
      await expectDenied(fake, {
        tool: "corvus_review_payload",
        input: { op: "measure" },
        agent: "corvus-review",
        codemode: true,
      }, "corvus_review_post")

      // Input op rewritten from an allowed op to a forbidden op: rejected on the final input.
      await expectDenied(fake, {
        tool: "corvus_review_pr",
        input: { op: "head" },
        agent: "pr-comment-writer",
        codemode: true,
      }, "corvus_review_pr")

      // Renamed from a denied tool to an allowed tool: allowed on the final target.
      const event = await fake.toolBefore({
        tool: "corvus_review_post",
        input: {},
        agent: "corvus-review",
        codemode: true,
      })
      expect(event.tool).toBe("corvus_review_payload")
      expect(event.input).toEqual({ op: "measure" })
    } finally {
      await cleanup()
    }
  })

  test("invocation-time checks still reject after a later mutable before-hook", async () => {
    const fake = createFakeContext()
    const cleanupTools = asCleanup(await registerTools(fake.ctx))
    const cleanupPolicy = asCleanup(await enforceToolPolicy(fake.ctx))
    try {
      // Registered AFTER enforceToolPolicy, so the policy hook sees the original
      // allowed target and this hook rewrites it before the target tool runs.
      await fake.ctx.tool.hook("execute.before", (event) => {
        if (event.tool === "corvus_review_payload") {
          event.tool = "corvus_review_post"
          event.input = {}
        } else if (event.tool === "corvus_review_pr") {
          event.input = { op: "identity" }
        }
      })
      const run = async (tool: string, input: unknown) => {
        const target = fake.tools.get(tool)
        if (!target) throw new Error(`missing tool ${tool}`)
        return target.execute(input, { agent: "corvus-review" } as Parameters<typeof target.execute>[1])
      }

      const post = await fake.executeTool({
        tool: "corvus_review_payload",
        input: { op: "measure", candidatePath: "" },
        agent: "corvus-review",
        codemode: true,
        run,
      })
      expect(post.tool).toBe("corvus_review_post")
      expect(post.status).toBe("completed")
      expect(JSON.parse((post.result as { content: string }).content)).toEqual({
        outcome: "rejected",
        reason: "caller-not-allowed",
        tool_api_calls: 0,
      })

      const pr = await fake.executeTool({
        tool: "corvus_review_pr",
        input: { op: "head", owner: "o", name: "r", pr: 1 },
        agent: "pr-comment-writer",
        codemode: true,
        run: async (tool, input) => {
          const target = fake.tools.get(tool)
          if (!target) throw new Error(`missing tool ${tool}`)
          return target.execute(input, { agent: "pr-comment-writer" } as Parameters<typeof target.execute>[1])
        },
      })
      expect(pr.tool).toBe("corvus_review_pr")
      expect(pr.status).toBe("completed")
      expect(JSON.parse((pr.result as { content: string }).content)).toEqual({
        ok: false,
        reason: "caller-not-allowed",
        api_calls: 0,
      })
    } finally {
      await cleanupPolicy()
      await cleanupTools()
    }
  })

  test("denies before side effects for direct, nested and durable Code Mode calls", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await enforceToolPolicy(fake.ctx))
    try {
      const cases: Array<{ tool: string; input: unknown; agent: string }> = [
        { tool: "corvus_review_post", input: {}, agent: "corvus-review" },
        { tool: "corvus_phase_state", input: { op: "set", phase: "Phase 2", task: "T7", planPath: "PLAN.md", requirements: ["R1"] }, agent: "code-quality" },
        { tool: "corvus_phase_gate", input: { op: "ask", title: "Gate", fields: [{ key: "decision", type: "string", required: true }] }, agent: "corvus-auto" },
        { tool: "corvus_review_pr", input: { op: "identity" }, agent: "pr-comment-writer" },
      ]
      for (const { tool, input, agent } of cases) {
        for (const codemode of [false, true]) {
          let ran = false
          let caught: unknown
          try {
            await fake.executeTool({
              tool,
              input,
              agent,
              codemode,
              run: () => {
                ran = true
                return "side-effect"
              },
            })
          } catch (error) {
            caught = error
          }
          expect(ran).toBe(false)
          expect((caught as FakeToolError)._tag).toBe("Tool.Error")
          expect((caught as FakeToolError).message).toContain(tool)
          if (codemode) expect((caught as FakeToolError).message).toContain("from Code Mode")
          else expect((caught as FakeToolError).message).not.toContain("from Code Mode")
        }
      }
      expect(fake.forms.size).toBe(0)
      expect(fake.formCalls).toEqual([])
      expect(fake.eventSubscriptions).toEqual([])
      expect(fake.instructionEntries.size).toBe(0)
    } finally {
      await cleanup()
    }
  })

  test("authorized calls are unchanged and execute.after never mutates result or error", async () => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await enforceToolPolicy(fake.ctx))
    try {
      const input = { op: "measure", candidatePath: "candidate.json" }
      const event = await expectAllowed(fake, {
        tool: "corvus_review_payload",
        input,
        agent: "corvus-review",
        codemode: true,
        sessionID: "ses_1",
        messageID: "msg_1",
        id: "call_1",
      })
      expect(event.input).toBe(input)
      expect(event.sessionID as unknown).toBe("ses_1")
      expect(event.messageID as unknown).toBe("msg_1")
      expect(event.id as unknown).toBe("call_1")

      const result = { content: "ok" }
      const executed = await fake.executeTool({
        tool: "corvus_review_payload",
        input,
        agent: "corvus-review",
        codemode: true,
        run: () => result,
      })
      expect(executed.tool).toBe("corvus_review_payload")
      expect(executed.input).toBe(input)
      expect(executed.status).toBe("completed")
      expect(executed.result).toBe(result)
      expect(executed.error).toBeUndefined()

      const completed = await fake.toolAfter({
        tool: "corvus_review_payload",
        input,
        agent: "corvus-review",
        codemode: true,
        status: "completed",
        result,
      })
      expect(completed.status).toBe("completed")
      if (completed.status === "completed") expect(completed.result).toBe(result)

      const failure = new Error("tool failed")
      const errored = await fake.toolAfter({
        tool: "corvus_review_payload",
        input,
        agent: "corvus-review",
        codemode: true,
        status: "error",
        error: failure,
      })
      expect(errored.status).toBe("error")
      if (errored.status === "error") expect(errored.error as unknown).toBe(failure)
    } finally {
      await cleanup()
    }
  })
})

describe("enforceToolPolicy ordering with permission evaluation", () => {
  test("permission evaluation remains authoritative and tool policy cannot bypass it", async () => {
    const fake = createFakeContext()
    const cleanupProtected = asCleanup(await enforceProtected(fake.ctx))
    const cleanupPolicy = asCleanup(await enforceToolPolicy(fake.ctx))
    try {
      const denied = await fake.evaluate({
        agent: "pr-code-reviewer",
        action: "edit",
        resources: ["src/file.ts"],
        effect: "allow",
      })
      expect(denied.effect).toBe("deny")

      const allowedByPermission = await fake.evaluate({
        agent: "pr-code-reviewer",
        action: "corvus_review_post",
        resources: ["artifact"],
        effect: "allow",
      })
      expect(allowedByPermission.effect).toBe("allow")
      await expectDenied(fake, {
        tool: "corvus_review_post",
        input: {},
        agent: "pr-code-reviewer",
        codemode: true,
      }, "corvus_review_post")

      const writer = await fake.evaluate({
        agent: "pr-comment-writer",
        action: "corvus_review_post",
        resources: ["artifact"],
        effect: "allow",
      })
      expect(writer.effect).toBe("allow")
      await expectAllowed(fake, {
        tool: "corvus_review_post",
        input: {},
        agent: "pr-comment-writer",
        codemode: true,
      })
    } finally {
      await cleanupPolicy()
      await cleanupProtected()
    }
  })
})
