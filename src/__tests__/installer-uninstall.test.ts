import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, linkSync, lstatSync, mkdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, join, relative } from "node:path"
import {
  CLI, ENTRY, RUN_MODES, cleanupSandboxes, configFile, createSandbox, readRaw, run,
  seed, snapshot, writeFixture, killedCommitCases, runKilledAtCall, stateOf, backupOf, backupLines, COMMIT_ORIGINAL, runAfterPrompt, COMMAND, type Sandbox,
} from "./fixtures/installer-sandbox"

afterEach(cleanupSandboxes)
const old = "corvus-ai@0.11.2"
const native = (plugins: unknown[]): string => JSON.stringify({ plugins })
const noPackages = '[info]  No package is inspected or deleted; uninstall only edits "plugins" in the global config files.'
const listHeading = "[warn]  Other Corvus entries, left as written:"
const advice = `[warn]  These entries stay configured and may still load Corvus (a project file's entries in that project). Remove the ones you do not want by hand; the installer never edits the "plugin" key or a project file.`
const listedAbove = " Other Corvus entries are listed above."
const removed = (count = 1, files = '"opencode.json"'): string => `Removed ${count} Corvus ${count === 1 ? "entry" : "entries"} from ${files}.`
const setup = (): Sandbox => {
  const sandbox = createSandbox({ xdg: true })
  writeFixture(join(sandbox.cwd, "opencode.json"), '{"plugins":["other"],"note":"project"}')
  writeFixture(join(sandbox.cwd, ".opencode/opencode.jsonc"), '{/*project*/"plugins":["other"]}')
  writeFixture(join(sandbox.cwd, ".opencode/keep.txt"), "project file\n")
  return sandbox
}
const expectChanges = (sandbox: Sandbox, before: Record<string, string>, edits: Record<string, string> = {}): void => {
  const expected = { ...before }
  for (const [path, text] of Object.entries(edits)) expected[relative(sandbox.root, path)] = `file:${Buffer.from(text).toString("base64")}`
  expect(snapshot(sandbox)).toEqual(expected)
}
const seedPackages = (sandbox: Sandbox): string[] => [join(sandbox.env.XDG_CACHE_HOME!, "opencode"), sandbox.configDir, join(sandbox.cwd, ".opencode"), sandbox.cwd, sandbox.root].map(root => {
  writeFixture(join(root, "package.json"), '{ "private":true,"dependencies":{"corvus-ai":"1","other":"2"}}\n')
  writeFixture(join(root, "node_modules/corvus-ai/package.json"), '{"name":"corvus-ai"}')
  writeFixture(join(root, "node_modules/corvus-ai/index.js"), "package\n")
  return root
})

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
    { first: native([ENTRY]), second: null, nextFirst: "{}", nextSecond: null, count: 1 },
    { first: null, second: native([{ package: old, options: { nested: [1, 2] } }]), nextFirst: null, nextSecond: "{}", count: 1 },
    { first: native([old, "corvus-ai", { package: "corvus-ai@latest", options: null }]), second: native([{ package: ENTRY }, "other"]), nextFirst: "{}", nextSecond: native(["other"]), count: 4 },
  ])("removes every recognised entry of either form from one or both global documents: %j", ({ first, second, nextFirst, nextSecond, count }) => {
    const sandbox = setup()
    if (first !== null) seed(sandbox, first)
    if (second !== null) seed(sandbox, second, "opencode.jsonc")
    seedPackages(sandbox)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    const files = [...(first === null ? [] : ['"opencode.json"']), ...(second === null ? [] : ['"opencode.jsonc"'])].join(" and ")
    expect(result.output).toContain(`\n[ok]    ${removed(count, files)}\n  Docs: https://github.com/NachoFLizaur/corvus\n`)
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
  ])("preserves config trivia, directives and array-form entries while removing recognised entries: %j", (text, next) => {
    const sandbox = setup()
    const file = seed(sandbox, text, "opencode.jsonc")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).not.toContain("Other Corvus entries")
    expectChanges(sandbox, before, { [file]: next })
  })

  test.each(["opencode.json", "opencode.jsonc"])("two names for one document are one document: the physical %s is written once and the link stays", physical => {
    const sandbox = setup()
    const file = seed(sandbox, native([ENTRY]), physical)
    const alias = configFile(sandbox, physical === "opencode.json" ? "opencode.jsonc" : "opencode.json")
    symlinkSync(physical, alias)
    chmodSync(file, 0o640)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`[ok]    ${removed()}`)
    expect(readlinkSync(alias)).toBe(physical)
    expect(lstatSync(file).mode & 0o777).toBe(0o640)
    expectChanges(sandbox, before, { [file]: "{}" })
  })
})

