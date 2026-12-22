import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import jsonc from "jsonc-parser"
import {
  ENTRY, RUN_MODES, EVERY_FLOW, COMMIT_ORIGINAL, COMMIT_UNINSTALLED, killedCommitCases, backupOf, backupLines, backupReports, runPrinted, runWithUmask, runKilledAtCall, runFailingAtCall, runActingAtCall, decorate, attributesOf, ATTRIBUTE_TOOLS, stateOf, cleanupSandboxes, configFile, createSandbox, readRaw, run, seed,
  snapshot, writeFixture, stageInstaller, COMMAND, ROOT, type Sandbox,
} from "./fixtures/installer-sandbox"

afterEach(cleanupSandboxes)

const old = "corvus-ai@0.11.2"
const native = (entries: unknown[]): string => JSON.stringify({ plugins: entries })
const saved = (file = "opencode.json", level = "[ok]   "): string => `\n${level} Saved "${ENTRY}" in ${JSON.stringify(file)}.`
const listHeading = "[warn]  Other Corvus entries, left as written:"
const installAdvice = '[warn]  These entries may load instead of, or duplicate, the pin. Remove the ones you do not want by hand; the installer does not edit them.'
const listedAbove = " Other Corvus entries are listed above."
const recognised = [
  "corvus-ai", old, "corvus-ai@latest", "corvus-ai@^0.11.0", "corvus-ai@~0.11", "corvus-ai@>=0.11 <0.13",
  "corvus-ai@npm:corvus-ai@0.11.2", "corvus-ai@{env:V}", "corvus-ai@file:../x", "corvus-ai@github:owner/repo",
]
const unrecognised = [
  "corvus-ai@npm:other-plugin@1", "corvus-ai@npm:@scope/other@1", "corvus-ai-extra", "@scope/corvus-ai",
  "corvus-ai/sub", "npm:corvus-ai@1.0.0", "./corvus-ai", "my-corvus-fork",
]
const parsed = (file: string): Record<string, unknown> => {
  const errors: jsonc.ParseError[] = []
  const value = jsonc.parse(readRaw(file).replace(/^\uFEFF/, ""), errors, { allowTrailingComma: true })
  expect(errors).toEqual([])
  return value as Record<string, unknown>
}
const expectOnly = (sandbox: Sandbox, before: Record<string, string>, changes: Record<string, string>): void => {
  const expected = { ...before }
  for (const [file, text] of Object.entries(changes)) expected[relative(sandbox.root, file)] = `file:${Buffer.from(text).toString("base64")}`
  expect(snapshot(sandbox)).toEqual(expected)
}

describe("installer configuration editing", () => {
  test.each(["[]", '"text"', "42", "null"].flatMap(text => RUN_MODES.map(({ args }) => ({ text, args }))))("refuses every non-object root before install writes either global document: %j", ({ text, args }) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, native([old]))
    seed(sandbox, text, "opencode.jsonc")
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(1)
    expect(result.output).toContain("must have an object at the root")
    expect(result.output.trimEnd().split("\n").at(-1)).toBe(`[error] Install refused. No files were changed. Make the file a JSON object, such as {}, then run '${COMMAND}' again.`)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each([
    { name: "a comment containing a plugins lookalike", text: '{ /* "plugins": [] */ "note":1 }', next: `{ /* "plugins": [] */ "note":1, "plugins": ["${ENTRY}"] }` },
    { name: "a real key after comment lookalikes", text: `{ /* "plugins": [] */ "plugins":["${old}"],"note":"\\\"plugins\\\": []" }`, next: `{ /* "plugins": [] */ "plugins":["${ENTRY}"],"note":"\\\"plugins\\\": []" }` },
    { name: "line and block comments with trailing commas", text: '{\n // preferences\n "plugins":["other", /* keep */],\n "note":1,\n}\n', next: `{\n // preferences\n "plugins":["other", "${ENTRY}", /* keep */],\n "note":1,\n}\n` },
    { name: "a byte order mark and carriage return line endings", text: `\uFEFF{\r\n  "plugins": [\r\n    "${old}",\r\n  ],\r\n  "note": 1\r\n}\r\n`, next: `\uFEFF{\r\n  "plugins": [\r\n    "${ENTRY}",\r\n  ],\r\n  "note": 1\r\n}\r\n` },
    { name: "object options containing nested brackets", text: `{"plugins":[{"package":"${old}","options" : {"nested":[[1,2],"]"],"enabled":false}}],"plugin" : [["other",{}]]}`, next: `{"plugins":[{"package":"${ENTRY}","options" : {"nested":[[1,2],"]"],"enabled":false}}],"plugin" : [["other",{}]]}` },
    { name: "comments around two entries", text: `{"plugins":[/*a*/"${old}"/*b*/,/*c*/"corvus-ai"/*d*/],"note":1}`, next: `{"plugins":[/*a*/"${ENTRY}"/*b*/,/*c*/"${ENTRY}"/*d*/],"note":1}` },
    { name: "an empty file", text: "", next: `{"plugins": ["${ENTRY}"]}` },
    { name: "a whitespace-only file", text: " \t\r\n ", next: `{"plugins": ["${ENTRY}"]} \t\r\n ` },
  ])("preserves unrelated bytes while installing into $name", ({ text, next }) => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, text, "opencode.jsonc")
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expect(result.output).toContain(saved("opencode.jsonc"))
    expectOnly(sandbox, before, { [target]: next })
    parsed(target)
  })

  test.each([
    { name: "one string in opencode.json", first: native([old]), second: null, nextFirst: native([ENTRY]), nextSecond: null },
    { name: "one string in opencode.jsonc", first: null, second: native([old]), nextFirst: null, nextSecond: native([ENTRY]) },
    { name: "entries in both files", first: native([old, "corvus-ai"]), second: native([{ package: old }]), nextFirst: native([ENTRY, ENTRY]), nextSecond: native([{ package: ENTRY }]) },
    { name: "a current pin in one file and an older one in the other", first: native([ENTRY]), second: native([old]), nextFirst: null, nextSecond: native([ENTRY]) },
    { name: "no entry and both files", first: "{}", second: "{}", nextFirst: null, nextSecond: `{"plugins": ["${ENTRY}"]}` },
    { name: "no entry and only opencode.json", first: "{}", second: null, nextFirst: `{"plugins": ["${ENTRY}"]}`, nextSecond: null },
    { name: "no entry and only opencode.jsonc", first: null, second: "{}", nextFirst: null, nextSecond: `{"plugins": ["${ENTRY}"]}` },
    { name: "a blank opencode.json beside an entry in opencode.jsonc", first: " \t\r\n", second: native([old]), nextFirst: null, nextSecond: native([ENTRY]) },
  ])("with $name, sets every entry in place or appends one pin to the right file, and names the files it saved", ({ first, second, nextFirst, nextSecond }) => {
    const sandbox = createSandbox({ xdg: true })
    if (first !== null) seed(sandbox, first)
    if (second !== null) seed(sandbox, second, "opencode.jsonc")
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expectOnly(sandbox, before, {
      ...(nextFirst === null ? {} : { [configFile(sandbox)]: nextFirst }),
      ...(nextSecond === null ? {} : { [configFile(sandbox, "opencode.jsonc")]: nextSecond }),
    })
    const files = [...(nextFirst === null ? [] : ['"opencode.json"']), ...(nextSecond === null ? [] : ['"opencode.jsonc"'])].join(" and ")
    expect(result.output).toContain(`\n[ok]    Saved "${ENTRY}" in ${files}.\n`)
    expect(result.output).toContain(`[info]  This installer writes the OpenCode 2 "plugins" key into ${[...(nextFirst === null ? [] : [configFile(sandbox)]), ...(nextSecond === null ? [] : [configFile(sandbox, "opencode.jsonc")])].map(file => JSON.stringify(file)).join(" and ")}.`)
    expect(result.output).not.toMatch(/Empty config|ignored by the host/)
  })

  test("creates opencode.json when the global directory is absent", () => {
    const sandbox = createSandbox({ xdg: true })
    rmSync(sandbox.configDir, { recursive: true })
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expectOnly(sandbox, { ...before, [relative(sandbox.root, sandbox.configDir)]: "directory" }, { [configFile(sandbox)]: `{\n  "plugins": ["${ENTRY}"]\n}\n` })
  })
})

