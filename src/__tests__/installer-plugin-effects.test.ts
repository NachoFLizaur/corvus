import { describe, expect, test } from "bun:test"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import jsonc from "jsonc-parser"

type Entry = { index: number; form: string; spec?: string; span: { offset: number; length: number } }
type Document = { text: string | null; status: string; certainty: string; plugins: { entries: Entry[] }; legacy: { entries: Entry[] } }
type LocalIdentity = { status: string; path?: string; reason?: string; name?: string }
type Observation = { path: string; scope: "global" | "other"; physicalId?: string; document: Document; localIdentities?: Record<string, LocalIdentity> }
type Reason = { code: string; winner?: string; directive?: string; dependency?: { code: string } }
type Row = { id: string; path: string; scope: string; physicalId: string; key: string; form: string; index: number; spec: string; kind: string; effect: string; predictedEffect?: string; reason: Reason; affected?: string[]; action?: string }
type Qualification = { code: string; path?: string; source?: string; status?: string }
type Model = { entries: Row[]; skipped: Row[]; certainty: string; qualifications: Qualification[]; loaded: { spec: string | null; entry: string | null; effect: string; qualified: boolean } }
type Options = { env?: Record<string, string>; uninspectedSources?: string[]; discoveryQualifications?: Qualification[] }
type Change = { physicalId: string; path: string; paths: string[]; operations: { type: string; index?: number; spec?: string }[]; expected: string | null; next: string; certainty: string }
type Plan = { changes: Change[]; blocked: Qualification[]; current: Model; predicted: Model; installed: boolean; unchanged?: { path: string; paths: string[]; physicalId: string; reason: string }[] }
interface EffectsModule {
  isCorvusSpec(spec: unknown): boolean
  isCorvusEntry(entry: Entry, key: string): boolean
  localPluginPath(spec: unknown, configPath: string): { path?: string; reason?: string } | null
  identifyEntry(entry: Entry, key: string, localIdentity?: LocalIdentity): { kind: string; editable: boolean; localIdentity?: LocalIdentity }
  modelPluginEffects(observations: Observation[], options?: Options): Model
  planInstall(observations: Observation[], spec: string, options?: Options): Plan
  planUninstall(observations: Observation[], options?: Options): Plan
}
const BIN = resolve(import.meta.dir, "../../bin")
const load = async <T>(name: string): Promise<T> => (await import(pathToFileURL(join(BIN, name)).href)) as T
const { readDocument } = await load<{ readDocument(text: string | null, options?: Options): Document }>("config-document.mjs")
const { isCorvusSpec, isCorvusEntry, localPluginPath, identifyEntry, modelPluginEffects, planInstall, planUninstall } = await load<EffectsModule>("plugin-effects.mjs")
const pin = "corvus-ai@0.12.0"
const old = "corvus-ai@0.11.2"
const observation = (text: string | null, name = "opencode.json", scope: "global" | "other" = "global", options?: Options): Observation => {
  const path = join(scope === "global" ? "/config" : "/project", name)
  return { path, scope, physicalId: path, document: readDocument(text, options) }
}
const pair = (first: string | null, second: string | null) => [observation(first), observation(second, "opencode.jsonc")]
const native = (plugins: unknown[]) => JSON.stringify({ plugins })
const corvus = (model: Model) => model.entries.filter(row => row.kind === "corvus")
const effects = (model: Model) => corvus(model).map(row => row.effect)
const data = (change: Change) => jsonc.parse(change.next, [], { allowTrailingComma: true })
const selectors = (model: Model) => model.entries.filter(row => row.kind === "selector")

