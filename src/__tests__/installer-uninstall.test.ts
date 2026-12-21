import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import {
  CLI, ENTRY, RUN_MODES, cleanupSandboxes, configFile, createSandbox, readData, readRaw, run,
  seed, snapshot, writeFixture, interruptedCommitCases, COMMIT_RECORD, runAfterPrompt, localPluginFixture, seedInterruptedMigration, COMMAND, ROOT, type Sandbox, type Result,
} from "./fixtures/installer-sandbox"

afterEach(cleanupSandboxes)
const old = "corvus-ai@0.11.2"
const native = (plugins: unknown[]): string => JSON.stringify({ plugins })
const setup = (): Sandbox => {
  const sandbox = createSandbox({ xdg: true })
  writeFixture(join(sandbox.cwd, "opencode.json"), '{"plugins":["other"],"note":"project"}')
  writeFixture(join(sandbox.cwd, ".opencode/opencode.jsonc"), '{/*project*/"plugins":["other"]}')
  writeFixture(join(sandbox.cwd, ".opencode/keep.txt"), "project file\n")
  return sandbox
}
const expectChanges = (sandbox: Sandbox, before: Record<string, string>, edits: Record<string, string> = {}, removed: string[] = []): void => {
  const prefixes = removed.map(path => relative(sandbox.root, path))
  const expected = Object.fromEntries(Object.entries(before).filter(([path]) => !prefixes.some(prefix => path === prefix || path.startsWith(`${prefix}/`))))
  for (const [path, text] of Object.entries(edits)) expected[relative(sandbox.root, path)] = `file:${Buffer.from(text).toString("base64")}`
  expect(snapshot(sandbox)).toEqual(expected)
}
const seedPackage = (root: string): string => {
  const pkg = join(root, "node_modules/corvus-ai")
  writeFixture(join(root, "package.json"), '{ "private":true,"dependencies":{"corvus-ai":"1","other":"2"}}\n')
  writeFixture(join(pkg, "package.json"), '{"name":"corvus-ai"}')
  writeFixture(join(pkg, "index.js"), "package\n")
  return pkg
}
const expectExplainedWarning = (result: Result): void => {
  const lines = result.output.split("\n")
  const index = lines.findIndex(line => /^\[warn\]  (Removed \d+ Corvus|Would remove \d+ Corvus|Nothing to remove)/.test(line))
  expect(index).toBeGreaterThan(-1)
  expect(lines[index - 1]).toBe("")
  expect(lines[index + 1]).toMatch(/^\[warn\]    .*(is still configured|expected to load|would still load|cannot be determined|environment|cleanup|global config directory)/)
}

describe("global native uninstall", () => {
  test("an interrupted two-document uninstall is reported and converges after each process kill", async () => {
    const distribution: Record<string, number> = {}
    let count = 0
    for await (const row of interruptedCommitCases("uninstall")) {
      count++
      distribution[row.state] = (distribution[row.state] ?? 0) + 1
      row.bytes.forEach((text, index) => expect(text === row.original[index] || text === row.planned[index]).toBe(true))
      expect(row.preview.status).toBe(0)
      expect(row.afterPreview).toEqual(row.interrupted)
      if (row.state === "mixed") expect(row.preview.output).toContain("was interrupted after writing some files")
      expect(row.normal.status).toBe(0)
      row.files.forEach((file, index) => expect(readRaw(file)).toBe(row.planned[index]!))
      expectChanges(row.sandbox, row.before, Object.fromEntries(row.files.map((file, index) => [file, row.planned[index]!])) )
      expect(existsSync(join(row.sandbox.configDir, COMMIT_RECORD))).toBe(false)
    }
    expect(count >= 60).toBe(true)
    expect(distribution.mixed! > 0).toBe(true)
    console.log("Uninstall interruption states:", distribution)
  }, 120000)
  test.each([
    { first: native([ENTRY]), second: null, nextFirst: "{}", nextSecond: null },
    { first: null, second: native([{ package: old, options: { nested: [1, 2] } }]), nextFirst: null, nextSecond: "{}" },
    { first: native([old, "corvus-ai"]), second: native([{ package: ENTRY }]), nextFirst: "{}", nextSecond: "{}" },
  ])("removes every recognized entry from one or both global documents: %j", ({ first, second, nextFirst, nextSecond }) => {
    const sandbox = setup()
    if (first !== null) seed(sandbox, first)
    if (second !== null) seed(sandbox, second, "opencode.jsonc")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain("No inspected config file loads Corvus now.")
    expect(result.output).toContain(first !== null ? 'Updated "opencode.json".' : 'Updated "opencode.jsonc".')
    if (first !== null && second !== null) expect(result.output).toContain('Updated "opencode.jsonc".')
    expectChanges(sandbox, before, {
      ...(nextFirst === null ? {} : { [configFile(sandbox)]: nextFirst }),
      ...(nextSecond === null ? {} : { [configFile(sandbox, "opencode.jsonc")]: nextSecond }),
    })
  })

  test.each([
    [`{"plugins":[/*keep*/"${ENTRY}"/*also keep*/],"note":1}`, '{"plugins":[/*keep*//*also keep*/],"note":1}'],
    [`{/*outside*/"plugins":["${ENTRY}"],"note":1}`, '{/*outside*/"note":1}'],
    [`{"plugins":[{"package":"${ENTRY}","options":{/*inside removed entry*/}}],"note":1}`, '{"note":1}'],
    [`\uFEFF{\r\n"plugins":["${ENTRY}",],\r\n"note":1,\r\n}`, '\uFEFF{\r\n\r\n"note":1,\r\n}'],
    [`{/* "plugins": [] */"plugins":["before","${ENTRY}","after"],"note":"plugins: []"}`, '{/* "plugins": [] */"plugins":["before","after"],"note":"plugins: []"}'],
    [`{"plugins":["${ENTRY}","-corvus","-*",["corvus-ai",{}]],"note":1}`, '{"plugins":["-corvus","-*",["corvus-ai",{}]],"note":1}'],
  ])("preserves config trivia, selectors and ignored tuples while removing owned entries: %j", (text, next) => {
    const sandbox = setup()
    const file = seed(sandbox, text, "opencode.jsonc")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expectChanges(sandbox, before, { [file]: next })
    if (text.includes('["corvus-ai",{}]')) {
      expect(result.output).toContain('"plugins": "corvus-ai" (with options)')
      expect(result.output).toContain("malformed Corvus entry; the host ignores it; left unchanged")
    }
  })

  test.each(["opencode.json", "opencode.jsonc"])("keeps aliased global names and commits their %s referent once", physical => {
    const sandbox = setup()
    const file = seed(sandbox, native([ENTRY]), physical)
    const alias = configFile(sandbox, physical === "opencode.json" ? "opencode.jsonc" : "opencode.json")
    symlinkSync(physical, alias)
    chmodSync(file, 0o640)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain('Updated "opencode.json".')
    expect(result.output).toContain("name the same config file; OpenCode reads it twice.")
    expect(readlinkSync(alias)).toBe(physical)
    expect(lstatSync(file).mode & 0o777).toBe(0o640)
    expectChanges(sandbox, before, { [file]: "{}" })
  })

  test("nothing found reports no removal and preserves the whole sandbox", () => {
    const sandbox = setup()
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain('Nothing to remove from global Corvus entries in "plugins".')
    expect(result.output.split('Nothing to remove from global Corvus entries in "plugins".')).toHaveLength(2)
    expect(result.output).not.toMatch(/Corvus removed|Plugin removed|fully uninstalled/)
    expect(result.output.split("OpenCode 2 loads now (predicted from the files inspected):")).toHaveLength(2)
    expect(result.output).not.toMatch(/OpenCode 2 would load after this change|OpenCode 2 loads after saving|Updated 0|document\(s\)/)
    expectChanges(sandbox, before)
  })
})

