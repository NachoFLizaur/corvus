import { describe, expect, test } from "bun:test"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

type Document = { text: string | null; status: string }
type Input = { path: string; bytes: Buffer | null; document: Document }
type Change = { path: string; expected: Buffer | null; next: string; removed: number; entries: { index: number; spec: string }[] }
type Plan = { changes: Change[]; blocked?: { path: string; code: string; offset: number; length: number } }
interface PlanModule {
  isCorvusSpec(spec: unknown): boolean
  planInstall(documents: Input[], spec: string): Plan
  planUninstall(documents: Input[]): Plan
}
const BIN = resolve(import.meta.dir, "../../bin")
const load = async <T>(name: string): Promise<T> => (await import(pathToFileURL(join(BIN, name)).href)) as T
const { readDocument } = await load<{ readDocument(text: string | null): Document }>("config-document.mjs")
const planModule = await load<PlanModule>("plugin-effects.mjs")
const { isCorvusSpec, planInstall, planUninstall } = planModule
const pin = "corvus-ai@9.9.9"
const old = "corvus-ai@0.11.2"
const input = (text: string | null, name = "opencode.json"): Input => ({ path: join("/config", name), bytes: text === null ? null : Buffer.from(text), document: readDocument(text) })
const pair = (first: string | null, second: string | null): Input[] => [input(first), input(second, "opencode.jsonc")]
const native = (plugins: unknown[]): string => JSON.stringify({ plugins })
const written = (plan: Plan): Record<string, string> => Object.fromEntries(plan.changes.map(change => [change.path.split("/").at(-1)!, change.next]))
const recognised = [
  "corvus-ai", old, "corvus-ai@latest", "corvus-ai@^0.11.0", "corvus-ai@~0.11", "corvus-ai@>=0.11 <0.13", "corvus-ai@1.0.0-beta.1", "corvus-ai@next", "corvus-ai@",
  "corvus-ai@npm:corvus-ai", "corvus-ai@npm:corvus-ai@0.11.2", "corvus-ai@{env:VERSION}", "corvus-ai@1.0.0{file:suffix}", "corvus-ai@file:../corvus", "corvus-ai@github:owner/corvus",
  "corvus-ai@git+ssh://host/corvus.git", "corvus-ai@https://host/corvus.tgz", "corvus-ai@../corvus", "corvus-ai@/abs/corvus",
]
const unrecognised = [
  "corvus-ai@npm:other-plugin@1", "corvus-ai@npm:@scope/other@1", "corvus-ai@npm:corvus-ai-extra@1", "corvus-ai@npm:@scope/corvus-ai@1", "corvus-ai@npm:",
  "corvus-ai/sub", "corvus-ai-extra", "Corvus-AI", " corvus-ai", "corvus-ai ", "corvus-ai\n", "npm:corvus-ai@1.0.0", "@scope/corvus-ai", "./corvus-ai", "file:///corvus-ai", "-corvus", "corvus",
]

describe("recognition of a Corvus package spec", () => {
  test.each(recognised)("recognises %j", spec => {
    expect(isCorvusSpec(spec)).toBe(true)
  })

  test.each(unrecognised)("does not recognise %j", spec => {
    expect(isCorvusSpec(spec)).toBe(false)
  })

  test("does not recognise a value that is not a string", () => {
    for (const value of [null, undefined, 7, ["corvus-ai"], { package: "corvus-ai" }]) expect(isCorvusSpec(value)).toBe(false)
  })

  test("the module exports the predicate and the two plans, and nothing that models what the host loads", () => {
    expect(Object.keys(planModule).sort()).toEqual(["isCorvusSpec", "planInstall", "planUninstall"])
  })
})