describe("owned plugin entries", () => {
  test("resolves only direct host paths and leaves indirect or version-dependent forms unidentified", () => {
    for (const spec of ["file:///local/plugin", "/local/plugin", "../local/plugin"]) expect(localPluginPath(spec, "/config/opencode.json")).toEqual({ path: "/local/plugin" })
    expect(localPluginPath("./plugin", "/config/opencode.json")).toEqual({ path: "/config/plugin" })
    for (const spec of ["file://remote/plugin", "file:///bad%zz", "/local/../plugin", "/local/plugin/", "file:../plugin", "FILE:///plugin", "~/plugin", "~", ".", "..", "C:\\plugin", "C:plugin", "\\plugin", "\\\\server\\plugin", ".\\plugin", "../{env:PLUGIN}"]) {
      expect(localPluginPath(spec, "/config/opencode.json")?.reason).toBeDefined()
      expect(localPluginPath(spec, "/config/opencode.json")?.path).toBeUndefined()
    }
    for (const spec of [pin, "npm:corvus-ai@1", "some/package", "-corvus", null]) expect(localPluginPath(spec, "/config/opencode.json")).toBeNull()
  })

  test("uses injected local identities without granting edit ownership or mutating inputs", () => {
    const entry = readDocument(native(["./plugin"])).plugins.entries[0]!
    const before = JSON.stringify(entry)
    const identities: [string, string | undefined, string][] = [["identified", "corvus-ai", "corvus"], ["identified", "another-plugin", "other"], ["unidentified", undefined, "local-unidentified"], ["ignored", undefined, "local-ignored"]]
    for (const [status, name, kind] of identities) {
      const localIdentity = { status: status!, path: "/config/plugin", name }
      expect(identifyEntry(entry, "plugins", localIdentity)).toEqual({ kind, editable: false, localIdentity })
    }
    expect(identifyEntry(entry, "plugins").kind).toBe("local-unidentified")
    expect(identifyEntry(readDocument(native([pin])).plugins.entries[0]!, "plugins")).toEqual({ kind: "corvus", editable: true })
    expect(JSON.stringify(entry)).toBe(before)
  })

  test("models identified local Corvus paths in load order while editing only package specs", () => {
    for (const key of ["plugin", "plugins"]) for (const form of ["string", key === "plugin" ? "tuple" : "object"]) {
      const spec = "./plugin"
      const value = form === "tuple" ? [spec, {}] : form === "object" ? { package: spec } : spec
      const doc = observation(JSON.stringify({ [key]: [value, old] }))
      doc.localIdentities = { [spec]: { status: "identified", name: "corvus-ai", path: "/config/plugin" } }
      const before = JSON.stringify(doc)
      const plan = planInstall([doc], pin)
      expect(plan.installed).toBe(false)
      expect(effects(plan.predicted)).toEqual(key === "plugin" ? ["active", "failed-duplicate", "failed-duplicate"] : ["active", "failed-duplicate"])
      expect(plan.predicted.loaded.spec).toBe(spec)
      const valueAfter = data(plan.changes[0]!)
      expect(valueAfter[key][0]).toEqual(value)
      expect(valueAfter.plugins).toContain(pin)
      const removed = planUninstall([doc])
      expect(removed.predicted.loaded.spec).toBe(spec)
      expect(data(removed.changes[0] ?? { next: doc.document.text } as Change)[key][0]).toEqual(value)
      expect(JSON.stringify(doc)).toBe(before)
    }
  })

  test("deduplicates equal resolved local targets but not different directories with the same manifest name", () => {
    const doc = observation(native(["./plugin", "file:///config/plugin", "/another/plugin", pin, "-corvus", "corvus"]))
    doc.localIdentities = Object.fromEntries(["./plugin", "file:///config/plugin", "/another/plugin"].map(spec => [spec, { status: "identified", name: "corvus-ai", path: spec === "/another/plugin" ? spec : "/config/plugin" }]))
    const model = modelPluginEffects([doc])
    expect(effects(model)).toEqual(["deduplicated", "active", "failed-duplicate", "failed-duplicate"])
    expect(model.loaded.spec).toBe("file:///config/plugin")
    expect(selectors(model).map(row => row.action)).toEqual(["remove", "enable"])
  })

  test("qualifies missing local identities and permits identified other packages without a Corvus claim", () => {
    const doc = observation(native(["./plugin", old]))
    for (const status of [undefined, "unidentified", "identified", "ignored"]) {
      doc.localIdentities = status ? { "./plugin": { status, ...(status === "identified" ? { name: "another-plugin" } : {}) } } : {}
      const plan = planInstall([doc], pin)
      expect(plan.installed).toBe(status === "identified" || status === "ignored")
      expect(plan.predicted.loaded.effect).toBe(status === "identified" || status === "ignored" ? "active" : "unresolved")
      expect(data(plan.changes[0]!).plugins).toEqual(["./plugin", pin])
      expect(planUninstall([doc]).predicted.loaded.effect).toBe(status === "identified" || status === "ignored" ? "absent" : "unresolved")
    }
  })

  test("matches only the owned bare and versioned package specs", () => {
    for (const spec of ["corvus-ai", pin, "corvus-ai@", "corvus-ai@latest"]) expect(isCorvusSpec(spec)).toBe(true)
    for (const spec of [null, 1, {}, "Corvus-ai", "corvus", "corvus-ai-helper", "file://corvus-ai", "./corvus-ai", "/corvus-ai", "npm:corvus-ai@1", " corvus-ai"]) {
      expect(isCorvusSpec(spec)).toBe(false)
    }
  })

  test("recognizes native strings and objects and legacy strings and tuples without recognizing skipped forms", () => {
    const doc = readDocument(JSON.stringify({ plugins: [pin, { package: old, options: {} }, [pin, {}], 1], plugin: [pin, [old, {}], { package: pin }, false] }))
    expect(doc.plugins.entries.map(entry => isCorvusEntry(entry, "plugins"))).toEqual([true, true, false, false])
    expect(doc.legacy.entries.map(entry => isCorvusEntry(entry, "plugin"))).toEqual([true, true, false, false])
    const model = modelPluginEffects([{ ...observation(null), document: doc }])
    expect(corvus(model).map(row => [row.key, row.form, row.index, row.spec])).toEqual([
      ["plugin", "string", 0, pin], ["plugin", "tuple", 1, old], ["plugins", "string", 0, pin], ["plugins", "object", 1, old],
    ])
    expect(model.skipped.map(row => [row.key, row.index, row.reason.code])).toEqual([
      ["plugin", 2, "malformed-entry"], ["plugin", 3, "malformed-entry"], ["plugins", 2, "malformed-entry"], ["plugins", 3, "malformed-entry"],
    ])
  })

  test("loads object-native and tuple-legacy forms", () => {
    for (const text of [native([{ package: pin, options: { enabled: true } }]), JSON.stringify({ plugin: [[pin, {}]] })]) {
      const model = modelPluginEffects([observation(text)])
      expect(effects(model)).toEqual(["active"])
      expect(model.loaded.spec).toBe(pin)
    }
  })

  test("skips malformed entries rather than predicting that their package loads", () => {
    for (const text of [native([[pin, {}], 1, false, null]), JSON.stringify({ plugin: [{ package: pin }, 1, false, null] })]) {
      const model = modelPluginEffects([observation(text)])
      expect(model.loaded.effect).toBe("absent")
      expect(model.entries).toEqual([])
      expect(model.skipped.length).toBe(4)
    }
    for (const entry of [{ package: pin, options: [] }, { package: pin, options: null }, { package: pin, options: false }]) {
      const model = modelPluginEffects([observation(native([entry]))])
      expect(model.loaded.effect).toBe("absent")
      expect(effects(model)).toEqual(["disabled"])
      expect(corvus(model)[0]!.reason.code).toBe("malformed-entry")
    }
    for (const tuple of [[pin], [pin, null], [pin, []], [pin, {}, 1]]) {
      expect(modelPluginEffects([observation(JSON.stringify({ plugin: [tuple] }))]).loaded.effect).toBe("absent")
    }
  })
})