describe("uninstall confirmation details", () => {
  test("lists every preview removal before reporting an empty cleanup location", () => {
    const sandbox = setup()
    seed(sandbox, native([ENTRY]))
    const pkg = seedPackage(sandbox.configDir)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--dry-run"])
    expect(result.status).toBe(0)
    const entry = result.output.indexOf(`[info]    "${ENTRY}" from "plugins"`)
    const dependency = result.output.indexOf('[info]    corvus-ai from dependencies')
    const packagePath = result.output.indexOf(`[info]    ${JSON.stringify(pkg)}.`)
    const empty = result.output.indexOf(`Nothing to clean in ${JSON.stringify(join(sandbox.env.XDG_CACHE_HOME, "opencode"))}`)
    expect(entry).toBeGreaterThan(result.output.indexOf("Would remove:"))
    expect(dependency).toBeGreaterThan(entry)
    expect(packagePath).toBeGreaterThan(dependency)
    expect(empty).toBeGreaterThan(packagePath)
    expectChanges(sandbox, before)
  })

  test.each([false, true])("names only planned entry and package removals and previews cleanup once: package=%j", withPackage => {
    const sandbox = setup()
    const file = seed(sandbox, native([ENTRY]))
    const cache = join(sandbox.env.XDG_CACHE_HOME, "opencode")
    const pkg = withPackage ? seedPackage(cache) : undefined
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall"], CLI, "yes\n")
    expect(result.status).toBe(0)
    expect(result.output).toContain(`Remove 1 Corvus entry from "opencode.json"${withPackage ? ` and the corvus-ai package from ${JSON.stringify(cache)}` : ""}? [y/N]`)
    expect(result.output.split(`Nothing to clean in ${JSON.stringify(sandbox.configDir)} (no corvus-ai package there).`)).toHaveLength(2)
    expect(result.output.split("\n").filter(line => line.startsWith("[ok]"))).toHaveLength(1)
    expect(result.output).not.toContain("Package cleanup in")
    expect(result.output).toContain("\n  Docs: https://github.com/NachoFLizaur/corvus\n")
    expectChanges(sandbox, before, { [file]: "{}", ...(withPackage ? { [join(cache, "package.json")]: '{ "private":true,"dependencies":{"other":"2"}}\n' } : {}) }, pkg ? [pkg] : [])
  })
})