describe("which plugins entries uninstall treats as Corvus", () => {
  const notFound = '\n[ok]    No Corvus entry found in "plugins" in the global config files; nothing to remove.\n'

  test.each([
    "corvus-ai", old, "corvus-ai@latest", "corvus-ai@^0.11.0", "corvus-ai@~0.11", "corvus-ai@>=0.11 <0.13",
    "corvus-ai@npm:corvus-ai@0.11.2", "corvus-ai@{env:V}", "corvus-ai@file:../x", "corvus-ai@github:owner/repo",
  ])("removes %s as a string and as an object entry, keeps another plugin and does not report that no Corvus entry was found", spec => {
    const sandbox = setup()
    const file = seed(sandbox, native([spec, "other", { package: spec, options: {} }]))
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`\n[ok]    ${removed(2)}\n`)
    expect(result.output).not.toMatch(/No Corvus entry found|Other Corvus entries/)
    expectChanges(sandbox, before, { [file]: native(["other"]) })
  })

  test.each(["corvus-ai@npm:other-plugin@1", "corvus-ai@npm:@scope/other@1", "corvus-ai-extra", "@scope/corvus-ai", 7])("leaves %j as written and unlisted: alone, no Corvus entry is found; beside a pin, only the pin is removed", spec => {
    const sandbox = setup()
    const file = seed(sandbox, native([spec, { package: spec, options: {} }]))
    const before = snapshot(sandbox)
    const alone = run(sandbox, ["--uninstall", "--force"])
    expect(alone.status).toBe(0)
    expect(alone.output).toContain(notFound)
    expect(alone.output).not.toContain("Other Corvus entries")
    expectChanges(sandbox, before)
    seed(sandbox, native([spec, ENTRY]))
    const beside = run(sandbox, ["--uninstall", "--force"])
    expect(beside.status).toBe(0)
    expect(beside.output).toContain(`\n[ok]    ${removed()}\n`)
    expect(beside.output).not.toContain("Other Corvus entries")
    expect(readRaw(file)).toBe(native([spec]))
  })

  test.each([
    { name: "an npm alias of corvus-ai itself", spec: "corvus-ai@npm:corvus-ai@0.11.2" },
    { name: "a version written as an environment substitution", spec: "corvus-ai@{env:CORVUS_VERSION}" },
  ])("$name is removed, alone and with a pin beside it, and no Corvus entry is left", ({ spec }) => {
    const sandbox = setup()
    const file = seed(sandbox, native([spec]))
    const alone = run(sandbox, ["--uninstall", "--force"])
    expect(alone.status).toBe(0)
    expect(alone.output).toContain(`\n[ok]    ${removed()}\n`)
    expect(alone.output).not.toContain("No Corvus entry found")
    expect(readRaw(file)).toBe("{}")
    seed(sandbox, native([spec, ENTRY]))
    const beside = run(sandbox, ["--uninstall", "--force"])
    expect(beside.status).toBe(0)
    expect(beside.output).toContain(`\n[ok]    ${removed(2)}\n`)
    expect(readRaw(file)).toBe("{}")
  })
})

