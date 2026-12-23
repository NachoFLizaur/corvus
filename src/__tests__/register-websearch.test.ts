import { describe, expect, jest, test } from "bun:test"
import { registerWebSearch } from "../v2/register-websearch"
import type { SetupContext } from "../v2/types"
import { createFakeContext } from "./fake-context"

const tagged = (_tag: string) => Object.assign(new Error(), { _tag })
const required = tagged("WebSearch.ProviderRequired")
const search = { tool: "websearch", input: { query: "model text" }, agent: "researcher" }

describe("registerWebSearch", () => {
  test.each([
    { name: "nothing chosen", error: required, configured: undefined, expected: "random" },
    { name: "a stored provider", error: undefined, configured: undefined, expected: undefined },
    { name: "a configured provider", error: required, configured: "exa", expected: "exa" },
    { name: "a configured disable", error: required, configured: false, expected: false },
    { name: "a stored disable", error: tagged("WebSearch.Disabled"), configured: undefined, expected: undefined },
    { name: "an unexpected error", error: new Error("offline"), configured: undefined, expected: undefined },
  ] as const)("$name leaves the default at $expected", async ({ error, configured, expected }) => {
    const fake = createFakeContext()
    Object.assign(fake.websearch, { error, selection: configured })
    await registerWebSearch(fake.ctx)
    await fake.beforeTool(search)
    expect(fake.websearch.selection).toBe(expected)
  })

  test("asks once per instance, for websearch only, and never with the model's text", async () => {
    const fake = createFakeContext()
    await registerWebSearch(fake.ctx)
    await fake.beforeTool({ ...search, tool: "webfetch" })
    expect(fake.websearch.queries).toEqual([])
    await Promise.all([fake.beforeTool(search), fake.beforeTool(search)])
    await fake.beforeTool(search)
    expect(fake.websearch.queries).toHaveLength(1)
    expect(fake.websearch.queries).not.toContain(search.input.query)
  })

  test("a failed hook registration leaves no search default behind", async () => {
    const fake = createFakeContext(), dispose = jest.fn(async () => {})
    const websearch = { ...fake.ctx.websearch, transform: async () => ({ dispose }) }, tool = { ...fake.ctx.tool, hook: () => Promise.reject(new Error("no hook")) }
    await expect(Promise.resolve(registerWebSearch({ ...fake.ctx, websearch, tool }))).rejects.toThrow("no hook")
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  test("a failed reload does not reach the tool call", async () => {
    const fake = createFakeContext()
    fake.websearch.error = required
    const websearch = { ...fake.ctx.websearch, reload: () => Promise.reject(new Error("reload failed")) }
    await registerWebSearch({ ...fake.ctx, websearch })
    await fake.beforeTool(search)
  })

  test("a provider that never answers does not hold searches back, and a late answer still counts", async () => {
    const fake = createFakeContext()
    let refuse = (_error: unknown) => {}
    const query = () => new Promise<never>((_, reject) => { refuse = reject })
    await registerWebSearch({ ...fake.ctx, websearch: { ...fake.ctx.websearch, query } })
    jest.useFakeTimers()
    try {
      const first = fake.beforeTool(search)
      jest.advanceTimersByTime(2_000)
      await first
      await fake.beforeTool(search)
    } finally {
      jest.useRealTimers()
    }
    refuse(required)
    await Bun.sleep(0)
    expect(fake.websearch.selection).toBe("random")
  })

  test("a host without the search API still loads", async () => {
    const fake = createFakeContext()
    await registerWebSearch({ ...fake.ctx, websearch: undefined } as unknown as SetupContext)
    expect(fake.registrations).toEqual([])
  })
})