describe("uninstall leftovers and certainty", () => {
  test.each(["url", "relative", "absolute"].flatMap(form => ["legacy string", "legacy tuple", "native string", "native object"].flatMap(entry => ["global", "project"].flatMap(scope => RUN_MODES.map(({ args }) => ({ form: form as "url" | "relative" | "absolute", entry, scope, args }))))))("leaves every local Corvus config entry and checkout intact while removing only package specs: %j", ({ form, entry, scope, args }) => {
    const sandbox = createSandbox({ xdg: true })
    const file = scope === "global" ? configFile(sandbox) : join(sandbox.cwd, "opencode.json")
    const { directory, spec } = localPluginFixture(sandbox, file, form)
    const key = entry.startsWith("legacy") ? "plugin" : "plugins"
    const value = entry.endsWith("tuple") ? [spec, {}] : entry.endsWith("object") ? { package: spec, options: {} } : spec
    const text = JSON.stringify({ [key]: [value], ...(scope === "global" ? key === "plugin" ? { plugins: [ENTRY] } : {} : {}) })
    writeFixture(file, text)
    const target = scope === "global" ? file : seed(sandbox, native([ENTRY]))
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`Corvus ${args.length ? "would still be" : "is still"} configured`)
    expect(result.output).toContain(`resolved path ${JSON.stringify(directory)}`)
    expect(result.output).toContain("the installer never edits or removes local-path entries")
    expect(result.output.split("To finish:")[1]).toContain(`${JSON.stringify(spec)} from ${JSON.stringify(key)} in ${JSON.stringify(file)} (line 1).`)
    expect(result.output).not.toMatch(/\[ok\]|No inspected config file loads Corvus now|rm (?:-rf )?--/)
    expectChanges(sandbox, before, args.length ? {} : { [target]: scope === "project" ? "{}" : JSON.stringify({ [key]: [value] }) })
  })

  test.each(["missing", "unreadable", "no manifest", "malformed manifest", "substitution"].flatMap(kind => RUN_MODES.map(({ args }) => ({ kind, args }))))("qualifies uninstall when a local plugin cannot be identified: %j", ({ kind, args }) => {
    const sandbox = createSandbox({ xdg: true })
    const file = kind === "substitution" ? join(sandbox.cwd, "opencode.json") : configFile(sandbox)
    const fixture = localPluginFixture(sandbox, file, "relative")
    const manifest = join(fixture.directory, "package.json")
    if (kind === "missing") rmSync(fixture.directory, { recursive: true })
    if (kind === "no manifest") rmSync(manifest)
    if (kind === "malformed manifest") writeFileSync(manifest, "{PRIVATE_MANIFEST_CONTENT")
    const spec = kind === "substitution" ? "./{file:LOCAL_PLUGIN}" : fixture.spec
    const text = JSON.stringify({ plugin: [spec], plugins: [ENTRY] })
    writeFixture(file, text)
    const target = kind === "substitution" ? seed(sandbox, native([ENTRY])) : file
    const before = snapshot(sandbox)
    if (kind === "unreadable") chmodSync(fixture.directory, 0)
    let result
    try { result = run(sandbox, ["--uninstall", "--force", ...args]) } finally { if (kind === "unreadable") chmodSync(fixture.directory, 0o755) }
    expect(result.status).toBe(0)
    expect(result.output).toContain("local plugin entry the installer could not identify")
    expect(result.output.split("To finish:")[1]).toContain(`Check whether ${JSON.stringify(spec)}`)
    expect(result.output).toContain("cannot be determined")
    expect(result.output).not.toMatch(/\[ok\]|No inspected config file loads Corvus now|PRIVATE_MANIFEST_CONTENT|rm (?:-rf )?--/)
    expectChanges(sandbox, before, args.length ? {} : { [target]: kind === "substitution" ? "{}" : JSON.stringify({ plugin: [spec] }) })
  })

  test.each(RUN_MODES)("does not remove a locally configured package from a package-cleanup location or offer its delete command, and a dry-run says it would be kept: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const pkg = seedPackage(sandbox.configDir)
    seed(sandbox, JSON.stringify({ plugin: [pkg], plugins: [ENTRY] }))
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(result.status).toBe(0)
    const location = `package cleanup location ${JSON.stringify(sandbox.configDir)} because ${JSON.stringify(pkg)} is configured by a local-path plugin entry. Its files and dependency manifest`
    expect(result.output).toContain(args.length ? `[warn]  Would keep ${location} would be left unchanged.` : `[warn]  Kept ${location} are left unchanged.`)
    expect(result.output).not.toContain(args.length ? "Kept package cleanup location" : "Would keep package cleanup location")
    expect(result.output).not.toMatch(/rm (?:-rf )?--|\[ok\]/)
    expectChanges(sandbox, before, args.length ? {} : { [configFile(sandbox)]: JSON.stringify({ plugin: [pkg] }) })
  })

  test.each(RUN_MODES)("lists both global legacy forms and every other-scope entry with its post-removal effect: %j", ({ args }) => {
    const sandbox = setup()
    const legacy = `"plugin" : ["${old}",["corvus-ai@latest",{}]]`
    const first = seed(sandbox, `{${legacy},"plugins":["${ENTRY}"]}`)
    const second = seed(sandbox, native(["corvus-ai"]), "opencode.jsonc")
    const project = join(sandbox.cwd, "opencode.json")
    const hidden = join(sandbox.cwd, ".opencode/opencode.jsonc")
    writeFixture(project, native([ENTRY]))
    writeFixture(hidden, '{"plugin":[["corvus-ai@other",{}]]}')
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`${JSON.stringify(project)} (project file; not edited by the installer):`)
    expect(result.output).toContain(`${JSON.stringify(hidden)} (project file; not edited by the installer):`)
    expect(result.output).toContain(`"plugin": "${old}"`)
    expect(result.output).toContain('"plugin": "corvus-ai@latest" (with options)')
    const after = result.output.slice(result.output.indexOf(args.length ? "OpenCode 2 would load after this change (predicted):" : "OpenCode 2 loads after saving (predicted):"))
    expect(after).toContain(`"plugins": "${ENTRY}" (line 1, column 13): ${args.length ? "would fail" : "fails"} (Duplicate plugin ID: corvus); "${old}" in "plugin" (line 1) in "opencode.json"`)
    expect(result.output).toContain("Project files keep their Corvus entries; those can load once the global entry is removed.")
    if (!args.length) expect(result.output).not.toContain("OpenCode 2 would load after this change (predicted):")
    expect(result.output).toContain(`Delete "${old}" from "plugin" in ${JSON.stringify(first)}`)
    const steps = result.output.split("To finish:")[1] ?? ""
    for (const [spec, key, file] of [[old, "plugin", first], ["corvus-ai@latest", "plugin", first], [ENTRY, "plugins", project], ["corvus-ai@other", "plugin", hidden]]) {
      expect(steps).toContain(`${JSON.stringify(spec)} from ${JSON.stringify(key)} in ${JSON.stringify(file)} (line 1).`)
    }
    expect(result.output).not.toMatch(/\[ok\].*(Corvus removed|uninstalled)|fully uninstalled/)
    expectChanges(sandbox, before, args.length ? {} : { [first]: `{${legacy}}`, [second]: "{}" })
  })

  test.each(RUN_MODES)("legacy-only entries remain named, effective and unchanged: %j", ({ args }) => {
    const sandbox = setup()
    seed(sandbox, `{"plugin":["${old}",["corvus-ai",{}]]}`)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output).toContain('Nothing to remove from global Corvus entries in "plugins"')
    expect(result.output.split('Nothing to remove from global Corvus entries in "plugins"')).toHaveLength(2)
    expect(result.output).toContain('"plugin": "corvus-ai" (with options)')
    expect(result.output).toContain(args.length ? "is still configured: would load" : "is still configured: loads")
    expect(result.output).not.toContain("[ok]")
    expect(result.output.split("OpenCode 2 loads now (predicted from the files inspected):")).toHaveLength(2)
    expect(result.output).not.toMatch(/OpenCode 2 would load after this change|OpenCode 2 loads after saving|Updated 0/)
    expectExplainedWarning(result)
    expectChanges(sandbox, before)
  })

  test.each(["loads", "deduplicated", "disabled"])("reports a retained project entry that %s after global removal", effect => {
    const sandbox = setup()
    const file = seed(sandbox, native([ENTRY]))
    writeFixture(join(sandbox.cwd, "opencode.json"), native([old]))
    if (effect === "deduplicated") writeFixture(join(sandbox.cwd, ".opencode/opencode.jsonc"), native([old]))
    if (effect === "disabled") writeFixture(join(sandbox.cwd, ".opencode/opencode.jsonc"), native(["-corvus"]))
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    const saved = result.output.slice(result.output.indexOf("OpenCode 2 loads after saving (predicted):"))
    expect(saved).toContain(effect === "disabled" ? "disabled by" : effect === "deduplicated" ? "skipped as a duplicate" : effect)
    expect(result.output).toContain(effect === "loads" ? "is still configured: loads." : effect === "deduplicated" ? "is still configured: skipped as a duplicate;" : "Project files keep their Corvus entries; those can load once the global entry is removed.")
    expectChanges(sandbox, before, { [file]: "{}" })
  })

  test.each(["env", "file"])("leaves a substitution-dependent global document unchanged but edits the other: %s", kind => {
    const base = setup()
    const sandbox = { ...base, env: { ...base.env, SPEC: "PRIVATE_ENV_VALUE" } }
    seed(sandbox, `{"plugins":["{${kind}:SPEC}","${ENTRY}"]}`)
    const file = seed(sandbox, native([old]), "opencode.jsonc")
    writeFixture(join(sandbox.cwd, "SPEC"), "PRIVATE_FILE_VALUE")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`"{${kind}:SPEC}"`)
    expect(result.output).toContain("is left unchanged because of a substitution")
    expect(result.output).toContain("cannot be determined")
    expect(result.output).not.toMatch(/PRIVATE_ENV_VALUE|PRIVATE_FILE_VALUE|\[ok\]|fully uninstalled/)
    expect(result.output.split(`substitution "{${kind}:SPEC}" is in a plugin entry or property name`)).toHaveLength(2)
    expectExplainedWarning(result)
    expectChanges(sandbox, before, { [file]: "{}" })
  })

  test("removes raw entries without claiming full removal when environment expansion can inject later plugins", () => {
    const base = setup()
    const sandbox = { ...base, env: { ...base.env, REST: '\", "plugins":["-corvus"], "note":"' } }
    const file = seed(sandbox, `{"plugins":["${ENTRY}"],"note":"{env:REST}"}`)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain("Removed 1 Corvus entry")
    expect(result.output).toContain('substitution "{env:REST}"')
    expect(result.output).toContain("cannot be determined")
    expect(result.output).not.toContain(sandbox.env.REST)
    expect(result.output).not.toMatch(/\[ok\]|fully uninstalled/)
    expect(result.output.split('Substitution "{env:REST}"')).toHaveLength(2)
    expectExplainedWarning(result)
    expectChanges(sandbox, before, { [file]: '{"note":"{env:REST}"}' })
  })

  test("qualifies a resolved environment evaluation once without a full-uninstall claim", () => {
    const base = setup()
    const sandbox = { ...base, env: { ...base.env, KEY: "PRIVATE_ENV_VALUE" } }
    const file = seed(sandbox, `{"plugins":["${ENTRY}"],"note":"{env:KEY}"}`)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output.split("This prediction holds for the environment the installer ran in")).toHaveLength(2)
    expect(result.output).not.toMatch(/PRIVATE_ENV_VALUE|\[ok\]|fully uninstalled/)
    expect(result.output.split('Substitution "{env:KEY}"')).toHaveLength(2)
    expectExplainedWarning(result)
    expectChanges(sandbox, before, { [file]: '{"note":"{env:KEY}"}' })
  })

  test.each(["OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT"])("names uninspected %s instead of claiming full removal", source => {
    const base = setup()
    const sandbox = { ...base, env: { ...base.env, [source]: "PRIVATE_VALUE" } }
    const file = seed(sandbox, native([ENTRY]))
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`${source} is set, and the installer does not read it`)
    expect(result.output).not.toMatch(/PRIVATE_VALUE|\[ok\]|fully uninstalled/)
    expectExplainedWarning(result)
    expectChanges(sandbox, before, { [file]: "{}" })
  })

  test.each(["malformed", "unreadable"])("warns about an %s ancestor config without blocking uninstall", kind => {
    const sandbox = setup()
    const file = seed(sandbox, native([ENTRY]))
    const ancestor = join(sandbox.root, "opencode.json")
    writeFixture(ancestor, kind === "malformed" ? '{"secret":PRIVATE_VALUE}' : "{}")
    const before = snapshot(sandbox)
    if (kind === "unreadable") chmodSync(ancestor, 0)
    try {
      const result = run(sandbox, ["--uninstall", "--force"])
      expect(result.status).toBe(0)
      expect(result.output).toContain(kind === "malformed" ? `[warn]  Failed to parse ${JSON.stringify(ancestor)} at line` : `[warn]  Cannot read ${JSON.stringify(ancestor)}`)
      expect(result.output).toContain("cannot be determined")
      expect(result.output).not.toMatch(/PRIVATE_VALUE|\[ok\]|fully uninstalled/)
    } finally { chmodSync(ancestor, 0o644) }
    expectChanges(sandbox, before, { [file]: "{}" })
  })
})