describe("entries install sets in place", () => {
  const around = (spec: string): string => `{\n  "plugins": [\n    {"package": "${spec}", "options": {"mode": "a"}}, // first\n    "-corvus",\n    {"package": "${spec}", /* second */ "options": {"mode": "b"}, "extra": [1, 2]}\n  ]\n}\n`

  test.each(RUN_MODES)("object entries on both sides of a removal directive are both set to the pin, with the directive, options and comments untouched: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, around(old))
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output).toContain(args.length ? `\n[info]  Would save "${ENTRY}" in "opencode.json".\n` : `${saved()}\n`)
    expect(result.output).not.toContain("Other Corvus entries")
    expectOnly(sandbox, before, args.length ? {} : { [target]: around(ENTRY) })
  })

  test("several entries of both forms are all set, none removed or reordered, and other entries stay", () => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, native([old, "other", "corvus-ai", { package: "corvus-ai@latest", options: {} }, "-*", "corvus-ai@^0.11.0", "corvus-ai@>=0.11 <0.13"]))
    const before = snapshot(sandbox)
    expect(run(sandbox, []).status).toBe(0)
    expectOnly(sandbox, before, { [target]: native([ENTRY, "other", ENTRY, { package: ENTRY, options: {} }, "-*", ENTRY, ENTRY]) })
  })

  test.each(RUN_MODES)("an object whose options is not an object is left as written, listed with the reason, and does not count as a saved pin: %j", ({ args }) => {
    for (const beside of [false, true]) {
      const sandbox = createSandbox({ xdg: true })
      const skipped = `{"package":"${old}","options":null}`
      const target = seed(sandbox, `{"plugins":[${skipped}${beside ? `,"${old}"` : ""}]}`)
      const before = snapshot(sandbox)
      const result = run(sandbox, args)
      expect(result.status).toBe(0)
      expect(result.output).toContain(`${listHeading}\n[warn]    "plugins" in "opencode.json", line 1: "${old}" (left as written: its "options" is not an object)\n${installAdvice}\n\n[warn]  ${args.length ? "Would save" : "Saved"} "${ENTRY}" in "opencode.json".${listedAbove}\n`)
      expectOnly(sandbox, before, args.length ? {} : { [target]: `{"plugins":[${skipped}${beside ? "," : ", "}"${ENTRY}"]}` })
    }
  })

  test.each(RUN_MODES)("already-saved pins in both files mean no write, no backup and no notice about OpenCode 1: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, native(["other", ENTRY]))
    seed(sandbox, native([{ package: ENTRY, options: { keep: true } }]), "opencode.jsonc")
    const before = stateOf(sandbox)
    const result = runKilledAtCall(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.calls).toEqual([])
    expect(result.output).toContain(`(global, from XDG_CONFIG_HOME)\n\n[ok]    "${ENTRY}" is already saved in "opencode.json" and "opencode.jsonc". Nothing to change.\n  Docs: https://github.com/NachoFLizaur/corvus\n`)
    expect(result.output).not.toMatch(/OpenCode 1 users|Next steps|corvus-backup/)
    expect(stateOf(sandbox)).toEqual(before)
  })

  test.each([0o500, 0o300])("a config directory of mode %o needs no write when the pin is already saved", mode => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, native([ENTRY]))
    const before = snapshot(sandbox)
    chmodSync(sandbox.configDir, mode)
    const result = (() => { try { return run(sandbox, []) } finally { chmodSync(sandbox.configDir, 0o755) } })()
    expect(result.status).toBe(0)
    expect(result.output).toContain(`"${ENTRY}" is already saved in "opencode.json". Nothing to change.`)
    expect(snapshot(sandbox)).toEqual(before)
  })
})

describe("specs the installer does not recognise", () => {
  const text = `{\n  "plugin": [7, [7, {}], ${unrecognised.map(spec => `"${spec}", ["${spec}", {}]`).join(", ")}],\n  "plugins": [7, {"package": 7, "options": {}}, ${unrecognised.map(spec => `"${spec}", {"package": "${spec}", "options": {}}`).join(", ")}]\n}\n`

  test.each(EVERY_FLOW)("an npm alias of another package, a path, a package under another name and a value that is not a string are left as written and never listed: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, text)
    writeFixture(join(sandbox.cwd, "opencode.json"), text)
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output).not.toMatch(/Other Corvus entries|corvus-ai@npm|corvus-ai\/sub|my-corvus-fork|other-plugin|corvus-ai-extra|@scope/)
    const uninstall = args.includes("--uninstall")
    if (uninstall) expect(result.output).toContain('[ok]    No Corvus entry found in "plugins" in the global config files; nothing to remove.')
    expectOnly(sandbox, before, uninstall || args.includes("--dry-run") ? {} : { [target]: text.replace(/\]\n\}\n$/, `, "${ENTRY}"]\n}\n`) })
  })

  test.each(recognised)("%s is recognised by install, by uninstall and in the legacy listing", spec => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, JSON.stringify({ plugin: [spec], plugins: [spec] }))
    const installed = run(sandbox, [])
    expect(installed.output).toContain(`[warn]    "plugin" in "opencode.json", line 1: ${JSON.stringify(spec)}\n`)
    expect(readRaw(target)).toBe(JSON.stringify({ plugin: [spec], plugins: [ENTRY] }))
    seed(sandbox, JSON.stringify({ plugin: [spec], plugins: [spec] }))
    const removed = run(sandbox, ["--uninstall", "--force"])
    expect(removed.output).toContain(`[warn]  Removed 1 Corvus entry from "opencode.json".${listedAbove}`)
    expect(readRaw(target)).toBe(JSON.stringify({ plugin: [spec] }))
  })

  test.each(recognised)("%s in the plugins array is set to the pin in place as a string and as an object, with nothing appended or listed, and a second install changes nothing", spec => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, native(["other", spec, { package: spec, options: { a: 1 } }]))
    const installed = run(sandbox, [])
    expect(installed.status).toBe(0)
    expect(installed.output).toContain(`${saved()}\n`)
    expect(installed.output).not.toContain("Other Corvus entries")
    expect(readRaw(target)).toBe(native(["other", ENTRY, { package: ENTRY, options: { a: 1 } }]))
    const settled = snapshot(sandbox)
    const again = run(sandbox, [])
    expect(again.status).toBe(0)
    expect(again.output).toContain(`[ok]    "${ENTRY}" is already saved in "opencode.json". Nothing to change.`)
    expect(snapshot(sandbox)).toEqual(settled)
  })

  test.each([
    { name: "an npm alias of corvus-ai itself", spec: "corvus-ai@npm:corvus-ai@0.11.2" },
    { name: "a version written as an environment substitution", spec: "corvus-ai@{env:CORVUS_VERSION}" },
  ])("$name as the only plugins entry: install leaves exactly one entry, the pin, and uninstall then leaves none", ({ spec }) => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, native([spec]))
    const installed = run(sandbox, [])
    expect(installed.status).toBe(0)
    expect(installed.output).toContain(`${saved()}\n`)
    expect(installed.output).not.toContain("Other Corvus entries")
    expect(readRaw(target)).toBe(native([ENTRY]))
    const removed = run(sandbox, ["--uninstall", "--force"])
    expect(removed.status).toBe(0)
    expect(removed.output).toContain('\n[ok]    Removed 1 Corvus entry from "opencode.json".\n')
    expect(readRaw(target)).toBe("{}")
  })
})