describe("a Corvus entry whose version is written as a substitution", () => {
  const marker = "VALUE_THAT_MUST_NOT_BE_PRINTED"
  const gone = (spec: string, file: string, line: number, dry: boolean): string => `[warn]  ${dry ? "Would remove" : "Removed"} the "plugins" entry "${spec}" from "${file}", line ${line}; the installer does not evaluate substitutions.\n`
  const layouts = [
    { layout: "alone as a string", text: (spec: string) => `{\n  "plugins": [\n    "${spec}"\n  ]\n}\n`, lines: [3], left: {} },
    { layout: "alone as an object with options", text: (spec: string) => `{\n  "plugins": [\n    {"package": "${spec}", "options": {"a": 1}}\n  ]\n}\n`, lines: [3], left: {} },
    { layout: "as a string and an object beside other entries", text: (spec: string) => `{\n  "plugins": [\n    "other",\n    "${spec}",\n    {"package": "${spec}", "options": {"a": 1}},\n    "${old}"\n  ]\n}\n`, lines: [4, 5], left: { plugins: ["other"] } },
  ]

  test.each(["{env:V}", "{file:v.txt}"].flatMap(token => layouts.flatMap(row => ["opencode.json", "opencode.jsonc"].flatMap(name => RUN_MODES.map(({ args }) => ({ token, ...row, name, args })))))
  )("corvus-ai@$token $layout in $name is removed and named once with file and line, without its value, at the usual result level: $args", ({ token, text, lines, left, name, args }) => {
    const base = setup()
    const sandbox = { ...base, env: { ...base.env, V: marker } }
    for (const directory of [sandbox.configDir, sandbox.cwd]) writeFixture(join(directory, "v.txt"), marker)
    const spec = `corvus-ai@${token}`
    const file = seed(sandbox, text(spec), name)
    const before = snapshot(sandbox)
    const dry = args.includes("--dry-run")
    const count = lines.length === 1 ? 1 : 3
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(result.status).toBe(0)
    for (const line of lines) expect(result.output.split(gone(spec, name, line, dry))).toHaveLength(2)
    expect(result.output.match(/does not evaluate substitutions/g)).toHaveLength(lines.length)
    expect(result.output).not.toContain(marker)
    expect(result.output).not.toContain("Other Corvus entries")
    expect(result.output).toContain(`\n${dry ? "[info]  Would remove" : "[ok]    Removed"} ${count} Corvus ${count === 1 ? "entry" : "entries"} from "${name}".\n`)
    if (dry) return expectChanges(sandbox, before)
    expect(JSON.parse(readRaw(file))).toEqual(left)
    const settled = snapshot(sandbox)
    const again = run(sandbox, ["--uninstall", "--force"])
    expect(again.status).toBe(0)
    expect(again.output).toContain('[ok]    No Corvus entry found in "plugins" in the global config files; nothing to remove.')
    expect(again.output).not.toMatch(/substitution|Removed/)
    expect(snapshot(sandbox)).toEqual(settled)
  })

  test.each(RUN_MODES)("an entry without a substitution is removed with no such line: %j", ({ args }) => {
    const sandbox = setup()
    seed(sandbox, native([old, { package: "corvus-ai@latest", options: {} }]))
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output).not.toMatch(/substitution|the "plugins" entry/)
  })
})