describe("uninstall refusal and consent", () => {
  test.each(["malformed", "non-array", "valid edit", "appeared", "disappeared", "became link", "unchanged"])("rechecks every global config after confirmation and preserves user changes: %s", async kind => {
    const sandbox = setup()
    const target = seed(sandbox, native([ENTRY]))
    const other = kind === "appeared" ? configFile(sandbox, "opencode.jsonc") : seed(sandbox, "{}", "opencode.jsonc")
    seedPackage(sandbox.configDir)
    writeFixture(join(sandbox.configDir, "agent/user.md"), "keep manual item")
    const before = snapshot(sandbox)
    let waiting: Record<string, string> = {}
    const result = await runAfterPrompt(sandbox, ["--uninstall"], () => {
      expect(snapshot(sandbox)).toEqual(before)
      if (kind === "malformed") writeFileSync(other, "{PRIVATE_PROMPT_CONTENT")
      if (kind === "non-array") writeFileSync(other, '{"plugins":false}')
      if (kind === "valid edit" || kind === "appeared") writeFileSync(other, '{"note":"changed while waiting"}')
      if (kind === "disappeared") rmSync(other)
      if (kind === "became link") { rmSync(other); symlinkSync("opencode.json", other) }
      waiting = snapshot(sandbox)
    })
    expect(result.status).toBe(kind === "unchanged" ? 0 : 1)
    if (kind === "unchanged") expectChanges(sandbox, before, { [target]: "{}", [join(sandbox.configDir, "package.json")]: '{ "private":true,"dependencies":{"other":"2"}}\n' }, [join(sandbox.configDir, "node_modules/corvus-ai")])
    else {
      expect(result.output.trimEnd()).toMatch(/Uninstall refused\. The installer did not move or write any files\. The configuration changed while the installer was waiting\. Review it, then run 'npx corvus-ai@0\.12\.0 --uninstall' again\.$/)
      expect(result.output).not.toMatch(/\[ok\]|PRIVATE_PROMPT_CONTENT|Removed /)
      expect(snapshot(sandbox)).toEqual(waiting)
    }
  })

  test.each(["[]", '"text"', "42", "null"].flatMap(text => RUN_MODES.map(({ args }) => ({ text, args }))))("refuses every non-object root before uninstall changes any item: %j", ({ text, args }) => {
    const sandbox = setup()
    seed(sandbox, native([ENTRY]))
    const file = seed(sandbox, text, "opencode.jsonc")
    seedPackage(sandbox.configDir)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(result.status).toBe(1)
    expect(result.output).toContain("must have an object at the root")
    expect(result.output.trimEnd()).toContain("Uninstall refused. No files were changed.")
    expect(readRaw(file)).toBe(text)
    expectChanges(sandbox, before)
  })

  test.each([
    ['{"secret":PRIVATE_VALUE}', "Failed to parse"], ['{"plugins":[],"plugins":[]}', "appears more than once"],
    ['{"plugins":{}}', "is not an array"], ["[]", "must have an object"], ["/*private*/", "contains only comments"],
  ])("refuses an unsafe global document before any config or package mutation: %j", (text, reason) => {
    const sandbox = setup()
    seed(sandbox, native([ENTRY]))
    const file = seed(sandbox, text, "opencode.jsonc")
    seedPackage(sandbox.configDir)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(1)
    expect(result.output).toContain(JSON.stringify(file))
    expect(result.output).toContain(reason)
    expect(result.output).toMatch(/at line \d+, column \d+/)
    expect(result.output).not.toMatch(/PRIVATE_VALUE|\[ok\]|Removed /)
    expectChanges(sandbox, before)
  })

  test.each(["invalid-utf8", "hardlink", "dangling", "directory"])("refuses a %s global document and preserves every byte", kind => {
    const sandbox = setup()
    const file = seed(sandbox, native([ENTRY]))
    const second = configFile(sandbox, "opencode.jsonc")
    if (kind === "invalid-utf8") writeFileSync(second, Buffer.from([0x7b, 0xff, 0x7d]))
    if (kind === "hardlink") linkSync(file, second)
    if (kind === "dangling") symlinkSync("missing", second)
    if (kind === "directory") mkdirSync(second)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(1)
    expect(result.output).toContain("Uninstall refused")
    expect(result.output).not.toMatch(/\[ok\]|Removed /)
    expectChanges(sandbox, before)
  })

  test.each([
    { input: "yes\n", args: [], status: 0, changed: true, text: "No inspected config file loads Corvus now." },
    { input: "yes", args: [], status: 0, changed: true, text: "No inspected config file loads Corvus now." },
    { input: "no\n", args: [], status: 0, changed: false, text: "Uninstall cancelled" },
    { input: "no\n", args: ["--force"], status: 0, changed: true, text: "No inspected config file loads Corvus now." },
    { input: undefined, args: [], status: 1, changed: false, text: "No confirmation answer received" },
  ])("handles piped, forced and unanswered first confirmations: %j", ({ input, args, status, changed, text }) => {
    const sandbox = setup()
    const file = seed(sandbox, native([ENTRY]))
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", ...args], CLI, input)
    expect(result.status).toBe(status)
    expect(result.output).toContain(text)
    if (input === undefined) expect(result.output).toContain("\n[error] No confirmation answer received.\n[error] Uninstall refused. No files were changed. Answer the confirmation prompt, or use --force, then run 'npx corvus-ai@0.12.0 --uninstall' again.\n")
    if (!changed) expect(result.output).not.toContain("[ok]")
    expectChanges(sandbox, before, changed ? { [file]: "{}" } : {})
  })

  test("a commit-record creation failure preserves both documents and skips package cleanup", () => {
    const sandbox = setup()
    seed(sandbox, native([ENTRY]))
    seed(sandbox, native([old]), "opencode.jsonc")
    seedPackage(sandbox.configDir)
    const before = snapshot(sandbox)
    chmodSync(sandbox.configDir, 0o500)
    try {
      const result = run(sandbox, ["--uninstall", "--force"])
      expect(result.status).toBe(1)
      expect(result.output).toContain('while saving the update record')
      expect(result.output).toContain("No files were changed.")
      expect(result.output).not.toMatch(/\[ok\]|Removed /)
      expectChanges(sandbox, before)
    } finally { chmodSync(sandbox.configDir, 0o755) }
  })
})

