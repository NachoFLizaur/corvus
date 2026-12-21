import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, chownSync, linkSync, lstatSync, mkdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join, relative } from "node:path"
import { pathToFileURL } from "node:url"
import {
  CLI, ENTRY, RUN_MODES, DUPLICATE, FINISH, SCOPE_LINE, cleanupSandboxes, configFile, createSandbox, readData, readRaw, run,
  seed, snapshot, writeFixture, killedCommitCases, runKilledAtCall, stateOf, backupOf, backupLines, COMMIT_ORIGINAL, runAfterPrompt, localPluginFixture, metadataOf, MIGRATION_FOLDER, COMMAND, type Sandbox, type Result,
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
const deleteCommands = (output: string): string[] => output.split("\n").map(line => line.replace(/^\[\w+\]\s+/, "")).filter(line => /^rm (?:-rf )?-- /.test(line))
const shellWords = (command: string): string[] => spawnSync("/bin/sh", ["-c", `rm() { printf '%s\\n' "$@"; }\n${command}`], { encoding: "utf-8" }).stdout.split("\n").slice(0, -1)
const leftInPlace = "[info]  The corvus-ai package items reported above are left in place; the installer never deletes packages or edits package.json."
const nothingFound = (root: string): string => `[info]  No corvus-ai package or dependency found in ${JSON.stringify(root)}.`
const dependencyLines = (manifest: string, label = "Package"): string => `[warn]  ${label} manifest ${JSON.stringify(manifest)} lists corvus-ai in "dependencies" (line 1) and is left unchanged.\n[info]  Remove that "corvus-ai" entry from ${JSON.stringify(manifest)} by hand if you no longer need it.\n`
const packageLines = (pkg: string, label = "Package"): string => `[warn]  ${label} leftover at ${JSON.stringify(pkg)} is left unchanged.\n[info]  rm -rf -- '${pkg}'\n`
const FLOWS: readonly { readonly flow: string; readonly args: readonly string[]; readonly input?: string }[] = [
  { flow: "forced", args: ["--uninstall", "--force"] }, { flow: "answered prompt", args: ["--uninstall"], input: "yes\n" }, { flow: "dry-run", args: ["--uninstall", "--dry-run"] },
]
const expectExplainedWarning = (result: Result): void => {
  const lines = result.output.split("\n")
  const index = lines.findIndex(line => /^\[warn\]  (Removed \d+ Corvus|Would remove \d+ Corvus|Nothing to remove)/.test(line))
  expect(index).toBeGreaterThan(-1)
  expect(lines[index - 1]).toBe("")
  expect(lines[index + 1]).toMatch(/^\[warn\]    .*(is still configured|expected to load|cannot be determined|environment|global config directory)/)
}

describe("global native uninstall", () => {
  test("a two-document uninstall killed at each filesystem call leaves files a later run either finishes from or reports with their backup, and never changes while a backup remains", () => {
    const outcomes: Record<string, number> = {}
    const mixed = new Set<string>()
    let kills = 0
    let total = 0
    for (const row of killedCommitCases("uninstall")) {
      total = row.uninterrupted.calls.length
      expect(row.uninterrupted).toMatchObject({ status: 0, killed: false })
      expect(row.killed).toMatchObject({ status: null, killed: true })
      expect(row.killed.calls.length).toBe(row.point)
      kills++
      row.bytes.forEach((text, index) => {
        const [from, to] = [COMMIT_ORIGINAL[index]!, row.planned[index]!]
        expect([from, to, to + from.slice(to.length)]).toContain(text)
        if (text === from || text === to) return
        mixed.add(basename(row.files[index]!))
        expect(readRaw(backupOf(row.files[index]!))).toBe(from)
      })
      row.backups.forEach(file => expect(COMMIT_ORIGINAL[row.files.map(backupOf).indexOf(file)]!.startsWith(readRaw(file))).toBe(true))
      expect(Object.keys(row.interrupted).filter(name => !(name in row.before)).map(name => join(row.sandbox.root, name)).sort()).toEqual(row.backups)
      expect(row.afterPreview).toEqual(row.interrupted)
      const outcome = row.backups.length ? "reported" : "finished"
      outcomes[outcome] = (outcomes[outcome] ?? 0) + 1
      for (const result of [row.preview, row.normal]) {
        expect(result.output).not.toMatch(/update record|temporary|hard link|[Cc]leared|rm -rf |Failed to parse/)
        expect(result.status).toBe(row.backups.length ? 1 : 0)
        expect(backupLines(result.output).length).toBe(row.backups.length)
        if (row.backups.length) expect(result.output).toContain("[error] Uninstall refused. No files were changed.")
        else expect(result.output).not.toContain("interrupted")
      }
      expect(stateOf(row.sandbox)).toEqual(row.backups.length ? row.interrupted : row.finished)
    }
    expect(total).toBe(20)
    expect(kills).toBe(2 * total)
    expect(outcomes).toEqual({ finished: 2, reported: 38 })
    expect([...mixed].sort()).toEqual(["opencode.json", "opencode.jsonc"])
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
    expect(result.output).toContain("No inspected config file is expected to load Corvus.")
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
    [`\uFEFF{\r\n"plugins":["${ENTRY}",],\r\n"note":1,\r\n}`, '\uFEFF{\r\n"note":1,\r\n}'],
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
      expect(result.output).toContain("malformed Corvus entry; expected to be ignored; left unchanged")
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

describe("a plugins key that uninstall empties", () => {
  const dropped = (planned: boolean): string => `[info]  The emptied "plugins" key ${planned ? "would be" : "was"} removed from "opencode.json".`
  const kept = (planned: boolean): string => `[warn]  "plugins" in "opencode.json" ${planned ? "would stay" : "stays"} as an empty array because the property carries a comment; OpenCode 1.18.15 and older reject a config containing "plugins".`
  const rows: readonly { name: string; text: string; next: string; stays?: boolean }[] = [
    { name: "the only property", text: `{\n  "plugins": ["${ENTRY}"]\n}\n`, next: "{\n}\n" },
    { name: "the first property", text: `{\n  "plugins": ["${ENTRY}"],\n  "theme": "x"\n}\n`, next: '{\n  "theme": "x"\n}\n' },
    { name: "a middle property", text: `{\n  "theme": "x",\n  "plugins": ["${ENTRY}"],\n  "model": "m"\n}\n`, next: '{\n  "theme": "x",\n  "model": "m"\n}\n' },
    { name: "the last property", text: `{\n  "theme": "x",\n  "plugins": ["${ENTRY}"]\n}\n`, next: '{\n  "theme": "x"\n}\n' },
    { name: "the last property before a trailing comma", text: `{\n  "theme": "x",\n  "plugins": ["${ENTRY}"],\n}\n`, next: '{\n  "theme": "x",\n}\n' },
    { name: "a property on one line with others", text: `{"theme":"x","plugins":["${ENTRY}"],"model":"m"}`, next: '{"theme":"x","model":"m"}' },
    { name: "a property in a file with carriage returns", text: `{\r\n  "theme": "x",\r\n  "plugins": [\r\n    "${ENTRY}"\r\n  ]\r\n}\r\n`, next: '{\r\n  "theme": "x"\r\n}\r\n' },
    { name: "a property after a byte-order mark", text: `\uFEFF{\n  "plugins": ["${ENTRY}"],\n  "theme": "x"\n}\n`, next: '\uFEFF{\n  "theme": "x"\n}\n' },
    { name: "a property with comments only around it", text: `{\n  // before\n  "plugins": ["${ENTRY}"], // after\n  "theme": "x"\n}\n`, next: '{\n  // before\n   // after\n  "theme": "x"\n}\n' },
    { name: "a comment between the key and the colon", text: `{"plugins" /* note */: ["${ENTRY}"], "theme": "x"}`, next: '{"plugins" /* note */: [], "theme": "x"}', stays: true },
    { name: "a comment between the colon and the bracket", text: `{\n  "theme": "x",\n  "plugins": // why\n    ["${ENTRY}"]\n}\n`, next: '{\n  "theme": "x",\n  "plugins": // why\n    []\n}\n', stays: true },
    { name: "a comment inside the array", text: `{\n  "plugins": [\n    // pinned for the team\n    "${ENTRY}"\n  ],\n  "theme": "x"\n}\n`, next: '{\n  "plugins": [\n    // pinned for the team\n    \n  ],\n  "theme": "x"\n}\n', stays: true },
    { name: "comments in all three places", text: `{"plugins" /* k1 */ : /* k2 */ ["${ENTRY}" /* k3 */] /* k4 */, // k5\n"theme": "x"}`, next: '{"plugins" /* k1 */ : /* k2 */ [ /* k3 */] /* k4 */, // k5\n"theme": "x"}', stays: true },
  ]

  test.each(rows.flatMap(row => RUN_MODES.map(({ args }) => ({ ...row, args }))))("with $name: the key is dropped unless the property carries a comment, the rest is untouched, and one line says which: $args", ({ text, next, stays, args }) => {
    const sandbox = setup()
    const file = seed(sandbox, text)
    const before = snapshot(sandbox)
    const planned = args.length > 0
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(result.status).toBe(0)
    expectChanges(sandbox, before, planned ? {} : { [file]: next })
    const lines = result.output.split("\n").filter(line => /emptied "plugins" key|as an empty array/.test(line))
    expect(lines).toEqual([stays ? kept(planned) : dropped(planned)])
    expect(result.output).toContain(planned ? "Would remove 1 Corvus entry" : "Removed 1 Corvus entry")
    for (const comment of text.match(/\/\*.*?\*\/|\/\/[^\r\n]*/g) ?? []) expect((planned ? text : next).includes(comment)).toBe(true)
  })

  test("says neither when another entry stays in the array, and says it again before a confirmation", () => {
    const sandbox = setup()
    seed(sandbox, native(["other-plugin", ENTRY]))
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).not.toMatch(/emptied "plugins" key|as an empty array/)
    seed(sandbox, `{"plugins" /* note */: ["${ENTRY}"]}`)
    const asked = run(sandbox, ["--uninstall"], CLI, "yes\n")
    expect(asked.status).toBe(0)
    expect(asked.output.split("\n").filter(line => /as an empty array/.test(line))).toEqual([kept(true), kept(false)])
    expect(asked.output.indexOf(kept(true))).toBeLessThan(asked.output.indexOf("[y/N]"))
    expect(readRaw(configFile(sandbox))).toBe('{"plugins" /* note */: []}')
  })
})

describe("uninstall confirmation details", () => {
  test("a preview lists only config entries as removals and reports each package location once, before them", () => {
    const sandbox = setup()
    seed(sandbox, native([ENTRY]))
    const pkg = seedPackage(sandbox.configDir)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--dry-run"])
    expect(result.status).toBe(0)
    const removals = result.output.slice(result.output.indexOf("[info]  Would remove:\n"), result.output.indexOf("[info]  OpenCode 2 would load after this change (predicted):"))
    expect(removals).toBe(`[info]  Would remove:\n[info]    "${ENTRY}" from "plugins" in "opencode.json".\n[info]  The emptied "plugins" key would be removed from "opencode.json".\n`)
    const report = `${nothingFound(join(sandbox.env.XDG_CACHE_HOME, "opencode"))}\n${dependencyLines(join(sandbox.configDir, "package.json"))}${packageLines(pkg)}`
    expect(result.output.split(report)).toHaveLength(2)
    expect(result.output.indexOf(report)).toBeLessThan(result.output.indexOf("Would remove:"))
    expect(result.output.split(leftInPlace)).toHaveLength(2)
    expect(result.output).not.toMatch(/Would (?:remove|delete|clean)[^\n]*(?:package|node_modules|dependenc)|Nothing to clean|[Cc]leanup/)
    expectChanges(sandbox, before)
  })

  test.each([false, true])("the prompt names only the config entries and a confirmed run leaves the package in place: package=%j", withPackage => {
    const sandbox = setup()
    const file = seed(sandbox, native([ENTRY]))
    const cache = join(sandbox.env.XDG_CACHE_HOME, "opencode")
    const pkg = withPackage ? seedPackage(cache) : undefined
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall"], CLI, "yes\n")
    expect(result.status).toBe(0)
    expect(result.output).toContain('\n  Remove 1 Corvus entry from "opencode.json"? [y/N] \n')
    expect(result.output.split(nothingFound(sandbox.configDir))).toHaveLength(2)
    expect(result.output.split(nothingFound(cache))).toHaveLength(withPackage ? 1 : 2)
    expect(result.output.split(leftInPlace)).toHaveLength(withPackage ? 2 : 1)
    expect(deleteCommands(result.output)).toEqual(pkg ? [`rm -rf -- '${pkg}'`] : [])
    expect(result.output.split("\n").filter(line => line.startsWith("[ok]"))).toHaveLength(1)
    expect(result.output).not.toMatch(/Removed [^\n]*(?:node_modules|dependenc)|Nothing to clean|[Cc]leanup/)
    expect(result.output).toContain("\n  Docs: https://github.com/NachoFLizaur/corvus\n")
    expectChanges(sandbox, before, { [file]: "{}" })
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
    expect(result.output.split(FINISH)[1]).toContain(`${JSON.stringify(spec)} from ${JSON.stringify(key)} in ${JSON.stringify(file)} (line 1).`)
    expect(result.output).not.toMatch(/\[ok\]|No inspected config file is expected to load Corvus|rm (?:-rf )?--/)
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
    expect(result.output.split(FINISH)[1]).toContain(`Check whether ${JSON.stringify(spec)}`)
    expect(result.output).toContain("cannot be determined")
    expect(result.output).not.toMatch(/\[ok\]|No inspected config file is expected to load Corvus|PRIVATE_MANIFEST_CONTENT|rm (?:-rf )?--/)
    expectChanges(sandbox, before, args.length ? {} : { [target]: kind === "substitution" ? "{}" : JSON.stringify({ plugin: [spec] }) })
  })

  test.each(RUN_MODES)("reports a package configured as a legacy local plugin in a package location without a delete command: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const pkg = seedPackage(sandbox.configDir)
    seed(sandbox, JSON.stringify({ plugin: [pkg], plugins: [ENTRY] }))
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`[warn]  Package leftover at ${JSON.stringify(pkg)} is left unchanged.\n[info]  ${JSON.stringify(pkg)}: review it; remove it by hand if you no longer need it. No delete command is printed because it is, contains or is inside a directory configured as a local plugin.\n`)
    expect(result.output).not.toMatch(/rm (?:-rf )?--|\[ok\]|package cleanup location/)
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
    expect(after).toContain(`"plugins": "${ENTRY}" (line 1, column 13): ${DUPLICATE}; "${old}" in "plugin" (line 1) in "opencode.json" is expected to load instead`)
    expect(result.output).toContain("Project files keep their Corvus entries; those can load once the global entry is removed.")
    if (!args.length) expect(result.output).not.toContain("OpenCode 2 would load after this change (predicted):")
    expect(result.output).toContain(`Delete "${old}" from "plugin" in ${JSON.stringify(first)}`)
    const steps = result.output.split(FINISH)[1] ?? ""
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
    expect(result.output).toContain("is still configured: expected to load.")
    expect(result.output).not.toContain("[ok]")
    expect(result.output.split("OpenCode 2 loads now (predicted from the files inspected):")).toHaveLength(2)
    expect(result.output).not.toMatch(/OpenCode 2 would load after this change|OpenCode 2 loads after saving|Updated 0/)
    expectExplainedWarning(result)
    expectChanges(sandbox, before)
  })

  test.each(["loads", "deduplicated", "disabled"])("reports a retained project entry predicted as %s after global removal", effect => {
    const sandbox = setup()
    const file = seed(sandbox, native([ENTRY]))
    writeFixture(join(sandbox.cwd, "opencode.json"), native([old]))
    if (effect === "deduplicated") writeFixture(join(sandbox.cwd, ".opencode/opencode.jsonc"), native([old]))
    if (effect === "disabled") writeFixture(join(sandbox.cwd, ".opencode/opencode.jsonc"), native(["-corvus"]))
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    const saved = result.output.slice(result.output.indexOf("OpenCode 2 loads after saving (predicted):"))
    expect(saved).toContain(effect === "disabled" ? "expected to be disabled by" : effect === "deduplicated" ? "expected to be skipped as a duplicate" : ": expected to load.")
    expect(result.output).toContain(effect === "loads" ? "is still configured: expected to load." : effect === "deduplicated" ? "is still configured: expected to be skipped as a duplicate;" : "Project files keep their Corvus entries; those can load once the global entry is removed.")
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

  test.each(RUN_MODES)("the only global document left unchanged by a substitution does not report nothing to remove above a step that names its entry: %j", ({ args }) => {
    const sandbox = setup()
    const file = seed(sandbox, `{"plugins":["{env:SPEC}","${ENTRY}"]}`)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`[warn]  No Corvus entry ${args.length ? "would be" : "was"} removed from "plugins" in the global config files, but Corvus ${args.length ? "would still be" : "is still"} configured:`)
    expect(result.output).not.toContain("Nothing to remove")
    expect(result.output.split(FINISH)[1] ?? "").toContain(`Remove "${ENTRY}" from "plugins" in ${JSON.stringify(file)} (line 1).`)
    expectChanges(sandbox, before)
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
    if (kind === "unchanged") expectChanges(sandbox, before, { [target]: "{}" })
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
    { input: "yes\n", args: [], status: 0, changed: true, text: "No inspected config file is expected to load Corvus." },
    { input: "yes", args: [], status: 0, changed: true, text: "No inspected config file is expected to load Corvus." },
    { input: "no\n", args: [], status: 0, changed: false, text: "Uninstall cancelled" },
    { input: "no\n", args: ["--force"], status: 0, changed: true, text: "No inspected config file is expected to load Corvus." },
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

  test("a config directory that cannot be written preserves both documents and every package file", () => {
    const sandbox = setup()
    seed(sandbox, native([ENTRY]))
    seed(sandbox, native([old]), "opencode.jsonc")
    seedPackage(sandbox.configDir)
    const before = snapshot(sandbox)
    chmodSync(sandbox.configDir, 0o500)
    try {
      const result = run(sandbox, ["--uninstall", "--force"])
      expect(result.status).toBe(1)
      expect(result.output).toContain(`Could not save ${JSON.stringify(configFile(sandbox))} while making its backup (permission denied ("EACCES")).`)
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

  test.each(RUN_MODES)("a refused uninstall reports a migration folder as a refused migration preview does and changes nothing: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const staging = join(sandbox.configDir, MIGRATION_FOLDER)
    writeFixture(join(staging, "agent/corvus-review.md"), "personal edit of a set-aside agent")
    seed(sandbox, '{"plugins": [')
    seedPackage(sandbox.configDir)
    const before = snapshot(sandbox)
    const reference = run(sandbox, ["--migrate", "--force", "--dry-run"])
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(reference.status).toBe(1)
    expect(reference.output).toContain("[error] Migration refused. No files were changed.")
    expect(result.status).toBe(1)
    expect(reportsBeforeRefusal(result.output)).toEqual([
      `[warn]  The migration folder ${JSON.stringify(staging)} exists; an earlier migration may have been interrupted. This run leaves it as found. It holds 1 entry, listed as found:`,
      '[warn]    "agent/corvus-review.md": file, differs from the packaged agent',
      `[warn]  Whether the global config has "${ENTRY}" in "plugins" could not be determined: a global config file could not be inspected.`,
      `[warn]  The labels are the names found in the folder, not a verified record of where the entries came from. To undo the migration, move each entry back to the same relative path under ${JSON.stringify(sandbox.configDir)} without overwriting anything; to finish it, delete the folder. Then run '${COMMAND} --migrate' again.`,
    ])
    expect(reportsBeforeRefusal(result.output)).toEqual(reportsBeforeRefusal(reference.output))
    expect(result.output).toMatch(/\[error\] Failed to parse .* at line 1, column 14\.\n\[error\] Uninstall refused\. No files were changed\./)
    expect(deleteCommands(result.output)).toEqual([])
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(RUN_MODES)("an uninstall reports a backup name that is taken before a config it cannot parse and before any package, as a migration does, and changes nothing: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const config = seed(sandbox, '{"plugins": [')
    seedPackage(sandbox.configDir)
    writeFixture(backupOf(config), "PRIVATE_CONFIG_COPY")
    const before = snapshot(sandbox)
    const reference = run(sandbox, ["--migrate", "--force", ...args])
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(reference.status).toBe(1)
    expect(reference.output).toContain("[error] Migration refused. No files were changed.")
    expect(result.status).toBe(1)
    expect(reportsBeforeRefusal(result.output)).toEqual(reportsBeforeRefusal(reference.output))
    expect(backupLines(result.output)).toEqual([`[warn]  The name the installer uses for the backup of ${JSON.stringify(config)} is taken: ${JSON.stringify(backupOf(config))}.`])
    expect(result.output).toContain(`[error] Uninstall refused. No files were changed. Resolve ${JSON.stringify(backupOf(config))} as described above, then run '${COMMAND} --uninstall' again.`)
    expect(deleteCommands(result.output)).toEqual([`rm -- '${backupOf(config)}'`])
    expect(result.output).not.toMatch(/Failed to parse|PRIVATE_CONFIG_COPY|node_modules/)
    expect(snapshot(sandbox)).toEqual(before)
  })
})

describe("uninstall package scope", () => {
  test("uninstall delete commands are limited to proven package links and packages, and a file shaped like a former config temporary is not mentioned", () => {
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
    const staging = join(sandbox.configDir, MIGRATION_FOLDER)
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
    ])
    expect(commands.sort()).toEqual([...proofs.keys()].sort())
    expect(result.output).not.toContain(temporary)
    expect(result.output).not.toMatch(/[Ll]eftover temporary|interrupted config write/)
    expect(result.output).toContain(`[warn]  The migration folder ${JSON.stringify(staging)} exists and holds content the installer does not recognize. This run leaves it as found. It holds 1 entry, listed as found:`)
    expect(result.output).toContain('[warn]    ".manifest-01234567-89ab-4cde-8fab-0123456789ab.tmp": file, not a packaged name')
    expect(result.output).not.toContain(`rm -rf -- '${staging}'`)
    for (const command of commands) expect(["package-link", "corvus-package"].includes(proofs.get(command) ?? "")).toBe(true)
    expectChanges(sandbox, before)
  })

  test.each(RUN_MODES)("reports the packages in both global locations and the project, and changes only the config file: %j", ({ args }) => {
    const sandbox = setup()
    const file = seed(sandbox, native([ENTRY]))
    const roots = [join(sandbox.env.XDG_CACHE_HOME, "opencode"), sandbox.configDir]
    const packages = roots.map(seedPackage)
    const local = join(sandbox.cwd, ".opencode")
    const localPackage = seedPackage(local)
    const ancestorPackage = join(sandbox.root, "node_modules/corvus-ai")
    writeFixture(join(ancestorPackage, "keep"), "ancestor\n")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(result.status).toBe(0)
    const report = [
      ...roots.map((root, index) => `${dependencyLines(join(root, "package.json"))}${packageLines(packages[index]!)}`),
      `${dependencyLines(join(local, "package.json"), "Project package")}${packageLines(localPackage, "Project package")}`,
      `[warn]  ${JSON.stringify(ancestorPackage)} was not verified as the Corvus package and is left unchanged.\n[info]  ${JSON.stringify(ancestorPackage)}: review it; remove it by hand if you no longer need it.\n`,
    ].join("")
    expect(result.output.split(report)).toHaveLength(2)
    expect(deleteCommands(result.output)).toEqual([...packages, localPackage].map(path => `rm -rf -- '${path}'`))
    expect(result.output.split(leftInPlace)).toHaveLength(2)
    expect(result.output).not.toMatch(/Removed [^\n]*(?:node_modules|dependenc)|all cached packages|[Cc]leanup/)
    expectChanges(sandbox, before, args.length ? {} : { [file]: "{}" })
    if (args.length) expect(result.output).toContain("Dry run complete. No files were changed.")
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

  test("reports a project-named directory selected as the global config directory once, as a global package location", () => {
    const base = setup()
    const local = join(base.cwd, ".opencode")
    const sandbox: Sandbox = { ...base, configDir: local, env: { ...base.env, OPENCODE_CONFIG_DIR: local } }
    const file = seed(sandbox, native([ENTRY]))
    const pkg = seedPackage(local)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output.split(`${dependencyLines(join(local, "package.json"))}${packageLines(pkg)}`)).toHaveLength(2)
    expect(deleteCommands(result.output)).toEqual([`rm -rf -- '${pkg}'`])
    expect(result.output).not.toMatch(/Project package|under the current directory|Removed [^\n]*(?:node_modules|dependenc)/)
    expectChanges(sandbox, before, { [file]: "{}" })
  })

  test.each(["home", "inside-global"])("reports both global package locations once when invoked from %s", location => {
    const base = createSandbox({ xdg: false })
    const sandbox: Sandbox = { ...base, cwd: location === "home" ? base.env.HOME : join(base.configDir, "nested"),
      env: { ...base.env, XDG_CACHE_HOME: join(base.env.HOME, ".cache") } }
    mkdirSync(sandbox.cwd, { recursive: true })
    const file = seed(sandbox, native([ENTRY]))
    const roots = [join(sandbox.env.XDG_CACHE_HOME, "opencode"), sandbox.configDir]
    const packages = roots.map(seedPackage)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output.split(roots.map((root, index) => `${dependencyLines(join(root, "package.json"))}${packageLines(packages[index]!)}`).join(""))).toHaveLength(2)
    expect(deleteCommands(result.output)).toEqual(packages.map(path => `rm -rf -- '${path}'`))
    expect(result.output).not.toMatch(/under the current directory|Would remove|would target|Stale package|Project package|Removed [^\n]*(?:node_modules|dependenc)/)
    expectChanges(sandbox, before, { [file]: "{}" })
  })

  test("reports a project directory linked to the global config directory once, as the global package location", () => {
    const sandbox = createSandbox({ xdg: true })
    const local = join(sandbox.cwd, ".opencode")
    symlinkSync(sandbox.configDir, local)
    const pkg = seedPackage(sandbox.configDir)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).not.toContain("Project package")
    expect(result.output.split(`${dependencyLines(join(sandbox.configDir, "package.json"))}${packageLines(pkg)}`)).toHaveLength(2)
    expect(deleteCommands(result.output)).toEqual([`rm -rf -- '${pkg}'`])
    expectChanges(sandbox, before)
  })

  test("says for each global package location that nothing was found, and claims nothing was left in place", () => {
    const sandbox = setup()
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    for (const root of [sandbox.configDir, join(sandbox.env.XDG_CACHE_HOME, "opencode")]) expect(result.output.split(nothingFound(root))).toHaveLength(2)
    expect(result.output).not.toMatch(/: cleaned|skipped items|two package locations listed above|left in place|Nothing to clean/)
    expectChanges(sandbox, before)
  })

  test("reports a linked node_modules as not inspected, without a delete command or a claim about what it holds", () => {
    const sandbox = setup()
    const outside = join(sandbox.root, "outside")
    seedPackage(outside)
    const modules = join(sandbox.configDir, "node_modules")
    symlinkSync(join(outside, "node_modules"), modules)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output.split(`[warn]  ${JSON.stringify(modules)} was not inspected: it is not a real directory (not a directory ("ENOTDIR")).\n`)).toHaveLength(2)
    expect(result.output).not.toContain(nothingFound(sandbox.configDir))
    expect(result.output).not.toMatch(/: cleaned|Skipped|[Cc]leanup|left in place|rm (?:-rf )?--/)
    expect(result.output).not.toContain(join(outside, "node_modules"))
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

describe("uninstall leaves packages in place", () => {
  const reasons = {
    local: "it is, contains or is inside a directory configured as a local plugin",
    entry: "a plugin entry could not be resolved or identified, so this path may be configured as a local plugin",
    file: "a config file could not be inspected, so this path may be configured as a local plugin",
    source: "OPENCODE_CONFIG is set and not inspected, so this path may be configured as a local plugin",
  }
  const review = (path: string, reason: keyof typeof reasons): string => `[info]  ${JSON.stringify(path)}: review it; remove it by hand if you no longer need it. No delete command is printed because ${reasons[reason]}.\n`
  const seedWork = (root: string): string => {
    const pkg = seedPackage(root)
    writeFixture(join(pkg, "WORK.txt"), "uncommitted work\n")
    return pkg
  }
  const runFlow = (sandbox: Sandbox, { args, input }: typeof FLOWS[number]): Result => {
    const result = run(sandbox, args, CLI, input)
    expect(result.status).toBe(0)
    expect(result.output.includes("[y/N]")).toBe(input !== undefined)
    return result
  }
  type Spelling = {
    readonly name: string; readonly reason: keyof typeof reasons; readonly at?: "cache" | "home-cache"; readonly where?: "project" | "explicit"
    readonly damage?: "unreadable" | "malformed"; readonly link?: boolean
    readonly spec: (target: string, root: string) => string; readonly env?: (root: string) => Record<string, string>
  }
  const spellings: readonly Spelling[] = [
    { name: "an absolute path", reason: "local", spec: target => target },
    { name: "an absolute path with a trailing slash", reason: "local", at: "cache", spec: target => `${target}/` },
    { name: "an environment token before the path", reason: "local", spec: () => "{env:PLUGROOT}/node_modules/corvus-ai", env: root => ({ PLUGROOT: root }) },
    { name: "an environment token inside an absolute path", reason: "local", at: "cache", spec: () => "/{env:REL}/node_modules/corvus-ai", env: root => ({ REL: root.slice(1) }) },
    { name: "a file URL with an environment token in a project file", reason: "local", where: "project", spec: () => "file://{env:PLUGROOT}/node_modules/corvus-ai", env: root => ({ PLUGROOT: root }) },
    { name: "an environment token that is not set", reason: "entry", spec: () => "{env:CORVUS_UNSET_PLUGROOT}/node_modules/corvus-ai" },
    { name: "a path under another user's home", reason: "entry", at: "cache", spec: () => "~someone/node_modules/corvus-ai" },
    { name: "an absolute path in an unreadable project file", reason: "file", where: "project", damage: "unreadable", spec: target => target },
    { name: "an absolute path in a project file with a syntax error elsewhere", reason: "file", where: "project", damage: "malformed", at: "cache", spec: target => target },
    { name: "an absolute path in the file OPENCODE_CONFIG names", reason: "source", where: "explicit", spec: target => target },
    { name: "a tilde path", reason: "local", at: "home-cache", spec: () => "~/c/opencode/node_modules/corvus-ai" },
    { name: "a file URL with a trailing slash", reason: "local", spec: target => `${pathToFileURL(target).href}/` },
    { name: "an absolute path with a dot segment", reason: "local", at: "cache", spec: (_target, root) => `${root}/./node_modules/corvus-ai` },
    { name: "a relative path with a trailing slash", reason: "local", spec: () => "./node_modules/corvus-ai/" },
    { name: "a linked checkout named with a trailing slash", reason: "local", link: true, spec: target => `${target}/` },
    { name: "a linked checkout named exactly", reason: "local", link: true, at: "cache", spec: target => target },
  ]

  test.each(spellings.flatMap(spelling => FLOWS.map(flow => ({ name: spelling.name, flow: flow.flow, spelling, run: flow }))))("a package named by $name as a local plugin keeps every byte, its inode and its metadata, and gets no delete command: $flow", ({ spelling, run: flow }) => {
    const base = createSandbox({ xdg: true })
    const root = spelling.at === "home-cache" ? join(base.env.HOME, "c/opencode") : spelling.at === "cache" ? join(base.env.XDG_CACHE_HOME, "opencode") : base.configDir
    const sandbox: Sandbox = { ...base, env: { ...base.env, ...(spelling.at === "home-cache" ? { XDG_CACHE_HOME: join(base.env.HOME, "c") } : {}),
      ...spelling.env?.(root), ...(spelling.where === "explicit" ? { OPENCODE_CONFIG: join(base.root, "explicit.json") } : {}) } }
    const checkout = join(sandbox.root, "checkout")
    const pkg = join(root, "node_modules/corvus-ai")
    if (spelling.link) {
      writeFixture(join(root, "package.json"), '{ "private":true,"dependencies":{"corvus-ai":"1","other":"2"}}\n')
      writeFixture(join(checkout, "package.json"), '{"name":"corvus-ai"}')
      writeFixture(join(checkout, "WORK.txt"), "uncommitted work\n")
      mkdirSync(dirname(pkg), { recursive: true })
      symlinkSync(checkout, pkg)
    } else seedWork(root)
    const source = spelling.where === "explicit" ? sandbox.env.OPENCODE_CONFIG! : spelling.where === "project" ? join(sandbox.cwd, "opencode.json") : configFile(sandbox)
    const entry = JSON.stringify(spelling.spec(spelling.link ? checkout : pkg, root))
    writeFixture(source, spelling.damage === "malformed" ? `{"plugins":[${entry}],"theme":}` : `{"plugins":[${entry}]}`)
    const pinned = seed(sandbox, native([ENTRY]), "opencode.jsonc")
    const kept = [pkg, join(root, "package.json"), ...(spelling.link ? [checkout] : [])]
    const before = snapshot(sandbox)
    const metadata = metadataOf(kept)
    if (spelling.damage === "unreadable") chmodSync(source, 0)
    let result: Result
    try { result = runFlow(sandbox, flow) } finally { if (spelling.damage === "unreadable") chmodSync(source, 0o644) }
    expect(result.output.split(`[warn]  Package leftover at ${JSON.stringify(pkg)} is left unchanged.${spelling.link ? ` It is a link to ${JSON.stringify(checkout)}; the installer does not follow it.` : ""}\n${review(pkg, spelling.reason)}`)).toHaveLength(2)
    expect(result.output.split(dependencyLines(join(root, "package.json")))).toHaveLength(2)
    expect(deleteCommands(result.output)).toEqual([])
    expect(result.output).not.toMatch(/Removed [^\n]*(?:node_modules|dependenc)|uncommitted work/)
    expect(metadataOf(kept)).toEqual(metadata)
    expectChanges(sandbox, before, flow.flow === "dry-run" ? {} : { [pinned]: "{}" })
  })

  test.each([
    { name: "the cache directory inside a configured local plugin", override: false },
    { name: "the config directory inside a local plugin configured by a relative entry", override: true },
  ].flatMap(location => FLOWS.map(flow => ({ ...location, flow: flow.flow, run: flow }))))("a package location that is $name is reported without a delete command and left byte-identical: $flow", ({ override, run: flow }) => {
    const base = createSandbox({ xdg: true })
    const plugin = join(base.root, "plug")
    writeFixture(join(plugin, "package.json"), '{"name":"corvus-ai"}')
    writeFixture(join(plugin, "server.js"), "plugin source\n")
    const configDir = override ? join(plugin, "devcfg") : base.configDir
    const sandbox: Sandbox = { ...base, configDir, env: { ...base.env, ...(override ? { OPENCODE_CONFIG_DIR: configDir } : { XDG_CACHE_HOME: join(plugin, ".cache") }) } }
    const root = override ? configDir : join(plugin, ".cache/opencode")
    const pkg = seedWork(root)
    const local = seed(sandbox, native([override ? "../" : plugin]))
    const pinned = seed(sandbox, native([ENTRY]), "opencode.jsonc")
    const kept = [pkg, join(root, "package.json"), join(plugin, "package.json"), join(plugin, "server.js")]
    const before = snapshot(sandbox)
    const metadata = metadataOf(kept)
    const result = runFlow(sandbox, flow)
    expect(result.output).toContain(`(resolved path ${JSON.stringify(plugin)})`)
    expect(result.output.split(`[warn]  Package leftover at ${JSON.stringify(pkg)} is left unchanged.\n${review(pkg, "local")}`)).toHaveLength(2)
    expect(deleteCommands(result.output)).toEqual([])
    expect(readRaw(local)).toBe(native([override ? "../" : plugin]))
    expect(metadataOf(kept)).toEqual(metadata)
    expectChanges(sandbox, before, flow.flow === "dry-run" ? {} : { [pinned]: "{}" })
  })

  test.each(["inside", "equal", "containing"])("a project or ancestor package %s a configured local plugin directory is listed for removal by hand instead of getting a delete command", relation => {
    const base = createSandbox({ xdg: true })
    const plugin = join(base.root, "plug")
    const sandbox: Sandbox = { ...base, cwd: join(plugin, "work") }
    mkdirSync(sandbox.cwd, { recursive: true })
    const packages = [seedWork(join(sandbox.cwd, ".opencode")), seedWork(sandbox.cwd)]
    const entries = relation === "inside" ? [plugin] : relation === "equal" ? packages : packages.map(pkg => join(pkg, "nested"))
    if (relation === "inside") writeFixture(join(plugin, "package.json"), '{"name":"corvus-ai"}')
    if (relation === "containing") for (const entry of entries) writeFixture(join(entry, "package.json"), '{"name":"other-plugin"}')
    seed(sandbox, native(entries))
    const before = snapshot(sandbox)
    const metadata = metadataOf(packages)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output.split(`[warn]  Project package leftover at ${JSON.stringify(packages[0])} is left unchanged.\n${review(packages[0]!, "local")}`)).toHaveLength(2)
    expect(result.output.split(`[warn]  Stale package ${JSON.stringify(packages[1])} is left unchanged.\n${review(packages[1]!, "local")}`)).toHaveLength(2)
    expect(deleteCommands(result.output)).toEqual([])
    expect(metadataOf(packages)).toEqual(metadata)
    expectChanges(sandbox, before)
  })

  test.each(FLOWS)("a package under a config directory that lies inside a Corvus checkout is reported without a delete command and left byte-identical: $flow", flow => {
    const base = createSandbox({ xdg: true })
    const checkout = join(base.root, "checkout")
    writeFixture(join(checkout, "package.json"), '{"name":"corvus-ai"}')
    const configDir = join(checkout, "dev")
    const sandbox: Sandbox = { ...base, configDir, env: { ...base.env, OPENCODE_CONFIG_DIR: configDir } }
    const pkg = seedWork(configDir)
    const pinned = seed(sandbox, native([ENTRY]))
    const before = snapshot(sandbox)
    const metadata = metadataOf([pkg, join(checkout, "package.json")])
    const result = runFlow(sandbox, flow)
    const reason = `it is inside the Corvus checkout or package directory ${JSON.stringify(checkout)}, whose files are source, not a manual install`
    expect(result.output.split(`[warn]  Package leftover at ${JSON.stringify(pkg)} is left unchanged.\n[info]  ${JSON.stringify(pkg)}: review it; remove it by hand if you no longer need it. No delete command is printed because ${reason}.\n`)).toHaveLength(2)
    expect(deleteCommands(result.output)).toEqual([])
    expect(metadataOf([pkg, join(checkout, "package.json")])).toEqual(metadata)
    expectChanges(sandbox, before, flow.flow === "dry-run" ? {} : { [pinned]: "{}" })
  })

  test.each(["directory", "link"])("a verified package %s gets its delete command when the only configured local plugin is elsewhere", kind => {
    const sandbox = createSandbox({ xdg: true })
    const fixture = localPluginFixture(sandbox, configFile(sandbox), "absolute")
    const file = seed(sandbox, native([ENTRY, fixture.spec]))
    const root = join(sandbox.env.XDG_CACHE_HOME, "opencode")
    const pkg = join(root, "node_modules/corvus-ai")
    const outside = join(sandbox.root, "outside")
    if (kind === "directory") seedWork(root)
    else {
      writeFixture(join(outside, "keep"), "outside data\n")
      mkdirSync(dirname(pkg), { recursive: true })
      symlinkSync(outside, pkg)
    }
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    const command = kind === "directory" ? `rm -rf -- '${pkg}'` : `rm -- '${pkg}'`
    expect(result.output).toContain(`[warn]  Package leftover at ${JSON.stringify(pkg)} is left unchanged.${kind === "link" ? ` It is a link to ${JSON.stringify(outside)}; the installer does not follow it.` : ""}\n[info]  ${command}\n`)
    expect(deleteCommands(result.output)).toEqual([command])
    expect(shellWords(command)).toEqual([...(kind === "directory" ? ["-rf"] : []), "--", pkg])
    expectChanges(sandbox, before, { [file]: native([fixture.spec]) })
  })

  test("every mutating filesystem call of an uninstall with packages in every location targets the global config file or its backup", () => {
    const sandbox = setup()
    const file = seed(sandbox, native([ENTRY]))
    for (const root of [join(sandbox.env.XDG_CACHE_HOME, "opencode"), sandbox.configDir, join(sandbox.cwd, ".opencode"), sandbox.cwd, sandbox.root]) seedWork(root)
    const before = stateOf(sandbox)
    const traced = runKilledAtCall(sandbox, ["--uninstall", "--force"])
    expect(traced).toMatchObject({ status: 0, killed: false })
    expect(traced.calls.map(call => call.method)).toEqual(["openSync", "writeSync", "fsyncSync", "closeSync", "openSync", "writeSync", "ftruncateSync", "fsyncSync", "closeSync", "unlinkSync"])
    expect(traced.calls.filter(call => call.path.startsWith("/")).map(call => call.path)).toEqual([backupOf(file), file, backupOf(file)])
    expect(deleteCommands(traced.output)).toHaveLength(5)
    expect(stateOf(sandbox)).toEqual({ ...before, [relative(sandbox.root, file)]: `file:${Buffer.from("{}").toString("base64")}` })
  })

  test("a package and a dependency that appear while the prompt waits are neither deleted nor described as inspected", async () => {
    const sandbox = setup()
    const file = seed(sandbox, native([ENTRY]))
    const roots = [join(sandbox.env.XDG_CACHE_HOME, "opencode"), sandbox.configDir]
    let waiting: Record<string, string> = {}
    let metadata: Record<string, string> = {}
    const kept = roots.flatMap(root => [join(root, "node_modules/corvus-ai"), join(root, "package.json")])
    const result = await runAfterPrompt(sandbox, ["--uninstall"], output => {
      for (const root of roots) expect(output.split(nothingFound(root))).toHaveLength(2)
      roots.forEach(seedWork)
      waiting = snapshot(sandbox)
      metadata = metadataOf(kept)
    })
    expect(result.status).toBe(0)
    const answered = result.output.slice(result.output.indexOf("[y/N]"))
    expect(answered).toContain('[ok]    Removed 1 Corvus entry from "opencode.json". No inspected config file is expected to load Corvus.')
    expect(answered).not.toMatch(/node_modules|package\.json|package items|left in place|No corvus-ai package|rm (?:-rf )?--/)
    expect(metadataOf(kept)).toEqual(metadata)
    expectChanges(sandbox, waiting, { [file]: "{}" })
  })

  test("manifests with their own group, access-control entry and extended attribute keep their inode and all metadata", () => {
    const sandbox = setup()
    const file = seed(sandbox, native([ENTRY]))
    const roots = [join(sandbox.env.XDG_CACHE_HOME, "opencode"), sandbox.configDir]
    const packages = roots.map(seedWork)
    const manifests = roots.map(root => join(root, "package.json"))
    const group = process.getgroups?.().find(gid => gid !== lstatSync(manifests[0]!).gid)
    for (const manifest of manifests) {
      chmodSync(manifest, 0o640)
      if (group !== undefined) chownSync(manifest, -1, group)
      if (process.platform === "darwin") {
        expect(spawnSync("/bin/chmod", ["+a", "everyone allow read", manifest]).status).toBe(0)
        expect(spawnSync("/usr/bin/xattr", ["-w", "com.example.note", "keep-me", manifest]).status).toBe(0)
      }
    }
    const before = snapshot(sandbox, { modes: true })
    const metadata = metadataOf([...manifests, ...packages])
    if (group !== undefined) expect(lstatSync(manifests[0]!).gid).toBe(group)
    if (process.platform === "darwin") for (const manifest of manifests) expect(metadata[manifest]).toMatch(/com\.example\.note[\s\S]*everyone allow read/)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output.split(leftInPlace)).toHaveLength(2)
    expect(metadataOf([...manifests, ...packages])).toEqual(metadata)
    expect(snapshot(sandbox, { modes: true })).toEqual({ ...before, [relative(sandbox.root, file)]: `mode:644;file:${Buffer.from("{}").toString("base64")}` })
  })

  test.each(["cache ", "it's a cache "].flatMap(name => FLOWS.map(flow => ({ name, flow: flow.flow, run: flow }))))("a cache directory named $name is inspected and reported at exactly that path: $flow", ({ name, run: flow }) => {
    const base = setup()
    const cacheHome = join(base.root, name)
    const sandbox: Sandbox = { ...base, env: { ...base.env, XDG_CACHE_HOME: cacheHome } }
    const file = seed(sandbox, native([ENTRY]))
    const given = seedWork(join(cacheHome, "opencode"))
    const trimmed = seedWork(join(base.root, name.trim(), "opencode"))
    const before = snapshot(sandbox)
    const metadata = metadataOf([dirname(dirname(given)), dirname(dirname(trimmed))])
    const result = runFlow(sandbox, flow)
    expect(result.output).toContain(`\n  Package cache: ${JSON.stringify(join(cacheHome, "opencode"))}\n`)
    expect(result.output.split(`${dependencyLines(join(cacheHome, "opencode/package.json"))}[warn]  Package leftover at ${JSON.stringify(given)} is left unchanged.\n`)).toHaveLength(2)
    expect(result.output).not.toContain(JSON.stringify(trimmed))
    expect(result.output).not.toContain(JSON.stringify(join(dirname(dirname(trimmed)), "package.json")))
    const commands = deleteCommands(result.output)
    expect(commands).toHaveLength(1)
    expect(shellWords(commands[0]!)).toEqual(["-rf", "--", given])
    expect(metadataOf([dirname(dirname(given)), dirname(dirname(trimmed))])).toEqual(metadata)
    expectChanges(sandbox, before, flow.flow === "dry-run" ? {} : { [file]: "{}" })
  })

  test.each(["project", "config", "cache"].flatMap(location => ["unreadable", "directory", "not-json", "dependency", "no-dependency"].flatMap(kind => RUN_MODES.map(({ args }) => ({ location, kind, args })))))("names a dependency to remove only when the manifest was read and parsed: %j", ({ location, kind, args }) => {
    const sandbox = setup()
    const root = location === "project" ? join(sandbox.cwd, ".opencode") : location === "config" ? sandbox.configDir : join(sandbox.env.XDG_CACHE_HOME, "opencode")
    const manifest = join(root, "package.json")
    if (kind === "directory") mkdirSync(manifest, { recursive: true })
    else writeFixture(manifest, kind === "not-json" ? "not json" : kind === "no-dependency" ? '{"dependencies":{"other":"1"}}' : '{"dependencies":{"other":"1",\n"corvus-ai":"2"}}')
    const before = snapshot(sandbox)
    if (kind === "unreadable") chmodSync(manifest, 0)
    let result: Result
    try { result = run(sandbox, ["--uninstall", "--force", ...args]) } finally { if (kind === "unreadable") chmodSync(manifest, 0o644) }
    expect(result.status).toBe(0)
    const label = location === "project" ? "Project package" : "Package"
    const where = JSON.stringify(manifest)
    const failure = { unreadable: 'it could not be read (permission denied ("EACCES"))', directory: 'it is not a regular file (invalid value ("EINVAL"))', "not-json": 'it is not valid JSON (invalid value ("EINVAL"))' }[kind]
    const lines = result.output.split("\n").filter(line => line.includes(where))
    if (failure) expect(lines).toEqual([`[warn]  ${label} manifest ${where} was not inspected: ${failure}. Whether it lists corvus-ai is unknown.`])
    else if (kind === "dependency") expect(lines).toEqual([
      `[warn]  ${label} manifest ${where} lists corvus-ai in "dependencies" (line 2) and is left unchanged.`,
      `[info]  Remove that "corvus-ai" entry from ${where} by hand if you no longer need it.`,
    ])
    else expect(lines).toEqual([])
    if (kind !== "dependency") expect(result.output).not.toMatch(/Remove (?:that )?"?corvus-ai|lists corvus-ai in|from dependencies|left in place/)
    expect(deleteCommands(result.output)).toEqual([])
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
    const block = result.output.slice(result.output.lastIndexOf("\n\n[warn]"), result.output.indexOf(FINISH))
    expect(block.split(`"${old}" in "plugins" (line 1) in ${JSON.stringify(project)} is still configured: expected to load.`)).toHaveLength(2)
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
    expect(result.output).toContain(`"${old}" in "plugin" (line 1) in "opencode.json" is still configured: expected to be disabled by`)
    expect(result.output).toContain("it is still expected to load in projects without that directive")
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
    expect(result.output).toContain(`"${old}" in ${JSON.stringify(form === "native-tuple" ? "plugins" : "plugin")} (line 1) in "opencode.json" is still configured: malformed Corvus entry; expected to be ignored.`)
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
      expect(result.output).toContain(`[info]  Would remove:\n[info]    "${ENTRY}" from "plugins" in "opencode.json".\n[info]  The emptied "plugins" key would be removed from "opencode.json".\n[info]  OpenCode 2 would load after this change (predicted):`)
      expect(result.output.indexOf("Would remove:")).toBeLessThan(result.output.indexOf("[y/N]"))
    }
    expect(result.output.split(packageLines(pkg))).toHaveLength(2)
    expect(result.output.indexOf(packageLines(pkg))).toBeLessThan(result.output.indexOf(force ? "Removed" : "[y/N]"))
    expect(result.output.split(nothingFound(join(sandbox.env.XDG_CACHE_HOME, "opencode")))).toHaveLength(2)
    expect(result.output).not.toMatch(/Removed [^\n]*(?:node_modules|dependenc)/)
    expectChanges(sandbox, before, { [file]: "{}" })
  })

  test.each([
    { name: "a sole pin", text: native([ENTRY]), next: "{}" },
    { name: "a pin disabled by a later directive", text: native([ENTRY, "-corvus"]), next: native(["-corvus"]) },
  ].flatMap(row => RUN_MODES.map(({ args }) => ({ ...row, args }))))("removes $name and words what remains as a prediction: $args", ({ text, next, args }) => {
    const sandbox = createSandbox({ xdg: true })
    const file = seed(sandbox, text)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output.split(SCOPE_LINE)).toHaveLength(2)
    expect(result.output).toContain(`${args.length ? "[info]  Would remove" : "[ok]    Removed"} 1 Corvus entry from "opencode.json". No inspected config file is expected to load Corvus.`)
    expect(result.output).not.toMatch(/: loads\.|would load Corvus|loads Corvus now|fully uninstalled/)
    expectChanges(sandbox, before, args.length ? {} : { [file]: next })
  })
})