describe("the list of other Corvus entries", () => {
  test.each(RUN_MODES)("names every legacy string and tuple of both global files with file, key and line before the result, and leaves the key byte-identical: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{\n  "plugin": [\n    "${old}",\n    ["corvus-ai@latest", {"a": 1}],\n    "other"\n  ]\n}\n`)
    const second = seed(sandbox, `{"plugin": ["corvus-ai"], "plugins": ["${old}"]}`, "opencode.jsonc")
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output).toContain([
      listHeading, `[warn]    "plugin" in "opencode.json", line 3: "${old}"`, '[warn]    "plugin" in "opencode.json", line 4: "corvus-ai@latest"',
      '[warn]    "plugin" in "opencode.jsonc", line 1: "corvus-ai"', installAdvice, "",
      `[warn]  ${args.length ? "Would save" : "Saved"} "${ENTRY}" in "opencode.jsonc".${listedAbove}`,
    ].join("\n"))
    expect(result.output).not.toMatch(/\[ok\]|"other"/)
    expectOnly(sandbox, before, args.length ? {} : { [second]: `{"plugin": ["corvus-ai"], "plugins": ["${ENTRY}"]}` })
  })

  test("an already-saved pin beside a legacy entry stays unwritten and still ends with a warning", () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{"plugin":["${ENTRY}","${old}"],"plugins":["${ENTRY}"]}`)
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`[warn]    "plugin" in "opencode.json", line 1: "${ENTRY}"\n[warn]    "plugin" in "opencode.json", line 1: "${old}"\n`)
    expect(result.output).toContain(`\n[warn]  "${ENTRY}" is already saved in "opencode.json". Nothing to change.${listedAbove}\n`)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("install neither reads nor lists a project config, and reads no package location", () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, native([old]))
    writeFixture(join(sandbox.cwd, "opencode.json"), native([old]))
    writeFixture(join(sandbox.cwd, ".opencode/opencode.jsonc"), '{"plugin":["corvus-ai"]')
    for (const root of [sandbox.configDir, join(sandbox.env.XDG_CACHE_HOME!, "opencode"), sandbox.cwd]) writeFixture(join(root, "node_modules/corvus-ai/package.json"), '{"name":"corvus-ai"}')
    const result = runKilledAtCall(sandbox, [])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`${saved()}\n`)
    const allowed = new Set(["opencode.json", "opencode.jsonc"].flatMap(name => [configFile(sandbox, name), backupOf(configFile(sandbox, name))]))
    const outside = result.accessed.filter(({ path }) => !/^\d+$/.test(path) && !allowed.has(path) && !sandbox.configDir.startsWith(path)
      && !["agent", "agents", "command", "commands", "skill", "skills"].includes(relative(sandbox.configDir, dirname(path))))
    expect(outside).toEqual([])
    expect(result.accessed.length).toBeGreaterThan(10)
  })
})

describe("the manual-install notice", () => {
  const packaged = ["agent", "command", "skill"].flatMap(kind => readdirSync(join(ROOT, kind), { withFileTypes: true })
    .filter(entry => kind === "skill" ? entry.isDirectory() : entry.name.endsWith(".md")).map(entry => join(kind, entry.name)))
  const noticeLine = (output: string): string[] => output.split("\n").filter(line => line.includes("Manual Install"))

  test.each(RUN_MODES)("names the count, the directory and one path for the documented linked install: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    for (const kind of ["agent", "command", "skill"]) symlinkSync(join(ROOT, kind), join(sandbox.configDir, kind))
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(packaged.length).toBeGreaterThan(30)
    const [line, ...more] = noticeLine(result.output)
    const example = line!.match(/, such as ("[^"]+")\. /)![1]!
    expect(packaged.map(name => JSON.stringify(join(sandbox.configDir, name)))).toContain(example)
    expect([line, ...more]).toEqual([`[warn]  ${packaged.length} items in ${JSON.stringify(sandbox.configDir)} have the names of packaged Corvus agents, commands or skills, such as ${example}. OpenCode may load them instead of or alongside the plugin; see "Manual Install" in the README.`])
    expect(result.output).toContain(args.length ? "[info]  Would save" : "[ok]    Saved")
    expectOnly(sandbox, before, args.length ? {} : { [configFile(sandbox)]: `{\n  "plugins": ["${ENTRY}"]\n}\n` })
  })

  test("counts copies under singular and plural folders, whatever they hold, and a single same-named file", () => {
    const sandbox = createSandbox({ xdg: true })
    writeFixture(join(sandbox.configDir, "agents/corvus.md"), "edited copy\n")
    writeFixture(join(sandbox.configDir, "commands/summary.md"), "edited copy\n")
    writeFixture(join(sandbox.configDir, "skill/corvus-phase-0/notes.txt"), "partial copy\n")
    symlinkSync("missing-target", join(sandbox.configDir, "skills"))
    writeFixture(join(sandbox.configDir, "agent/my-own-agent.md"), "not a packaged name\n")
    expect(noticeLine(run(sandbox, ["--dry-run"]).output)[0]).toContain(`[warn]  3 items in ${JSON.stringify(sandbox.configDir)} have the names of packaged Corvus agents, commands or skills, such as ${JSON.stringify(join(sandbox.configDir, "agents/corvus.md"))}.`)
    const single = createSandbox({ xdg: true })
    writeFixture(join(single.configDir, "command/readme.md"), "mine\n")
    expect(noticeLine(run(single, []).output)).toEqual([`[warn]  1 item in ${JSON.stringify(single.configDir)} has the name of a packaged Corvus agent, command or skill, such as ${JSON.stringify(join(single.configDir, "command/readme.md"))}. OpenCode may load it instead of or alongside the plugin; see "Manual Install" in the README.`])
  })

  test("is absent without such names, for uninstall, and when a config is refused", () => {
    const sandbox = createSandbox({ xdg: true })
    writeFixture(join(sandbox.configDir, "agent/my-own-agent.md"), "mine\n")
    writeFixture(join(sandbox.configDir, "skill/my-skill/SKILL.md"), "mine\n")
    expect(noticeLine(run(sandbox, []).output)).toEqual([])
    writeFixture(join(sandbox.configDir, "agent/corvus.md"), "copy\n")
    for (const args of [["--uninstall", "--force"], ["--uninstall", "--dry-run"]]) expect(noticeLine(run(sandbox, args).output)).toEqual([])
    seed(sandbox, "{broken")
    expect(noticeLine(run(sandbox, []).output)).toEqual([])
  })

  test("only checks whether names exist under the six folders, and opens, lists and resolves nothing there", () => {
    const sandbox = createSandbox({ xdg: true })
    for (const kind of ["agent", "command", "skill"]) symlinkSync(join(ROOT, kind), join(sandbox.configDir, kind))
    const result = runKilledAtCall(sandbox, [])
    expect(result.status).toBe(0)
    const under = result.accessed.filter(({ path }) => /^(?:agent|command|skill)s?(?:\/|$)/.test(relative(sandbox.configDir, path)))
    expect(under.length).toBe(packaged.length * 2)
    expect([...new Set(under.map(call => call.method))]).toEqual(["lstatSync"])
  })

  test("never makes install fail: unreadable folders or missing packaged directories mean no notice", () => {
    const sandbox = createSandbox({ xdg: true })
    writeFixture(join(sandbox.configDir, "agent/corvus.md"), "copy\n")
    chmodSync(join(sandbox.configDir, "agent"), 0o000)
    try {
      const result = run(sandbox, [])
      expect([result.status, noticeLine(result.output)]).toEqual([0, []])
    } finally { chmodSync(join(sandbox.configDir, "agent"), 0o755) }
    const cli = stageInstaller(sandbox)
    for (const kind of ["agent", "command", "skill"]) rmSync(join(dirname(dirname(cli)), kind))
    const staged = run(sandbox, [], cli)
    expect([staged.status, noticeLine(staged.output)]).toEqual([0, []])
  })
})

describe("files an earlier version or a manual install left behind", () => {
  const uuid = "01234567-89ab-4cde-8fab-0123456789ab"
  const leftovers = [".corvus-ai-migration/agent/corvus.md", ".corvus-ai-commit.json", `.corvus-ai-commit.json.${uuid}.tmp`, `.opencode.json.corvus-${uuid}.tmp`, "agent/corvus.md", "skills/corvus-phase-0/SKILL.md", "AGENTS.md"]

  test.each(EVERY_FLOW)("a migration folder, former record and temporary names and manual-install files stay byte-identical and are not read: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, native([old]))
    for (const name of leftovers) writeFixture(join(sandbox.configDir, name), `PRIVATE content of ${name}\n`)
    const before = stateOf(sandbox)
    const result = runKilledAtCall(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output).not.toMatch(/[Mm]igrat|corvus-ai-commit|\.tmp|PRIVATE|interrupted|AGENTS\.md/)
    expect(result.accessed.filter(({ path }) => /corvus-ai-migration|corvus-ai-commit|\.tmp|AGENTS\.md/.test(path))).toEqual([])
    expect(result.accessed.filter(({ method, path }) => method !== "lstatSync" && /\/(?:agent|skills)\//.test(relative(sandbox.root, path)))).toEqual([])
    const expected = { ...before }
    if (!args.includes("--dry-run")) expected[relative(sandbox.root, target)] = `file:${Buffer.from(args.includes("--uninstall") ? "{}" : native([ENTRY])).toString("base64")}`
    expect(stateOf(sandbox)).toEqual(expected)
  })
})

describe("substitution tokens", () => {
  test.each([{ flow: [], next: (text: string) => text.replace(old, ENTRY) }, { flow: ["--uninstall", "--force"], next: (text: string) => text.replace(`"${old}",`, "") }])("a token outside a package name, in a config that parses as written, changes no line of the preview and is written back as it was: $flow", ({ flow, next }) => {
    const sandbox = createSandbox({ xdg: true })
    const plain = `{\n  "plugins": ["${old}", {"package": "other-plugin", "options": {"key": "plain"}}],\n  "provider": {"key": "literal"} // note\n}\n`
    const tokens = plain.replace("plain", "{env:OTHER_OPTION}").replace("literal", "{file:~/.secrets/key}").replace("note", "{env:UNSET_VARIABLE}")
    const target = seed(sandbox, plain)
    const reference = run(sandbox, [...flow, "--dry-run"])
    seed(sandbox, tokens)
    expect(run(sandbox, [...flow, "--dry-run"]).output).toBe(reference.output)
    const result = run(sandbox, flow)
    expect(result.status).toBe(0)
    expect(result.output).not.toMatch(/substitution|OTHER_OPTION|secrets|UNSET_VARIABLE|\[warn\](?!  (?:OpenCode 1 users|Keep corvus-ai@0\.11\.2))/)
    expect(readRaw(target)).toBe(next(tokens))
  })

  test.each(EVERY_FLOW)("a config that does not parse as written is refused with its position and, when it holds a token, one added clause: %j", ({ args }) => {
    for (const [text, clause] of [['{"plugins": [{env:PLUGIN_LIST}]}', true], ['{"plugins": ["a"] "note": "{file:x}"}', true], ['{"plugins": [oops]}', false], ['{"plugins": ["{env:}"] oops}', false]] as const) {
      const sandbox = createSandbox({ xdg: true })
      const target = seed(sandbox, text)
      const before = snapshot(sandbox)
      const result = run(sandbox, args)
      expect(result.status).toBe(1)
      expect(result.output).toMatch(new RegExp(`\\[error\\] Failed to parse ${JSON.stringify(target).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} at line 1, column \\d+\\.${clause ? " The installer reads the file as written, without applying substitutions\\." : ""}\n\\[error\\] (?:Install|Uninstall) refused\\.`))
      expect(result.output).not.toMatch(/PLUGIN_LIST|oops/)
      expect(snapshot(sandbox)).toEqual(before)
    }
  })
})