describe("entries whose package name holds a substitution and is not a Corvus spec", () => {
  const marker = "VALUE_THAT_MUST_NOT_BE_PRINTED"
  const lead = "[info]  Entries whose package name holds a substitution:"
  const sentence = "[info]  The installer does not evaluate substitutions, so whether these are Corvus cannot be determined; they are left as written."
  const text = '{\n  "plugin": ["{env:PLUGIN}", ["{file:p.txt}", {"x": "{env:OPTION}"}], ["plain", {"x": "{env:OPTION}"}]],\n  "plugins": [\n    "my-{env:N}",\n    {"package": "{env:PLUGIN}", "options": {"x": "{env:OPTION}"}},\n    {"package": "plain", "options": {"x": "{env:OPTION}"}}\n  ],\n  "note": "{env:NOTE}"\n}\n'
  const rows = (file: string): string[] => [`[info]    "plugin" in ${file}, line 2: "{env:PLUGIN}"`, `[info]    "plugin" in ${file}, line 2: "{file:p.txt}"`, `[info]    "plugins" in ${file}, line 4: "my-{env:N}"`, `[info]    "plugins" in ${file}, line 5: "{env:PLUGIN}"`]
  const withValues = (): Sandbox => {
    const base = setup()
    const sandbox = { ...base, env: { ...base.env, PLUGIN: marker, N: marker, OPTION: marker, NOTE: marker } }
    for (const directory of [sandbox.configDir, sandbox.cwd]) writeFixture(join(directory, "p.txt"), marker)
    return sandbox
  }

  test.each(RUN_MODES)("uninstall lists each once from the global files and from a project file, leaves them as written and still reports that no Corvus entry was found: %j", ({ args }) => {
    const sandbox = withValues()
    seed(sandbox, text)
    seed(sandbox, '{"plugins": ["{file:p.txt}"]}', "opencode.jsonc")
    const project = join(sandbox.cwd, "opencode.json")
    writeFixture(project, text)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output).toContain([lead, ...rows('"opencode.json"'), '[info]    "plugins" in "opencode.jsonc", line 1: "{file:p.txt}"', ...rows(JSON.stringify(project)), sentence, noPackages, "",
      '[ok]    No Corvus entry found in "plugins" in the global config files; nothing to remove.'].join("\n"))
    expect(result.output.split(lead)).toHaveLength(2)
    expect(result.output).not.toMatch(new RegExp(`Other Corvus entries|OPTION|NOTE|plain|Removed|Would remove|${marker}`))
    expectChanges(sandbox, before)
  })

  test.each(RUN_MODES)("they follow the list of other Corvus entries, stay byte-identical beside a removed entry, and only that list changes the result line: %j", ({ args }) => {
    const sandbox = withValues()
    const listed = seed(sandbox, `{"plugin": ["${old}", "{env:PLUGIN}"], "plugins": ["${ENTRY}", "my-{env:N}"]}`)
    const unlisted = seed(sandbox, `{"plugins": ["{env:PLUGIN}", "${ENTRY}"]}`, "opencode.jsonc")
    const before = snapshot(sandbox)
    const dry = args.includes("--dry-run")
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output).toContain([
      listHeading, `[warn]    "plugin" in "opencode.json", line 1: "${old}"`, advice,
      lead, '[info]    "plugin" in "opencode.json", line 1: "{env:PLUGIN}"', '[info]    "plugins" in "opencode.json", line 1: "my-{env:N}"', '[info]    "plugins" in "opencode.jsonc", line 1: "{env:PLUGIN}"', sentence, noPackages, "",
      `[warn]  ${dry ? "Would remove" : "Removed"} 2 Corvus entries from "opencode.json" and "opencode.jsonc".${listedAbove}`,
    ].join("\n"))
    expect(result.output).not.toContain(marker)
    expectChanges(sandbox, before, dry ? {} : { [listed]: `{"plugin": ["${old}", "{env:PLUGIN}"], "plugins": [ "my-{env:N}"]}`, [unlisted]: '{"plugins": ["{env:PLUGIN}" ]}' })
  })

  test("with no other Corvus entry to list, a removal beside them ends at the usual level without pointing at a list", () => {
    const sandbox = withValues()
    const file = seed(sandbox, `{"plugins": ["{env:PLUGIN}", "${ENTRY}"]}`)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`${sentence}\n${noPackages}\n\n[ok]    ${removed()}\n`)
    expect(result.output).not.toMatch(/Other Corvus entries|listed above/)
    expect(readRaw(file)).toBe('{"plugins": ["{env:PLUGIN}" ]}')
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

  test("says neither when another entry stays in the array, and says it once when a confirmation is answered", () => {
    const sandbox = setup()
    seed(sandbox, native(["other-plugin", ENTRY]))
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).not.toMatch(/emptied "plugins" key|as an empty array/)
    seed(sandbox, `{"plugins" /* note */: ["${ENTRY}"]}`)
    const asked = run(sandbox, ["--uninstall"], CLI, "yes\n")
    expect(asked.status).toBe(0)
    expect(asked.output.split("\n").filter(line => /as an empty array/.test(line))).toEqual([kept(false)])
    expect(asked.output.indexOf(kept(false))).toBeGreaterThan(asked.output.indexOf("[y/N]"))
    expect(readRaw(configFile(sandbox))).toBe('{"plugins" /* note */: []}')
  })
})

