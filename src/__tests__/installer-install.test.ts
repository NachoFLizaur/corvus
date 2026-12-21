import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import jsonc from "jsonc-parser"
import {
  ENTRY, RUN_MODES, COMMIT_RECORD, COMMIT_ORIGINAL, COMMIT_INSTALLED, COMMIT_UNINSTALLED, interruptedCommitCases, seedCommitRecord, cleanupSandboxes, configFile, createSandbox, readRaw, run, seed,
  snapshot, writeFixture, stageInstaller, localPluginFixture, seedInterruptedMigration, COMMAND, ROOT, type Sandbox,
} from "./fixtures/installer-sandbox"

afterEach(cleanupSandboxes)

const old = "corvus-ai@0.11.2"
const installedLine = "Corvus 0.12.0 installed for OpenCode 2."
const native = (entries: unknown[]): string => JSON.stringify({ plugins: entries })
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
    const file = seed(sandbox, text, "opencode.jsonc")
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(1)
    expect(result.output).toContain("must have an object at the root")
    expect(result.output.trimEnd()).toContain("Install refused. No files were changed.")
    expect(readRaw(file)).toBe(text)
    expect(snapshot(sandbox)).toEqual(before)
  })
  test.each([
    { name: "a comment containing a plugins lookalike", text: '{ /* "plugins": [] */ "note":1 }', next: `{ /* "plugins": [] */ "note":1, "plugins": ["${ENTRY}"] }` },
    { name: "a real key after comment lookalikes", text: `{ /* "plugins": [] */ "plugins":["${old}"],"note":"\\\"plugins\\\": []" }`, next: `{ /* "plugins": [] */ "plugins":["${ENTRY}"],"note":"\\\"plugins\\\": []" }` },
    { name: "line and block comments with trailing commas", text: '{\n // preferences\n "plugins":["other", /* keep */],\n "note":1,\n}\n', next: `{\n // preferences\n "plugins":["other", "${ENTRY}", /* keep */],\n "note":1,\n}\n` },
    { name: "a byte order mark and carriage return line endings", text: `\uFEFF{\r\n  "plugins": [\r\n    "${old}"\r\n  ],\r\n  "note": 1\r\n}\r\n`, next: `\uFEFF{\r\n  "plugins": [\r\n    "${ENTRY}"\r\n  ],\r\n  "note": 1\r\n}\r\n` },
    { name: "object options containing nested brackets", text: `{"plugins":[{"package":"${old}","options" : {"nested":[[1,2],"]"],"enabled":false}}],"plugin" : [["other",{}]]}`, next: `{"plugins":[{"package":"${ENTRY}","options" : {"nested":[[1,2],"]"],"enabled":false}}],"plugin" : [["other",{}]]}` },
    { name: "comments around duplicate array entries", text: `{"plugins":[/*a*/"${old}"/*b*/,/*c*/"corvus-ai"/*d*/],"note":1}`, next: `{"plugins":[/*a*/"${ENTRY}"/*b*//*c*//*d*/],"note":1}` },
    { name: "an empty file", text: "", next: `{"plugins": ["${ENTRY}"]}` },
    { name: "a whitespace-only file", text: " \t\r\n ", next: `{"plugins": ["${ENTRY}"]} \t\r\n ` },
  ])("preserves unrelated bytes while installing into $name", ({ text, next }) => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, text, "opencode.jsonc")
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expect(result.output).toContain(installedLine)
    expectOnly(sandbox, before, { [target]: next })
    expect(parsed(target).plugins).toContainEqual(text.includes('"package"')
      ? { package: ENTRY, options: { nested: [[1, 2], "]"], enabled: false } } : ENTRY)
  })

  test.each([
    [native([old]), null, native([ENTRY]), null],
    [null, native([old]), null, native([ENTRY])],
    [native([old, "corvus-ai"]), native([old]), native([ENTRY]), "{}"],
    ["{}", "{}", "{}", `{"plugins": ["${ENTRY}"]}`],
    [`{"plugin" : [["${old}", {"keep":[1,2]}]]}`, "{}", `{"plugin" : [["${old}", {"keep":[1,2]}]]}`, `{"plugins": ["${ENTRY}"]}`],
  ] as const)("updates the right physical documents in host order: %j / %j", (first, second, nextFirst, nextSecond) => {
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
    if (first?.includes('"plugin"')) {
      expect(result.output).toContain(`"plugin": "${old}" (with options)`)
      expect(result.output).toContain("fails (Duplicate plugin ID: corvus)")
      expect(result.output).toContain(`[warn]  Saved "${ENTRY}", but OpenCode 2 is expected to load`)
      expect(result.output).not.toContain(installedLine)
    } else expect(result.output).toContain(installedLine)
  })

  test("creates opencode.json when the global directory is absent", () => {
    const sandbox = createSandbox({ xdg: true })
    rmSync(sandbox.configDir, { recursive: true })
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    const expected = { ...before, [relative(sandbox.root, sandbox.configDir)]: "directory" }
    expectOnly(sandbox, expected, { [configFile(sandbox)]: `{\n  "plugins": ["${ENTRY}"]\n}\n` })
    expect(existsSync(configFile(sandbox, "opencode.jsonc"))).toBe(false)
  })

  test("reports a non-target blank global file as ignored by the host", () => {
    const sandbox = createSandbox({ xdg: true })
    const empty = seed(sandbox, " \t\r\n")
    const target = seed(sandbox, native([old]), "opencode.jsonc")
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`Empty config ${JSON.stringify(empty)} is ignored by the host and will be left unchanged.`)
    expectOnly(sandbox, before, { [target]: native([ENTRY]) })
  })

  test.each(RUN_MODES)("lists every legacy string and tuple with its current and planned effect: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const legacy = `"plugin" : ["${old}",["corvus-ai@latest", {"keep":"]"}],"corvus-ai"]`
    const target = seed(sandbox, `{${legacy}}`)
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    for (const [index, form, spec] of [[0, "string", old], [1, "tuple", "corvus-ai@latest"], [2, "string", "corvus-ai"]]) {
      expect(result.output).toContain(`"plugin": "${spec}"${form === "tuple" ? " (with options)" : ""}`)
    }
    expect(result.output).toContain(`"plugin": "${old}"`)
    expect(result.output).toContain(": loads.")
    expect(result.output).toContain("fails (Duplicate plugin ID: corvus)")
    expect(result.output).toContain(args.length ? "would fail (Duplicate plugin ID: corvus)" : "fails (Duplicate plugin ID: corvus)")
    expect(result.output).toContain(`Delete "${old}" from "plugin" in ${JSON.stringify(target)}`)
    for (const spec of [old, "corvus-ai@latest", "corvus-ai"]) expect(result.output.split("To finish:")[1]).toContain(`Delete "${spec}" from "plugin" in ${JSON.stringify(target)} (line 1).`)
    expect(result.output.indexOf("OpenCode 2 loads now")).toBeLessThan(result.output.indexOf(args.length ? "OpenCode 2 would load after this change" : "OpenCode 2 loads after saving"))
    expect(result.output).not.toContain(installedLine)
    expectOnly(sandbox, before, args.length ? {} : { [target]: `{${legacy}, "plugins": ["${ENTRY}"]}` })
  })

  test.each([
    ['{"plugins":[],"plugins":[]}', '"plugins" appears more than once'], ["// comment only\n", "contains only comments, with no JSON value"],
    ["[]", "must have an object at the root"], ['"PRIVATE_VALUE"', "must have an object at the root"],
    ['{"plugins":{}}', 'is not an array'], ['{"plugins":null}', 'is not an array'],
    ['{"plugins":[}', "Failed to parse"], ['{"secret":PRIVATE_VALUE}', "Failed to parse"],
  ])("refuses an unsafe global document before changing either file: %j", (text, reason) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, native([old]))
    const target = seed(sandbox, text, "opencode.jsonc")
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(1)
    expect(result.output).toContain(JSON.stringify(target))
    expect(result.output).toContain(reason)
    expect(result.output).toMatch(/at line \d+, column \d+/)
    expect(result.output).not.toContain("PRIVATE_VALUE")
    expect(result.output).not.toContain("installed for OpenCode 2")
    expect(snapshot(sandbox)).toEqual(before)
  })
})