describe("a Corvus entry whose version is written as a substitution", () => {
  const marker = "VALUE_THAT_MUST_NOT_BE_PRINTED"
  const replaced = (spec: string, file: string, line: number, dry: boolean): string => `[warn]  ${dry ? "Would replace" : "Replaced"} the "plugins" entry "${spec}" with "${ENTRY}" in "${file}", line ${line}; the installer does not evaluate substitutions.\n`
  const layouts = [
    { layout: "alone as a string", text: (spec: string) => `{\n  "plugins": [\n    "${spec}"\n  ]\n}\n`, lines: [3] },
    { layout: "alone as an object with options", text: (spec: string) => `{\n  "plugins": [\n    {"package": "${spec}", "options": {"a": 1}}\n  ]\n}\n`, lines: [3] },
    { layout: "as a string and an object beside other entries", text: (spec: string) => `{\n  "plugins": [\n    "other",\n    "${spec}",\n    {"package": "${spec}", "options": {"a": 1}},\n    "${old}"\n  ]\n}\n`, lines: [4, 5] },
  ]

  test.each(["{env:V}", "{file:v.txt}"].flatMap(token => layouts.flatMap(row => ["opencode.json", "opencode.jsonc"].flatMap(name => RUN_MODES.map(({ args }) => ({ token, ...row, name, args })))))
  )("corvus-ai@$token $layout in $name is set to the pin in place and named once with file and line, without its value, at the usual result level: $args", ({ token, text, lines, name, args }) => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, env: { ...base.env, V: marker } }
    for (const directory of [sandbox.configDir, sandbox.cwd]) writeFixture(join(directory, "v.txt"), marker)
    const spec = `corvus-ai@${token}`
    const target = seed(sandbox, text(spec), name)
    const before = snapshot(sandbox)
    const dry = args.includes("--dry-run")
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    for (const line of lines) expect(result.output.split(replaced(spec, name, line, dry))).toHaveLength(2)
    expect(result.output.match(/does not evaluate substitutions/g)).toHaveLength(lines.length)
    expect(result.output).not.toContain(marker)
    expect(result.output).not.toContain("Other Corvus entries")
    expect(result.output).toContain(`\n${dry ? "[info]  Would save" : "[ok]    Saved"} "${ENTRY}" in "${name}".\n`)
    expectOnly(sandbox, before, dry ? {} : { [target]: text(ENTRY).replace(old, ENTRY) })
    if (dry) return
    const settled = snapshot(sandbox)
    const again = run(sandbox, [])
    expect(again.status).toBe(0)
    expect(again.output).toContain(`[ok]    "${ENTRY}" is already saved in "${name}". Nothing to change.`)
    expect(again.output).not.toMatch(/substitution|Replaced/)
    expect(snapshot(sandbox)).toEqual(settled)
  })

  test.each(RUN_MODES)("an entry without a substitution is set to the pin with no such line: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, native([old, { package: "corvus-ai@latest", options: {} }]))
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output).not.toMatch(/substitution|Replaced|Would replace/)
  })
})

describe("entries whose package name holds a substitution and is not a Corvus spec", () => {
  const marker = "VALUE_THAT_MUST_NOT_BE_PRINTED"
  const lead = "[info]  Entries whose package name holds a substitution:"
  const sentence = "[info]  The installer does not evaluate substitutions, so whether these are Corvus cannot be determined; they are left as written."
  const withValues = (): Sandbox => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, env: { ...base.env, PLUGIN: marker, N: marker, OPTION: marker, NOTE: marker } }
    for (const directory of [sandbox.configDir, sandbox.cwd]) writeFixture(join(directory, "p.txt"), marker)
    return sandbox
  }

  test.each(RUN_MODES)("install lists each once with file, key and line, as a string, an object package, a legacy string and a tuple head, and leaves them as written: %j", ({ args }) => {
    const sandbox = withValues()
    const text = `{\n  "plugin": ["{env:PLUGIN}", "{file:p.txt}", ["my-{env:N}", {"x": "{env:OPTION}"}], ["plain", {"x": "{env:OPTION}"}]],\n  "plugins": [\n    "{env:PLUGIN}",\n    {"package": "{file:p.txt}", "options": {"x": "{env:OPTION}"}},\n    "my-{env:N}",\n    {"package": "plain", "options": {"x": "{env:OPTION}"}}\n  ],\n  "note": "{env:NOTE}"\n}\n`
    seed(sandbox, text)
    const second = seed(sandbox, '{"plugins": ["{env:PLUGIN}"]}', "opencode.jsonc")
    writeFixture(join(sandbox.cwd, "opencode.json"), text)
    const before = snapshot(sandbox)
    const dry = args.includes("--dry-run")
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output).toContain([
      lead, '[info]    "plugin" in "opencode.json", line 2: "{env:PLUGIN}"', '[info]    "plugin" in "opencode.json", line 2: "{file:p.txt}"', '[info]    "plugin" in "opencode.json", line 2: "my-{env:N}"',
      '[info]    "plugins" in "opencode.json", line 4: "{env:PLUGIN}"', '[info]    "plugins" in "opencode.json", line 5: "{file:p.txt}"', '[info]    "plugins" in "opencode.json", line 6: "my-{env:N}"',
      '[info]    "plugins" in "opencode.jsonc", line 1: "{env:PLUGIN}"', sentence, "",
      `${dry ? "[info]  Would save" : "[ok]    Saved"} "${ENTRY}" in "opencode.jsonc".`,
    ].join("\n"))
    expect(result.output.split(lead)).toHaveLength(2)
    expect(result.output).not.toMatch(new RegExp(`Other Corvus entries|OPTION|NOTE|plain|Replaced|Would replace|${marker}`))
    expectOnly(sandbox, before, dry ? {} : { [second]: `{"plugins": ["{env:PLUGIN}", "${ENTRY}"]}` })
  })

  test("they follow the list of other Corvus entries, and only that list changes the result line", () => {
    const sandbox = withValues()
    const text = `{"plugin": ["${old}", "{env:PLUGIN}"], "plugins": ["${ENTRY}"]}`
    seed(sandbox, text)
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expect(result.output).toContain([
      listHeading, `[warn]    "plugin" in "opencode.json", line 1: "${old}"`, installAdvice,
      lead, '[info]    "plugin" in "opencode.json", line 1: "{env:PLUGIN}"', sentence, "",
      `[warn]  "${ENTRY}" is already saved in "opencode.json". Nothing to change.${listedAbove}`,
    ].join("\n"))
    expect(result.output).not.toContain(marker)
    expect(snapshot(sandbox)).toEqual(before)
  })
})