describe("ordered plugin effects", () => {
  test("keeps the first different-spec plugin id and marks the later one as a failed duplicate", () => {
    const model = modelPluginEffects([observation(native([old, pin]))])
    expect(effects(model)).toEqual(["active", "failed-duplicate"])
    expect(model.loaded).toEqual({ spec: old, entry: "0:plugins:0", effect: "active", qualified: false })
    expect(corvus(model)[1]!.reason).toEqual({ code: "duplicate-plugin-id", winner: "0:plugins:0" })
  })

  test("folds legacy entries before native entries even when the native property occurs first", () => {
    const model = modelPluginEffects([observation(JSON.stringify({ plugins: [pin], plugin: [[old, {}]] }))])
    expect(effects(model)).toEqual(["active", "failed-duplicate"])
    expect(corvus(model).map(row => row.key)).toEqual(["plugin", "plugins"])
    expect(model.loaded.spec).toBe(old)
  })

  test("loads the first global file before the second for either key", () => {
    for (const key of ["plugin", "plugins"]) {
      const model = modelPluginEffects(pair(JSON.stringify({ [key]: [old] }), native([pin])))
      expect(effects(model)).toEqual(["active", "failed-duplicate"])
      expect(model.loaded.spec).toBe(old)
      expect(corvus(model).map(row => row.path)).toEqual(["/config/opencode.json", "/config/opencode.jsonc"])
    }
  })

  test("keeps the first legacy spec ahead of later legacy and native specs", () => {
    const model = modelPluginEffects([observation(JSON.stringify({ plugin: [pin, old], plugins: [old] }))])
    expect(effects(model)).toEqual(["active", "deduplicated", "failed-duplicate"])
    expect(model.loaded.spec).toBe(pin)
    expect(corvus(model)[1]!.reason).toEqual({ code: "exact-target-replaced", winner: "0:plugins:0" })
  })

  test("exact-target replacement uses the last occurrence without moving its first boot position", () => {
    const model = modelPluginEffects([observation(JSON.stringify({ plugin: [[old, { a: 1 }]], plugins: [pin, { package: old, options: { a: 2 } }] }))])
    expect(effects(model)).toEqual(["deduplicated", "failed-duplicate", "active"])
    expect(model.loaded).toEqual({ spec: old, entry: "0:plugins:1", effect: "active", qualified: false })
    expect(corvus(model)[0]!.reason).toEqual({ code: "exact-target-replaced", winner: "0:plugins:1" })
  })

  test("counts each aliased name as a host read but plans only one physical replacement", () => {
    for (const physicalId of ["/config/opencode.json", "/config/opencode.jsonc"]) {
      const docs = pair(native([old, "other", "corvus-ai"]), native([old, "other", "corvus-ai"]))
        .map(item => ({ ...item, physicalId }))
      const before = JSON.stringify(docs)
      expect(effects(modelPluginEffects(docs))).toEqual(["deduplicated", "deduplicated", "active", "failed-duplicate"])
      const plan = planInstall(docs, pin)
      expect(plan.changes.length).toBe(1)
      expect(plan.changes[0]!.physicalId).toBe(physicalId)
      expect(plan.changes[0]!.paths).toEqual(["/config/opencode.json", "/config/opencode.jsonc"])
      expect(data(plan.changes[0]!)).toEqual({ plugins: [pin, "other"] })
      expect(effects(plan.predicted)).toEqual(["deduplicated", "active"])
      expect(plan.installed).toBe(true)
      expect(JSON.stringify(docs)).toBe(before)
    }
  })

  test("reports other-scope entries read-only behind an earlier global winner", () => {
    const docs = [observation(JSON.stringify({ plugin: [old] })), observation(native([pin]), "opencode.json", "other")]
    const model = modelPluginEffects(docs)
    expect(effects(model)).toEqual(["active", "failed-duplicate"])
    expect(corvus(model)[1]!.scope).toBe("other")
    expect(corvus(model)[1]!.path).toBe("/project/opencode.json")
    expect(planInstall(docs, pin).changes.map(change => change.path)).toEqual(["/config/opencode.json"])
    expect(effects(planUninstall(docs).predicted)).toEqual(["active", "failed-duplicate"])
  })

  for (const selector of ["-corvus", "-*"]) {
    test(`preserves ${selector} and models its position within an array and across global files`, () => {
      for (const docs of [[observation(native([pin, selector]))], pair(native([pin]), native([selector]))]) {
        const model = modelPluginEffects(docs)
        expect(effects(model)).toEqual(["disabled"])
        expect(model.loaded.effect).toBe("disabled")
        const directive = selectors(model)[0]!
        expect(directive.spec).toBe(selector)
        expect(directive.action).toBe("remove")
        expect(directive.affected).toEqual(["0:plugins:0"])
        expect(corvus(model)[0]!.reason).toEqual({ code: "disabled-by-selector", directive: directive.id })
      }
      for (const enable of ["corvus", "*"]) {
        for (const docs of [[observation(native([pin, selector, enable]))], pair(native([pin]), native([selector, enable]))]) {
          const model = modelPluginEffects(docs)
          expect(model.loaded.spec).toBe(pin)
          expect(effects(model)).toEqual(["active"])
          expect(selectors(model).map(row => row.reason.code)).toEqual(["selector-disabled", "selector-enabled"])
        }
      }
      for (const docs of [[observation(native([selector, pin]))], pair(native([selector]), native([pin]))]) {
        expect(modelPluginEffects(docs).loaded.spec).toBe(pin)
        expect(selectors(modelPluginEffects(docs))[0]!.reason.code).toBe("selector-no-match")
      }
      for (const spec of [pin, old]) {
        for (const docs of [[observation(native([pin, selector, spec]))], pair(native([pin]), native([selector, spec]))]) {
          const model = modelPluginEffects(docs)
          expect(model.loaded.spec).toBe(pin)
          expect(effects(model)).toEqual(spec === pin ? ["deduplicated", "active"] : ["active", "failed-duplicate"])
        }
      }
    })
  }

  test("does not match dotted prefix selectors against an undotted plugin id", () => {
    const model = modelPluginEffects([observation(native([pin, "-corvus.*", "-other.*", "corvus.*", "opencode.*"]))])
    expect(model.loaded.spec).toBe(pin)
    expect(selectors(model)).toEqual([])
  })

  test("does not treat object or tuple package targets with a leading dash as removal strings", () => {
    for (const doc of [observation(native([pin, { package: "-corvus" }])), observation(JSON.stringify({ plugin: [["-corvus", {}]], plugins: [pin] }))]) {
      expect(modelPluginEffects([doc]).loaded.spec).toBe(pin)
      expect(selectors(modelPluginEffects([doc]))).toEqual([])
    }
  })

  test("qualifies a bare enable target before a known load and a lone removal marker", () => {
    for (const [spec, code] of [["corvus", "unknown-selector-target"], ["-", "invalid-removal-directive"]]) {
      const model = modelPluginEffects([observation(native([spec, pin]))])
      expect(model.loaded.effect).toBe("unresolved")
      expect(model.qualifications.map(item => item.code)).toContain(code)
    }
  })
})