describe("read-only local plugin inspection", () => {
  test.each([1024 * 1024, 1024 * 1024 + 1])("bounds local manifest inspection before reading a %i-byte file", size => {
    const sandbox = createSandbox({ xdg: true })
    const file = configFile(sandbox)
    const { directory, spec } = localPluginFixture(sandbox, file, "url")
    const manifest = join(directory, "package.json")
    const base = JSON.stringify({ name: "corvus-ai", padding: "" })
    writeFixture(manifest, JSON.stringify({ name: "corvus-ai", padding: "x".repeat(size - Buffer.byteLength(base)) }))
    const text = JSON.stringify({ plugin: [spec], plugins: [old] })
    seed(sandbox, text)
    const cli = stageInstaller(sandbox)
    const facade = join(sandbox.root, "installer/bin/fs-facade.mjs")
    const marker = join(sandbox.root, "oversized-manifest-read")
    writeFixture(facade, readRaw(facade) + `\nconst read = fsFacade.readFileSync;
fsFacade.readFileSync = (...args) => { if (args[0] === ${JSON.stringify(manifest)} && fs.lstatSync(args[0]).size > 1024 * 1024) fs.writeFileSync(${JSON.stringify(marker)}, 'unexpected read'); return read(...args); };
`)
    const before = snapshot(sandbox)
    const result = run(sandbox, [], cli)
    expect(result.status).toBe(0)
    expect(existsSync(marker)).toBe(false)
    expect(result.output).toContain(size > 1024 * 1024 ? "local plugin entry the installer could not identify" : "is expected to load")
    expect(result.output).not.toMatch(/\[ok\]|"padding"|unexpected read/)
    expectOnly(sandbox, before, { [file]: text.replace(old, ENTRY) })
  })

  test.each(["string", "object"].flatMap(form => RUN_MODES.map(({ args }) => ({ form, args }))))("install write reports do not imply a retained local Corvus entry was removed: %j", ({ form, args }) => {
    const sandbox = createSandbox({ xdg: true })
    const file = configFile(sandbox)
    const { spec } = localPluginFixture(sandbox, file, "url")
    const local = form === "object" ? { package: spec, options: { keep: true } } : spec
    const text = native([local, old])
    seed(sandbox, text)
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    const writes = result.output.split("\n").filter(line => /^\[info\]  (?:Would update|Updated) /.test(line))
    expect(writes).toEqual([`[info]  ${args.length ? "Would update" : "Updated"} "opencode.json".`])
    expect(result.output).not.toMatch(/only one Corvus entry remains|only (?:Corvus )?entry in "plugins"/)
    const predicted = result.output.slice(result.output.indexOf(args.length ? "OpenCode 2 would load after this change" : "OpenCode 2 loads after saving"))
    expect(predicted).toContain(`"plugins": ${JSON.stringify(spec)}`)
    expect(predicted).toContain(`"plugins": "${ENTRY}"`)
    expect(predicted).toContain(args.length ? "would fail (Duplicate plugin ID: corvus)" : "fails (Duplicate plugin ID: corvus)")
    expectOnly(sandbox, before, args.length ? {} : { [file]: text.replace(old, ENTRY) })
  })

  test.each(RUN_MODES)("quotes local paths and unidentified-entry guidance as printable ASCII: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const spec = "./plugin-\x1b\x85\u202e\u2028"
    const text = JSON.stringify({ plugin: [spec], plugins: [old] })
    const file = seed(sandbox, text)
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    const escaped = JSON.stringify(spec).replace(/[^\x20-\x7e]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
    expect(result.status).toBe(0)
    expect(result.output).toMatch(/^[\x20-\x7e\n]*$/)
    expect(result.output).not.toContain(spec)
    expect(result.output.split("To finish:")[1]).toContain(`Check whether ${escaped}`)
    expectOnly(sandbox, before, args.length ? {} : { [file]: text.replace(old, ENTRY) })
  })
  const forms = ["url", "relative", "absolute"] as const
  const entries = ["legacy string", "legacy tuple", "native string", "native object"]
  test.each(forms.flatMap(form => entries.flatMap(entry => ["global", "project"].flatMap(scope => RUN_MODES.map(({ args }) => ({ form, entry, scope, args }))))))("reports local Corvus identity and duplicate effects without editing the entry: %j", ({ form, entry, scope, args }) => {
    const sandbox = createSandbox({ xdg: true })
    const file = scope === "global" ? configFile(sandbox) : join(sandbox.cwd, "opencode.json")
    const { directory, spec } = localPluginFixture(sandbox, file, form)
    const key = entry.startsWith("legacy") ? "plugin" : "plugins"
    const value = entry.endsWith("tuple") ? [spec, { keep: true }] : entry.endsWith("object") ? { package: spec, options: { keep: true } } : spec
    const text = JSON.stringify({ [key]: [value], ...(key === "plugin" ? { plugins: [old] } : {}) })
    writeFixture(file, text)
    const target = scope === "global" ? file : seed(sandbox, native([old]))
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output).toContain(`resolved path ${JSON.stringify(directory)}`)
    expect(result.output).toContain("the installer never edits or removes local-path entries")
    expect(result.output).toContain(args.length ? "would fail (Duplicate plugin ID: corvus)" : "fails (Duplicate plugin ID: corvus)")
    expect(result.output.split("To finish:")[1]).toContain(`${JSON.stringify(spec)} from ${JSON.stringify(key)} in ${JSON.stringify(file)} (line 1).`)
    expect(result.output).not.toMatch(/\[ok\]|rm (?:-rf )?--|local plugin code must not execute/)
    if (scope === "global") expect(result.output).toContain(args.length ? `"${ENTRY}" would be saved` : `Saved "${ENTRY}"`)
    const next = scope === "project" ? native([ENTRY]) : key === "plugin" ? text.replace(old, ENTRY) : text.replace("]}", `, "${ENTRY}"]}`)
    expectOnly(sandbox, before, args.length ? {} : { [target]: next })
  })

  test.each(forms.flatMap(form => RUN_MODES.map(({ args }) => ({ form, args }))))("reports a local Corvus entry behind the pin as a failed duplicate and leaves it configured: %j", ({ form, args }) => {
    const sandbox = createSandbox({ xdg: true })
    const file = configFile(sandbox)
    const { directory, spec } = localPluginFixture(sandbox, file, form)
    const text = native([old, { package: spec, options: {} }])
    seed(sandbox, text)
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output).toContain(`resolved path ${JSON.stringify(directory)}`)
    expect(result.output).toContain(args.length ? "would fail (Duplicate plugin ID: corvus)" : "fails (Duplicate plugin ID: corvus)")
    expect(result.output.split("To finish:")[1]).toContain(`Remove ${JSON.stringify(spec)} from "plugins" in ${JSON.stringify(file)} (line 1).`)
    expect(result.output).not.toContain("[ok]")
    expectOnly(sandbox, before, args.length ? {} : { [file]: text.replace(old, ENTRY) })
  })

  test.each(["other package", "configured file"])("does not qualify an identified %s as Corvus", kind => {
    const sandbox = createSandbox({ xdg: true })
    const file = configFile(sandbox)
    const fixture = localPluginFixture(sandbox, file, "absolute", "another-plugin")
    const spec = kind === "configured file" ? join(fixture.directory, "server.js") : fixture.spec
    const text = native([spec, old])
    seed(sandbox, text)
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`[ok]    ${installedLine}`)
    expect(result.output).not.toMatch(/could not identify|Duplicate plugin ID|To finish:/)
    if (kind === "configured file") expect(result.output).toContain("requires a directory")
    expectOnly(sandbox, before, { [file]: text.replace(old, ENTRY) })
  })

  test.each(["missing", "unreadable", "no manifest", "malformed manifest", "linked manifest", "substitution", "indirect path"].flatMap(kind => RUN_MODES.map(({ args }) => ({ kind, args }))))("qualifies unidentified local plugins instead of claiming installation: %j", ({ kind, args }) => {
    const sandbox = createSandbox({ xdg: true })
    const file = kind === "substitution" ? join(sandbox.cwd, "opencode.json") : configFile(sandbox)
    const fixture = localPluginFixture(sandbox, file, "relative")
    const manifest = join(fixture.directory, "package.json")
    if (kind === "missing") rmSync(fixture.directory, { recursive: true })
    if (kind === "no manifest") rmSync(manifest)
    if (kind === "malformed manifest") writeFileSync(manifest, "{PRIVATE_MANIFEST_CONTENT")
    if (kind === "linked manifest") { rmSync(manifest); writeFixture(join(sandbox.root, "manifest.json"), '{"name":"corvus-ai"}'); symlinkSync(join(sandbox.root, "manifest.json"), manifest) }
    const spec = kind === "substitution" ? "./{env:LOCAL_PLUGIN}" : kind === "indirect path" ? "~/plugin" : fixture.spec
    const text = JSON.stringify({ plugin: [[spec, {}]], plugins: [old] })
    writeFixture(file, text)
    const target = kind === "substitution" ? seed(sandbox, native([old])) : file
    const before = snapshot(sandbox)
    if (kind === "unreadable") chmodSync(fixture.directory, 0)
    let result
    try { result = run(sandbox, args) } finally { if (kind === "unreadable") chmodSync(fixture.directory, 0o755) }
    expect(result.status).toBe(0)
    expect(result.output).toContain("local plugin entry the installer could not identify")
    expect(result.output).toContain(JSON.stringify(spec))
    expect(result.output.split("To finish:")[1]).toContain(`Check whether ${JSON.stringify(spec)} in "plugin" (line 1) in ${JSON.stringify(kind === "substitution" ? file : "opencode.json")} is Corvus`)
    expect(result.output).toContain("remove that config entry or accept that it loads instead")
    expect(result.output).not.toMatch(/\[ok\]|installed for OpenCode 2|PRIVATE_MANIFEST_CONTENT|rm (?:-rf )?--/)
    expectOnly(sandbox, before, args.length ? {} : { [target]: kind === "substitution" ? native([ENTRY]) : text.replace(old, ENTRY) })
  })
})