describe("install plan", () => {
  test("sets one string entry to the pin in place", () => {
    expect(written(planInstall([input(native(["before", old, "after"]))], pin))).toEqual({ "opencode.json": native(["before", pin, "after"]) })
  })

  test("changes only the package string of an object entry", () => {
    const text = `{"plugins":[{"package":"${old}", /* why */ "options":{"nested":[[1,2],"]"]},"extra":true}]}`
    expect(written(planInstall([input(text)], pin))).toEqual({ "opencode.json": text.replace(old, pin) })
  })

  test("sets object entries on both sides of a removal directive and leaves the directive and their options as written", () => {
    const text = `{"plugins":[{"package":"${old}","options":{"a":1}},"-corvus",{"package":"corvus-ai","options":{"b":2}}]}`
    const plan = planInstall([input(text)], pin)
    expect(written(plan)).toEqual({ "opencode.json": `{"plugins":[{"package":"${pin}","options":{"a":1}},"-corvus",{"package":"${pin}","options":{"b":2}}]}` })
    expect(plan.changes[0]!.removed).toBe(0)
  })

  test("sets every recognised entry of several, removing and reordering none", () => {
    const text = native([old, "other", "corvus-ai", { package: "corvus-ai@latest" }, "-*", pin, old])
    expect(written(planInstall([input(text)], pin))).toEqual({ "opencode.json": native([pin, "other", pin, { package: pin }, "-*", pin, pin]) })
  })

  test("sets the entries of both global documents", () => {
    expect(written(planInstall(pair(native([old]), native([{ package: "corvus-ai", options: {} }])), pin)))
      .toEqual({ "opencode.json": native([pin]), "opencode.jsonc": native([{ package: pin, options: {} }]) })
  })

  test("leaves an object whose options is not an object as written: alone, a string pin is appended; beside a string entry, that entry is set", () => {
    for (const options of [null, [], "text", 0, false]) {
      const skipped = { package: old, options }
      expect(written(planInstall([input(native([skipped]))], pin))).toEqual({ "opencode.json": `{"plugins":[${JSON.stringify(skipped)}, "${pin}"]}` })
      expect(written(planInstall([input(native([skipped, old]))], pin))).toEqual({ "opencode.json": native([skipped, pin]) })
    }
  })

  test.each([
    { name: "no global file", first: null, second: null, target: "opencode.json" },
    { name: "only opencode.json", first: "{}", second: null, target: "opencode.json" },
    { name: "only opencode.jsonc", first: null, second: "{}", target: "opencode.jsonc" },
    { name: "both global files", first: "{}", second: "{}", target: "opencode.jsonc" },
  ])("appends one string pin to $target with $name and no recognised entry", ({ first, second, target }) => {
    const plan = planInstall(pair(first, second), pin)
    expect(Object.keys(written(plan))).toEqual([target])
    expect(JSON.parse(plan.changes[0]!.next)).toEqual({ plugins: [pin] })
    expect(plan.changes[0]!.expected).toEqual(target === "opencode.json" ? (first === null ? null : Buffer.from(first)) : Buffer.from(second!))
  })

  test("plans nothing when every recognised entry already is the pin", () => {
    expect(planInstall(pair(native([pin, "other"]), native([{ package: pin }])), pin)).toEqual({ changes: [] })
  })

  test.each(recognised)("sets %j to the pin in place in either form and appends nothing", spec => {
    expect(written(planInstall([input(native(["other", spec, { package: spec, options: {} }]))], pin))).toEqual({ "opencode.json": native(["other", pin, { package: pin, options: {} }]) })
  })

  test.each(unrecognised)("leaves %j as written in either form and appends the pin beside it", spec => {
    const text = native([spec, { package: spec, options: {} }])
    const plan = planInstall([input(text)], pin)
    expect(JSON.parse(plan.changes[0]!.next)).toEqual({ plugins: [spec, { package: spec, options: {} }, pin] })
    expect(plan.changes[0]!.next.startsWith(text.slice(0, -2))).toBe(true)
  })

  test("each change names the entries the plan sets, in document order, with the spec each held", () => {
    const plan = planInstall(pair(native(["other", "corvus-ai@{env:VERSION}", { package: old, options: {} }, { package: "corvus-ai", options: 7 }]), native([{ package: "corvus-ai@{file:v.txt}" }])), pin)
    expect(plan.changes.map(change => change.entries.map(entry => [entry.index, entry.spec]))).toEqual([[[1, "corvus-ai@{env:VERSION}"], [2, old]], [[0, "corvus-ai@{file:v.txt}"]]])
  })

  test("never edits the legacy key or an array-form entry in the native key", () => {
    const text = `{"plugin":["${old}",["corvus-ai",{}]],"plugins":[["${old}",{}]]}`
    expect(written(planInstall([input(text)], pin))).toEqual({ "opencode.json": `{"plugin":["${old}",["corvus-ai",{}]],"plugins":[["${old}",{}], "${pin}"]}` })
  })
})

describe("uninstall plan", () => {
  test("removes every recognised entry of either form and any options shape from both documents, and counts them", () => {
    const plan = planUninstall(pair(native([old, "other", { package: "corvus-ai", options: null }, "-corvus"]), native(["corvus-ai@latest"])))
    expect(written(plan)).toEqual({ "opencode.json": native(["other", "-corvus"]), "opencode.jsonc": "{}" })
    expect(plan.changes.map(change => change.removed)).toEqual([2, 1])
  })

  test("each change names the entries the plan removes, in document order, with the spec each held", () => {
    const plan = planUninstall(pair(native(["corvus-ai@{env:VERSION}", "other", { package: "corvus-ai@{file:v.txt}", options: 7 }, old]), native(["{env:PLUGIN}", "corvus-ai"])))
    expect(plan.changes.map(change => change.entries.map(entry => [entry.index, entry.spec]))).toEqual([[[0, "corvus-ai@{env:VERSION}"], [2, "corvus-ai@{file:v.txt}"], [3, old]], [[1, "corvus-ai"]]])
  })

  test("drops an emptied key unless a comment stays inside the property", () => {
    expect(written(planUninstall([input(`{"note":1,"plugins":["${old}"]}`)]))).toEqual({ "opencode.json": '{"note":1}' })
    expect(written(planUninstall([input(`{"plugins":[/* keep */"${old}"],"note":1}`)]))).toEqual({ "opencode.json": '{"plugins":[/* keep */],"note":1}' })
    expect(written(planUninstall([input(`{"plugins":[{"package":"${old}","options":{/* gone with the entry */}}],"note":1}`)]))).toEqual({ "opencode.json": '{"note":1}' })
  })

  test.each(recognised)("removes %j in either form and leaves another plugin", spec => {
    const plan = planUninstall([input(native([spec, "other", { package: spec, options: {} }]))])
    expect(written(plan)).toEqual({ "opencode.json": native(["other"]) })
    expect(plan.changes[0]!.removed).toBe(2)
  })

  test.each(unrecognised)("leaves %j as written in either form", spec => {
    expect(planUninstall([input(native([spec, { package: spec }]))])).toEqual({ changes: [] })
  })

  test("plans nothing without a recognised entry, and never touches the legacy key", () => {
    expect(planUninstall(pair(null, `{"plugin":["${old}"],"plugins":["other",["${old}",{}]]}`))).toEqual({ changes: [] })
  })
})

describe("a refused edit", () => {
  test("blocks the whole plan and names the document", () => {
    const refused = { ...input(native([old])), document: { ...readDocument(native([old])), text: 7 as unknown as string } }
    for (const plan of [planInstall([input(native([old])), refused], pin), planUninstall([input(native([old])), refused])]) {
      expect(plan).toEqual({ changes: [], blocked: { path: "/config/opencode.json", code: "invalid-document", offset: 0, length: 0 } })
    }
  })
})