describe("installer configuration discovery", () => {
  test.each(EVERY_FLOW)("resolves a relative home against the current directory, says so, and prints only ASCII: %j", ({ args }) => {
    for (const home of ["relative-home", "", "relative-\x1b\x85\u202e"]) {
      const base = createSandbox({ xdg: false })
      const sandbox = { ...base, configDir: join(base.cwd, home, ".config/opencode"), env: { ...base.env, HOME: home } }
      mkdirSync(sandbox.configDir, { recursive: true })
      const target = seed(sandbox, "{}")
      const before = snapshot(sandbox)
      const result = run(sandbox, args)
      expect(result.status).toBe(0)
      expect(result.output).toMatch(/^[\x20-\x7e\n]*$/)
      expect(result.output).toContain("[warn]  HOME is relative; paths derived from it resolve against the current directory. OpenCode uses its own working directory.")
      expect(result.output).not.toMatch(/TypeError|RangeError|node:internal|Operation failed/)
      expectOnly(sandbox, before, args.length ? {} : { [target]: `{"plugins": ["${ENTRY}"]}` })
    }
  })

  test.each([false, true])("honors an explicit directory without echoing environment assignments: relative=%j", isRelative => {
    const base = createSandbox({ xdg: true })
    const configDir = join(base.cwd, "custom")
    mkdirSync(configDir)
    const sandbox = { ...base, configDir, env: { ...base.env, OPENCODE_CONFIG_DIR: isRelative ? "custom" : configDir } }
    const target = seed(sandbox, "{}")
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`Config directory: ${JSON.stringify(configDir)} (global, from OPENCODE_CONFIG_DIR)`)
    expect(result.output).not.toContain("OPENCODE_CONFIG_DIR=")
    expect(result.output.includes("[warn]  OPENCODE_CONFIG_DIR is relative; paths derived from it resolve against the current directory.")).toBe(isRelative)
    expectOnly(sandbox, before, { [target]: `{"plugins": ["${ENTRY}"]}` })
  })

  test.each(EVERY_FLOW)("refuses an empty override before reading configs: %j", ({ args }) => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, env: { ...base.env, OPENCODE_CONFIG_DIR: "" } }
    seed(sandbox, "PRIVATE_MALFORMED")
    writeFixture(join(sandbox.cwd, "opencode.json"), "PRIVATE_PROJECT")
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(1)
    expect(result.output).toBe(`[error] OPENCODE_CONFIG_DIR is empty. Unset it or give a directory; no config was read or written.\n[error] ${args.includes("--uninstall") ? "Uninstall" : "Install"} refused. No files were changed. Unset OPENCODE_CONFIG_DIR or give it a directory, then run '${COMMAND}${args.includes("--uninstall") ? " --uninstall" : ""}' again.\n`)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(["OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "both"].flatMap(source => [[], ["--uninstall", "--force"]].map(args => ({ source, args }))))("names a set config source it does not read once, without its value, and changes nothing else about the run: %j", ({ source, args }) => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, env: { ...base.env,
      ...(source !== "OPENCODE_CONFIG_CONTENT" ? { OPENCODE_CONFIG: "PRIVATE_FILE_VALUE" } : {}),
      ...(source !== "OPENCODE_CONFIG" ? { OPENCODE_CONFIG_CONTENT: "PRIVATE_INLINE_VALUE" } : {}),
    } }
    seed(sandbox, native([old]))
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    const names = source === "both" ? "OPENCODE_CONFIG, OPENCODE_CONFIG_CONTENT" : source
    expect(result.output.split(`[info]  Sources not inspected: ${names}.`)).toHaveLength(2)
    expect(result.output).not.toMatch(/PRIVATE_FILE_VALUE|PRIVATE_INLINE_VALUE/)
    expect(result.output).toContain(args.length ? '[ok]    Removed 1 Corvus entry from "opencode.json".' : saved())
  })
})

describe("installer referents and refusals", () => {
  test.each(["opencode.json", "opencode.jsonc"])("two names for one document are one document: the physical %s is written once and the link stays", physical => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, native([old]), physical)
    const alias = configFile(sandbox, physical === "opencode.json" ? "opencode.jsonc" : "opencode.json")
    symlinkSync(physical, alias)
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`${saved()}\n`)
    expect(readlinkSync(alias)).toBe(physical)
    expectOnly(sandbox, before, { [target]: native([ENTRY]) })
  })

  test.each(["opencode.json", "opencode.jsonc"])("a second name for the physical %s that is retargeted after inspection, as the write begins, is refused by that name, and no file is written or left behind", physical => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, native([old]), physical)
    const alias = configFile(sandbox, physical === "opencode.json" ? "opencode.jsonc" : "opencode.json")
    symlinkSync(physical, alias)
    const elsewhere = seed(sandbox, native([old, "elsewhere"]), "elsewhere.json")
    const result = runActingAtCall(sandbox, [], 1, `fs.unlinkSync(${JSON.stringify(alias)}); fs.symlinkSync("elsewhere.json", ${JSON.stringify(alias)})`)
    expect(result.calls.length > 0).toBe(true)
    expect(result.status).toBe(1)
    expect(result.output).toContain(`\n[error] Stopped: ${JSON.stringify(alias)} changed after the installer read it.\n[error] Install failed. No files were changed. Check that ${JSON.stringify(alias)} is as you want it, then run '${COMMAND}' again.\n`)
    expect(result.output).not.toMatch(/\[ok\]|Saved/)
    expect([readRaw(target), readRaw(elsewhere), readlinkSync(alias)]).toEqual([native([old]), native([old, "elsewhere"]), "elsewhere.json"])
    expect(readdirSync(sandbox.configDir).sort()).toEqual(["elsewhere.json", "opencode.json", "opencode.jsonc"])
  })

  test("updates an external config referent without changing its mode or link", () => {
    const sandbox = createSandbox({ xdg: true })
    const physical = join(sandbox.root, "dotfiles/config.jsonc")
    writeFixture(physical, native([old]))
    chmodSync(physical, 0o640)
    const alias = configFile(sandbox)
    symlinkSync(physical, alias)
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expectOnly(sandbox, before, { [physical]: native([ENTRY]) })
    expect(readlinkSync(alias)).toBe(physical)
    expect(lstatSync(physical).mode & 0o777).toBe(0o640)
  })

  test.each(["hardlink", "dangling", "non-regular", "unresolvable", "invalid-utf8", "too-deep"].flatMap(kind => RUN_MODES.map(({ args }) => ({ kind, args }))))("refuses a $kind global file before writing the other one, the same in a dry-run: $args", ({ kind, args }) => {
    const sandbox = createSandbox({ xdg: true })
    const first = seed(sandbox, native([old]))
    const second = configFile(sandbox, "opencode.jsonc")
    if (kind === "hardlink") linkSync(first, second)
    if (kind === "dangling") symlinkSync("missing", second)
    if (kind === "non-regular") mkdirSync(second)
    if (kind === "unresolvable") symlinkSync("opencode.jsonc", second)
    if (kind === "invalid-utf8") writeFileSync(second, Buffer.from([0x7b, 0xff, 0x7d]))
    if (kind === "too-deep") writeFileSync(second, `{"note":${"[".repeat(30000)}0${"]".repeat(30000)}}`)
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(1)
    const reason = { hardlink: "has more than one hard link", dangling: "the symlink points to nothing", "non-regular": "is not a regular file", unresolvable: "cannot be followed",
      "invalid-utf8": "the file is not valid UTF-8", "too-deep": "too deeply nested to edit safely" }[kind]
    expect(result.output).toContain(reason!)
    expect(result.output).toContain("[error] Install refused. No files were changed.")
    expect(result.output).not.toMatch(/Saved|Would save|at line|RangeError|Operation failed/)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(EVERY_FLOW)("a malformed document reached under both global names is reported once: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, '{"plugins": [')
    symlinkSync("opencode.json", configFile(sandbox, "opencode.jsonc"))
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(1)
    expect(result.output.split("Failed to parse")).toHaveLength(2)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("a config directory that cannot be written leaves both global documents byte-identical", () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, native([old]))
    seed(sandbox, native([old]), "opencode.jsonc")
    const before = snapshot(sandbox)
    chmodSync(sandbox.configDir, 0o500)
    try {
      const result = run(sandbox, [])
      expect(result.status).toBe(1)
      expect(result.output).toContain(`[error] Could not save ${JSON.stringify(configFile(sandbox))} while making its backup (permission denied ("EACCES")).\n[error] Install failed. No files were changed. Fix the file access or filesystem problem reported above for ${JSON.stringify(configFile(sandbox))}, then run '${COMMAND}' again.`)
      expect(result.output).not.toContain("Saved")
      expect(snapshot(sandbox)).toEqual(before)
    } finally { chmodSync(sandbox.configDir, 0o755) }
  })
})