describe("interrupted configuration updates", () => {
  const flows = [[], ["--uninstall", "--force"], ["--migrate", "--force"]].flatMap(args => [args, [...args, "--dry-run"]])
  const states = ["completed", "not-applied", "mixed", "changed", "missing", "invalid", "forged", "link", "directory"]
  test.each(states.flatMap(state => flows.map(args => ({ state, args }))))("reports earlier update state and plans only from the actual global documents: %j", ({ state, args }) => {
    const sandbox = createSandbox({ xdg: true })
    const files = [configFile(sandbox), configFile(sandbox, "opencode.jsonc")]
    files.forEach((file, index) => writeFixture(file, COMMIT_ORIGINAL[index]!))
    const record = seedCommitRecord(sandbox, COMMIT_ORIGINAL, COMMIT_INSTALLED)
    if (state === "completed") files.forEach((file, index) => writeFixture(file, COMMIT_INSTALLED[index]!))
    if (state === "mixed") writeFixture(files[0]!, COMMIT_INSTALLED[0])
    const temporary = join(sandbox.configDir, ".opencode.jsonc.corvus-01234567-89ab-4cde-8fab-0123456789ab.tmp")
    if (state === "mixed") writeFixture(temporary, "private configuration copy")
    if (state === "changed") writeFixture(files[0]!, COMMIT_ORIGINAL[0].replace("one", "outside edit"))
    if (state === "missing") rmSync(files[1]!)
    if (state === "invalid") writeFixture(record, "{PRIVATE_RECORD")
    const foreign = join(sandbox.root, "private/keep.json")
    if (["forged", "link"].includes(state)) writeFixture(foreign, "PRIVATE_REFERENT")
    if (state === "forged") {
      const value = JSON.parse(readRaw(record))
      value.documents[0].referent = foreign
      value.documents[0].existed = false
      value.documents[0].originalSha256 = null
      writeFixture(record, JSON.stringify(value))
    }
    if (state === "link") { rmSync(record); symlinkSync(foreign, record) }
    if (state === "directory") { rmSync(record); mkdirSync(record); writeFixture(join(record, "keep"), "user content") }
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    const dry = args.includes("--dry-run")
    const uncleared = ["link", "directory"].includes(state)
    expect(result.status).toBe(uncleared ? 1 : 0)
    const phrases: Record<string, string> = {
      completed: dry ? "An earlier config update had finished." : "Cleared a leftover record from an earlier, completed config update.", "not-applied": "An earlier configuration update did not apply; nothing was changed by it.",
      mixed: "[warn]  An earlier config update was interrupted after writing some files:",
      changed: "[warn]  Files changed after an earlier, unfinished config update", missing: "[warn]  Files changed after an earlier, unfinished config update",
      invalid: "the record is malformed or is not a private regular file", forged: "the record does not describe the current global config files",
      link: "the record is malformed or is not a private regular file", directory: "the record is malformed or is not a private regular file",
    }
    expect(result.output).toContain(phrases[state]!)
    if (["invalid", "forged", "link", "directory"].includes(state)) {
      expect(result.output).toContain(`[warn]  Not using update record ${JSON.stringify(record)} (${phrases[state]}).`)
      expect(result.output).not.toMatch(/holds the updated bytes|holds the previous bytes|Global document .*has changed|PRIVATE_RECORD|PRIVATE_REFERENT|ERECORD|EREFERENT/)
    }
    if (state === "mixed") {
      expect(result.output).toContain('"opencode.json": new content.')
      expect(result.output).toContain('"opencode.jsonc": old content.')
    }
    if (state === "changed") expect(result.output).toContain('"opencode.json": changed since then.')
    if (state === "missing") expect(result.output).toContain('"opencode.jsonc": missing.')
    expect(result.output).not.toMatch(/Ignoring|should be a private file/)
    if (dry || uncleared) {
      expect(snapshot(sandbox)).toEqual(before)
      expect(result.output).toContain(uncleared ? "[error] Cannot clear update record"
        : `[info]  A real run first clears ${["invalid", "forged"].includes(state) ? "that record" : `its update record ${JSON.stringify(record)}`}; config files are not changed by that.`)
      if (uncleared) {
        const flow = args.includes("--uninstall") ? " --uninstall" : args.includes("--migrate") ? " --migrate" : ""
        expect(result.output).not.toMatch(/This run works from the config files as they are\.|Cleared (?:that|its)/)
        expect(result.output.trimEnd().endsWith(`Make sure ${JSON.stringify(sandbox.configDir)} is a directory the installer can read and write so it can remove ${JSON.stringify(record)}; if the installer did not write that file, or it is not a regular file with a single link, move it out of the directory, then run '${COMMAND}${flow}' again.`)).toBe(true)
      }
    } else {
      if (state !== "completed") expect(result.output).toContain(`[info]  Cleared ${["invalid", "forged"].includes(state) ? "that record" : "its update record"}. Config files were not changed by this.`)
      expect(result.output).toContain("Config files were not changed by this.")
      const uninstall = args.includes("--uninstall")
      const next = uninstall ? COMMIT_UNINSTALLED : COMMIT_INSTALLED
      const expected = { ...before }
      delete expected[relative(sandbox.root, record)]
      if (state === "mixed") {
        delete expected[relative(sandbox.root, temporary)]
        expect(result.output).toContain(`Removed leftover temporary file ${JSON.stringify(temporary)}.`)
      }
      for (let index = 0; index < files.length; index++) {
        if (state === "missing" && index === 1) continue
        const text = next[index]!.replace("one", state === "changed" ? "outside edit" : "one")
        expected[relative(sandbox.root, files[index]!)] = `file:${Buffer.from(text).toString("base64")}`
      }
      expect(snapshot(sandbox)).toEqual(expected)
    }
    expect(result.output).toMatch(/^[\x20-\x7e\n]*$/)
    expect(result.output.indexOf("Plugin Installer") >= 0 || result.output.indexOf("Plugin Uninstaller") >= 0 || result.output.indexOf("Migration Tool") >= 0).toBe(true)
  })

  test("a non-clearable regular record refuses mutation even when no config edit would be needed", () => {
    const sandbox = createSandbox({ xdg: true })
    COMMIT_INSTALLED.forEach((text, index) => seed(sandbox, text, index ? "opencode.jsonc" : "opencode.json"))
    seedCommitRecord(sandbox, COMMIT_ORIGINAL, COMMIT_INSTALLED)
    const before = snapshot(sandbox)
    chmodSync(sandbox.configDir, 0o500)
    try {
      const result = run(sandbox, [])
      expect(result.status).toBe(1)
      expect(result.output).toContain("[error] Cannot clear update record")
      expect(result.output).not.toContain("is already installed and is the only Corvus entry that loads")
      expect(snapshot(sandbox)).toEqual(before)
    } finally { chmodSync(sandbox.configDir, 0o755) }
  })

  test.each([[], ["--uninstall", "--force"]])("a saved two-document update remains successful when its record cleanup fails: %j", (...args: string[]) => {
    const sandbox = createSandbox({ xdg: true })
    COMMIT_ORIGINAL.forEach((text, index) => seed(sandbox, text, index ? "opencode.jsonc" : "opencode.json"))
    const cli = stageInstaller(sandbox)
    const facade = join(sandbox.root, "installer/bin/fs-facade.mjs")
    writeFixture(facade, readRaw(facade) + `\nconst unlink = fsFacade.unlinkSync; fsFacade.unlinkSync = file => { if (file.endsWith('/${COMMIT_RECORD}')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); return unlink(file); };\n`)
    const before = snapshot(sandbox)
    const result = run(sandbox, args, cli)
    expect(result.status).toBe(0)
    const record = join(sandbox.configDir, COMMIT_RECORD)
    expect(result.output).toContain(`[warn]  Config saved. Its update record ${JSON.stringify(record)} could not be removed; it is safe to delete:`)
    expect(result.output).toContain(`rm -- '${record}'`)
    expect(result.output).toContain(args.length ? "No inspected config file loads Corvus now." : installedLine)
    const next = args.length ? COMMIT_UNINSTALLED : COMMIT_INSTALLED
    const expected = { ...before, [relative(sandbox.root, record)]: `file:${Buffer.from(readRaw(record)).toString("base64")}` }
    expectOnly(sandbox, expected, Object.fromEntries(["opencode.json", "opencode.jsonc"].map((name, index) => [configFile(sandbox, name), next[index]!])) )
    const value = JSON.parse(readRaw(record))
    expect(value.documents.map((document: { referent: string }) => document.referent)).toEqual(["opencode.json", "opencode.jsonc"])
    expect(readRaw(record)).not.toMatch(/plugins|note|corvus-ai@/)
  })

  test("an interrupted two-document install is reported and converges after each process kill", async () => {
    const distribution: Record<string, number> = {}
    let count = 0
    for await (const row of interruptedCommitCases("install")) {
      count++
      distribution[row.state] = (distribution[row.state] ?? 0) + 1
      row.bytes.forEach((text, index) => expect(text === row.original[index] || text === row.planned[index]).toBe(true))
      expect(row.preview.status).toBe(0)
      expect(row.afterPreview).toEqual(row.interrupted)
      if (row.state === "mixed") expect(row.preview.output).toContain("was interrupted after writing some files")
      expect(row.normal.status).toBe(0)
      row.files.forEach((file, index) => expect(readRaw(file)).toBe(row.planned[index]!))
      expectOnly(row.sandbox, row.before, Object.fromEntries(row.files.map((file, index) => [file, row.planned[index]!])) )
      expect(existsSync(join(row.sandbox.configDir, COMMIT_RECORD))).toBe(false)
    }
    expect(count >= 60).toBe(true)
    expect(distribution.mixed! > 0).toBe(true)
    console.log("Install interruption states:", distribution)
  }, 120000)
})

