import type { PluginInput } from "@opencode-ai/plugin"
import { describe, expect, test } from "bun:test"
import { resolve } from "node:path"
import plugin from "../server"
import type { SetupContext } from "../v2/types"
import { createFakeContext, FAKE_DIRECTORY, type FakeContext } from "./fake-context"

/**
 * The whole v2 entry: `plugin.setup(ctx)` composing all eight registrars
 * (tasks 03, 07, 08, 10, 11, T27, T30, T7).
 *
 * The v2 setup tests import `src/` and need no host at runtime. The v1 hook
 * comparison imports `dist/index.js`, so run the build first. Entry SHAPE
 * assertions against `dist/server.js` stay in
 * `build.test.ts`. No test here spawns a process: `setup()` registers, and only a
 * command invocation would reach a shell.
 */

const COMMANDS = ["cleanup-subagents", "git-commit", "readme", "summary"]

/** The handle every `transform`/`hook` resolves to. */
type Registration = Awaited<ReturnType<SetupContext["agent"]["transform"]>>

/** The registration points `server.ts` uses, in the order it uses them. */
const REGISTRATION_ORDER = [
  "agent.transform",
  "permission.hook",
  "session.hook",
  "tool.hook",
  "tool.hook",
  "tool.hook",
  "command.transform",
  "skill.transform",
  "tool.transform",
  "session.hook",
  "mcp.transform",
]

interface Traced {
  readonly ctx: SetupContext
  /** Registration kinds in the order their cleanups disposed them. */
  readonly disposals: string[]
}

/**
 * Wrap a fake context so every registration records its kind when disposed, and
 * one named registration point throws instead of registering.
 *
 * Lives here rather than in `fake-context.ts` because it exists purely to observe
 * `server.ts`'s unwind ORDER, which is a property of the entry rather than of the
 * host: the fake stays a plain double, and the drafts it records are still the
 * ones the wrapped registrations write to.
 */
function traceRegistrations(fake: FakeContext, failAt: string): Traced {
  const disposals: string[] = []
  const domains = fake.ctx as unknown as Record<string, Record<string, (...args: never[]) => Promise<Registration>>>

  const wrap = (domain: string, method: "transform" | "hook") => {
    const kind = `${domain}.${method}`
    return async (...args: never[]): Promise<Registration> => {
      const name = method === "hook" && typeof args[0] === "string" ? `${kind}:${args[0]}` : kind
      if (kind === failAt || name === failAt) throw new Error(`corvus-test: ${failAt} refused`)
      const registration = await domains[domain][method](...args)
      return {
        dispose: async () => {
          disposals.push(kind)
          await registration.dispose()
        },
      }
    }
  }

  const ctx = {
    ...(fake.ctx as unknown as Record<string, unknown>),
    agent: { transform: wrap("agent", "transform") },
    command: { transform: wrap("command", "transform") },
    skill: { transform: wrap("skill", "transform") },
    mcp: { transform: wrap("mcp", "transform") },
    tool: {
      ...(domains.tool as unknown as Record<string, unknown>),
      transform: wrap("tool", "transform"),
      hook: wrap("tool", "hook"),
    },
    permission: { hook: wrap("permission", "hook") },
    session: { ...(domains.session as unknown as Record<string, unknown>), hook: wrap("session", "hook") },
  } as unknown as SetupContext

  return { ctx, disposals }
}

/**
 * Everything the drafts hold, in a comparable shape. Command definitions carry an
 * `execute` closure that no clone survives, so commands are compared by the
 * fields the host keys and displays.
 */
const snapshot = (fake: FakeContext) => ({
  agents: structuredClone(Object.fromEntries(fake.agents)),
  commands: [...fake.commands].map(([name, definition]) => ({ name, description: definition.description })),
  skills: structuredClone(Object.fromEntries(fake.skills)),
  mcp: structuredClone(Object.fromEntries(fake.mcp)),
  tools: [...fake.tools.values()].map(({ execute: _execute, ...definition }) => structuredClone(definition)),
})

const ruleCounts = (fake: FakeContext) => [...fake.agents].map(([id, agent]) => [id, agent.permissions.length] as const)