describe("interrupted configuration updates", () => {
  test("a two-document install killed at each filesystem call leaves files a later run either finishes from or reports with their backup, and never changes while a backup remains", () => {
    const outcomes: Record<string, number> = {}
    let kills = 0
    let total = 0
    for (const row of killedCommitCases("install")) {
      total = row.uninterrupted.calls.length
      expect(row.uninterrupted).toMatchObject({ status: 0, killed: false })
      expect(row.killed).toMatchObject({ status: null, killed: true })
      expect(row.killed.calls.length).toBe(row.point)
      kills++
      row.bytes.forEach((text, index) => {
        const [from, to] = [COMMIT_ORIGINAL[index]!, row.planned[index]!]
        expect([from, to, to + from.slice(to.length)]).toContain(text)
        if (text !== from && text !== to) expect(readRaw(backupOf(row.files[index]!))).toBe(from)
      })
      row.backups.forEach(file => expect(COMMIT_ORIGINAL[row.files.map(backupOf).indexOf(file)]!.startsWith(readRaw(file))).toBe(true))
      expect(Object.keys(row.interrupted).filter(name => !(name in row.before)).map(name => join(row.sandbox.root, name)).sort()).toEqual(row.backups)
      expect(row.afterPreview).toEqual(row.interrupted)
      const outcome = row.backups.length ? "reported" : "finished"
      outcomes[outcome] = (outcomes[outcome] ?? 0) + 1
      for (const result of [row.preview, row.normal]) {
        expect(result.output).not.toMatch(/update record|temporary|hard link|[Cc]leared|rm -rf /)
        expect(result.status).toBe(row.backups.length ? 1 : 0)
        expect(backupLines(result.output).length).toBe(row.backups.length)
        if (row.backups.length) expect(result.output).toContain("[error] Install refused. No files were changed.")
        else expect(result.output).not.toContain("interrupted")
      }
      expect(stateOf(row.sandbox)).toEqual(row.backups.length ? row.interrupted : row.finished)
    }
    expect(total).toBe(20)
    expect(kills).toBe(2 * total)
    expect(outcomes).toEqual({ finished: 2, reported: 38 })
  }, 120000)

  test.each(["with its directory present", "with its directory missing"])("a first creation killed at each filesystem call %s is followed by a run that finishes it", variant => {
    const prepare = () => {
      const sandbox = createSandbox({ xdg: true })
      if (variant.endsWith("missing")) rmSync(join(sandbox.root, "xdg-config"), { recursive: true })
      return sandbox
    }
    const control = prepare()
    const uninterrupted = runKilledAtCall(control, [])
    expect(uninterrupted.calls.map(call => call.method)).toEqual([...(variant.endsWith("missing") ? ["mkdirSync", "mkdirSync"] : []), "openSync", "writeSync", "fsyncSync", "closeSync"])
    for (const timing of ["before", "after"] as const) {
      for (let point = 1; point <= uninterrupted.calls.length; point++) {
        const sandbox = prepare()
        expect(runKilledAtCall(sandbox, [], point, timing)).toMatchObject({ status: null, killed: true })
        const file = configFile(sandbox)
        if (existsSync(file)) expect(lstatSync(file).nlink).toBe(1)
        if (existsSync(file)) expect(["", readRaw(configFile(control))]).toContain(readRaw(file))
        for (const args of [["--dry-run"], []]) {
          const result = run(sandbox, args)
          expect(result.status).toBe(0)
          expect(result.output).not.toMatch(/hard link|temporary|is taken|refused/)
        }
        expect(parsed(file).plugins).toEqual([ENTRY])
        expect(readdirSync(sandbox.configDir)).toEqual(["opencode.json"])
      }
    }
  }, 60000)

  test("a directory that cannot be read back right after the installer made it is named as left behind, with a failing exit and no config written", () => {
    const sandbox = createSandbox({ xdg: true })
    const above = dirname(sandbox.configDir)
    rmSync(above, { recursive: true })
    const cli = stageInstaller(sandbox)
    const facade = join(dirname(cli), "fs-facade.mjs")
    writeFixture(facade, readRaw(facade) + `\nlet made = false;
const mkdir = fsFacade.mkdirSync; fsFacade.mkdirSync = (path, ...rest) => { made ||= path === ${JSON.stringify(sandbox.configDir)}; return mkdir(path, ...rest); };
const lstat = fsFacade.lstatSync; fsFacade.lstatSync = (path, ...rest) => { if (made && path === ${JSON.stringify(sandbox.configDir)}) throw Object.assign(new Error('injected'), { code: 'EIO' }); return lstat(path, ...rest); };\n`)
    const result = run(sandbox, [], cli)
    expect(result.status).toBe(1)
    expect(result.output).toContain([
      `[error] Could not save ${JSON.stringify(sandbox.configDir)} while creating its directory (input/output error ("EIO")).`,
      `[error] Remains changed: ${JSON.stringify(sandbox.configDir)}.`,
      `[error] Remains changed: ${JSON.stringify(above)}.`,
      `[error] Could not recover ${JSON.stringify(sandbox.configDir)} while removing a directory (input/output error ("EIO")).`,
      `[error] Could not recover ${JSON.stringify(above)} while removing a directory (directory is not empty ("ENOTEMPTY")).`,
      "[error] Install failed. Config rollback has unfinished paths listed above.",
    ].join("\n"))
    expect(result.output).not.toMatch(/Saved|Next steps/)
    expect([readdirSync(above), readdirSync(sandbox.configDir)]).toEqual([["opencode"], []])
  })
})