describe("prediction qualifications", () => {
  test("makes all dependent effects unresolved when any inspected document has uncertain operations", () => {
    const unresolved = observation('{"note":"{env:MISSING}"}', "opencode.jsonc")
    const model = modelPluginEffects([observation(native([pin])), unresolved])
    expect(model.certainty).toBe("unresolved")
    expect(effects(model)).toEqual(["unresolved"])
    expect(corvus(model)[0]!.predictedEffect).toBe("active")
    expect(corvus(model)[0]!.reason.dependency!.code).toBe("unresolved-document")
    expect(model.loaded).toEqual({ spec: null, entry: null, effect: "unresolved", qualified: true })
  })

  test("qualifies a matching environment evaluation without carrying evaluated values", () => {
    const options = { env: { KEY: "PRIVATE_PROVIDER_VALUE" } }
    const doc = observation('{"plugins":[],"note":"{env:KEY}"}', "opencode.json", "global", options)
    const plan = planInstall([doc], pin, options)
    expect(plan.installed).toBe(true)
    expect(plan.predicted.certainty).toBe("environment-dependent")
    expect(plan.predicted.loaded.qualified).toBe(true)
    expect(plan.predicted.loaded.spec).toBe(pin)
    expect(plan.changes[0]!.next).toContain("{env:KEY}")
    expect(JSON.stringify(plan)).not.toContain(options.env.KEY)
  })

  test("allows raw edits but no installed claim when expansion changes plugin operations", () => {
    const options = { env: { REST: '\", "plugins":["-corvus"], "note":"' } }
    const doc = observation(`{"plugins":["${old}"],"note":"{env:REST}"}`, "opencode.json", "global", options)
    const plan = planInstall([doc], pin, options)
    expect(plan.changes.length).toBe(1)
    expect(data(plan.changes[0]!)).toEqual({ plugins: [pin], note: "{env:REST}" })
    expect(plan.predicted.loaded.effect).toBe("unresolved")
    expect(plan.installed).toBe(false)
    expect(JSON.stringify(plan)).not.toContain(options.env.REST)
  })

  test("marks uninspected sources by name and prevents an unqualified loaded answer", () => {
    const model = modelPluginEffects([observation(native([pin]))], { uninspectedSources: ["OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "OPENCODE_CONFIG"] })
    expect(model.qualifications).toEqual([
      { code: "uninspected-source", source: "OPENCODE_CONFIG" }, { code: "uninspected-source", source: "OPENCODE_CONFIG_CONTENT" },
    ])
    expect(model.loaded.effect).toBe("unresolved")
    expect(effects(model)).toEqual(["unresolved"])
  })

  test("retains discovery qualifications when the host versions load different project sources", () => {
    const options = { discoveryQualifications: [{ code: "version-dependent-project-discovery" }] }
    const plan = planInstall([observation(native([old]))], pin, options)
    expect(plan.changes.length).toBe(1)
    expect(plan.predicted.qualifications).toEqual(options.discoveryQualifications)
    expect(plan.predicted.loaded.effect).toBe("unresolved")
    expect(plan.installed).toBe(false)
  })

  test("reports refused and substitution-blocked documents without editing any global document", () => {
    for (const text of ['{"plugins":["corvus-ai@{env:VERSION}"]}', '{"plugins":["{file:package}"]}', '{"plugins":[]} trailing']) {
      const docs = pair(native([old]), text)
      const plan = planInstall(docs, pin)
      expect(plan.changes).toEqual([])
      expect(plan.blocked[0]!.code).toBe("not-editable-document")
      expect(plan.installed).toBe(false)
      expect(plan.predicted.loaded.effect).toBe("unresolved")
    }
  })
})

describe("native global edit planning", () => {
  test("creates the first global file when absent and prefers the last existing global file for an append", () => {
    for (const [first, second, target] of [[null, null, 0], ["{}", null, 0], [null, "{}", 1], ["{}", "{}", 1]] as const) {
      const docs = pair(first, second)
      const plan = planInstall(docs, pin)
      expect(plan.blocked).toEqual([])
      expect(plan.changes.length).toBe(1)
      expect(plan.changes[0]!.path).toBe(docs[target]!.path)
      expect(plan.changes[0]!.operations).toEqual([{ type: "append", spec: pin }])
      expect(data(plan.changes[0]!)).toEqual({ plugins: [pin] })
      expect(plan.current.loaded.effect).toBe("absent")
      expect(plan.predicted.loaded.spec).toBe(pin)
      expect(plan.installed).toBe(true)
    }
  })

  test("updates the first existing string entry in place and preserves unrelated bytes", () => {
    const text = `{"note":1,"plugins":[/*keep*/"other","${old}"]}`
    const plan = planInstall(pair(text, "{}"), pin)
    expect(plan.changes[0]!.next).toBe(text.replace(old, pin))
    expect(plan.changes[0]!.operations).toEqual([{ type: "replace", index: 1, spec: pin }])
    expect(plan.current.loaded.spec).toBe(old)
    expect(plan.predicted.loaded.spec).toBe(pin)
  })

  test("updates only an object package string and leaves options and selectors untouched", () => {
    const text = `{"plugins":[{"package":"${old}","options" : {"nested":[1,2],"enabled":false}},"-other"]}`
    const plan = planInstall([observation(text)], pin)
    expect(plan.changes[0]!.next).toBe(text.replace(old, pin))
    expect(data(plan.changes[0]!)).toEqual({ plugins: [{ package: pin, options: { nested: [1, 2], enabled: false } }, "-other"] })
    expect(plan.installed).toBe(true)
  })

  test("removes every other owned native entry with sequentially valid indexes across both files", () => {
    const docs = pair(native(["before", old, pin, "middle", "corvus-ai", "after"]), native([{ package: old, options: {} }, "other", pin]))
    const plan = planInstall(docs, pin)
    expect(plan.changes.map(change => change.operations)).toEqual([
      [{ type: "replace", index: 1, spec: pin }, { type: "remove", index: 4 }, { type: "remove", index: 2 }],
      [{ type: "remove", index: 2 }, { type: "remove", index: 0 }],
    ])
    expect(plan.changes.map(data)).toEqual([{ plugins: ["before", pin, "middle", "after"] }, { plugins: ["other"] }])
    expect(effects(plan.predicted)).toEqual(["active"])
    expect(plan.installed).toBe(true)
  })

  for (const options of [null, [], "text", 5]) {
    const ignored = JSON.stringify({ package: old, options })
    test.each([
      [`{"plugins":[${ignored},"${old}"]}`, `{"plugins":[${ignored},"${pin}"]}`],
      [`{"plugins":["${old}",${ignored}]}`, `{"plugins":["${pin}",${ignored}]}`],
      [`{"plugins":[${ignored},"${old}","corvus-ai"]}`, `{"plugins":[${ignored},"${pin}"]}`],
      [`{"plugins":[${ignored}]}`, `{"plugins":[${ignored}, "${pin}"]}`],
    ])(`keeps the first entry the host loads and leaves an object with options ${JSON.stringify(options)} as written %s`, (text, next) => {
      const plan = planInstall([observation(text)], pin)
      expect(plan.blocked).toEqual([])
      expect(plan.changes.map(change => change.next)).toEqual([next])
      expect(plan.changes[0]!.next).toContain(ignored)
      expect(effects(plan.predicted).filter(effect => effect === "active")).toEqual(["active"])
      expect(plan.predicted.loaded.spec).toBe(pin)
      expect(plan.predicted.skipped.map(row => [row.form, row.spec, row.reason.code])).toEqual([["object", old, "malformed-entry"]])
      expect(plan.installed).toBe(true)
    })
  }

  test("keeps the loadable entry of a later global file ahead of an ignored object in the first", () => {
    const ignored = native([{ package: pin, options: null }])
    const plan = planInstall(pair(ignored, native([old])), pin)
    expect(plan.changes.map(change => [change.path, change.next])).toEqual([["/config/opencode.jsonc", native([pin])]])
    expect(plan.predicted.loaded.entry).toBe("1:plugins:0")
    expect(plan.installed).toBe(true)
  })

  test("a pin beside an ignored object needs no change and removes nothing", () => {
    const plan = planInstall([observation(native([{ package: old, options: null }, pin]))], pin)
    expect(plan.changes).toEqual([])
    expect(plan.installed).toBe(true)
  })

  test("saves before a later disabling directive without claiming installation and re-enables by a later load", () => {
    for (const selector of ["-corvus", "-*"]) {
      for (const docs of [[observation(native([old, selector]))], pair(native([old]), native([selector]))]) {
        const plan = planInstall(docs, pin)
        expect(plan.changes.length).toBe(1)
        expect(plan.predicted.loaded.effect).toBe("disabled")
        expect(plan.installed).toBe(false)
        expect(selectors(plan.predicted)[0]!.spec).toBe(selector)
      }
      const plan = planInstall([observation(native([selector]))], pin)
      expect(data(plan.changes[0]!)).toEqual({ plugins: [selector, pin] })
      expect(plan.installed).toBe(true)
    }
  })

  test("appends a pin behind legacy-only configuration without claiming it supersedes the legacy spec", () => {
    const text = `{"plugin" : [["${old}", {"keep":1}]],"note":1}`
    const plan = planInstall([observation(text)], pin)
    expect(plan.changes[0]!.next).toContain(`"plugin" : [["${old}", {"keep":1}]]`)
    expect(effects(plan.predicted)).toEqual(["active", "failed-duplicate"])
    expect(plan.predicted.loaded.spec).toBe(old)
    expect(plan.installed).toBe(false)
  })

  test("a current pin needs no replacement bytes but still has a predicted loaded result", () => {
    const plan = planInstall(pair(native([pin]), null), pin)
    expect(plan.changes).toEqual([])
    expect(plan.installed).toBe(true)
    expect(plan.current).toEqual(plan.predicted)
  })

  test("blocks inconsistent aliases, other-scope aliases, missing identities and invalid pins", () => {
    const aliases = pair(native([old]), native([pin])).map(item => ({ ...item, physicalId: "/physical/config" }))
    expect(planInstall(aliases, pin).blocked.map(item => item.code)).toContain("inconsistent-alias")
    expect(planInstall(aliases, pin).changes).toEqual([])
    const global = observation(native([old]))
    const other = { ...observation(native([old]), "opencode.json", "other"), physicalId: global.physicalId }
    expect(planInstall([global, other], pin).blocked.map(item => item.code)).toContain("other-scope-alias")
    const missing = { ...global, physicalId: undefined }
    expect(planInstall([missing], pin).blocked.map(item => item.code)).toContain("missing-physical-identity")
    expect(planInstall([], pin).blocked.map(item => item.code)).toContain("missing-global-documents")
    for (const spec of ["other", "corvus-ai", "corvus-ai@"]) {
      const plan = planInstall([global], spec)
      expect(plan.blocked.map(item => item.code)).toContain("invalid-pin")
      expect(plan.changes).toEqual([])
    }
  })

  test("uninstall removes native global entries only and predicts the other-scope entry becoming active", () => {
    const docs = [...pair(native([old, "-corvus", "other"]), native([{ package: pin }, "-*"])), observation(native([pin]), "opencode.json", "other")]
    const plan = planUninstall(docs)
    expect(plan.changes.map(data)).toEqual([{ plugins: ["-corvus", "other"] }, { plugins: ["-*"] }])
    expect(plan.changes.map(change => change.path)).toEqual(["/config/opencode.json", "/config/opencode.jsonc"])
    expect(plan.predicted.loaded.spec).toBe(pin)
    expect(corvus(plan.predicted)[0]!.scope).toBe("other")
    expect(selectors(plan.predicted).map(row => row.spec)).toEqual(["-corvus", "-*"])
  })

  test("uninstall leaves substitution-blocked documents unchanged and still removes editable native entries", () => {
    const docs = pair(native([old]), '{"plugins":["{env:SPEC}"]}')
    const before = JSON.stringify(docs)
    const plan = planUninstall(docs)
    expect(plan.blocked).toEqual([])
    expect(plan.changes.map(change => change.next)).toEqual(["{}"])
    expect(plan.changes[0]!.operations).toEqual([{ type: "remove", index: 0 }, { type: "drop" }])
    expect(plan.unchanged).toEqual([{ path: docs[1]!.path, paths: [docs[1]!.path], physicalId: docs[1]!.physicalId!, reason: "substitution" }])
    expect(plan.predicted.loaded.effect).toBe("unresolved")
    expect(JSON.stringify(docs)).toBe(before)
  })

  test.each([
    ["no comment", '{"plugins":["OLD"],"note":1}', '{"note":1}'],
    ["a comment before the property", '{/* keep */"plugins":["OLD"],"note":1}', '{/* keep */"note":1}'],
    ["a comment after the value", '{"plugins":["OLD"]/* keep */,"note":1}', '{/* keep */"note":1}'],
    ["a comment between the key and the colon", '{"plugins" /* keep */: ["OLD"],"note":1}', '{"plugins" /* keep */: [],"note":1}'],
    ["a comment between the colon and the bracket", '{"plugins": // keep\n ["OLD"],"note":1}', '{"plugins": // keep\n [],"note":1}'],
    ["a comment inside the array", '{"plugins":[/* keep */"OLD"],"note":1}', '{"plugins":[/* keep */],"note":1}'],
    ["a comment after the last entry", '{"plugins":["OLD" // keep\n],"note":1}', '{"plugins":[ // keep\n],"note":1}'],
  ])("uninstall drops an emptied key with %s in the property and otherwise leaves an empty array with every comment", (name, source, expected) => {
    const docs = pair(native([old]), source.replace("OLD", old))
    const plan = planUninstall(docs)
    const second = plan.changes.find(change => change.path === docs[1]!.path)!
    const kept = expected.includes("plugins")
    expect(second.next).toBe(expected)
    expect(second.operations).toEqual([{ type: "remove", index: 0 }, ...(kept ? [] : [{ type: "drop" }])])
    expect(data(second)).toEqual(kept ? { plugins: [], note: 1 } : { note: 1 })
    expect(kept).toBe(/between|inside|after the last/.test(name))
  })

  test("uninstall keeps a key that still holds another entry", () => {
    const plan = planUninstall(pair(native(["other", old]), null))
    expect(plan.changes.map(change => [change.next, change.operations])).toEqual([[native(["other"]), [{ type: "remove", index: 1 }]]])
  })

  test.each(["", "/* keep */"])("install never drops a key: an array it empties in a second file stays an empty array %s", comment => {
    for (const source of [`{"plugins":[${comment}"${old}"],"note":1}`, `{"plugins" ${comment}: ["${old}"],"note":1}`]) {
      const docs = pair(native([old]), source)
      const plan = planInstall(docs, pin)
      const second = plan.changes.find(change => change.path === docs[1]!.path)!
      expect(second.next).toBe(source.replace(`"${old}"`, ""))
      expect(second.operations).toEqual([{ type: "remove", index: 0 }])
      expect(data(second)).toEqual({ plugins: [], note: 1 })
      expect(plan.changes.find(change => change.path === docs[0]!.path)!.next).toBe(native([pin]))
    }
  })

  test("uninstall blocks every replacement when a global document is refused", () => {
    for (const text of ['{"plugins":[],"plugins":[]}', "// only comments", "[]", '{"plugins":{}}', "!"]) {
      const plan = planUninstall(pair(native([old]), text))
      expect(plan.blocked.map(block => block.code)).toContain("not-editable-document")
      expect(plan.changes).toEqual([])
      expect(plan.current).toEqual(plan.predicted)
    }
  })

  test("uninstall preserves ignored native tuples and reports their package in the skipped evidence", () => {
    const docs = [observation(native([[old, {}], pin]))]
    const plan = planUninstall(docs)
    expect(plan.changes.map(change => change.next)).toEqual([native([[old, {}]])])
    expect(plan.predicted.skipped.map(row => [row.form, row.spec, row.reason.code])).toEqual([["tuple", old, "malformed-entry"]])
    expect(plan.predicted.loaded.effect).toBe("absent")
  })
})