describe("interrupted state on refused uninstalls", () => {
  const reportsBeforeRefusal = (output: string): string[] => {
    const lines = output.split("\n")
    return lines.slice(0, lines.findIndex(line => line.startsWith("[error]"))).filter(line => /^\[(?:warn|info)\]/.test(line))
  }
  const deleteCommands = (output: string): string[] => output.split("\n").map(line => line.replace(/^\[\w+\]\s+/, "")).filter(line => /^rm (?:-rf )?-- /.test(line))

  test.each(RUN_MODES)("a refused uninstall reports a pending interrupted migration as a refused migration preview does and changes nothing: %j", async ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    mkdirSync(join(sandbox.configDir, "agent"))
    cpSync(join(ROOT, "agent/corvus-review.md"), join(sandbox.configDir, "agent/corvus-review.md"))
    const staging = await seedInterruptedMigration(sandbox)
    seed(sandbox, '{"plugins": [')
    seedPackage(sandbox.configDir)
    const before = snapshot(sandbox)
    const reference = run(sandbox, ["--migrate", "--force", "--dry-run"])
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(reference.status).toBe(1)
    expect(reference.output).toContain("[error] Migration refused. No files were changed.")
    expect(result.status).toBe(1)
    expect(reportsBeforeRefusal(result.output)).toEqual([
      `[warn]  A previous migration was interrupted. 1 item is set aside in the migration folder ${JSON.stringify(staging)}:`,
      '[warn]    "agent/corvus-review.md"',
      `[warn]  Run '${COMMAND} --migrate' to finish it. Depending on the configuration it finds, it puts these items back or finishes removing them. This run leaves that folder alone.`,
    ])
    expect(reportsBeforeRefusal(result.output)).toEqual(reportsBeforeRefusal(reference.output))
    expect(result.output).toMatch(/\[error\] Failed to parse .* at line 1, column 14\.\n\[error\] Uninstall refused\. No files were changed\./)
    expect(deleteCommands(result.output)).toEqual([])
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(RUN_MODES)("a refused uninstall reports a leftover config temporary that has no update record as a refused migration does and changes nothing: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, '{"plugins": [')
    seedPackage(sandbox.configDir)
    const temporary = join(sandbox.configDir, ".opencode.json.corvus-01234567-89ab-4cde-8fab-0123456789ab.tmp")
    writeFixture(temporary, "PRIVATE_CONFIG_COPY")
    const before = snapshot(sandbox)
    const reference = run(sandbox, ["--migrate", "--force", ...args])
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(reference.status).toBe(1)
    expect(reference.output).toContain("[error] Migration refused. No files were changed.")
    expect(result.status).toBe(1)
    expect(reportsBeforeRefusal(result.output)).toEqual([
      `[warn]  Leftover temporary file from an interrupted config write: ${JSON.stringify(temporary)}. OpenCode does not read it; it may contain a copy of your config. Delete it when you no longer need it:`,
      `[warn]  rm -- '${temporary}'`,
    ])
    expect(reportsBeforeRefusal(result.output)).toEqual(reportsBeforeRefusal(reference.output))
    expect(result.output).toMatch(/\[error\] Failed to parse .* at line 1, column 14\.\n\[error\] Uninstall refused\. No files were changed\./)
    expect(deleteCommands(result.output)).toEqual([`rm -- '${temporary}'`])
    expect(result.output).not.toContain("PRIVATE_CONFIG_COPY")
    expect(snapshot(sandbox)).toEqual(before)
  })
})