describe("a backup left beside a config by an interrupted write", () => {
  const stateOfModes = (sandbox: Sandbox): Record<string, string> => Object.fromEntries(readdirSync(sandbox.configDir).map(name => [name, `${(lstatSync(join(sandbox.configDir, name)).mode & 0o7777).toString(8)} ${lstatSync(join(sandbox.configDir, name)).size} ${lstatSync(join(sandbox.configDir, name)).mtimeMs}`]))
  const flow = ["--uninstall", "--force"]
  const [from, to] = [COMMIT_ORIGINAL, COMMIT_UNINSTALLED]
  const cut = (index: number): string => to[index]! + from[index]!.slice(to[index]!.length)
  const points: readonly { name: string; point: number; documents: readonly string[]; backups: readonly (string | null)[] }[] = [
    { name: "before the backup is complete", point: 2, documents: from, backups: ["", null] },
    { name: "after the backups are verified and before the first write", point: 9, documents: from, backups: from },
    { name: "between the write and the cut of the first document", point: 11, documents: [cut(0), from[1]], backups: from },
    { name: "between the first and the second document", point: 14, documents: [to[0], from[1]], backups: from },
    { name: "after the last write and before the backups are removed", point: 19, documents: to, backups: from },
    { name: "between the removal of the first and the second backup", point: 20, documents: to, backups: [null, from[1]] },
  ]
  const interrupt = (point: number) => {
    const sandbox = createSandbox({ xdg: true })
    const files = [configFile(sandbox), configFile(sandbox, "opencode.jsonc")]
    files.forEach((file, index) => writeFixture(file, from[index]!))
    decorate(files[0]!)
    expect(runKilledAtCall(sandbox, flow, point)).toMatchObject({ status: null, killed: true })
    return { sandbox, files }
  }

  test.each(points)("a kill $name leaves the documents and backups the write sequence names", ({ point, documents, backups }) => {
    const { sandbox, files } = interrupt(point)
    expect(files.map(readRaw)).toEqual([...documents])
    expect(files.map(file => existsSync(backupOf(file)) ? readRaw(backupOf(file)) : null)).toEqual([...backups])
    for (const file of files) if (existsSync(backupOf(file))) expect(lstatSync(backupOf(file)).mode & 0o7777).toBe(0o600)
    expect(readdirSync(sandbox.configDir).filter(name => !/^opencode\.jsonc?(\.corvus-backup)?$/.test(name))).toEqual([])
  })

  test.each(points.flatMap(row => EVERY_FLOW.map(({ args }) => ({ ...row, args }))))("after a kill $name, $args reports each backup with what it observed, refuses and changes nothing", ({ point, documents, backups, args }) => {
    const { sandbox, files } = interrupt(point)
    const before = stateOf(sandbox)
    const result = run(sandbox, args)
    const name = args.includes("--uninstall") ? "Uninstall" : "Install"
    expect(result.status).toBe(1)
    expect(stateOf(sandbox)).toEqual(before)
    const expected = files.flatMap((file, index) => backups[index] === null ? [] : [{ file, index, backup: backupOf(file), identical: backups[index] === documents[index] }])
    const reports = backupReports(result.output)
    expect(reports.map(report => report.backup)).toEqual(expected.map(item => item.backup))
    expected.forEach(({ file, index, backup, identical }, position) => {
      const stamp = (path: string): string => new Date(lstatSync(path).mtimeMs).toISOString()
      expect(reports[position]!.lines).toEqual([
        `The name the installer uses for the backup of ${JSON.stringify(file)} is taken: ${JSON.stringify(backup)}.`,
        "The installer makes this backup before it rewrites a config file in place and removes it afterwards, so an earlier run may have been interrupted. This run leaves both files as found.",
        `Observed: the config file is ${documents[index]!.length} bytes, modified ${stamp(file)}; the backup is ${backups[index]!.length} bytes, modified ${stamp(backup)}; their bytes ${identical ? "are identical" : "differ"}.`,
        "The installer cannot verify that the backup is the complete earlier config.",
        "To keep the current config, delete the backup:",
        `rm -- '${backup}'`,
        ...(identical ? [] : backups[index] === "" ? ["The backup is empty: going back to it would empty the config, so no command for that is printed."]
          : ["To go back to the backup, copy its bytes onto the config file in place, then delete the backup:", `[ -r '${backup}' ] && cat -- '${backup}' > '${file}' && rm -- '${backup}'`]),
      ])
    })
    expect(result.output.trimEnd().split("\n").at(-1)).toBe(`[error] ${name} refused. No files were changed. Resolve ${JSON.stringify(expected[0]!.backup)} as described above, then run '${COMMAND}${args.includes("--uninstall") ? " --uninstall" : ""}' again.`)
    expect(result.output).not.toMatch(/corvus-ai@0\.11\.2|"note"|Failed to parse|hard link|temporary/)
  })

  test.each(points.flatMap(row => (["keep", "restore"] as const).map(choice => ({ ...row, choice }))))("after a kill $name, the printed command to $choice does what its label says and the next run proceeds", ({ point, documents, backups, choice }) => {
    const { sandbox, files } = interrupt(point)
    for (let round = 0; round < 2; round++) {
      const [report] = backupReports(run(sandbox, [...flow, "--dry-run"]).output)
      if (!report) break
      const index = files.map(backupOf).indexOf(report.backup)
      const command = choice === "restore" ? report.restore ?? report.keep : report.keep
      expect(report.restore === undefined).toBe(backups[index] === documents[index] || backups[index] === "")
      const before = stateOf(sandbox)
      const attributes = files.map(attributesOf)
      const held = readRaw(report.backup)
      expect(runPrinted(sandbox, command!)).toBe(0)
      const expected = { ...before }
      delete expected[relative(sandbox.root, report.backup)]
      if (command === report.restore) expected[relative(sandbox.root, files[index]!)] = `file:${Buffer.from(held).toString("base64")}`
      expect(stateOf(sandbox)).toEqual(expected)
      expect(files.map(attributesOf)).toEqual(attributes)
    }
    expect(files.some(file => existsSync(backupOf(file)))).toBe(false)
    const damaged = choice === "keep" && documents[0] === cut(0)
    const result = run(sandbox, flow)
    expect(result.status).toBe(damaged ? 1 : 0)
    expect(backupLines(result.output)).toEqual([])
    if (damaged) expect(result.output).toMatch(/\[error\] Failed to parse .*\n\[error\] Uninstall refused\. No files were changed\./)
    else expect(files.map(readRaw)).toEqual([...to])
  })

  test.each([
    { kind: "a symbolic link", reason: "the backup is not a regular file with a single link", observed: "the backup is a symbolic link" },
    { kind: "a directory", reason: "the backup is not a regular file with a single link", observed: "the backup is a directory" },
    { kind: "a file with a second hard link", reason: "the backup is not a regular file with a single link", observed: /the backup is 9 bytes, modified \S+, and has more than one hard link; their bytes differ/ },
    { kind: "a file beside a config that does not exist", reason: "the config file does not exist", observed: "the config file does not exist; the backup is 9 bytes" },
    { kind: "a file beside a config name that is a directory", reason: "the config file is not a regular file with a single link", observed: "the config file is a directory; the backup is 9 bytes" },
  ].flatMap(row => EVERY_FLOW.map(({ args }) => ({ ...row, args }))))("$kind under the backup name gets guidance and no command, and is neither followed nor changed: $args", ({ kind, reason, observed, args }) => {
    const sandbox = createSandbox({ xdg: true })
    const config = configFile(sandbox)
    const backup = backupOf(config)
    const outside = join(sandbox.root, "outside.json")
    writeFixture(outside, "user file")
    if (kind.endsWith("does not exist")) writeFixture(backup, "user file")
    else if (kind.endsWith("is a directory")) { mkdirSync(config); writeFixture(backup, "user file") }
    else {
      seed(sandbox, native([old]))
      if (kind === "a symbolic link") symlinkSync(outside, backup)
      if (kind === "a directory") writeFixture(join(backup, "keep"), "user file")
      if (kind.includes("hard link")) linkSync(outside, backup)
    }
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(1)
    const [report] = backupReports(result.output)
    expect(report).toMatchObject({ backup })
    expect([report!.keep, report!.restore]).toEqual([undefined, undefined])
    expect(report!.lines.at(-1)).toBe(`No command is printed because ${reason}. Review both by hand: put the content you want into the config file, then delete or move ${JSON.stringify(backup)}.`)
    expect(report!.lines[2]).toMatch(observed)
    expect(result.output).not.toMatch(/rm (?:-rf )?-- |cat -- |user file/)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(["the other global config file itself", "a link the other global config file resolves through"].flatMap(kind => EVERY_FLOW.map(({ args }) => ({ kind, args }))))(
    "a backup name that is $kind is named as that config, with no command and with what to do: $args", ({ kind, args }) => {
      const sandbox = createSandbox({ xdg: true })
      const config = seed(sandbox, native([old]))
      const other = configFile(sandbox, "opencode.jsonc")
      const backup = backupOf(config)
      if (kind.startsWith("the other")) writeFixture(backup, '{"theme":"dark"}')
      else { writeFixture(join(sandbox.root, "shared.jsonc"), '{"theme":"dark"}'); symlinkSync(join(sandbox.root, "shared.jsonc"), backup) }
      symlinkSync("opencode.json.corvus-backup", other)
      const before = snapshot(sandbox)
      const result = run(sandbox, args)
      expect(result.status).toBe(1)
      expect(backupReports(result.output)).toEqual([{ backup, lines: [
        `The name the installer uses for the backup of ${JSON.stringify(config)} is taken: ${JSON.stringify(backup)}.`,
        `That path is the config file ${JSON.stringify(other)} or a link it resolves through, so it is not treated as a backup and no command is printed. The installer needs the name free before it writes: give that config file another name or location.`,
      ] }])
      expect(result.output).not.toMatch(/rm (?:-rf )?-- |cat -- |earlier run may have been interrupted|"theme"/)
      expect(snapshot(sandbox)).toEqual(before)
    })

  test.each(EVERY_FLOW)("a report of a taken backup name reads only the config names, their backup names and the folders above them: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const config = seed(sandbox, native([old]))
    writeFixture(backupOf(config), "earlier")
    for (const folder of [sandbox.configDir, dirname(sandbox.configDir), sandbox.root]) writeFixture(join(folder, "package.json"), '{"name":"corvus-ai"}')
    const result = runKilledAtCall(sandbox, args)
    expect(result.status).toBe(1)
    expect(backupReports(result.output).map(report => report.backup)).toEqual([backupOf(config)])
    const names = [config, configFile(sandbox, "opencode.jsonc")]
    const allowed = new Set([...names, ...names.map(backupOf)])
    expect(result.accessed.filter(({ path }) => !allowed.has(path) && !sandbox.configDir.startsWith(path))).toEqual([])
    expect(result.calls).toEqual([])
  })

  test("the printed restore command leaves the config and the backup untouched when the backup cannot be read", () => {
    const sandbox = createSandbox({ xdg: true })
    const config = seed(sandbox, native([ENTRY]))
    writeFixture(backupOf(config), native([old]))
    const [report] = backupReports(run(sandbox, ["--dry-run"]).output)
    chmodSync(backupOf(config), 0o000)
    const before = stateOfModes(sandbox)
    try {
      expect(runPrinted(sandbox, report!.restore!)).not.toBe(0)
      expect(stateOfModes(sandbox)).toEqual(before)
      expect(readRaw(config)).toBe(native([ENTRY]))
    } finally { chmodSync(backupOf(config), 0o600) }
    expect(runPrinted(sandbox, report!.restore!)).toBe(0)
    expect([readRaw(config), existsSync(backupOf(config))]).toEqual([native([old]), false])
  })

  const relocated = (name: string) => {
    const sandbox = createSandbox({ xdg: true })
    const xdg = join(sandbox.root, name)
    const moved: Sandbox = { ...sandbox, configDir: join(xdg, "opencode"), env: { ...sandbox.env, XDG_CONFIG_HOME: xdg } }
    const config = join(moved.configDir, "opencode.json")
    writeFixture(config, native([ENTRY]))
    writeFixture(backupOf(config), native([old]))
    return { sandbox: moved, config }
  }

  test.each(["keep", "restore"] as const)("a path with a space and both kinds of quote is printed as one shell word, so the command to %s acts on that file only", choice => {
    const { sandbox, config } = relocated(`it's a "quoted" dir`)
    const decoy = join(sandbox.root, "it")
    writeFixture(decoy, "decoy")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--dry-run"])
    expect(result.status).toBe(1)
    const [report] = backupReports(result.output)
    expect(report!.keep).toBe(`rm -- '${backupOf(config).replace(/'/g, `'"'"'`)}'`)
    expect(runPrinted(sandbox, report![choice]!)).toBe(0)
    const expected = { ...before }
    delete expected[relative(sandbox.root, backupOf(config))]
    if (choice === "restore") expected[relative(sandbox.root, config)] = `file:${Buffer.from(native([old])).toString("base64")}`
    expect(snapshot(sandbox)).toEqual(expected)
    expect(run(sandbox, []).status).toBe(0)
    expect(parsed(config).plugins).toEqual([ENTRY])
  })

  test.each([["a character outside ASCII", "caf\u00e9", "caf\\u00e9"], ["a control character", "tab\there", "tab\\there"], ["a line break", "two\nlines", "two\\nlines"]])(
    "a path with %s is shown escaped with guidance and no command", (_name, directory, escaped) => {
      const { sandbox, config } = relocated(directory)
      const before = snapshot(sandbox)
      const result = run(sandbox, [])
      expect(result.status).toBe(1)
      const [report] = backupReports(result.output)
      expect([report!.keep, report!.restore]).toEqual([undefined, undefined])
      expect(report!.lines.at(-1)).toBe(`No command is printed because a path holds characters that cannot be written safely in a command. Review both by hand: put the content you want into the config file, then delete or move ${JSON.stringify(backupOf(config)).replace(directory, escaped)}.`)
      expect(result.output).not.toContain(directory)
      expect(result.output).not.toMatch(/rm (?:-rf )?-- |cat -- /)
      expect(snapshot(sandbox)).toEqual(before)
    })

  test("a config reached through a linked directory and a linked file is checked beside its physical file, and the report names all three paths", () => {
    const sandbox = createSandbox({ xdg: true })
    const physical = join(sandbox.root, "dotfiles/settings.json")
    writeFixture(physical, native([ENTRY]))
    writeFixture(backupOf(physical), native([old]))
    rmSync(sandbox.configDir, { recursive: true })
    mkdirSync(join(sandbox.root, "real-config"))
    symlinkSync(join(sandbox.root, "real-config"), sandbox.configDir)
    symlinkSync(physical, configFile(sandbox))
    writeFixture(backupOf(join(sandbox.root, "real-config/opencode.json")), "not beside the physical file")
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(1)
    const reports = backupReports(result.output)
    expect(reports).toHaveLength(1)
    expect(reports[0]!.lines[0]).toBe(`The name the installer uses for the backup of ${JSON.stringify(configFile(sandbox))}, which resolves to ${JSON.stringify(physical)}, is taken: ${JSON.stringify(backupOf(physical))}.`)
    expect(reports[0]!.restore).toBe(`[ -r '${backupOf(physical)}' ] && cat -- '${backupOf(physical)}' > '${physical}' && rm -- '${backupOf(physical)}'`)
    expect(snapshot(sandbox)).toEqual(before)
  })
})

describe("what an in-place config write keeps", () => {
  const flows: readonly { name: string; args: readonly string[]; next: string }[] = [
    { name: "install", args: [], next: native([ENTRY]) },
    { name: "uninstall", args: ["--uninstall", "--force"], next: "{}" },
  ]
  const prepare = () => {
    const sandbox = createSandbox({ xdg: true })
    const config = seed(sandbox, native([old]))
    chmodSync(config, 0o640)
    decorate(config)
    return { sandbox, config }
  }

  test.skipIf(!ATTRIBUTE_TOOLS)("the fixture gives a config an access-control entry and an extended attribute where the platform has the tools", () => {
    const { config } = prepare()
    expect(attributesOf(config)).toMatch(/everyone allow read/)
    expect(attributesOf(config)).toMatch(/user\.corvus\.test[\s\S]*kept value/)
  })

  test.each(flows)("$name rewrites a config with its own group, access-control entry and extended attribute in the same file and keeps them, with no backup left", ({ args, next }) => {
    const { sandbox, config } = prepare()
    const attributes = attributesOf(config)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(readRaw(config)).toBe(next)
    expect(attributesOf(config)).toBe(attributes)
    expect(lstatSync(config).mode & 0o7777).toBe(0o640)
    expect(readdirSync(sandbox.configDir)).toEqual(["opencode.json"])
  })

  test.each(flows)("a $name write that fails after the new bytes are in the file restores it in place, says so, and keeps inode, owner, group, mode and attributes", ({ name, args }) => {
    const control = prepare()
    const trace = runFailingAtCall(control.sandbox, args, 0).calls
    const point = trace.findIndex(call => call.method === "ftruncateSync") + 2
    expect(trace[point - 1]!.method).toBe("fsyncSync")
    const { sandbox, config } = prepare()
    const attributes = attributesOf(config)
    const before = stateOf(sandbox)
    const result = runFailingAtCall(sandbox, args, point)
    expect(result.status).toBe(1)
    expect(result.output).toContain(`${name === "install" ? "Install" : "Uninstall"} failed. "opencode.json" was restored in place to its earlier content; no other file was changed.`)
    expect(result.output).not.toMatch(/No files were changed|left as found|\[ok\]/)
    expect(stateOf(sandbox)).toEqual(before)
    expect(attributesOf(config)).toBe(attributes)
    expect(run(sandbox, args).status).toBe(0)
    expect(attributesOf(config)).toBe(attributes)
  })

  test.each(flows)("$name writes through a linked directory and a linked file to the physical file, keeps both links, and makes its backup beside that file", ({ args, next }) => {
    const sandbox = createSandbox({ xdg: true })
    const physical = join(sandbox.root, "dotfiles/settings.json")
    writeFixture(physical, native([old]))
    decorate(physical)
    rmSync(sandbox.configDir, { recursive: true })
    mkdirSync(join(sandbox.root, "real-config"))
    symlinkSync(join(sandbox.root, "real-config"), sandbox.configDir)
    symlinkSync(physical, configFile(sandbox))
    const attributes = attributesOf(physical)
    const traced = runKilledAtCall(sandbox, args)
    expect(traced.status).toBe(0)
    expect(traced.calls.filter(call => call.path.includes("corvus-backup")).map(call => [call.method, call.path])).toEqual([["openSync", backupOf(physical)], ["unlinkSync", backupOf(physical)]])
    expect(traced.calls.filter(call => call.method === "openSync").map(call => call.path)).toEqual([backupOf(physical), physical])
    expect(readRaw(physical)).toBe(next)
    expect(attributesOf(physical)).toBe(attributes)
    expect(readlinkSync(configFile(sandbox))).toBe(physical)
    expect(readlinkSync(sandbox.configDir)).toBe(join(sandbox.root, "real-config"))
    expect(readdirSync(join(sandbox.root, "dotfiles"))).toEqual(["settings.json"])
  })

  test.each([["077", 0o600], ["027", 0o640], ["022", 0o644]] as const)("a config created under umask %s gets the mode that umask gives", (umask, mode) => {
    const sandbox = createSandbox({ xdg: true })
    const result = runWithUmask(sandbox, umask, [])
    expect(result.status).toBe(0)
    expect(lstatSync(configFile(sandbox)).mode & 0o7777).toBe(mode)
    expect(parsed(configFile(sandbox)).plugins).toEqual([ENTRY])
  })

  test.each([0o600, 0o644])("an existing config of mode %o keeps its mode under umask 022, and its backup is owner-only while it exists", mode => {
    const sandbox = createSandbox({ xdg: true })
    const config = seed(sandbox, native([old]))
    chmodSync(config, mode)
    expect(runKilledAtCall(sandbox, [], "ftruncateSync").killed).toBe(true)
    expect(lstatSync(backupOf(config)).mode & 0o7777).toBe(0o600)
    expect(lstatSync(config).mode & 0o7777).toBe(mode)
    rmSync(backupOf(config))
    expect(runWithUmask(sandbox, "022", []).status).toBe(0)
    expect(lstatSync(config).mode & 0o7777).toBe(mode)
    expect(readRaw(config)).toBe(native([ENTRY]))
  })

  test.each(flows)("a backup that cannot be removed after the $name write leaves the config saved, names the backup with a warning and a failing exit, and undoes nothing", ({ name, args, next }) => {
    const control = prepare()
    const trace = runFailingAtCall(control.sandbox, args, 0).calls
    const point = trace.findIndex(call => call.method === "unlinkSync" && call.path.endsWith(".corvus-backup")) + 1
    expect(point).toBeGreaterThan(0)
    const { sandbox, config } = prepare()
    const attributes = attributesOf(config)
    const result = runFailingAtCall(sandbox, args, point)
    expect(result.status).toBe(1)
    expect(result.output).toContain(`[warn]  The config is saved, but its backup ${JSON.stringify(backupOf(config))} could not be removed; delete it by hand once you no longer need the earlier content. The installer reports it and refuses to run while it exists.`)
    expect(result.output).not.toMatch(/restored|rollback|failed|No files were changed|\[ok\]|\[error\]/)
    expect(result.output).toContain(name === "uninstall" ? '\n[warn]  Removed 1 Corvus entry from "opencode.json".\n' : `${saved("opencode.json", "[warn] ")}\n`)
    expect(readRaw(config)).toBe(next)
    expect(readRaw(backupOf(config))).toBe(native([old]))
    expect(attributesOf(config)).toBe(attributes)
    const later = run(sandbox, args)
    expect(later.status).toBe(1)
    expect(backupReports(later.output)[0]).toMatchObject({ backup: backupOf(config), keep: `rm -- '${backupOf(config)}'`, restore: expect.stringContaining("cat -- ") })
  })
})