describe("what uninstall leaves and lists", () => {
  test.each(RUN_MODES)("lists legacy entries of the global files and entries of either key in project files, each once, without a status: %j", ({ args }) => {
    const sandbox = setup()
    const first = seed(sandbox, `{\n  "plugin": ["${old}", ["corvus-ai@latest", {}], "other"],\n  "plugins": ["${ENTRY}"]\n}\n`)
    seed(sandbox, '{"plugin": ["corvus-ai"]}', "opencode.jsonc")
    const project = join(sandbox.cwd, "opencode.json")
    writeFixture(project, `{\n  "plugin": ["${old}"],\n  "plugins": [\n    "corvus-ai@0.10.0",\n    {"package": "corvus-ai", "options": []},\n    "-corvus"\n  ]\n}\n`)
    const parent = join(sandbox.root, ".opencode/opencode.jsonc")
    writeFixture(parent, `{"plugins": ["${ENTRY}"]}`)
    symlinkSync(parent, join(sandbox.root, "opencode.json"))
    symlinkSync(first, join(sandbox.cwd, ".opencode/opencode.json"))
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output).toContain([
      listHeading, `[warn]    "plugin" in "opencode.json", line 2: "${old}"`, '[warn]    "plugin" in "opencode.json", line 2: "corvus-ai@latest"',
      '[warn]    "plugin" in "opencode.jsonc", line 1: "corvus-ai"',
      `[warn]    "plugin" in ${JSON.stringify(project)}, line 2: "${old}"`, `[warn]    "plugins" in ${JSON.stringify(project)}, line 4: "corvus-ai@0.10.0"`,
      `[warn]    "plugins" in ${JSON.stringify(project)}, line 5: "corvus-ai" (left as written: its "options" is not an object)`,
      `[warn]    "plugins" in ${JSON.stringify(join(sandbox.root, "opencode.json"))}, line 1: "${ENTRY}"`, advice, noPackages,
    ].join("\n"))
    expect(result.output).toContain(`\n[warn]  ${args.length ? "Would remove" : "Removed"} 1 Corvus entry from "opencode.json".${listedAbove}\n`)
    expect(result.output).not.toMatch(/\[ok\]|\.opencode|"other"|-corvus|\bignores\b/)
    expectChanges(sandbox, before, args.length ? {} : { [first]: `{\n  "plugin": ["${old}", ["corvus-ai@latest", {}], "other"]\n}\n` })
  })

  test.each(RUN_MODES)("a config directory that is a link to the current directory is edited as the global directory and its files are not listed again: %j", ({ args }) => {
    const base = setup()
    const link = join(base.root, "linked-config")
    symlinkSync(base.cwd, link)
    const sandbox = { ...base, env: { ...base.env, OPENCODE_CONFIG_DIR: link } }
    const file = join(base.cwd, "opencode.json")
    writeFixture(file, `{"plugin":["${old}"],"plugins":["${ENTRY}","other"]}`)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output.split("\n").filter(line => line.startsWith("[warn]    "))).toEqual([`[warn]    "plugin" in "opencode.json", line 1: "${old}"`])
    expect(result.output).toContain(`${args.length ? "Would remove" : "Removed"} 1 Corvus entry from "opencode.json".${listedAbove}`)
    expectChanges(sandbox, before, args.length ? {} : { [file]: `{"plugin":["${old}"],"plugins":["other"]}` })
  })

  test.each(["malformed", "unreadable", "hard-linked", "not UTF-8"])("names a project file that is %s in one line, skips it and still succeeds", kind => {
    const sandbox = setup()
    const target = seed(sandbox, native([ENTRY]))
    const project = join(sandbox.cwd, "opencode.json")
    if (kind === "malformed") writeFileSync(project, '{"plugins": ["corvus-ai@PRIVATE"')
    if (kind === "malformed") symlinkSync(project, join(sandbox.cwd, ".opencode/opencode.json"))
    if (kind === "unreadable") chmodSync(project, 0o000)
    if (kind === "hard-linked") linkSync(project, join(sandbox.root, "second-name.json"))
    if (kind === "not UTF-8") writeFileSync(project, Buffer.from([0x7b, 0xff, 0x7d]))
    const before = kind === "unreadable" ? {} : snapshot(sandbox)
    try {
      const result = run(sandbox, ["--uninstall", "--force"])
      expect(result.status).toBe(0)
      const reason = { malformed: `Failed to parse ${JSON.stringify(project)} at line 1, column 33.`, unreadable: `Cannot read ${JSON.stringify(project)}: permission denied ("EACCES").`,
        "hard-linked": `Cannot inspect ${JSON.stringify(project)}: the file has more than one hard link.`, "not UTF-8": `Cannot edit ${JSON.stringify(project)}: the file is not valid UTF-8.` }[kind]
      expect(result.output.split("\n").filter(line => line.includes("This project file is skipped."))).toEqual([`[warn]  ${reason} This project file is skipped.`])
      expect(result.output).toContain(`\n[ok]    ${removed()}\n`)
      expect(result.output).not.toContain("PRIVATE")
      if (kind !== "unreadable") expectChanges(sandbox, before, { [target]: "{}" })
    } finally { if (kind === "unreadable") chmodSync(project, 0o644) }
  })

  test.each(RUN_MODES)("says it deletes no packages, reads no package location and changes only the config file, with packages in every former location: %j", ({ args }) => {
    const sandbox = setup()
    const target = seed(sandbox, native([ENTRY]))
    seedPackages(sandbox)
    symlinkSync(join(sandbox.root, "node_modules/corvus-ai"), join(sandbox.cwd, "linked-package"))
    const before = stateOf(sandbox)
    const result = runKilledAtCall(sandbox, ["--uninstall", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output.split(noPackages)).toHaveLength(2)
    expect(result.output).not.toMatch(/node_modules|package\.json|rm (?:-rf )?-- |leftover|cache/i)
    expect(result.accessed.filter(({ path }) => /node_modules|package\.json|linked-package/.test(path) || path.startsWith(sandbox.env.XDG_CACHE_HOME!))).toEqual([])
    expect(result.calls.map(call => call.path).filter(path => !/^\d+$/.test(path) && ![target, backupOf(target)].includes(path))).toEqual([])
    const expected = { ...before }
    if (!args.length) expected[relative(sandbox.root, target)] = `file:${Buffer.from("{}").toString("base64")}`
    expect(stateOf(sandbox)).toEqual(expected)
  })
})

