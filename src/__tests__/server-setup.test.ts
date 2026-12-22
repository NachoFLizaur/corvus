import { describe, expect, test } from "bun:test"
import plugin from "../server"
import type { SetupContext } from "../v2/types"
import { createFakeContext, type FakeContext } from "./fake-context"

const COMMANDS = ["cleanup-subagents", "git-commit", "readme", "summary"]

/** The handle every `transform`/`hook` resolves to. */
type Registration = Awaited<ReturnType<SetupContext["agent"]["transform"]>>

/** The registration points `server.ts` uses, in the order it uses them. */
const REGISTRATION_ORDER = [
  "agent.transform",
  "permission.hook",
  "session.hook",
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
      if (kind === failAt) throw new Error(`corvus-test: ${kind} refused`)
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
    tool: { transform: wrap("tool", "transform"), hook: wrap("tool", "hook") },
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

describe("plugin.setup", () => {
  test("all registered review tools enforce their caller policy on every invocation", async () => {
    const fake = createFakeContext()
    const cleanup = await plugin.setup(fake.ctx)
    try {
      const fullOrchestrators = ["corvus-review", "corvus-review-auto"]
      const orchestrators = [...fullOrchestrators, "corvus-review-light"]
      const workspaceCallers = [...orchestrators, "corvus", "corvus-auto", "code-explorer", "code-implementer", "code-quality", "task-planner", "plan-reviewer", "requirements-analyst", "researcher", "ux-dx-quality"]
      const policies = [
        { name: "corvus_review_payload", allowed: orchestrators, args: { op: "measure", candidatePath: "" } },
        { name: "corvus_review_payload", allowed: orchestrators, args: { op: "preview", artifactPath: "", expectedSha256: "0".repeat(64) } },
        { name: "corvus_review_post", allowed: ["pr-comment-writer"], args: {} },
        { name: "corvus_review_persist", allowed: orchestrators, args: { op: "write_candidate", reviewRoot: "" } },
        { name: "corvus_review_lock", allowed: orchestrators, args: { op: "acquire", reviewRoot: "" } },
        { name: "corvus_review_pr", allowed: [...orchestrators, "pr-context-gatherer"], args: { op: "identity", cwd: "relative" } },
        { name: "corvus_review_verdict", allowed: orchestrators, args: { op: "compute", intent: "history" } },
        { name: "corvus_review_sync", allowed: orchestrators, args: { op: "resolve", cwd: "relative" } },
        { name: "corvus_review_sync", allowed: fullOrchestrators, args: { op: "pull", cwd: "relative" } },
        { name: "corvus_review_sync", allowed: fullOrchestrators, args: { op: "push", cwd: "relative" } },
        { name: "corvus_review_worktree", allowed: ["corvus-review-light"], args: { op: "create", pr: 0 } },
        ...["acquire", "release"].map(op => ({ name: "corvus_review_worktree", allowed: workspaceCallers, args: { op, runId: "" } })),
      ]
      const agents = [...new Set([...fake.agents.keys(), "corvus-review-light", "pr-light-reviewer"]), "unknown", "", undefined, null, { agent: "corvus-review" }]
      for (const { name, allowed, args } of policies) {
        const tool = fake.tools.get(name)!
        const rejected = name === "corvus_review_post"
          ? { outcome: "rejected", reason: "caller-not-allowed", tool_api_calls: 0 }
          : name === "corvus_review_sync"
            ? { synced: false, reason: "caller-not-allowed", git_calls: 0 }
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

  test("registers the whole packaged corpus in the fixed registrar order", async () => {
    const fake = createFakeContext()
    const traced = traceRegistrations(fake, "")

    const cleanup = await plugin.setup(traced.ctx)

    expect(fake.agents.size).toBe(18)
    expect([...fake.commands.keys()].sort()).toEqual(COMMANDS)
    expect(fake.skills.size).toBe(19)
    expect([...fake.mcp.keys()]).toEqual(["web-research"])
    expect([...fake.tools.keys()]).toEqual(["corvus_review_payload", "corvus_review_post", "corvus_review_persist", "corvus_review_lock", "corvus_review_pr", "corvus_review_verdict", "corvus_review_sync", "corvus_review_worktree", "corvus_plan_review_models"])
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
      ["corvus_review_persist", ["write_input", "write_meta", "write_candidate", "write_facts", "read_facts", "read_generation",
        "write_delivery", "read_delivery", "begin", "append", "finalize", "abort", "status"], ["op", "reviewRoot"]],
      ["corvus_review_lock", ["acquire", "release", "status"], ["op", "reviewRoot"]],
      ["corvus_review_pr", ["metadata", "head", "files", "diff", "reviews", "checks", "identity", "config", "repo", "find", "local", "capture", "inventory", "evidence", "content", "history", "blame", "lineage", "coverage"], ["op"]],
      ["corvus_review_verdict", ["compute"], ["op", "reviewRoot", "config", "intent"]],
      ["corvus_review_sync", ["resolve", "pull", "push"], ["op"]],
      ["corvus_review_worktree", ["locate", "create", "remove", "acquire", "release"], ["op"]],
    ] as const) {
      expect(fake.tools.get(name)!.input).toMatchObject({ properties: { op: { type: "string", enum: ops } }, required })
    }
    const postInput = fake.tools.get("corvus_review_post")!.input
    expect(fake.tools.get("corvus_review_verdict")!.input).toMatchObject({ properties: { intent: { enum: ["history", "fresh", "revision"] } } })
    expect(fake.tools.get("corvus_review_verdict")!.input).toMatchObject({ properties: { delta_base: {
      type: "string", pattern: "^[a-f0-9]{40}$", minLength: 40, maxLength: 40,
    } } })
    expect(fake.tools.get("corvus_review_verdict")!.input).toMatchObject({ properties: { incomplete_units: { type: "array", items: {
      type: "string", pattern: "^(?:plain/(?:std|sec)|v3/(?:security|[mqckbtxi][0-9]{3,}))$", maxLength: 128,
    } } } })
    expect(fake.tools.get("corvus_review_verdict")!.input).not.toHaveProperty("properties.incomplete_units.maxItems")
    expect(fake.tools.get("corvus_review_verdict")!.input).not.toHaveProperty("properties.headSha")
    expect(fake.tools.get("corvus_review_verdict")!.input).toHaveProperty("properties.priorReviews")
    expect(fake.tools.get("corvus_review_pr")!.input).toMatchObject({
      properties: { cwd: { type: "string" }, branch: { type: "string" }, base: { type: "string" },
        runId: { type: "string", minLength: 1 }, head_sha: { type: "string", pattern: "^[a-f0-9]{40}$" }, base_sha: { type: "string", pattern: "^[a-f0-9]{40}$" },
        capture: { type: "string", minLength: 1, maxLength: 256 }, cursor: { type: "string", minLength: 1, maxLength: 2048 },
        coordinates: { type: "array", minItems: 1, maxItems: 50, items: { type: "string", minLength: 1, maxLength: 1_076 } }, resolve_only: { type: "boolean" }, committed_range: { type: "boolean", const: true },
        paths: { type: "array", maxItems: 50, items: { type: "string", minLength: 1, maxLength: 1_024 } },
        anchors: { type: "array", maxItems: 50, items: { type: "object", required: ["path", "line"], additionalProperties: false, properties: {
          path: { type: "string", minLength: 1, maxLength: 1_024 }, line: { type: "integer", minimum: 1 }, start_line: { type: "integer", minimum: 1 },
        } } },
      },
    })
    expect(fake.tools.get("corvus_review_pr")!.description).toContain("find: optional cwd/branch")
    expect(fake.tools.get("corvus_review_pr")!.description).toContain("local: optional cwd/base")
    expect(fake.tools.get("corvus_review_pr")!.description).toContain("returns postable/reason/diff_anchor, source:api|local, complete_pagination")
    expect(fake.tools.get("corvus_review_pr")!.description).toContain("head_sha and code_head skipping state commits")
    expect(fake.tools.get("corvus_review_pr")!.description).toContain("local: optional cwd/base, bounded diff")
    expect(fake.tools.get("corvus_review_persist")!.input).toMatchObject({
      properties: {
        facts: { type: "object", additionalProperties: true }, name: { type: "string" },
        legacy_root: { type: "string" }, owner: { type: "string" }, pr: { type: ["integer", "null"] }, branch: { type: "string" },
        target: { enum: ["input", "candidate"], description: expect.stringContaining("zero-based part/parts with a fixed parts count") },
        commit_id: { type: "string", pattern: "^[a-f0-9]{40}$" },
        event: { enum: ["APPROVE", "REQUEST_CHANGES", "COMMENT"] },
        comment: { type: "integer", minimum: 0 }, field: { enum: ["path", "body", "controls"] },
        code_head: { type: "string", pattern: "^[a-f0-9]{40}$" }, round: { type: "integer", minimum: 1 },
        generation_id: { type: "string", pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$", minLength: 36, maxLength: 36 },
        evidence_id: { type: "string", pattern: "^[a-f0-9]{64}$", description: expect.stringContaining("live capture") },
        base: { required: ["round", "generation_id"], additionalProperties: false },
        base_comments: { type: "array", items: { type: "integer", minimum: 0 }, uniqueItems: true },
        text: { type: "string", description: expect.stringContaining("complete JSON-serialized append arguments <=6,000") },
        anchor: { additionalProperties: false, required: ["line", "side"], description: expect.stringContaining("exactly on comment path part 0") },
        expected_comments: { type: "integer", minimum: 0 },
      },
    })
    expect(fake.tools.get("corvus_review_persist")!.description).toContain("target: input|candidate")
    expect(fake.tools.get("corvus_review_persist")!.description.length).toBeLessThanOrEqual(1_950)
    expect(fake.tools.get("corvus_review_persist")!.input).toMatchObject({ properties: {
      runId: { type: "string" }, delivery: { additionalProperties: false, properties: { history: { additionalProperties: false } } },
    } })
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
    expect(fake.tools.size).toBe(9)
  })

  test.each(["tool.transform", "mcp.transform"])("unwinds earlier cleanups in reverse when %s throws", async (failAt) => {
    const fake = createFakeContext()
    const traced = traceRegistrations(fake, failAt)

    await expect(plugin.setup(traced.ctx)).rejects.toThrow(`corvus-test: ${failAt} refused`)

    expect(traced.disposals).toEqual(REGISTRATION_ORDER.slice(0, REGISTRATION_ORDER.indexOf(failAt)).reverse())
    expect(fake.registrations.every((registration) => registration.disposed)).toBe(true)
    expect(fake.mcp.size).toBe(0)

    // Disposal is what makes the unwind real: a later reload contributes nothing.
    fake.agents.clear()
    fake.commands.clear()
    fake.skills.clear()
    fake.tools.clear()
    fake.replay()

    expect(fake.agents.size + fake.commands.size + fake.skills.size + fake.tools.size).toBe(0)
  })
})