describe("interrupted state on refused installs", () => {
  const reportsBeforeRefusal = (output: string): string[] => {
    const lines = output.split("\n")
    return lines.slice(0, lines.findIndex(line => line.startsWith("[error]"))).filter(line => /^\[(?:warn|info)\]/.test(line))
  }
  const deleteCommands = (output: string): string[] => output.split("\n").map(line => line.replace(/^\[\w+\]\s+/, "")).filter(line => /^rm (?:-rf )?-- /.test(line))

  test.each(RUN_MODES)("a refused install reports a pending interrupted migration as a refused migration preview does and changes nothing: %j", async ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    mkdirSync(join(sandbox.configDir, "agent"))
    cpSync(join(ROOT, "agent/corvus-review.md"), join(sandbox.configDir, "agent/corvus-review.md"))
    const staging = await seedInterruptedMigration(sandbox)
    seed(sandbox, '{"plugins": [')
    const before = snapshot(sandbox)
    const reference = run(sandbox, ["--migrate", "--force", "--dry-run"])
    const result = run(sandbox, args)
    expect(reference.status).toBe(1)
    expect(reference.output).toContain("[error] Migration refused. No files were changed.")
    expect(result.status).toBe(1)
    expect(reportsBeforeRefusal(result.output)).toEqual([
      `[warn]  A previous migration was interrupted. 1 item is set aside in the migration folder ${JSON.stringify(staging)}:`,
      '[warn]    "agent/corvus-review.md"',
      `[warn]  Run '${COMMAND} --migrate' to finish it. Depending on the configuration it finds, it puts these items back or finishes removing them. This run leaves that folder alone.`,
    ])
    expect(reportsBeforeRefusal(result.output)).toEqual(reportsBeforeRefusal(reference.output))
    expect(result.output).toMatch(/\[error\] Failed to parse .* at line 1, column 14\.\n\[error\] Install refused\. No files were changed\./)
    expect(deleteCommands(result.output)).toEqual([])
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(RUN_MODES)("a refused install reports a leftover config temporary that has no update record as a refused migration does and changes nothing: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, '{"plugins": [')
    const temporary = join(sandbox.configDir, ".opencode.json.corvus-01234567-89ab-4cde-8fab-0123456789ab.tmp")
    writeFixture(temporary, "PRIVATE_CONFIG_COPY")
    const before = snapshot(sandbox)
    const reference = run(sandbox, ["--migrate", "--force", ...args])
    const result = run(sandbox, args)
    expect(reference.status).toBe(1)
    expect(reference.output).toContain("[error] Migration refused. No files were changed.")
    expect(result.status).toBe(1)
    expect(reportsBeforeRefusal(result.output)).toEqual([
      `[warn]  Leftover temporary file from an interrupted config write: ${JSON.stringify(temporary)}. OpenCode does not read it; it may contain a copy of your config. Delete it when you no longer need it:`,
      `[warn]  rm -- '${temporary}'`,
    ])
    expect(reportsBeforeRefusal(result.output)).toEqual(reportsBeforeRefusal(reference.output))
    expect(result.output).toMatch(/\[error\] Failed to parse .* at line 1, column 14\.\n\[error\] Install refused\. No files were changed\./)
    expect(deleteCommands(result.output)).toEqual([`rm -- '${temporary}'`])
    expect(result.output).not.toContain("PRIVATE_CONFIG_COPY")
    expect(snapshot(sandbox)).toEqual(before)
  })
})