describe("plugin.server", () => {
  test("returns the same v1 hooks shape as the built root entry", async () => {
    const { default: legacyPlugin } = await import(resolve(import.meta.dir, "../../dist/index.js"))
    const fakeV1Input = {} as PluginInput

    const hooks = await plugin.server(fakeV1Input)
    const legacyHooks = await legacyPlugin(fakeV1Input)

    expect(Object.keys(hooks).sort()).toEqual(Object.keys(legacyHooks).sort())
    expect(typeof hooks.config).toBe("function")
    expect(Object.keys(hooks.tool ?? {}).sort()).toEqual(["corvus_review_lock", "corvus_review_payload", "corvus_review_persist", "corvus_review_post", "corvus_review_pr", "corvus_review_sync", "corvus_review_verdict", "corvus_review_worktree"])
    expect(hooks.tool).not.toHaveProperty("corvus_review_verify")
    expect(hooks.tool).not.toHaveProperty("corvus_phase_state")
    expect(hooks.tool).not.toHaveProperty("corvus_phase_gate")
    expect(Object.keys(legacyHooks.tool).sort()).toEqual(Object.keys(hooks.tool ?? {}).sort())
  })
})

describe("plugin.setup", () => {
  test("all registered review tools enforce their caller policy on every invocation", async () => {
    const fake = createFakeContext()
    const cleanup = await plugin.setup(fake.ctx)
    try {
      const fullOrchestrators = ["corvus-review", "corvus-review-auto"]
      const orchestrators = [...fullOrchestrators, "corvus-review-light"]
      const policies = [
        { name: "corvus_review_payload", allowed: orchestrators, args: { op: "measure", candidatePath: "" } },
        { name: "corvus_review_payload", allowed: orchestrators, args: { op: "preview", artifactPath: "", expectedSha256: "0".repeat(64) } },
        { name: "corvus_review_post", allowed: ["pr-comment-writer"], args: {} },
        { name: "corvus_review_persist", allowed: orchestrators, args: { op: "write_candidate", reviewRoot: "" } },
        { name: "corvus_review_lock", allowed: orchestrators, args: { op: "acquire", reviewRoot: "" } },
        { name: "corvus_review_pr", allowed: [...orchestrators, "pr-context-gatherer"], args: { op: "identity", cwd: "relative" } },
        { name: "corvus_review_verdict", allowed: orchestrators, args: { op: "compute" } },
        { name: "corvus_review_sync", allowed: orchestrators, args: { op: "resolve", cwd: "relative" } },
        { name: "corvus_review_sync", allowed: fullOrchestrators, args: { op: "pull", cwd: "relative" } },
        { name: "corvus_review_sync", allowed: fullOrchestrators, args: { op: "push", cwd: "relative" } },
        { name: "corvus_review_worktree", allowed: ["corvus-review-light"], args: { op: "create", pr: 0 } },
        { name: "corvus_phase_state", allowed: ["corvus", "corvus-auto"], args: { op: "set" } },
        { name: "corvus_phase_gate", allowed: ["corvus"], args: { op: "ask" } },
        { name: "corvus_phase_gate", allowed: ["corvus", "corvus-auto"], args: { op: "decide" } },
      ]
      const agents = [...new Set([...fake.agents.keys(), "corvus-review-light", "pr-light-reviewer"]), "unknown", "", undefined, null, { agent: "corvus-review" }]
      for (const { name, allowed, args } of policies) {
        const tool = fake.tools.get(name)!
        const rejected = name === "corvus_review_post"
          ? { outcome: "rejected", reason: "caller-not-allowed", tool_api_calls: 0 }
          : name === "corvus_review_sync"
            ? { synced: false, reason: "caller-not-allowed", git_calls: 0 }
            : name === "corvus_phase_state"
              ? { persisted: false, state: null, reason: "caller-not-allowed" }
              : name === "corvus_phase_gate"
                ? args.op === "decide"
                  ? { authorize: false, reason: "caller-not-allowed" }
                  : { status: "unavailable", reason: "caller-not-allowed" }
                : { ok: false, reason: "caller-not-allowed", ...(name === "corvus_review_pr" ? { api_calls: 0 } : {}) }
        for (const agent of agents) {
          const ctx = { agent } as Parameters<typeof tool.execute>[1]
          const output = await tool.execute(args, ctx)
          const result = JSON.parse(output.content as string)
          if (typeof agent === "string" && allowed.includes(agent)) {
            expect(result.reason).toMatch(/^invalid-/)
          } else {
            expect(result).toEqual(rejected)
            const spoofed = await tool.execute({ ...args, agent: allowed[0], caller: allowed[0], ctx: { agent: allowed[0] } }, ctx)
            expect(JSON.parse(spoofed.content as string)).toEqual(rejected)
          }
        }
        const missingContext = await tool.execute(args, undefined as unknown as Parameters<typeof tool.execute>[1])
        expect(JSON.parse(missingContext.content as string)).toEqual(rejected)
      }
      const pr = fake.tools.get("corvus_review_pr")!
      for (const op of ["head", "diff", "files"]) {
        const output = await pr.execute({ op, owner: "!", name: "r", pr: 1, paginate: true }, { agent: "pr-comment-writer" } as Parameters<typeof pr.execute>[1])
        expect(JSON.parse(output.content as string)).toMatchObject({ ok: false, reason: expect.stringMatching(/^invalid-/), api_calls: 0 })
      }
    } finally {
      await cleanup()
    }
  })

  test("setup registers tool-policy hooks that reject unauthorized Code Mode calls", async () => {
    const fake = createFakeContext()
    const cleanup = await plugin.setup(fake.ctx)
    try {
      let caught: unknown
      try {
        await fake.executeTool({
          tool: "corvus_review_post",
          input: {},
          agent: "corvus-review",
          codemode: true,
        })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(Error)
      expect((caught as { _tag?: unknown })._tag).toBe("Tool.Error")
      expect((caught as Error).message).toContain("corvus_review_post")

      const allowed = await fake.executeTool({
        tool: "corvus_review_post",
        input: {},
        agent: "pr-comment-writer",
        codemode: true,
        run: () => "ok",
      })
      expect(allowed.status).toBe("completed")
      expect(allowed.result).toBe("ok")
    } finally {
      await cleanup()
    }
    const afterCleanup = await fake.toolBefore({
      tool: "corvus_review_post",
      input: {},
      agent: "corvus-review",
      codemode: true,
    })
    expect(afterCleanup.tool).toBe("corvus_review_post")
  })

  test("registers the whole packaged corpus in the fixed registrar order", async () => {
    const fake = createFakeContext()
    const traced = traceRegistrations(fake, "")

    const cleanup = await plugin.setup(traced.ctx)

    expect(fake.agents.size).toBe(18)
    expect([...fake.commands.keys()].sort()).toEqual(COMMANDS)
    expect(fake.skills.size).toBe(19)
    expect([...fake.mcp.keys()]).toEqual(["web-research"])
    expect([...fake.tools.keys()]).toEqual(["corvus_review_payload", "corvus_review_post", "corvus_review_persist", "corvus_review_lock", "corvus_review_pr", "corvus_review_verdict", "corvus_review_sync", "corvus_review_worktree", "corvus_phase_state", "corvus_phase_gate"])
    for (const tool of fake.tools.values()) {
      expect(tool.options).toEqual({ codemode: false })
      expect(tool.input).toMatchObject({ type: "object", additionalProperties: ["corvus_review_persist", "corvus_review_lock", "corvus_review_pr"].includes(tool.name) })
      for (const combinator of ["oneOf", "anyOf", "allOf"]) {
        expect(tool.input).not.toHaveProperty(combinator)
      }
      expect(tool.input).not.toHaveProperty("properties.reviewStateRoot")
    }
    expect(fake.tools.get("corvus_review_payload")!.input).toMatchObject({
      properties: {
        op: { enum: ["measure", "freeze", "preview"] },
        candidatePath: { type: "string", minLength: 1 },
        artifactPath: { type: "string", minLength: 1 },
        expectedSha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
      },
      required: ["op"],
    })
    expect(fake.tools.get("corvus_review_payload")!.description).toContain("Freeze fits over-budget candidates mechanically")
    expect(fake.tools.get("corvus_review_payload")!.description).toContain("preview(artifactPath, expectedSha256)")
    expect(fake.tools.get("corvus_review_payload")!.description).toContain("JSON-decoded frozen artifact")
    expect(fake.tools.has("corvus_review_verify")).toBe(false)
    for (const [name, ops, required] of [
      ["corvus_review_persist", ["write_document", "write_input", "write_meta", "write_candidate", "read_document", "write_facts", "read_facts", "begin", "append", "finalize", "abort", "status"], ["op", "reviewRoot"]],
      ["corvus_review_lock", ["acquire", "release", "status"], ["op", "reviewRoot"]],
      ["corvus_review_pr", ["metadata", "head", "files", "diff", "reviews", "checks", "identity", "config", "repo", "find", "local"], ["op"]],
      ["corvus_review_verdict", ["compute"], ["op", "reviewRoot", "config"]],
      ["corvus_review_sync", ["resolve", "pull", "push"], ["op"]],
      ["corvus_review_worktree", ["locate", "create", "remove"], ["op", "owner", "name", "pr"]],
      ["corvus_phase_state", ["get", "set", "clear"], ["op"]],
      ["corvus_phase_gate", ["ask", "decide"], ["op"]],
    ] as const) {
      expect(fake.tools.get(name)!.input).toMatchObject({ properties: { op: { type: "string", enum: ops } }, required })
    }
    expect(fake.tools.get("corvus_phase_state")!.input).toMatchObject({
      properties: {
        phase: { type: "string" },
        task: { type: "string" },
        planPath: { type: "string" },
        requirements: { type: "array", items: { type: "string" } },
      },
      required: ["op"],
      additionalProperties: false,
    })
    expect(fake.tools.get("corvus_phase_state")!.description).toContain("session-isolated")
    expect(fake.tools.get("corvus_phase_state")!.description).toContain("persisted:false")
    expect(fake.tools.get("corvus_phase_gate")!.input).toMatchObject({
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
    expect(fake.tools.get("corvus_phase_gate")!.description).toContain("host forms")
    expect(fake.tools.get("corvus_phase_gate")!.description).toContain("Start Implementation")
    expect(fake.tools.get("corvus_phase_gate")!.description).toContain("form.replied/form.cancelled")
    const postInput = fake.tools.get("corvus_review_post")!.input
    expect(fake.tools.get("corvus_review_pr")!.input).toMatchObject({
      properties: { cwd: { type: "string" }, branch: { type: "string" }, base: { type: "string" },
        paths: { type: "array", maxItems: 50, items: { type: "string", minLength: 1, maxLength: 1_024 } },
        anchors: { type: "array", maxItems: 50, items: { type: "object", required: ["path", "line"], additionalProperties: false, properties: {
          path: { type: "string", minLength: 1, maxLength: 1_024 }, line: { type: "integer", minimum: 1 }, start_line: { type: "integer", minimum: 1 },
        } } },
      },
    })
    expect(fake.tools.get("corvus_review_pr")!.description).toContain("find: optional cwd/branch")
    expect(fake.tools.get("corvus_review_pr")!.description).toContain("local: optional cwd/base")
    expect(fake.tools.get("corvus_review_persist")!.input).toMatchObject({
      properties: {
        facts: { type: "object", additionalProperties: true }, name: { type: "string" },
        target: { enum: ["document", "input", "candidate"], description: expect.stringContaining("zero-based part/parts with a fixed parts count") },
        commit_id: { type: "string", pattern: "^[a-f0-9]{40}$" },
        event: { enum: ["APPROVE", "REQUEST_CHANGES", "COMMENT"] },
        comment: { type: "integer", minimum: 0 }, field: { enum: ["path", "body"] },
        text: { type: "string", description: expect.stringContaining("complete JSON-serialized append arguments <=6,000") },
        anchor: { additionalProperties: false, required: ["line", "side"], description: expect.stringContaining("exactly on comment path part 0") },
        expected_comments: { type: "integer", minimum: 0 },
      },
    })
    expect(fake.tools.get("corvus_review_persist")!.description).toContain("target: document|input|candidate")
    expect(postInput).toEqual({
      type: "object",
      properties: {
        artifactPath: { type: "string", minLength: 1 },
        expectedSha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
        repo: {
          type: "object",
          properties: {
            owner: { type: "string", pattern: "^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$" },
            name: { type: "string", pattern: "^(?!\\.{1,2}$)[A-Za-z0-9._-]{1,100}$" },
          },
          required: ["owner", "name"],
          additionalProperties: false,
        },
        prNumber: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        headSha: { type: "string", pattern: "^[a-f0-9]{40}$" },
        event: { type: "string", enum: ["APPROVE", "REQUEST_CHANGES", "COMMENT"] },
      },
      required: ["artifactPath", "expectedSha256", "repo", "prNumber", "headSha", "event"],
      additionalProperties: false,
    })

    expect(fake.registrations.map((registration) => registration.kind)).toEqual(REGISTRATION_ORDER)
    expect(fake.registrations.filter((registration) => registration.kind === "tool.hook")).toHaveLength(3)
    expect(typeof cleanup).toBe("function")

    // Registration expands no template, so nothing was prompted and no
    // interpolation ran.
    expect(fake.sessionCalls).toEqual([])
    await cleanup()
    expect(traced.disposals).toEqual([...REGISTRATION_ORDER].reverse())
    expect(fake.registrations.every(registration => registration.disposed)).toBe(true)
    fake.tools.clear()
    fake.replay()
    expect(fake.tools.size).toBe(0)
  })

  test("survives a reload replay with every draft deep-equal and no duplicated rules", async () => {
    const fake = createFakeContext()
    await plugin.setup(fake.ctx)

    const before = snapshot(fake)
    const counts = ruleCounts(fake)

    // The host replays plugin transforms on every config reload.
    fake.replay()
    fake.replay()

    expect(snapshot(fake)).toEqual(before)
    // Called out separately because `permissions` is the one accumulating array:
    // a bare append would grow it on each replay while everything else matched.
    expect(ruleCounts(fake)).toEqual(counts)

    expect(fake.agents.size).toBe(18)
    expect(fake.commands.size).toBe(4)
    expect(fake.skills.size).toBe(19)
    expect(fake.mcp.size).toBe(1)
    expect(fake.tools.size).toBe(10)
  })

  test("phase-state tool reports unavailable instructions without failing setup", async () => {
    const fake = createFakeContext(FAKE_DIRECTORY, { instructions: false })
    const cleanup = await plugin.setup(fake.ctx)
    try {
      const tool = fake.tools.get("corvus_phase_state")!
      const getOutput = await tool.execute({ op: "get" }, { agent: "corvus", sessionID: "ses_unavailable" } as Parameters<typeof tool.execute>[1])
      expect(JSON.parse(getOutput.content as string)).toEqual({ persisted: false, state: null, reason: "instructions-unavailable" })
      const setOutput = await tool.execute(
        { op: "set", phase: "Phase 2", task: "T5", planPath: ".corvus/tasks/x/PLAN.md", requirements: ["R1"] },
        { agent: "corvus-auto", sessionID: "ses_unavailable" } as Parameters<typeof tool.execute>[1],
      )
      expect(JSON.parse(setOutput.content as string)).toEqual({ persisted: false, state: null, reason: "instructions-unavailable" })
    } finally {
      await cleanup()
    }
  })

  test("cleanup aborts an in-flight phase-gate subscription and resolves the ask", async () => {
    const fake = createFakeContext()
    const cleanup = await plugin.setup(fake.ctx)
    try {
      const tool = fake.tools.get("corvus_phase_gate")!
      const pending = tool.execute(
        { op: "ask", title: "Gate", fields: [{ key: "decision", type: "string", required: true }] },
        { agent: "corvus", sessionID: "ses_teardown" } as Parameters<typeof tool.execute>[1],
      )
      for (let attempt = 0; attempt < 100 && fake.forms.size === 0; attempt++) await new Promise((resolve) => setTimeout(resolve, 5))
      expect(fake.forms.size).toBe(1)
      expect(fake.eventSubscriptions).toHaveLength(1)
      expect(fake.eventSubscriptions[0].closed).toBe(false)
      await cleanup()
      const output = await pending
      expect(JSON.parse(output.content as string)).toEqual({ status: "unavailable", reason: "disposed" })
      expect(fake.eventSubscriptions[0].closed).toBe(true)
      expect(fake.registrations.every((registration) => registration.disposed)).toBe(true)
    } finally {
      await cleanup()
    }
  })

  test.each(["tool.hook", "tool.hook:execute.after", "tool.transform", "mcp.transform"])("unwinds earlier cleanups in reverse when %s throws", async (failAt) => {
    const fake = createFakeContext()
    const traced = traceRegistrations(fake, failAt)

    await expect(plugin.setup(traced.ctx)).rejects.toThrow(`corvus-test: ${failAt} refused`)

    const expected = failAt === "tool.hook:execute.after"
      ? ["tool.hook", "tool.hook", ...REGISTRATION_ORDER.slice(0, REGISTRATION_ORDER.indexOf("tool.hook")).reverse()]
      : REGISTRATION_ORDER.slice(0, REGISTRATION_ORDER.indexOf(failAt)).reverse()
    expect(traced.disposals).toEqual(expected)
    expect(fake.registrations.every((registration) => registration.disposed)).toBe(true)
    expect(fake.mcp.size).toBe(0)

    // Disposal is what makes the unwind real: a later reload contributes nothing.
    fake.agents.clear()
    fake.commands.clear()
    fake.skills.clear()
    fake.tools.clear()
    fake.replay()

    expect(fake.agents.size + fake.commands.size + fake.skills.size + fake.tools.size).toBe(0)
    expect(fake.tools.has("corvus_phase_state")).toBe(false)
    expect(fake.tools.has("corvus_phase_gate")).toBe(false)
    expect(fake.eventSubscriptions).toEqual([])
  })
})