describe("uninstall package scope", () => {
  test("uninstall delete commands are limited to proven package links, packages and installer artifacts", () => {
    const base = createSandbox({ xdg: true })
    const sandbox: Sandbox = { ...base, cwd: join(base.root, "outer/inner/project") }
    mkdirSync(sandbox.cwd, { recursive: true })
    seed(sandbox, native([ENTRY]))
    const local = join(sandbox.cwd, ".opencode")
    const foreign = seedPackage(local)
    writeFileSync(join(foreign, "package.json"), '{"name":"other-package"}')
    const unverified = join(sandbox.root, "outer/node_modules/corvus-ai")
    writeFixture(join(unverified, "keep"), "user data")
    const verified = seedPackage(join(sandbox.root, "outer/inner"))
    const link = join(sandbox.cwd, "node_modules/corvus-ai")
    writeFixture(join(sandbox.root, "outside/keep"), "outside data")
    mkdirSync(join(link, ".."), { recursive: true })
    symlinkSync(join(sandbox.root, "outside"), link)
    const temporary = join(sandbox.configDir, ".opencode.json.corvus-01234567-89ab-4cde-8fab-0123456789ab.tmp")
    writeFixture(temporary, "private config copy")
    const staging = join(sandbox.configDir, ".corvus-ai-migration")
    writeFixture(join(staging, ".manifest-01234567-89ab-4cde-8fab-0123456789ab.tmp"), "{")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--dry-run", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain('its package name could not be read as corvus-ai (invalid value ("EINVAL")), so it is not treated as Corvus.')
    expect(result.output).toContain(`${JSON.stringify(foreign)}: review it; remove it by hand if you no longer need it.`)
    expect(result.output).toContain(`${JSON.stringify(unverified)} was not verified as the Corvus package and is left unchanged.`)
    expect(result.output).toContain(`${JSON.stringify(unverified)}: review it; remove it by hand if you no longer need it.`)
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readData(join(verified, "package.json")).name).toBe("corvus-ai")
    const commands = result.output.split("\n").map(line => line.replace(/^\[\w+\]\s+/, "")).filter(line => /^rm (?:-rf )?-- /.test(line))
    const proofs = new Map([
      [`rm -- '${link}'`, "package-link"], [`rm -rf -- '${verified}'`, "corvus-package"],
      [`rm -- '${temporary}'`, "installer-artifact"],
    ])
    expect(commands.sort()).toEqual([...proofs.keys()].sort())
    expect(result.output).toContain("A real migration run removes it.")
    expect(result.output).not.toContain(`rm -rf -- '${staging}'`)
    for (const command of commands) expect(["package-link", "corvus-package", "verified-staged", "installer-artifact"].includes(proofs.get(command) ?? "")).toBe(true)
    expectChanges(sandbox, before)
  })

  test.each(RUN_MODES)("cleans only the two package locations and reports untouched project packages: %j", ({ args }) => {
    const sandbox = setup()
    const file = seed(sandbox, native([ENTRY]))
    const roots = [sandbox.configDir, join(sandbox.env.XDG_CACHE_HOME, "opencode")]
    const packages = roots.map(seedPackage)
    const local = join(sandbox.cwd, ".opencode")
    const localPackage = seedPackage(local)
    const ancestorPackage = join(sandbox.root, "node_modules/corvus-ai")
    writeFixture(join(ancestorPackage, "keep"), "ancestor\n")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`Project package leftover at ${JSON.stringify(localPackage)} is left unchanged.`)
    expect(result.output).toContain(`rm -rf -- '${localPackage}'`)
    expect(result.output).toContain(`${JSON.stringify(ancestorPackage)} was not verified as the Corvus package and is left unchanged.`)
    expect(result.output).toContain(`${JSON.stringify(ancestorPackage)}: review it; remove it by hand if you no longer need it.`)
    expect(result.output.split("\n").filter(line => /rm (?:-rf )?--/.test(line) && line.includes(ancestorPackage))).toEqual([])
    for (const root of roots) expect(result.output).toContain(JSON.stringify(root))
    expect(result.output).toContain(args.length ? "[info]    corvus-ai from dependencies" : "Removed corvus-ai from dependencies")
    expect(result.output).not.toContain("all cached packages")
    expectChanges(sandbox, before, args.length ? {} : {
      [file]: "{}", ...Object.fromEntries(roots.map(root => [join(root, "package.json"), '{ "private":true,"dependencies":{"other":"2"}}\n'])),
    }, args.length ? [] : packages)
    if (args.length) expect(result.output).toContain("Dry run complete. No files were changed.")
  })

  test("a cleanup permission failure warns but preserves the successful config outcome", () => {
    const sandbox = setup()
    const file = seed(sandbox, native([ENTRY]))
    const pkg = seedPackage(sandbox.configDir)
    const manifest = join(sandbox.configDir, "package.json")
    const before = snapshot(sandbox)
    chmodSync(pkg, 0o500)
    try {
      const result = run(sandbox, ["--uninstall", "--force"])
      expect(result.status).toBe(0)
      expect(result.output).toContain(`[warn]  Could not remove ${JSON.stringify(pkg)}: could not finish removing it (permission denied ("EACCES")).`)
      expect(result.output).toContain("Config changes completed; package cleanup has reported leftovers.")
      expect(result.output).not.toContain("[ok]")
      expect(readData(file)).toEqual({})
    } finally { chmodSync(pkg, 0o755) }
    expectChanges(sandbox, before, { [file]: "{}", [manifest]: '{ "private":true,"dependencies":{"other":"2"}}\n' })
  })

  test("a foreign-name project package is kept with its failed inspection and review guidance", () => {
    const sandbox = setup()
    const local = join(sandbox.cwd, ".opencode")
    const path = seedPackage(local)
    writeFileSync(join(path, "package.json"), '{"name":"other-package"}')
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`Project package leftover at ${JSON.stringify(path)} is left unchanged.`)
    expect(result.output).toContain('its package name could not be read as corvus-ai (invalid value ("EINVAL")), so it is not treated as Corvus.')
    expect(result.output).toContain(`${JSON.stringify(path)}: review it; remove it by hand if you no longer need it.`)
    expect(result.output.split("\n").filter(line => /rm (?:-rf )?--/.test(line) && line.includes(path))).toEqual([])
    expectChanges(sandbox, before)
  })

  test("a verified ancestor package keeps its directory removal command and remains unchanged", () => {
    const sandbox = setup()
    const path = seedPackage(sandbox.root)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`Stale package ${JSON.stringify(path)} is left unchanged.`)
    expect(result.output).toContain(`rm -rf -- '${path}'`)
    expectChanges(sandbox, before)
  })

  test("cleans a project-named directory selected as the global config root", () => {
    const base = setup()
    const local = join(base.cwd, ".opencode")
    const sandbox: Sandbox = { ...base, configDir: local, env: { ...base.env, OPENCODE_CONFIG_DIR: local } }
    const file = seed(sandbox, native([ENTRY]))
    const pkg = seedPackage(local)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`Removed ${JSON.stringify(pkg)}.`)
    expect(result.output).toContain(`Removed corvus-ai from dependencies in ${JSON.stringify(join(local, "package.json"))}.`)
    expect(result.output).not.toMatch(/Project package leftover|under the current directory/)
    expectChanges(sandbox, before, { [file]: "{}", [join(local, "package.json")]: '{ "private":true,"dependencies":{"other":"2"}}\n' }, [pkg])
  })

  test.each(["home", "inside-global"])("cleans both global package roots when invoked from %s", location => {
    const base = createSandbox({ xdg: false })
    const sandbox: Sandbox = { ...base, cwd: location === "home" ? base.env.HOME : join(base.configDir, "nested"),
      env: { ...base.env, XDG_CACHE_HOME: join(base.env.HOME, ".cache") } }
    mkdirSync(sandbox.cwd, { recursive: true })
    const file = seed(sandbox, native([ENTRY]))
    const roots = [sandbox.configDir, join(sandbox.env.XDG_CACHE_HOME, "opencode")]
    const packages = roots.map(seedPackage)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    for (const root of roots) {
      expect(result.output).toContain(`Removed ${JSON.stringify(join(root, "node_modules/corvus-ai"))}.`)
      expect(result.output).toContain(`Removed corvus-ai from dependencies in ${JSON.stringify(join(root, "package.json"))}.`)
    }
    expect(result.output).not.toMatch(/under the current directory|Would remove|would target|skipped items are reported above/)
    expectChanges(sandbox, before, { [file]: "{}", ...Object.fromEntries(roots.map(root => [join(root, "package.json"), '{ "private":true,"dependencies":{"other":"2"}}\n'])) }, packages)
  })

  test("recognizes a linked project package directory as the same physical global root", () => {
    const sandbox = createSandbox({ xdg: true })
    const local = join(sandbox.cwd, ".opencode")
    symlinkSync(sandbox.configDir, local)
    const pkg = seedPackage(sandbox.configDir)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).not.toContain("Project package leftover")
    expect(result.output).toContain(`Removed ${JSON.stringify(pkg)}.`)
    expectChanges(sandbox, before, { [join(sandbox.configDir, "package.json")]: '{ "private":true,"dependencies":{"other":"2"}}\n' }, [pkg])
  })

  test("reports nothing to clean separately for both global package roots", () => {
    const sandbox = setup()
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    for (const root of [sandbox.configDir, join(sandbox.env.XDG_CACHE_HOME, "opencode")]) expect(result.output.split(`Nothing to clean in ${JSON.stringify(root)} (no corvus-ai package there).`)).toHaveLength(2)
    expect(result.output).not.toMatch(/: cleaned|skipped items|two package locations listed above/)
    expectChanges(sandbox, before)
  })

  test("describes linked node_modules as skipped rather than cleaned", () => {
    const sandbox = setup()
    const outside = join(sandbox.root, "outside")
    seedPackage(outside)
    const modules = join(sandbox.configDir, "node_modules")
    symlinkSync(join(outside, "node_modules"), modules)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`Skipped ${JSON.stringify(modules)}: it is not a real directory (not a directory ("ENOTDIR")).`)
    expect(result.output).toContain(`Package cleanup in ${JSON.stringify(sandbox.configDir)} is incomplete: ${JSON.stringify(modules)}: it is not a real directory (not a directory ("ENOTDIR")).`)
    expect(result.output).not.toMatch(/: cleaned|\[ok\]/)
    expectExplainedWarning(result)
    expectChanges(sandbox, before)
  })

  test.each(["file", "link", "directory", "non-printable"])("renders kind-aware hints for %s project and ancestor package leftovers", kind => {
    const base = setup()
    const sandbox: Sandbox = kind === "non-printable" ? { ...base, cwd: join(base.root, "project-\x1b") } : base
    mkdirSync(sandbox.cwd, { recursive: true })
    const paths = [join(sandbox.cwd, ".opencode/node_modules/corvus-ai"), join(sandbox.cwd, "node_modules/corvus-ai")]
    const outside = join(sandbox.root, "outside/keep")
    writeFixture(outside, "target\n")
    for (const path of paths) {
      mkdirSync(join(path, ".."), { recursive: true })
      if (kind === "link") symlinkSync(join(sandbox.root, "outside"), path)
      else if (kind === "file") writeFileSync(path, "leftover\n")
      else writeFixture(join(path, "package.json"), '{"name":"corvus-ai"}')
    }
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    for (const path of paths) {
      if (kind === "non-printable") expect(result.output).toContain(`Remove ${JSON.stringify(path)} manually.`)
      else if (kind === "file") {
        expect(result.output).toContain(`${JSON.stringify(path)}: review it; remove it by hand if you no longer need it.`)
        expect(result.output.split("\n").filter(line => /rm (?:-rf )?--/.test(line) && line.includes(path))).toEqual([])
      } else expect(result.output).toContain(`rm ${kind === "directory" ? "-rf " : ""}-- '${path}'`)
    }
    expect(result.output).toMatch(/^[\x20-\x7e\n]*$/)
    expectChanges(sandbox, before)
  })
})