describe("installer substitution predictions", () => {
  for (const kind of ["env", "file"]) {
    for (const make of [
      (token: string) => `{"plugins":["${token}"]}`,
      (token: string) => `{"plugins":[{"package":"${token}","options":{}}]}`,
      (token: string) => `{"plugin":["${token}"]}`,
      (token: string) => `{"plugin":[["${token}",{}]]}`,
      (token: string) => `{"${token}":[],"plugins":[]}`,
    ]) {
      const token = `{${kind}:SPEC}`
      test(`leaves plugin or property substitutions unedited: ${make(token)}`, () => {
        const base = createSandbox({ xdg: true })
        const sandbox = { ...base, env: { ...base.env, SPEC: "PRIVATE_ENV_VALUE" } }
        writeFixture(join(sandbox.cwd, "SPEC"), "PRIVATE_FILE_VALUE")
        seed(sandbox, make(token))
        seed(sandbox, native([old]), "opencode.jsonc")
        const before = snapshot(sandbox)
        const result = run(sandbox, [])
        expect(result.status).toBe(1)
        expect(result.output).toContain(JSON.stringify(token))
        expect(result.output).toContain("Cannot edit")
        expect(result.output).toMatch(/at line \d+, column \d+/)
        expect(result.output).not.toContain("PRIVATE_ENV_VALUE")
        expect(result.output).not.toContain("PRIVATE_FILE_VALUE")
        expect(result.output).not.toContain("installed for OpenCode 2")
        expect(snapshot(sandbox)).toEqual(before)
      })
    }
  }

  test.each([old, ENTRY])("saves or keeps the raw pin without claiming activation when expansion injects plugin operations: %s", (spec) => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, env: { ...base.env, REST: '\", "plugins":["-corvus"], "note":"' } }
    const target = seed(sandbox, `{"plugins":["${spec}"],"note":"{env:REST}"}`)
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expectOnly(sandbox, before, { [target]: `{"plugins":["${ENTRY}"],"note":"{env:REST}"}` })
    expect(result.output).toContain(spec === ENTRY ? `"${ENTRY}" is already saved` : `Saved "${ENTRY}"`)
    expect(result.output).toContain('substitution "{env:REST}"')
    expect(result.output).toContain("cannot be determined")
    expect(result.output).not.toContain(sandbox.env.REST)
    expect(result.output).not.toMatch(/installed for OpenCode 2|already installed and is the only Corvus entry that loads|: loads\.|would load/)
  })

  test.each(["PRIVATE_PROVIDER_VALUE", ""])("qualifies a matching environment evaluation without displaying its value: %j", (value) => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, env: { ...base.env, KEY: value } }
    const target = seed(sandbox, `{"plugins":["${old}"],"note":"{env:KEY}"}`)
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expect(result.output).toContain(installedLine)
    expect(result.output.split("This prediction holds for the environment the installer ran in")).toHaveLength(2)
    if (value) expect(result.output).not.toContain(value)
    expectOnly(sandbox, before, { [target]: `{"plugins":["${ENTRY}"],"note":"{env:KEY}"}` })
  })

  test("saves a pin but leaves an unset unrelated environment effect unresolved", () => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, '{"note":"{env:MISSING}"}')
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`[warn]  Saved "${ENTRY}", but what loads cannot be determined.`)
    expect(result.output).toContain('substitution "{env:MISSING}"')
    expect(result.output).not.toContain("installed for OpenCode 2")
    expectOnly(sandbox, before, { [target]: `{"note":"{env:MISSING}", "plugins": ["${ENTRY}"]}` })
  })
})

describe("installer selectors and referents", () => {
  for (const selector of ["-corvus", "-*"]) {
    for (const across of [false, true]) {
      for (const ending of ["disabled", "enable", "later-load"]) {
        test(`preserves ${selector} and predicts ${ending} ${across ? "across documents" : "within one array"}`, () => {
          const sandbox = createSandbox({ xdg: true })
          const later = [selector, ...(ending === "enable" ? ["corvus"] : ending === "later-load" ? [old] : [])]
          const first = seed(sandbox, native(across ? ending === "later-load" ? [selector] : [old] : ending === "later-load" ? later : [old, ...later]))
          const second = across ? seed(sandbox, native(ending === "later-load" ? [old] : later), "opencode.jsonc") : null
          const before = snapshot(sandbox)
          const result = run(sandbox, [])
          expect(result.status).toBe(0)
          expectOnly(sandbox, before, {
            [first]: native(across ? ending === "later-load" ? [selector] : [ENTRY] : ending === "later-load" ? [selector, ENTRY] : [ENTRY, ...later]),
            ...(second === null ? {} : { [second]: native(ending === "later-load" ? [ENTRY] : later) }),
          })
          if (ending === "disabled") {
            expect(result.output).toContain(`[warn]  Saved "${ENTRY}", but the pin is not expected to load.`)
            expect(result.output).toContain(`disabled by "${selector}" in "plugins" (line 1)${across ? ' in "opencode.jsonc"' : ""}`)
            expect(result.output).toContain(`${JSON.stringify(across ? "opencode.jsonc" : "opencode.json")}:`)
            expect(result.output).not.toContain(installedLine)
          } else expect(result.output).toContain(installedLine)
          expect(result.output).toContain(JSON.stringify(selector))
        })
      }
    }
  }

  test.each(["opencode.json", "opencode.jsonc"])("preserves the alias and replaces only the physical %s document", (physical) => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, native([old]), physical)
    const alias = configFile(sandbox, physical === "opencode.json" ? "opencode.jsonc" : "opencode.json")
    symlinkSync(physical, alias)
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expect(result.output).toContain('Updated "opencode.json".')
    expect(result.output.split("name the same config file; OpenCode reads it twice.")).toHaveLength(2)
    expect(result.output.split("\n").filter(line => line.includes(`"plugins": "${ENTRY}"`) || line.includes(`"plugins": "${old}"`))).toHaveLength(2)
    expect(result.output).not.toMatch(/\[warn\].*"plugins":/)
    expect(result.output).not.toContain("skipped as a duplicate;")
    expect(result.output).toContain(installedLine)
    expect(readlinkSync(alias)).toBe(physical)
    expectOnly(sandbox, before, { [target]: native([ENTRY]) })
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

  test.each(["hardlink", "dangling", "non-regular", "unresolvable"])("refuses a %s global referent before writing another document", (kind) => {
    const sandbox = createSandbox({ xdg: true })
    const first = seed(sandbox, native([old]))
    const second = configFile(sandbox, "opencode.jsonc")
    if (kind === "hardlink") linkSync(first, second)
    if (kind === "dangling") symlinkSync("missing", second)
    if (kind === "non-regular") mkdirSync(second)
    if (kind === "unresolvable") symlinkSync("opencode.jsonc", second)
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(1)
    const reason = { hardlink: "has more than one hard link", dangling: "the symlink points to nothing", "non-regular": "is not a regular file", unresolvable: "cannot be followed" }[kind]
    expect(result.output).toContain(reason!)
    expect(result.output).not.toContain("installed for OpenCode 2")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("a commit-record creation failure leaves both global documents byte-identical", () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, native([old]))
    seed(sandbox, native([old]), "opencode.jsonc")
    const before = snapshot(sandbox)
    chmodSync(sandbox.configDir, 0o500)
    try {
      const result = run(sandbox, [])
      expect(result.status).toBe(1)
      expect(result.output).toContain(`Could not save ${JSON.stringify(join(sandbox.configDir, ".corvus-ai-commit.json"))} while saving the update record`)
      expect(result.output).toContain("No files were changed.")
      expect(result.output).not.toContain("installed for OpenCode 2")
      expect(snapshot(sandbox)).toEqual(before)
    } finally {
      chmodSync(sandbox.configDir, 0o755)
    }
  })
})

