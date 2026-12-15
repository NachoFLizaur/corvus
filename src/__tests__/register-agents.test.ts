import { Agent } from "@opencode/schema/agent"
import { describe, expect, mock, spyOn, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import plugin from "../index"
import { loadAgents } from "../load-agents"
import { agentDir, commandDir, root, skillDir } from "../paths"
import { toV2Permissions } from "../to-v2-permissions"
import { evaluateRules } from "../evaluate-rules"
import type { Cleanup, Rule } from "../v2/types"
import { registerAgents } from "../v2/register-agents"
import { BASELINE_RULES, createFakeContext, defaultInfo, INFO_DEFAULT_RULES } from "./fake-context"

/**
 * Agent registration against a host double (task 07).
 *
 * The fake draft seeds the host's four baseline permission rules and its
 * `request.{settings,headers,body}` triple, which is what makes the two guardrail
 * violations observable: assigning `permissions` would drop the baseline, and
 * replacing `request.body` would drop the host structure. Reload replay is driven
 * explicitly because the host re-runs plugin transforms on every config reload.
 */

// Captured BEFORE any module mock so the real values can always be restored.
const REAL_PATHS = { root, agentDir, commandDir, skillDir }

const corpus = loadAgents(agentDir)
const ids = Object.keys(corpus).sort()

const snapshot = (agents: Map<string, unknown>) => structuredClone(Object.fromEntries(agents))

const asCleanup = (value: Cleanup | void): Cleanup => {
  if (typeof value !== "function") throw new Error("registerAgents must return a cleanup")
  return value
}

/**
 * Run `body` against a synthetic corpus in a temp dir, never the real `agent/`.
 * `src/paths.ts` is the only injection point — the registrar resolves `agentDir`
 * at call time, so redirecting the module redirects the load.
 */
const withCorpus = async (files: Record<string, string>, body: () => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), "corvus-v2-agent-corpus-"))
  try {
    for (const [name, source] of Object.entries(files)) writeFileSync(join(dir, name), source)
    await mock.module("../paths", () => ({ ...REAL_PATHS, agentDir: dir }))
    await body()
  } finally {
    await mock.module("../paths", () => REAL_PATHS)
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("registerAgents", () => {
  test("full-review identities have no package model default on either host", async () => {
    const hooks = await plugin({ directory: process.cwd() } as Parameters<typeof plugin>[0])
    const v1: Parameters<NonNullable<typeof hooks.config>>[0] = {}
    await hooks.config!(v1)
    const fake = createFakeContext()
    const cleanup = asCleanup(await registerAgents(fake.ctx))
    try {
      for (const name of ["pr-code-reviewer", "security-reviewer"]) {
        expect(corpus[name]).not.toHaveProperty("model")
        expect(v1.agent?.[name]).not.toHaveProperty("model")
        expect(fake.agents.get(name)).not.toHaveProperty("model")
      }
    } finally { await cleanup() }
  })

  test.each(["pr-code-reviewer", "security-reviewer"])("v1 preserves the user's model for %s across config replay", async name => {
    const hooks = await plugin({ directory: process.cwd() } as Parameters<typeof plugin>[0])
    const model = "user-provider/user-review-model#high"
    const config: Parameters<NonNullable<typeof hooks.config>>[0] = { agent: { [name]: { model } } }
    await hooks.config!(config)
    await hooks.config!(config)
    expect(config.agent?.[name]?.model).toBe(model)
    expect(config.agent?.[name]?.permission?.edit).toBe("deny")
    expect(config.agent?.[name]?.permission?.write).toBe("deny")
  })

  test.each(["pr-code-reviewer", "security-reviewer"])("v2 preserves the user's model for %s after host user-last ordering and replay", async name => {
    const fake = createFakeContext()
    const cleanup = asCleanup(await registerAgents(fake.ctx))
    try {
      // The host applies user agent configuration after package transforms; the
      // registrar must leave this resolved model alone, including on replay.
      const model = {
        providerID: "user-provider" as NonNullable<ReturnType<typeof defaultInfo>["model"]>["providerID"],
        id: "user-review-model" as NonNullable<ReturnType<typeof defaultInfo>["model"]>["id"],
        variant: "high" as NonNullable<ReturnType<typeof defaultInfo>["model"]>["variant"],
      }
      const userConfig = await fake.ctx.agent.transform(draft => draft.update(name, agent => { agent.model = model }))
      expect(fake.agents.get(name)?.model).toEqual(model)
      fake.replay()
      expect(fake.agents.get(name)?.model).toEqual(model)
      // Corvus alone must preserve the model; a later user transform could mask an overwrite.
      await userConfig.dispose()
      fake.replay()
      expect(fake.agents.get(name)?.model).toEqual(model)
      const current = fake.agents.get(name)!
      expect(evaluateRules(current.permissions, "edit", "src/example.ts")).toBe("deny")
    } finally { await cleanup() }
  })

  test("registers default-allow and scoped default-deny reference access on both hosts, including replay", async () => {
    const hooks = await plugin({ directory: process.cwd() } as Parameters<typeof plugin>[0])
    const v1: Parameters<NonNullable<typeof hooks.config>>[0] = {}
    await hooks.config!(v1)
    const beforeReplay = structuredClone(v1.agent)
    await hooks.config!(v1)
    expect(v1.agent).toEqual(beforeReplay)
    const fake = createFakeContext()
    await registerAgents(fake.ctx)
    fake.replay()
    const canonicalRoot = realpathSync(root).replaceAll("\\", "/")
    const pattern = `${canonicalRoot}/*`
    for (const name of Object.keys(corpus)) {
      for (const rules of [toV2Permissions(v1.agent?.[name]?.permission), fake.agents.get(name)!.permissions]) {
        const grants = rules.filter(rule => rule.action === "external_directory" && rule.resource === pattern)
        expect(grants).toHaveLength(corpus[name].permission?.skill === "allow" ? 1 : 0)
        if (grants.length) expect(rules.at(-1)).toEqual(grants[0])
        for (const reference of ["corvus-review-extras/schemas.md", "corvus-phase-4/reference/dispatch-templates.md"]) {
          const path = `${canonicalRoot}/skill/${reference}`
          expect(evaluateRules(rules, "read", path)).toBe("allow")
          for (const resource of [path, `${dirname(path)}/*`]) {
            expect(evaluateRules(rules, "external_directory", resource)).toBe("allow")
            if (corpus[name].permission?.["*"] === "deny") {
              const withoutGrant = rules.filter(rule => !grants.includes(rule))
              expect(evaluateRules(withoutGrant, "external_directory", resource)).toBe("deny")
              expect(evaluateRules([...grants, ...withoutGrant], "external_directory", resource)).toBe("deny")
            }
          }
        }
        if (corpus[name].permission?.["*"] === "deny") {
          const unrelated = `${canonicalRoot}-unrelated/private.md`
          for (const resource of [unrelated, `${dirname(unrelated)}/*`])
            expect(evaluateRules(rules, "external_directory", resource)).toBe("deny")
        }
      }
    }
  })

  test("runs the standalone refs probe with its in-memory negative control", () => {
    const result = Bun.spawnSync([process.execPath, "run", join(root, "scripts/probe-refs.ts")])
    expect(result.stderr.toString()).toBe("")
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toString()).toContain("blanket deny overrides reference grant")
    expect(result.stdout.toString()).toContain("corvus-review-light: external paths outside the canonical package root → deny")
    expect(result.stdout.toString()).toContain("PASS: reference readability")
  })

  test("registers every corpus agent through a single transform", async () => {
    const fake = createFakeContext()

    await registerAgents(fake.ctx)

    expect([...fake.agents.keys()].sort()).toEqual(ids)
    expect(fake.agents.size).toBe(18)
    expect(fake.registrations.map((registration) => registration.kind)).toEqual(["agent.transform"])
  })

  test("writes the translated scalar fields onto the draft", async () => {
    const fake = createFakeContext()

    await registerAgents(fake.ctx)
    const agent = fake.agents.get("corvus")!

    expect(String(agent.id)).toBe("corvus")
    expect(agent.mode).toBe("primary")
    expect(agent.color).toBe("#D97706")
    expect(agent.description).toBe(corpus["corvus"].description)
    expect(agent.system).toBe(corpus["corvus"].prompt)
  })

  test("pins the 2.5.1 four-rule Agent.Info.default baseline", () => {
    expect(BASELINE_RULES).toHaveLength(4)
    expect(INFO_DEFAULT_RULES).toHaveLength(4)
    expect(BASELINE_RULES.some((rule) => rule.action === "external_directory")).toBe(false)
    const schemaBaseline: Rule[] = [...Agent.Info.default("fixture" as Parameters<typeof Agent.Info.default>[0]).permissions]
    const fakeBaseline: Rule[] = [...defaultInfo("fixture").permissions]
    expect(schemaBaseline).toEqual([...INFO_DEFAULT_RULES])
    expect(fakeBaseline).toEqual([...INFO_DEFAULT_RULES])
  })

  test("retains nonduplicate baseline rules and appends the authored wildcard once", async () => {
    const fake = createFakeContext()

    await registerAgents(fake.ctx)
    const permissions = fake.agents.get("pr-comment-writer")!.permissions
    const authored = toV2Permissions(corpus["pr-comment-writer"].permission)

    // The duplicate wildcard moves to the authored block; every other baseline rule survives.
    expect(BASELINE_RULES[0]).toEqual({ action: "*", resource: "*", effect: "allow" })
    expect(authored[0]).toEqual(BASELINE_RULES[0])
    const retained = BASELINE_RULES.slice(1)
    expect(retained).toHaveLength(3)
    expect(permissions.slice(0, retained.length)).toEqual(retained)
    // Corvus's block is the tail, in authored order, because order is precedence.
    expect(permissions.slice(retained.length)).toEqual([...authored])
    expect(permissions).toHaveLength(retained.length + authored.length)
  })

  test("assigns into request.body without replacing what the host put there", async () => {
    const fake = createFakeContext()
    const seeded = defaultInfo("corvus")
    seeded.request.body.top_p = 0.9
    fake.agents.set("corvus", seeded)

    await registerAgents(fake.ctx)
    const request = fake.agents.get("corvus")!.request

    expect(request.body.temperature).toBe(0.2)
    expect(request.body.top_p).toBe(0.9)
    expect(request.settings).toEqual({})
    expect(request.headers).toEqual({})
  })

  test("is idempotent across a reload replay, adding no duplicate rules", async () => {
    const fake = createFakeContext()

    await registerAgents(fake.ctx)
    const afterFirst = snapshot(fake.agents)
    const lengths = ids.map((id) => fake.agents.get(id)!.permissions.length)

    fake.replay()
    fake.replay()

    expect(snapshot(fake.agents)).toEqual(afterFirst)
    expect(ids.map((id) => fake.agents.get(id)!.permissions.length)).toEqual(lengths)
  })

  test("cleanup disposes the transform so the host stops replaying it", async () => {
    const fake = createFakeContext()

    const cleanup = asCleanup(await registerAgents(fake.ctx))
    expect(fake.registrations[0].disposed).toBe(false)

    await cleanup()

    expect(fake.registrations[0].disposed).toBe(true)
    // A disposed transform must not contribute on a later reload.
    fake.agents.clear()
    fake.replay()
    expect(fake.agents.size).toBe(0)
  })
})

describe("registerAgents error isolation", () => {
  test("skips a malformed non-protected agent and reports it", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {})

    try {
      await withCorpus(
        {
          "researcher.md": "---\ndescription: fine\nmode: subagent\n---\nBody",
          "broken.md": "---\nmode: supervisor\n---\nBody",
        },
        async () => {
          const fake = createFakeContext()

          await registerAgents(fake.ctx)

          expect([...fake.agents.keys()]).toEqual(["researcher"])
          expect(errors.mock.calls).toHaveLength(1)
          expect(String(errors.mock.calls[0][0])).toContain('corvus: skipping agent "broken"')
          expect(String(errors.mock.calls[0][0])).toContain('Invalid "mode"')
        },
      )
    } finally {
      errors.mockRestore()
    }
  })

  test("refuses to load at all when a protected agent is malformed", async () => {
    await withCorpus({ "pr-code-reviewer.md": "---\nmode: supervisor\n---\nBody" }, async () => {
      const fake = createFakeContext()

      await expect(registerAgents(fake.ctx)).rejects.toThrow(
        'corvus: refusing to load without protected agent "pr-code-reviewer"',
      )
      expect(fake.agents.size).toBe(0)
    })
  })
})