describe("uninstall result explanations", () => {
  test("states a retained project entry's loading result only once in the result block", () => {
    const sandbox = setup()
    const file = seed(sandbox, native([ENTRY]))
    const project = join(sandbox.cwd, "opencode.json")
    writeFixture(project, native([old]))
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    const block = result.output.slice(result.output.lastIndexOf("\n\n[warn]"), result.output.indexOf("To finish:"))
    expect(block.split(`"${old}" in "plugins" (line 1) in ${JSON.stringify(project)} is still configured: loads.`)).toHaveLength(2)
    expect(block).not.toContain("(project file) is expected to load")
    expectChanges(sandbox, before, { [file]: "{}" })
  })

  test("retains a disabled global legacy entry as a warning because the project directive is scope-dependent", () => {
    const sandbox = setup()
    const file = seed(sandbox, `{"plugin":["${old}"],"plugins":["${ENTRY}"]}`)
    writeFixture(join(sandbox.cwd, "opencode.json"), native(["-corvus"]))
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain('[warn]  Removed 1 Corvus entry from "opencode.json", but Corvus is still configured:')
    expect(result.output).toContain(`"${old}" in "plugin" (line 1) in "opencode.json" is still configured: disabled by`)
    expect(result.output).toContain("it still loads in projects without that directive")
    expect(result.output).not.toMatch(/\[ok\]|Corvus removed;|Would remove/)
    expectExplainedWarning(result)
    expectChanges(sandbox, before, { [file]: `{"plugin":["${old}"]}` })
  })

  test.each(["native-tuple", "legacy-object"])("names retained malformed global Corvus evidence instead of claiming full removal: %s", form => {
    const sandbox = setup()
    const text = form === "native-tuple" ? `{"plugins":[["${old}",{}],"${ENTRY}"]}` : `{"plugin":[{"package":"${old}"}],"plugins":["${ENTRY}"]}`
    const file = seed(sandbox, text)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`"${old}" in ${JSON.stringify(form === "native-tuple" ? "plugins" : "plugin")} (line 1) in "opencode.json" is still configured: malformed Corvus entry; the host ignores it`)
    expect(result.output).not.toContain("[ok]")
    expectExplainedWarning(result)
    expectChanges(sandbox, before, { [file]: form === "native-tuple" ? `{"plugins":[["${old}",{}]]}` : `{"plugin":[{"package":"${old}"}]}` })
  })

  test("explains version-dependent discovery directly after the warning result", () => {
    const base = setup()
    const sandbox: Sandbox = { ...base, cwd: base.configDir }
    const file = seed(sandbox, native([ENTRY]))
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain("the installer ran inside the global config directory, and OpenCode versions differ")
    expect(result.output).not.toContain("[ok]")
    expectExplainedWarning(result)
    expectChanges(sandbox, before, { [file]: "{}" })
  })

  test.each([false, true])("prints a removal preview only when a confirmation follows: force=%j", force => {
    const sandbox = setup()
    const file = seed(sandbox, native([ENTRY]))
    const pkg = seedPackage(sandbox.configDir)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", ...(force ? ["--force"] : [])], CLI, "yes\n")
    expect(result.status).toBe(0)
    if (force) expect(result.output).not.toMatch(/Would remove|would remove|OpenCode 2 would load after this change|\[y\/N\]/)
    else {
      expect(result.output).toContain("Would remove")
      expect(result.output.indexOf("[info]    corvus-ai from dependencies")).toBeLessThan(result.output.indexOf("[y/N]"))
      expect(result.output.split(`Nothing to clean in ${JSON.stringify(join(sandbox.env.XDG_CACHE_HOME, "opencode"))} (no corvus-ai package there).`)).toHaveLength(2)
    }
    expect(result.output).toContain("Removed corvus-ai from dependencies")
    expectChanges(sandbox, before, { [file]: "{}", [join(sandbox.configDir, "package.json")]: '{ "private":true,"dependencies":{"other":"2"}}\n' }, [pkg])
  })
})