describe("installer configuration discovery", () => {
  test.each(["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "OPENCODE_CONFIG_DIR"].flatMap(name => ["relative", "", "  ", "relative-\x1b\x85\u202e"].flatMap(value => [["--dry-run"], ["--uninstall", "--dry-run", "--force"], ["--migrate", "--dry-run", "--force"]].map(args => ({ name, value, args })))))("handles empty and relative environment anchors safely in every preview: %j", ({ name, value, args }) => {
    const base = createSandbox({ xdg: false })
    const sandbox = { ...base, env: { ...base.env, [name]: value } }
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(name === "OPENCODE_CONFIG_DIR" && value === "" ? 1 : 0)
    expect(result.output).toMatch(/^[\x20-\x7e\n]*$/)
    expect(result.output).not.toMatch(/TypeError|RangeError|node:internal|Operation failed/)
    if (name === "HOME" || (name === "XDG_CACHE_HOME" ? value.trim().length : value.length)) {
      expect(result.output).toContain(`[warn]  ${name} is relative; paths derived from it resolve against the current directory.`)
    }
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(["relative-home", "", "  "].flatMap(home => [[], ["--dry-run"], ["--uninstall", "--dry-run", "--force"], ["--migrate", "--dry-run", "--force"]].map(args => ({ home, args }))))("resolves a relative home without a stack trace in every flow: %j", ({ home, args }) => {
    const base = createSandbox({ xdg: false })
    const sandbox = { ...base, configDir: join(base.cwd, home, ".config/opencode"), env: { ...base.env, HOME: home } }
    mkdirSync(sandbox.configDir, { recursive: true })
    const target = seed(sandbox, "{}")
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output).toContain("[warn]  HOME is relative; paths derived from it resolve against the current directory.")
    expect(result.output).not.toMatch(/TypeError|RangeError|node:internal|Operation failed/)
    expectOnly(sandbox, before, args.length ? {} : { [target]: `{"plugins": ["${ENTRY}"]}` })
  })

  test.each([false, true])("honors an explicit directory without echoing environment assignments: relative=%j", (isRelative) => {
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
    if (isRelative) expect(result.output).toContain("[warn]  OPENCODE_CONFIG_DIR is relative; paths derived from it resolve against the current directory")
    expectOnly(sandbox, before, { [target]: `{"plugins": ["${ENTRY}"]}` })
  })

  test.each([[], ["--uninstall", "--force"], ["--migrate", "--force"]].map(args => ({ args })))("refuses an empty override before reading configs: %j", ({ args }) => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, env: { ...base.env, OPENCODE_CONFIG_DIR: "" } }
    seed(sandbox, "PRIVATE_MALFORMED")
    writeFixture(join(sandbox.cwd, "opencode.json"), "PRIVATE_PROJECT")
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(1)
    expect(result.output).toContain("[error] OPENCODE_CONFIG_DIR is empty. Unset it or give a directory; no config was read or written.\n")
    expect(result.output.trimEnd()).toMatch(/refused\. No files were changed\. Unset OPENCODE_CONFIG_DIR or give it a directory, then run 'npx corvus-ai@0\.12\.0(?: --uninstall| --migrate)?' again\.$/)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(["OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "both"])("names uninspected sources once without printing values: %s", (source) => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, env: { ...base.env,
      ...(source !== "OPENCODE_CONFIG_CONTENT" ? { OPENCODE_CONFIG: "PRIVATE_FILE_VALUE" } : {}),
      ...(source !== "OPENCODE_CONFIG" ? { OPENCODE_CONFIG_CONTENT: "PRIVATE_INLINE_VALUE" } : {}),
    } }
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    const names = source === "both" ? 'OPENCODE_CONFIG, OPENCODE_CONFIG_CONTENT' : source
    expect(result.output.split(`Sources not inspected: ${names}.`)).toHaveLength(2)
    expect(result.output).not.toMatch(/PRIVATE_FILE_VALUE|PRIVATE_INLINE_VALUE|installed for OpenCode 2/)
    expect(result.output).toContain(`[warn]  Saved "${ENTRY}", but what loads cannot be determined.`)
    expectOnly(sandbox, before, { [configFile(sandbox)]: `{\n  "plugins": ["${ENTRY}"]\n}\n` })
  })

  test.each(RUN_MODES)("reports every other-scope entry read-only with its predicted effect: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, native([old]))
    const project = join(sandbox.cwd, "opencode.json")
    const hidden = join(sandbox.cwd, ".opencode/opencode.jsonc")
    writeFixture(project, native(["corvus-ai@latest"]))
    writeFixture(hidden, '{"plugin":[["corvus-ai",{}]]}')
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    for (const file of [project, hidden]) {
      expect(result.output).toContain(JSON.stringify(file))
      expect(result.output).toContain(`${JSON.stringify(file)} (project file; not edited by the installer):`)
    }
    expect(result.output).toContain(args.length ? "would fail (Duplicate plugin ID: corvus)" : "fails (Duplicate plugin ID: corvus)")
    expectOnly(sandbox, before, args.length ? {} : { [target]: native([ENTRY]) })
  })

  test.each(["malformed", "unreadable"])("warns about an %s other-scope config without failing the install", (kind) => {
    const sandbox = createSandbox({ xdg: true })
    const project = join(sandbox.cwd, "opencode.json")
    writeFixture(project, kind === "malformed" ? '{"secret":PRIVATE_VALUE}' : "{}")
    const before = snapshot(sandbox)
    if (kind === "unreadable") chmodSync(project, 0)
    try {
      const result = run(sandbox, [])
      expect(result.status).toBe(0)
      expect(result.output).toContain(kind === "malformed" ? `[warn]  Failed to parse ${JSON.stringify(project)} at line ` : `[warn]  Cannot read ${JSON.stringify(project)}`)
      expect(result.output).not.toContain("PRIVATE_VALUE")
      expect(result.output).not.toContain("installed for OpenCode 2")
      expect(result.output).toContain(`[warn]  Saved "${ENTRY}", but what loads cannot be determined.`)
    } finally {
      chmodSync(project, 0o644)
    }
    expectOnly(sandbox, before, { [configFile(sandbox)]: `{\n  "plugins": ["${ENTRY}"]\n}\n` })
  })

  test("excludes other-scope aliases of the global documents", () => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, native([old]))
    symlinkSync(target, join(sandbox.cwd, "opencode.json"))
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expect(result.output).not.toContain("project file; not edited by the installer")
    expect(result.output).toContain(installedLine)
    expectOnly(sandbox, before, { [target]: native([ENTRY]) })
  })

  test("qualifies discovery when the global directory is also the current directory", () => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, cwd: base.configDir }
    const target = seed(sandbox, native([old]))
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expect(result.output).toContain("the installer ran inside the global config directory, and OpenCode versions differ")
    expect(result.output).not.toContain("installed for OpenCode 2")
    expectOnly(sandbox, before, { [target]: native([ENTRY]) })
  })

  test("a conflict preview distinguishes current entries from planned writes without changing bytes", () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{"plugin":["${old}"],"plugins":["corvus-ai@latest"]}`)
    seed(sandbox, '{"plugin":[["corvus-ai",{}]],"plugins":["corvus-ai@0.0.1"]}', "opencode.jsonc")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--dry-run", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain("OpenCode 2 loads now")
    expect(result.output).toContain("OpenCode 2 would load after this change (predicted):")
    expect(result.output).toContain("Would update")
    expect(result.output).toContain("would fail (Duplicate plugin ID: corvus)")
    expect(result.output).toContain("Dry run complete. No files were changed.")
    expect(result.output).not.toContain("installed for OpenCode 2")
    expect(snapshot(sandbox)).toEqual(before)
  })
})

describe("installer diagnostics and grouped screens", () => {
  test.each([
    { text: '{"plugins":[] ,"plugins":[]}', reason: '"plugins" appears more than once', guidance: 'the installer does not choose between them' },
    { text: '{"plugins":{}}', reason: 'is not an array', guidance: 'OpenCode 2 expects "plugins": ["corvus-ai@1.2.3"]' },
    { text: '[]', reason: 'must have an object at the root', guidance: '' },
    { text: '// private comment\n', reason: 'contains only comments, with no JSON value', guidance: '' },
    { text: '{"secret":PRIVATE_VALUE}', reason: 'Failed to parse', guidance: '' },
    { text: '{"plugin":[["{file:SPEC}",{}]]}', reason: 'substitution "{file:SPEC}" is in a plugin entry or property name', guidance: '' },
  ])("reports the actual refusal reason after the header without an empty listing: $reason", ({ text, reason, guidance }) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, text)
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(1)
    expect(result.output).toContain(reason)
    if (guidance) expect(result.output).toContain(guidance)
    expect(result.output).toMatch(/at line \d+, column \d+/)
    expect(result.output.indexOf("Plugin Installer")).toBeLessThan(result.output.indexOf("[error]"))
    expect(result.output).not.toContain("OpenCode 2 loads now")
    expect(result.output).not.toContain("PRIVATE_VALUE")
    expect(result.output).not.toContain("private comment")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each([
    { name: "a set variable in a plugin entry", text: '{"plugins":["{env:SPEC}"]}' },
    { name: "an unset variable in a legacy tuple entry", text: '{"plugin":[["{env:UNSET_SPEC}",{}]]}' },
    { name: "a variable in an entry's options", text: `{"plugins":[{"package":"${old}","options":{"key":"{env:SPEC}"}}]}` },
    { name: "a file reference in a plugin entry", text: '{"plugins":["{file:./spec.txt}"]}' },
    { name: "a variable in a top-level property name", text: '{"{env:SPEC}":[]}' },
    { name: "two plugin entries", text: '{"plugins":["{env:SPEC}","{file:./spec.txt}"]}' },
  ].flatMap(row => RUN_MODES.map(({ args }) => ({ ...row, args }))))("an install refused for a substitution in a plugin entry or property name says to replace each such substitution: %j", ({ text, args }) => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, env: { ...base.env, SPEC: "PRIVATE_ENV_VALUE" } }
    seed(sandbox, text)
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(1)
    expect(result.output).toContain("is in a plugin entry or property name.")
    expect(result.output.trimEnd().endsWith(`Install refused. No files were changed. Replace each substitution that is in a plugin entry or property name with a literal value, then run '${COMMAND}' again.`)).toBe(true)
    expect(result.output).not.toMatch(/PRIVATE_ENV_VALUE|Set every environment variable/)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each([[], ["--migrate", "--force"]].flatMap(flow => RUN_MODES.map(({ args }) => ({ args: [...flow, ...args] }))))("a refused run reports an unidentified local plugin entry as kept, and a dry-run as one it would keep: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, '{"plugins":["./local-plugin"]}')
    seed(sandbox, '{"plugins":[],"plugins":[]}', "opencode.jsonc")
    mkdirSync(join(sandbox.configDir, "local-plugin"))
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    const dry = args.includes("--dry-run")
    expect(result.status).toBe(1)
    expect(result.output).toContain(`[warn]  ${dry ? "Would keep" : "Kept"} local plugin entry the installer could not identify: "./local-plugin" in "plugins" (line 1) in "opencode.json".`)
    expect(result.output).not.toContain(`${dry ? "Kept" : "Would keep"} local plugin entry`)
    expect(result.output).toContain("The installer leaves local-path entries unchanged.")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("refuses invalid UTF-8 without a fabricated source position", () => {
    const sandbox = createSandbox({ xdg: true })
    writeFileSync(configFile(sandbox), Buffer.from([0x7b, 0xff, 0x7d]))
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(1)
    expect(result.output).toContain("the file is not valid UTF-8")
    expect(result.output).not.toMatch(/at line|column|Failed to parse|OpenCode 2 loads now/)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("refuses an excessively nested document clearly and writes nothing", () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{"note":${"[".repeat(30000)}0${"]".repeat(30000)}}`)
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(1)
    expect(result.output).toContain("too deeply nested to edit safely")
    expect(result.output).not.toMatch(/Operation failed|RangeError|node:internal|installed for OpenCode 2/)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(RUN_MODES)("reports substitutions once after the header and uses the right action tense: %j", ({ args }) => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, env: { ...base.env, KEY: "PRIVATE_PROVIDER_VALUE" } }
    const target = seed(sandbox, '{"plugins":[],"note":"{env:KEY}"}')
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output.split('Substitution "{env:KEY}"')).toHaveLength(2)
    expect(result.output.indexOf("Plugin Installer")).toBeLessThan(result.output.indexOf("Substitution"))
    expect(result.output).not.toContain(sandbox.env.KEY)
    expect(result.output).toContain(args.length ? "Would update" : "Updated")
    if (args.length) expect(result.output).toContain("would load")
    else expect(result.output).not.toMatch(/\b[Ww]ould\b/)
    expectOnly(sandbox, before, args.length ? {} : { [target]: `{"plugins":["${ENTRY}"],"note":"{env:KEY}"}` })
  })

  test("groups entries by file and hides the contents of unrelated plugin entries", () => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, native(["PRIVATE_OTHER_SPEC", { unrecognized: true }, ENTRY]))
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expect(result.output.split('"opencode.json":')).toHaveLength(2)
    expect(result.output).toContain("2 other plugin entries (not Corvus) are left unchanged.")
    expect(result.output).toContain(`"plugins": "${ENTRY}" (line 1, column ${readRaw(target).indexOf(`"${ENTRY}"`) + 1})`)
    expect(result.output).not.toMatch(/PRIVATE_OTHER_SPEC|\("other"\)|Current "plugins"/)
    const rows = result.output.split("\n").filter(line => line.includes('"plugins": "'))
    expect(rows).toHaveLength(1)
    expect(rows[0]).not.toContain(sandbox.root)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("names the final loading entry rather than an intermediate deduplication target", () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, JSON.stringify({ plugin: [old, old, old], plugins: [ENTRY] }, null, 2))
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    const deduplicated = result.output.split("\n").filter(line => line.includes("skipped as a duplicate;"))
    expect(deduplicated).toHaveLength(2)
    for (const line of deduplicated) {
      expect(line).toContain(`"${old}" in "plugin" (line 5) loads`)
      expect(line).not.toContain('in "plugin" (line 4)')
    }
    expect(snapshot(sandbox)).toEqual(before)
  })
})

