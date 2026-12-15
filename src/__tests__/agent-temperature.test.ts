import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { describe, expect, test } from "bun:test"
import plugin from "../index"
import { loadAgents } from "../load-agents"
import { agentDir } from "../paths"
import { registerHooks } from "../v2/register-hooks"
import { createFakeContext, FAKE_DIRECTORY } from "./fake-context"

type ChatParamsHook = NonNullable<Hooks["chat.params"]>

/**
 * Authored temperatures across the packaged Corvus corpus (12×0.1, 5×0.2, 1×0.3).
 * Kept explicit so a new or changed agent temperature fails this suite instead of
 * silently following whatever loadAgents currently returns.
 */
const AUTHORED_TEMPERATURES = [
  ["code-explorer", 0.1],
  ["code-implementer", 0.1],
  ["code-quality", 0.1],
  ["corvus-auto", 0.2],
  ["corvus-review-auto", 0.2],
  ["corvus-review-light", 0.2],
  ["corvus-review", 0.2],
  ["corvus", 0.2],
  ["plan-reviewer", 0.1],
  ["pr-code-reviewer", 0.1],
  ["pr-comment-writer", 0.1],
  ["pr-context-gatherer", 0.1],
  ["pr-light-reviewer", 0.1],
  ["requirements-analyst", 0.1],
  ["researcher", 0.1],
  ["security-reviewer", 0.1],
  ["task-planner", 0.1],
  ["ux-dx-quality", 0.3],
] as const

describe("v2 session context temperature", () => {
  test("the authored temperature table covers all 18 packaged agents", () => {
    const loaded = loadAgents(agentDir)
    expect(AUTHORED_TEMPERATURES).toHaveLength(18)
    expect(Object.keys(loaded).sort()).toEqual(AUTHORED_TEMPERATURES.map(([name]) => name).sort())
    for (const [name, temperature] of AUTHORED_TEMPERATURES) {
      expect(loaded[name].temperature).toBe(temperature)
    }
  })

  test.each(AUTHORED_TEMPERATURES)(
    "%s reaches the effective session options with its authored temperature",
    async (agent, temperature) => {
      const fake = createFakeContext()
      const cleanup = await registerHooks(fake.ctx)

      try {
        const context = await fake.context({ agent })
        expect(context.options.temperature).toBe(temperature)
      } finally {
        await cleanup?.()
      }
    },
  )

  test.each([0, 0.25, 0.5, 1, 2])(
    "preserves an earlier explicit temperature %p",
    async (_temperature) => {
      const fake = createFakeContext()
      const cleanup = await registerHooks(fake.ctx)

      try {
        const context = await fake.context({
          agent: "corvus-review-auto",
          options: { temperature: _temperature },
        })
        expect(context.options.temperature).toBe(_temperature)
      } finally {
        await cleanup?.()
      }
    },
  )

  test.each([
    ["empty options", {}],
    ["seeded temperature", { temperature: 0.5 }],
    ["seeded zero temperature", { temperature: 0 }],
    ["seeded budget", { maxTokens: 1_000 }],
  ] as const)("leaves an unrelated agent untouched with %s", async (_name, options) => {
    const fake = createFakeContext()
    const before = await fake.context({ agent: "custom-agent", options })
    const cleanup = await registerHooks(fake.ctx)

    try {
      const context = await fake.context({ agent: "custom-agent", options })
      expect(context).toEqual(before)
    } finally {
      await cleanup?.()
    }
  })

  test.each([
    ["openai", "gpt-5"],
    ["github-copilot", "gpt-5"],
  ] as const)("models with omitted output limits still receive temperature (%s / %s)", async (providerID, id) => {
    const fake = createFakeContext()
    const cleanup = await registerHooks(fake.ctx)

    try {
      const context = await fake.context({
        agent: "corvus-review-auto",
        model: { providerID, id },
      })
      expect(context.options).toEqual({ temperature: 0.2 })
      expect(context.options.maxTokens).toBeUndefined()
    } finally {
      await cleanup?.()
    }
  })

  test("temperature is applied independently of the translated request body", async () => {
    const fake = createFakeContext()
    const cleanup = await registerHooks(fake.ctx)
    expect(fake.registrations).toEqual([{ kind: "session.hook", disposed: false }])

    try {
      const context = await fake.context({ agent: "corvus-review-auto" })
      expect(context.options.temperature).toBe(0.2)
      expect("request" in context).toBe(false)
      expect(Object.keys(context).sort()).toEqual([
        "agent", "messages", "model", "options", "sessionID", "system", "tools",
      ])
    } finally {
      await cleanup?.()
    }
  })
})

describe("v1 chat.params temperature behavior", () => {
  test("does not inject authored temperature and preserves existing output fields", async () => {
    const hooks = await plugin({ directory: FAKE_DIRECTORY } as PluginInput)
    const hook = hooks["chat.params"]!
    const input = {
      agent: "corvus-review-auto",
      model: { providerID: "fake", api: { id: "fake-model" }, limit: { output: 128_000 } },
    } as Parameters<ChatParamsHook>[0]

    const seeded: Parameters<ChatParamsHook>[1] = {
      temperature: 0.5,
      topP: 0.9,
      topK: 40,
      maxOutputTokens: undefined,
      options: { custom: true },
    }
    const before = structuredClone(seeded)
    await hook(input, seeded)
    expect(seeded).toEqual({ ...before, maxOutputTokens: 32_000 })

    const omitted = {
      topP: 0.9,
      topK: 40,
      options: { custom: true },
    } as unknown as Parameters<ChatParamsHook>[1]
    const beforeOmitted = structuredClone(omitted)
    await hook(input, omitted)
    expect(omitted).toEqual({ ...beforeOmitted, maxOutputTokens: 32_000 })
    expect(omitted.temperature).toBeUndefined()
  })
})