describe("uninstall refusal and consent", () => {
  test.each([
    { input: "yes\n", args: [], status: 0, changed: true, text: `[ok]    ${removed()}` },
    { input: "yes", args: [], status: 0, changed: true, text: `[ok]    ${removed()}` },
    { input: "Y\n", args: [], status: 0, changed: true, text: `[ok]    ${removed()}` },
    { input: "no\n", args: [], status: 0, changed: false, text: `[info]  Uninstall cancelled. No files were changed. Nothing needs fixing; run '${COMMAND} --uninstall' again when ready.` },
    { input: "\n", args: [], status: 0, changed: false, text: "Uninstall cancelled" },
    { input: "no\n", args: ["--force"], status: 0, changed: true, text: `[ok]    ${removed()}` },
    { input: "", args: [], status: 1, changed: false, text: "No confirmation answer received" },
    { input: undefined, args: [], status: 1, changed: false, text: "No confirmation answer received" },
  ])("handles piped, forced, declined, empty and closed confirmations: %j", ({ input, args, status, changed, text }) => {
    const sandbox = setup()
    const file = seed(sandbox, native([ENTRY]))
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", ...args], CLI, input)
    expect(result.status).toBe(status)
    expect(result.output).toContain(text)
    if (status) expect(result.output).toContain(`\n[error] No confirmation answer received.\n[error] Uninstall refused. No files were changed. Answer the confirmation prompt, or use --force, then run '${COMMAND} --uninstall' again.\n`)
    if (!changed) expect(result.output).not.toMatch(/\[ok\]|Removed/)
    expectChanges(sandbox, before, changed ? { [file]: "{}" } : {})
  })

  test("an interrupt signal while the confirmation waits ends the run with a failing exit and nothing changed", async () => {
    const sandbox = setup()
    seed(sandbox, native([ENTRY]))
    const before = snapshot(sandbox)
    const result = await runAfterPrompt(sandbox, ["--uninstall"], (_output, child) => { child.kill("SIGINT") }, null)
    expect([result.status, result.signal]).toEqual([null, "SIGINT"])
    expect(result.output).not.toMatch(/\[ok\]|Removed/)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("an answered confirmation ends the run while its input stays open, and an unanswered one waits until the input closes", async () => {
    const sandbox = setup()
    const file = seed(sandbox, native([ENTRY]))
    let held = true
    let closing: ReturnType<typeof setTimeout> | undefined
    const answered = await runAfterPrompt(sandbox, ["--uninstall"], (_output, child) => {
      child.stdin?.write("y\n")
      closing = setTimeout(() => { held = false; child.stdin?.end() }, 2000)
    }, null)
    clearTimeout(closing)
    expect(held).toBe(true)
    expect(answered.status).toBe(0)
    expect(answered.output).toContain(`[ok]    ${removed()}`)
    expect(readRaw(file)).toBe("{}")
    writeFileSync(file, native([ENTRY]))
    const before = snapshot(sandbox)
    let exited = false
    let waiting = false
    const unanswered = await runAfterPrompt(sandbox, ["--uninstall"], (_output, child) => {
      child.once("exit", () => { exited = true })
      setTimeout(() => { waiting = !exited; child.stdin?.end() }, 1000)
    }, null)
    expect(waiting).toBe(true)
    expect(unanswered.status).toBe(1)
    expect(unanswered.output).toContain("\n[error] No confirmation answer received.\n")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each<[string, (target: string, other: string) => string | void]>([
    ["has its bytes changed", target => writeFileSync(target, native([ENTRY, "added-while-waiting"]))],
    ["is deleted", target => rmSync(target)],
    ["is replaced by a new file holding the same bytes", (target, other) => { writeFixture(other, native([ENTRY])); renameSync(other, target) }],
    ["is replaced by a link to a different file holding the same bytes", (target, other) => { rmSync(target); writeFixture(other, native([ENTRY])); symlinkSync(other, target) }],
    ["is given another mode", target => chmodSync(target, (lstatSync(target).mode & 0o777) ^ 0o040)],
    ["gains a sibling config that inspection did not see", target => { writeFixture(`${target}c`, native([ENTRY])); return `${target}c` }],
  ])("a config that %s while the confirmation waits is refused after the answer, and no file is written or left behind", async (_name, change) => {
    const sandbox = setup()
    const target = seed(sandbox, native([ENTRY]))
    let waiting: Record<string, string> = {}
    let named = target
    const result = await runAfterPrompt(sandbox, ["--uninstall"], () => {
      named = change(target, join(sandbox.root, "elsewhere.json")) ?? target
      waiting = snapshot(sandbox, { modes: true })
    })
    expect(result.status).toBe(1)
    expect(result.output).toContain(`\n[error] Stopped: ${JSON.stringify(named)} changed after the installer read it.\n` +
      `[error] Uninstall failed. No files were changed. Check that ${JSON.stringify(named)} is as you want it, then run '${COMMAND} --uninstall' again.\n`)
    expect(result.output).not.toMatch(/\[ok\]|Removed|invalid value/)
    expect(snapshot(sandbox, { modes: true })).toEqual(waiting)
  })

  test.each(["opencode.json", "opencode.jsonc"].flatMap(physical => ["retargeted to another file holding a Corvus entry", "replaced by a regular file", "removed"].map(change => ({ physical, change }))))(
    "with the other global name a link to the physical $physical, that link $change while the confirmation waits is refused after the answer by its name, and no file is written or left behind", async ({ physical, change }) => {
      const sandbox = setup()
      seed(sandbox, native([ENTRY]), physical)
      const alias = configFile(sandbox, physical === "opencode.json" ? "opencode.jsonc" : "opencode.json")
      symlinkSync(physical, alias)
      seed(sandbox, native([ENTRY, "elsewhere"]), "elsewhere.json")
      let waiting: Record<string, string> = {}
      const result = await runAfterPrompt(sandbox, ["--uninstall"], () => {
        rmSync(alias)
        if (change.startsWith("retargeted")) symlinkSync("elsewhere.json", alias)
        if (change.startsWith("replaced")) writeFileSync(alias, native([ENTRY]))
        waiting = snapshot(sandbox, { modes: true })
      })
      expect(result.status).toBe(1)
      expect(result.output).toContain(`\n[error] Stopped: ${JSON.stringify(alias)} changed after the installer read it.\n` +
        `[error] Uninstall failed. No files were changed. Check that ${JSON.stringify(alias)} is as you want it, then run '${COMMAND} --uninstall' again.\n`)
      expect(result.output).not.toMatch(/\[ok\]|Removed|invalid value/)
      expect(snapshot(sandbox, { modes: true })).toEqual(waiting)
    })

  test.each(["opencode.json", "opencode.jsonc"])("with the other global name a link to the physical %s and nothing changed while the confirmation waits, the document is written once and the link stays", async physical => {
    const sandbox = setup()
    const file = seed(sandbox, native([ENTRY]), physical)
    const alias = configFile(sandbox, physical === "opencode.json" ? "opencode.jsonc" : "opencode.json")
    symlinkSync(physical, alias)
    let waiting: Record<string, string> = {}
    const result = await runAfterPrompt(sandbox, ["--uninstall"], () => { waiting = snapshot(sandbox) })
    expect(result.status).toBe(0)
    expect(result.output).toContain(`\n[ok]    ${removed()}\n`)
    expectChanges(sandbox, waiting, { [file]: "{}" })
  })

  test("a config link retargeted, while the confirmation waits, to a different file holding the same bytes is refused, and neither file is written", async () => {
    const sandbox = setup()
    const files = ["first.json", "second.json"].map(name => join(sandbox.root, "dotfiles", name))
    for (const file of files) writeFixture(file, native([ENTRY]))
    const target = configFile(sandbox)
    symlinkSync(files[0]!, target)
    let waiting: Record<string, string> = {}
    const result = await runAfterPrompt(sandbox, ["--uninstall"], () => {
      rmSync(target)
      symlinkSync(files[1]!, target)
      waiting = snapshot(sandbox, { modes: true })
    })
    expect(result.status).toBe(1)
    expect(result.output).toContain(`\n[error] Stopped: ${JSON.stringify(target)} changed after the installer read it.\n[error] Uninstall failed. No files were changed.`)
    expect(result.output).not.toMatch(/\[ok\]|Removed|invalid value/)
    expect(files.map(readRaw)).toEqual([native([ENTRY]), native([ENTRY])])
    expect(snapshot(sandbox, { modes: true })).toEqual(waiting)
  })

  test.each([
    ['{"secret":PRIVATE_VALUE}', "Failed to parse"], ['{"plugins":[],"plugins":[]}', "appears more than once"],
    ['{"plugins":{}}', "is not an array"], ["[]", "must have an object"], ["/*private*/", "contains only comments"],
  ].flatMap(([text, reason]) => RUN_MODES.map(({ args }) => ({ text: text!, reason: reason!, args }))))("refuses an unsafe global document before any change, the same in a dry-run: %j", ({ text, reason, args }) => {
    const sandbox = setup()
    seed(sandbox, native([ENTRY]))
    const file = seed(sandbox, text, "opencode.jsonc")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(result.status).toBe(1)
    expect(result.output).toContain(JSON.stringify(file))
    expect(result.output).toContain(reason)
    expect(result.output).toMatch(/at line \d+, column \d+/)
    expect(result.output).toContain("[error] Uninstall refused. No files were changed.")
    expect(result.output).not.toMatch(/PRIVATE_VALUE|\[ok\]|Removed |Would remove/)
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

  test("a config directory that cannot be written preserves both documents", () => {
    const sandbox = setup()
    seed(sandbox, native([ENTRY]))
    seed(sandbox, native([old]), "opencode.jsonc")
    const before = snapshot(sandbox)
    chmodSync(sandbox.configDir, 0o500)
    try {
      const result = run(sandbox, ["--uninstall", "--force"])
      expect(result.status).toBe(1)
      expect(result.output).toContain(`Could not save ${JSON.stringify(configFile(sandbox))} while making its backup (permission denied ("EACCES")).`)
      expect(result.output).toContain("[error] Uninstall failed. No files were changed.")
      expect(result.output).not.toMatch(/\[ok\]|Removed /)
      expectChanges(sandbox, before)
    } finally { chmodSync(sandbox.configDir, 0o755) }
  })

  test.each(RUN_MODES)("reports a backup name that is taken before a config it cannot parse, and changes nothing: %j", ({ args }) => {
    const sandbox = setup()
    const config = seed(sandbox, '{"plugins": [')
    writeFixture(backupOf(config), "PRIVATE_CONFIG_COPY")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(result.status).toBe(1)
    expect(backupLines(result.output)).toEqual([`[warn]  The name the installer uses for the backup of ${JSON.stringify(config)} is taken: ${JSON.stringify(backupOf(config))}.`])
    expect(result.output).toContain(`[error] Uninstall refused. No files were changed. Resolve ${JSON.stringify(backupOf(config))} as described above, then run '${COMMAND} --uninstall' again.`)
    expect(result.output).not.toMatch(/Failed to parse|PRIVATE_CONFIG_COPY/)
    expectChanges(sandbox, before)
  })
})