describe("installer result guidance", () => {
  test("a finish block is followed by an unnumbered start line with no second heading or restart instruction", () => {
    const sandbox = createSandbox({ xdg: true })
    const file = seed(sandbox, native([old]))
    writeFixture(join(sandbox.cwd, "opencode.json"), JSON.stringify({ plugin: [old] }))
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expect(result.output).toContain("To finish:")
    expect(result.output.match(/\d+\. Restart opencode/g)).toHaveLength(1)
    expect(result.output).toContain("\n  2. Restart opencode.\n\n  Then start with @corvus for multi-agent orchestration.\n  Docs: ")
    expect(result.output).not.toMatch(/Next steps:|\d+\. Start with @corvus/)
    expectOnly(sandbox, before, { [file]: native([ENTRY]) })
  })

  test.each(RUN_MODES)("names every repeated conflicting legacy target behind the pin without calling a skipped entry a failed load: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, native([ENTRY]))
    const file = seed(sandbox, JSON.stringify({ plugin: [old, old] }, null, 2), "opencode.jsonc")
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    const steps = result.output.split("To finish:")[1] ?? ""
    for (const line of [3, 4]) expect(steps).toContain(`Delete "${old}" from "plugin" in ${JSON.stringify(file)} (line ${line}).`)
    expect(result.output).toContain('is still configured: skipped as a duplicate;')
    expect(result.output).not.toContain('2 other Corvus entries are still configured but fail as duplicates.')
    expect(snapshot(sandbox)).toEqual(before)
  })
  test.each(["opencode.jsonc", "project"].flatMap(scope => RUN_MODES.map(({ args }) => ({ scope, args }))))("an already-installed pin qualifies a failing duplicate with a warning and an exact cleanup step: %j", ({ scope, args }) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, native([ENTRY]))
    const duplicate = scope === "project" ? join(sandbox.cwd, "opencode.json") : configFile(sandbox, "opencode.jsonc")
    writeFixture(duplicate, `{"plugin":["${old}"]}`)
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output).toContain(`[warn]  "${ENTRY}" is already installed and is the only Corvus entry that loads. The saved pin needs no change.`)
    expect(result.output).toContain('1 other Corvus entry is still configured but fails as a duplicate.')
    expect(result.output).toContain(`Delete "${old}" from "plugin" in ${JSON.stringify(duplicate)} (line 1).`)
    expect(result.output).not.toMatch(/\[ok\]|remains configured/)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(["EACCES", "ENOTDIR", "EMLINK", "EINVAL"].flatMap(code => [[], ["--uninstall", "--force"], ["--migrate", "--force"]].map(args => ({ code, args }))))("filesystem diagnostics explain the errno before its quoted value: %j", ({ code, args }) => {
    const sandbox = createSandbox({ xdg: true })
    const config = seed(sandbox, native([ENTRY]))
    const cli = stageInstaller(sandbox)
    const facade = join(sandbox.root, "installer/bin/fs-facade.mjs")
    writeFixture(facade, readRaw(facade) + `\nconst read = fsFacade.readFileSync; fsFacade.readFileSync = file => { if (file === ${JSON.stringify(config)}) throw Object.assign(new Error('private content'), { code: ${JSON.stringify(code)} }); return read(file); };\n`)
    const before = snapshot(sandbox)
    const result = run(sandbox, args, cli)
    const phrases: Record<string, string> = { EACCES: "permission denied", ENOTDIR: "not a directory", EMLINK: "too many links", EINVAL: "invalid value" }
    expect(result.status).toBe(1)
    expect(result.output).toContain(`${phrases[code]} (${JSON.stringify(code)})`)
    expect(result.output.trimEnd()).toMatch(/refused\. .*then run 'npx corvus-ai@0\.12\.0(?: --uninstall| --migrate)?' again\.$/)
    expect(result.output).not.toContain("private content")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(RUN_MODES)("puts the saved-pin outcome before numbered instructions and dry-run completion: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, `{"plugin":["${old}"],"plugins":["corvus-ai@0.0.1"]}`)
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output).not.toContain('Legacy "plugin" entries')
    expect(result.output).toContain(args.length ? `"${ENTRY}" would be saved` : `Saved "${ENTRY}"`)
    expect(result.output).toContain(`1. Delete "${old}" from "plugin" in ${JSON.stringify(target)} (line 1).`)
    expect(result.output).toContain("2. Restart opencode.")
    expect(result.output.indexOf("To finish:")).toBeGreaterThan(result.output.indexOf(args.length ? "would be saved" : "Saved"))
    if (args.length) {
      expect(result.output.indexOf("Dry run complete.")).toBeGreaterThan(result.output.indexOf("To finish:"))
      expect(snapshot(sandbox)).toEqual(before)
    } else expectOnly(sandbox, before, { [target]: `{"plugin":["${old}"],"plugins":["${ENTRY}"]}` })
  })

  test("names the pin receiver rather than a cleanup-only changed file in the compatibility notice", () => {
    const sandbox = createSandbox({ xdg: true })
    const pin = seed(sandbox, native([ENTRY]))
    const cleanup = seed(sandbox, native([old]), "opencode.jsonc")
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`This installer writes the OpenCode 2 "plugins" key into ${JSON.stringify(pin)}.`)
    expect(result.output).not.toContain(`This installer writes the OpenCode 2 "plugins" key into ${JSON.stringify(cleanup)}.`)
    expectOnly(sandbox, before, { [cleanup]: "{}" })
  })

  test.each([false, true])("a permission-blocked update record refuses identically without writes: dry=%j", dry => {
    const sandbox = createSandbox({ xdg: true })
    COMMIT_INSTALLED.forEach((text, index) => seed(sandbox, text, index ? "opencode.jsonc" : "opencode.json"))
    seedCommitRecord(sandbox, COMMIT_ORIGINAL, COMMIT_INSTALLED)
    const before = snapshot(sandbox)
    chmodSync(sandbox.configDir, 0o500)
    try {
      const result = run(sandbox, dry ? ["--dry-run"] : [])
      expect(result.status).toBe(1)
      expect(result.output).toContain("Cannot clear update record")
      expect(result.output.trimEnd()).toMatch(/Install refused\. No files were changed\..*then run 'npx corvus-ai@0\.12\.0' again\.$/)
      expect(result.output).toContain(`Install refused. No files were changed. Make sure ${JSON.stringify(sandbox.configDir)} is a directory the installer can read and write so it can remove ${JSON.stringify(join(sandbox.configDir, COMMIT_RECORD))}; if the installer did not write that file, or it is not a regular file with a single link, move it out of the directory, then run '${COMMAND}' again.`)
      expect(result.output).not.toMatch(/Not using update record|Ignoring|should be a private file/)
      expect(result.output).not.toMatch(/Would update|To finish:|Dry run complete|already installed and is the only Corvus entry that loads/)
      expect(snapshot(sandbox)).toEqual(before)
    } finally { chmodSync(sandbox.configDir, 0o755) }
  })

  test.each([false, true])("a config directory that cannot be listed refuses with a directory-access remedy and no removal instruction: dry=%j", dry => {
    const sandbox = createSandbox({ xdg: true })
    COMMIT_INSTALLED.forEach((text, index) => seed(sandbox, text, index ? "opencode.jsonc" : "opencode.json"))
    seedCommitRecord(sandbox, COMMIT_ORIGINAL, COMMIT_INSTALLED)
    const before = snapshot(sandbox)
    chmodSync(sandbox.configDir, 0o300)
    const result = (() => { try { return run(sandbox, dry ? ["--dry-run"] : []) } finally { chmodSync(sandbox.configDir, 0o755) } })()
    expect(result.status).toBe(1)
    expect(result.output).toContain(`[error] Cannot clear update record at ${JSON.stringify(sandbox.configDir)}.`)
    expect(result.output.trimEnd().endsWith(`Install refused. No files were changed. Make sure ${JSON.stringify(sandbox.configDir)} is a directory the installer can read and write, then run '${COMMAND}' again.`)).toBe(true)
    expect(result.output).not.toMatch(/so it can remove|move it out|Not using update record|Cleared (?:that|its)/)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each([1, 2].flatMap(count => RUN_MODES.map(({ args }) => ({ count, args }))))("leftover partial update records with no record beside them are named as such when cleared or planned: %j", ({ count, args }) => {
    const sandbox = createSandbox({ xdg: true })
    const file = seed(sandbox, native([old]))
    const partials = ["0", "1"].slice(0, count).map(digit => join(sandbox.configDir, `${COMMIT_RECORD}.${digit}1234567-89ab-4cde-8fab-0123456789ab.tmp`))
    partials.forEach(partial => writeFixture(partial, '{"version"'))
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    const subject = `${count === 1 ? "a leftover partial update record" : "leftover partial update records"} from the config directory`
    expect(result.output).toContain(args.length ? `[info]  A real run first clears ${subject}; config files are not changed by that.`
      : `[info]  Cleared ${subject}. Config files were not changed by this.`)
    expect(result.output).not.toMatch(/Not using update record|that record|its update record/)
    const expected = { ...before }
    if (!args.length) {
      expected[relative(sandbox.root, file)] = `file:${Buffer.from(native([ENTRY])).toString("base64")}`
      partials.forEach(partial => delete expected[relative(sandbox.root, partial)])
    }
    expect(snapshot(sandbox)).toEqual(expected)
  })

  test.each(RUN_MODES)("unresolved saved results have adjacent reason lines but no speculative fix: %j", ({ args }) => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, env: { ...base.env, OPENCODE_CONFIG_CONTENT: "PRIVATE_CONTENT" } }
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output.indexOf("Sources not inspected:")).toBeGreaterThan(result.output.indexOf("Config directory:"))
    expect(result.output).toMatch(/\n\n\[warn\]  .*cannot be determined\.\n\[warn\]    What .*cannot be determined because OPENCODE_CONFIG_CONTENT is set, and the installer does not read it\./)
    expect(result.output).not.toMatch(/To finish:|PRIVATE_CONTENT|installed for OpenCode 2/)
    if (args.length) expect(snapshot(sandbox)).toEqual(before)
    else expectOnly(sandbox, before, { [configFile(sandbox)]: `{\n  "plugins": ["${ENTRY}"]\n}\n` })
  })
})
