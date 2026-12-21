import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, join, relative } from "node:path"
import jsonc from "jsonc-parser"
import {
  ENTRY, RUN_MODES, EVERY_FLOW, LOAD_CLAUSE, DUPLICATE, FINISH, SCOPE_LINE, resultLine, FORMER_RECORD, FORMER_RECORD_TEMPORARY, COMMIT_ORIGINAL, COMMIT_INSTALLED, COMMIT_UNINSTALLED, killedCommitCases, plantFormerRecord, backupOf, backupLines, backupReports, runPrinted, runWithUmask, runKilledAtCall, runFailingAtCall, decorate, attributesOf, ATTRIBUTE_TOOLS, stateOf, cleanupSandboxes, configFile, createSandbox, readRaw, run, seed,
  snapshot, writeFixture, stageInstaller, localPluginFixture, interruptMigration, copyPackaged, MIGRATION_FOLDER, COMMAND, ROOT, type Sandbox,
} from "./fixtures/installer-sandbox"

afterEach(cleanupSandboxes)

const old = "corvus-ai@0.11.2"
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
    expect(result.output).toContain(resultLine("saved", "opencode.jsonc"))
    expectOnly(sandbox, before, { [target]: next })
    expect(parsed(target).plugins).toContainEqual(text.includes('"package"')
      ? { package: ENTRY, options: { nested: [[1, 2], "]"], enabled: false } } : ENTRY)
  })

  test.each([
    [native([old]), null, native([ENTRY]), null],
    [null, native([old]), null, native([ENTRY])],
    [native([old, "corvus-ai"]), native([old]), native([ENTRY]), native([])],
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
      expect(result.output).toContain(DUPLICATE)
      expect(result.output).toContain(`[warn]  Saved "${ENTRY}" in "opencode.jsonc", but OpenCode 2 is expected to load`)
      expect(result.output).not.toContain(LOAD_CLAUSE)
    } else expect(result.output).toContain(resultLine("saved", nextSecond?.includes(ENTRY) ? "opencode.jsonc" : "opencode.json"))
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
    expect(result.output).toContain(": expected to load.")
    expect(result.output).toContain(DUPLICATE)
    expect(result.output).toContain(`Delete "${old}" from "plugin" in ${JSON.stringify(target)}`)
    for (const spec of [old, "corvus-ai@latest", "corvus-ai"]) expect(result.output.split(FINISH)[1]).toContain(`Delete "${spec}" from "plugin" in ${JSON.stringify(target)} (line 1).`)
    expect(result.output.indexOf("OpenCode 2 loads now")).toBeLessThan(result.output.indexOf(args.length ? "OpenCode 2 would load after this change" : "OpenCode 2 loads after saving"))
    expect(result.output).not.toContain(LOAD_CLAUSE)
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
    expect(result.output).not.toContain(LOAD_CLAUSE)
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
    expect(predicted).toContain(DUPLICATE)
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
    expect(result.output.split(FINISH)[1]).toContain(`Check whether ${escaped}`)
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
    expect(result.output).toContain(DUPLICATE)
    expect(result.output.split(FINISH)[1]).toContain(`${JSON.stringify(spec)} from ${JSON.stringify(key)} in ${JSON.stringify(file)} (line 1).`)
    expect(result.output).not.toMatch(/\[ok\]|rm (?:-rf )?--|local plugin code must not execute/)
    if (scope === "global") expect(result.output).toContain(`${args.length ? "Would save" : "Saved"} "${ENTRY}" in "opencode.json", but OpenCode 2 is expected to load`)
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
    expect(result.output).toContain(DUPLICATE)
    expect(result.output.split(FINISH)[1]).toContain(`Remove ${JSON.stringify(spec)} from "plugins" in ${JSON.stringify(file)} (line 1).`)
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
    expect(result.output).toContain(`[ok]    ${resultLine()}`)
    expect(result.output).not.toMatch(/could not identify|Duplicate plugin ID|To finish/)
    expect(result.output.split(SCOPE_LINE)).toHaveLength(2)
    expect(result.output).toContain(kind === "configured file" ? "expected to be ignored: the path is a file, and OpenCode requires a directory" : "1 other plugin entry (not named corvus-ai) is left unchanged.")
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
    expect(result.output.split(FINISH)[1]).toContain(`Check whether ${JSON.stringify(spec)} in "plugin" (line 1) in ${JSON.stringify(kind === "substitution" ? file : "opencode.json")} is Corvus`)
    expect(result.output).toContain("remove that config entry or accept that it may load instead")
    expect(result.output).not.toMatch(/\[ok\]|it is expected to load\.|PRIVATE_MANIFEST_CONTENT|rm (?:-rf )?--/)
    expectOnly(sandbox, before, args.length ? {} : { [target]: kind === "substitution" ? native([ENTRY]) : text.replace(old, ENTRY) })
  })
})

describe("files named like former installer bookkeeping", () => {
  const flows = [[], ["--uninstall", "--force"], ["--migrate", "--force"]].flatMap(args => [args, [...args, "--dry-run"]])
  const uuid = "01234567-89ab-4cde-8fab-0123456789ab"
  const kinds = ["record", "text", "directory", "link", "config-link", "temporaries", "temporary-referent", "external-target"]
  const plant = (sandbox: Sandbox, kind: string): { written: string[] } => {
    const files = [configFile(sandbox), configFile(sandbox, "opencode.jsonc")]
    const record = join(sandbox.configDir, FORMER_RECORD)
    const written = [...files]
    const foreign: string[] = []
    files.forEach((file, index) => writeFixture(file, COMMIT_ORIGINAL[index]!))
    writeFixture(join(sandbox.configDir, FORMER_RECORD_TEMPORARY), "user draft")
    if (["record", "temporaries", "external-target"].includes(kind)) plantFormerRecord(sandbox)
    if (kind === "text") writeFixture(record, "user notes, not JSON")
    if (kind === "directory") writeFixture(join(record, "keep"), "user content")
    if (kind === "link") {
      writeFixture(join(sandbox.root, "private/keep.json"), "PRIVATE_REFERENT")
      symlinkSync(join(sandbox.root, "private/keep.json"), record)
    }
    if (kind === "config-link") {
      rmSync(files[0]!)
      writeFixture(record, COMMIT_ORIGINAL[0])
      symlinkSync(FORMER_RECORD, files[0]!)
      written[0] = record
    }
    if (kind === "temporaries") {
      for (const name of ["opencode.json", "opencode.jsonc"]) foreign.push(join(sandbox.configDir, `.${name}.corvus-${uuid}.tmp`))
    }
    if (kind === "temporary-referent") {
      written[1] = join(sandbox.configDir, `.opencode.json.corvus-${uuid}.tmp`)
      rmSync(files[1]!)
      writeFixture(written[1], COMMIT_ORIGINAL[1])
      symlinkSync(basename(written[1]), files[1]!)
    }
    if (kind === "external-target") {
      written[0] = join(sandbox.root, "dotfiles/opencode.json")
      rmSync(files[0]!)
      writeFixture(written[0], COMMIT_ORIGINAL[0])
      symlinkSync(written[0], files[0]!)
      foreign.push(join(sandbox.root, `dotfiles/.opencode.json.corvus-${uuid}.tmp`))
    }
    for (const file of foreign) writeFixture(file, "user content")
    return { written }
  }

  test.each(kinds.flatMap(kind => flows.map(args => ({ kind, args }))))("are left byte-identical with config links intact, and nothing is reported as left over, cleared or removed: %j", ({ kind, args }) => {
    const sandbox = createSandbox({ xdg: true })
    const { written } = plant(sandbox, kind)
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output).not.toMatch(/update record|[Cc]leared|[Ll]eftover|temporary|interrupted|A real run|Not using|earlier config|PRIVATE_REFERENT|user (?:notes|draft|content)|rm (?:-rf )?-- /)
    expect(result.output).not.toContain(FORMER_RECORD_TEMPORARY)
    if (!["config-link"].includes(kind)) expect(result.output).not.toContain(FORMER_RECORD)
    if (kind !== "temporary-referent") expect(result.output).not.toContain(".tmp")
    const next = args.includes("--uninstall") ? COMMIT_UNINSTALLED : COMMIT_INSTALLED
    if (args.includes("--dry-run")) expect(snapshot(sandbox)).toEqual(before)
    else {
      expectOnly(sandbox, before, Object.fromEntries(written.map((file, index) => [file, next[index]!])))
      expect(result.output).toContain(args.includes("--uninstall") ? "No inspected config file is expected to load Corvus." : resultLine())
    }
  })

  test.each([[], ["--uninstall", "--force"], ["--migrate", "--force"]])("no filesystem call names a file carrying the former record name: %j", (...args: string[]) => {
    const sandbox = createSandbox({ xdg: true })
    const { written } = plant(sandbox, "record")
    const cli = stageInstaller(sandbox)
    const facade = join(sandbox.root, "installer/bin/fs-facade.mjs")
    writeFixture(facade, readRaw(facade) + `\nfor (const method of Object.keys(fsFacade)) { const real = fsFacade[method]; fsFacade[method] = (...args) => { if (args.some(arg => typeof arg === 'string' && arg.includes('${FORMER_RECORD}'))) { process.stderr.write('NAMED ' + method + '\\n'); process.exit(97); } return real(...args); }; }\n`)
    const before = snapshot(sandbox)
    const result = run(sandbox, args, cli)
    expect(result.output).not.toContain("NAMED")
    expect(result.status).toBe(0)
    const next = args.includes("--uninstall") ? COMMIT_UNINSTALLED : COMMIT_INSTALLED
    expectOnly(sandbox, before, Object.fromEntries(written.map((file, index) => [file, next[index]!])))
  })

  test.each(flows)("a migration folder left by an interrupted run is reported whatever else the config directory holds: %j", (...args: string[]) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, native([old]))
    copyPackaged(sandbox, ["agent/corvus-review.md"])
    const staging = interruptMigration(sandbox)
    writeFixture(join(sandbox.configDir, FORMER_RECORD, "keep"), "user content")
    writeFixture(join(sandbox.configDir, FORMER_RECORD_TEMPORARY), "user draft")
    const planted = (): [string, string][] => Object.entries(snapshot(sandbox)).filter(([name]) => name.includes(FORMER_RECORD))
    const before = planted()
    expect(before.length).toBe(3)
    const result = run(sandbox, args)
    expect(result.status).toBe(args.includes("--migrate") ? 1 : 0)
    expect(result.output).toContain(`[warn]  The migration folder ${JSON.stringify(staging)} exists; an earlier migration may have been interrupted. This run leaves it as found. It holds 1 entry, listed as found:`)
    expect(result.output).toContain('[warn]    "agent/corvus-review.md": file, identical to the packaged agent')
    expect(readRaw(join(staging, "agent/corvus-review.md"))).toBe(readRaw(join(ROOT, "agent/corvus-review.md")))
    expect(existsSync(join(sandbox.configDir, "agent/corvus-review.md"))).toBe(false)
    expect(result.output).not.toMatch(/update record|[Cc]leared|user (?:draft|content)/)
    expect(result.output).not.toContain(FORMER_RECORD)
    expect(planted()).toEqual(before)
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
})

describe("interrupted state on refused installs", () => {
  const reportsBeforeRefusal = (output: string): string[] => {
    const lines = output.split("\n")
    return lines.slice(0, lines.findIndex(line => line.startsWith("[error]"))).filter(line => /^\[(?:warn|info)\]/.test(line))
  }
  const deleteCommands = (output: string): string[] => output.split("\n").map(line => line.replace(/^\[\w+\]\s+/, "")).filter(line => /^rm (?:-rf )?-- /.test(line))

  test.each(RUN_MODES)("a refused install reports a migration folder as a refused migration preview does and changes nothing: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const staging = join(sandbox.configDir, MIGRATION_FOLDER)
    writeFixture(join(staging, "agent/corvus-review.md"), "personal edit of a set-aside agent")
    seed(sandbox, '{"plugins": [')
    const before = snapshot(sandbox)
    const reference = run(sandbox, ["--migrate", "--force", "--dry-run"])
    const result = run(sandbox, args)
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
    expect(result.output).toMatch(/\[error\] Failed to parse .* at line 1, column 14\.\n\[error\] Install refused\. No files were changed\./)
    expect(deleteCommands(result.output)).toEqual([])
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(RUN_MODES)("an install reports a backup name that is taken before a config it cannot parse, as a migration does, and changes nothing: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const config = seed(sandbox, '{"plugins": [')
    writeFixture(backupOf(config), "PRIVATE_CONFIG_COPY")
    const before = snapshot(sandbox)
    const reference = run(sandbox, ["--migrate", "--force", ...args])
    const result = run(sandbox, args)
    expect(reference.status).toBe(1)
    expect(reference.output).toContain("[error] Migration refused. No files were changed.")
    expect(result.status).toBe(1)
    expect(reportsBeforeRefusal(result.output)).toEqual(reportsBeforeRefusal(reference.output))
    expect(reportsBeforeRefusal(result.output)[0]).toBe(`[warn]  The name the installer uses for the backup of ${JSON.stringify(config)} is taken: ${JSON.stringify(backupOf(config))}.`)
    expect(result.output).toContain(`[error] Install refused. No files were changed. Resolve ${JSON.stringify(backupOf(config))} as described above, then run '${COMMAND}' again.`)
    expect(result.output).not.toMatch(/Failed to parse|PRIVATE_CONFIG_COPY/)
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
        expect(result.output).not.toContain(LOAD_CLAUSE)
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
    expect(result.output).not.toMatch(/it is expected to load\.|: expected to load\.|would load/)
  })

  test.each(["PRIVATE_PROVIDER_VALUE", ""])("qualifies a matching environment evaluation without displaying its value: %j", (value) => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, env: { ...base.env, KEY: value } }
    const target = seed(sandbox, `{"plugins":["${old}"],"note":"{env:KEY}"}`)
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expect(result.output).toContain(resultLine())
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
    expect(result.output).toContain(`[warn]  Saved "${ENTRY}" in "opencode.json", but what loads cannot be determined.`)
    expect(result.output).toContain('substitution "{env:MISSING}"')
    expect(result.output).not.toContain(LOAD_CLAUSE)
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
            expect(result.output).toContain(`[warn]  Saved "${ENTRY}" in "opencode.json", but the pin is not expected to load.`)
            expect(result.output).toContain(`disabled by "${selector}" in "plugins" (line 1)${across ? ' in "opencode.jsonc"' : ""}`)
            expect(result.output).toContain(`${JSON.stringify(across ? "opencode.jsonc" : "opencode.json")}:`)
            expect(result.output).not.toContain(LOAD_CLAUSE)
          } else expect(result.output).toContain(resultLine("saved", across && ending === "later-load" ? "opencode.jsonc" : "opencode.json"))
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
    expect(result.output).toContain(resultLine())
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
    expect(result.output).not.toContain(LOAD_CLAUSE)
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
      expect(result.output).toContain(`Could not save ${JSON.stringify(configFile(sandbox))} while making its backup (permission denied ("EACCES")).`)
      expect(result.output).toContain("No files were changed.")
      expect(result.output).not.toContain(LOAD_CLAUSE)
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
    if (name === "HOME" || value.length) {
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
    expect(result.output).not.toMatch(/PRIVATE_FILE_VALUE|PRIVATE_INLINE_VALUE|it is expected to load\./)
    expect(result.output).toContain(`[warn]  Saved "${ENTRY}" in "opencode.json", but what loads cannot be determined.`)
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
    expect(result.output).toContain(DUPLICATE)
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
      expect(result.output).not.toContain(LOAD_CLAUSE)
      expect(result.output).toContain(`[warn]  Saved "${ENTRY}" in "opencode.json", but what loads cannot be determined.`)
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
    expect(result.output).toContain(resultLine())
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
    expect(result.output).not.toContain(LOAD_CLAUSE)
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
    expect(result.output).toContain(DUPLICATE)
    expect(result.output).toContain("Dry run complete. No files were changed.")
    expect(result.output).not.toContain(LOAD_CLAUSE)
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
    expect(result.output).not.toMatch(/Operation failed|RangeError|node:internal|it is expected to load\./)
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
    if (args.length) expect(result.output).toContain("OpenCode 2 would load after this change (predicted):")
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
    expect(result.output).toContain("2 other plugin entries (not named corvus-ai) are left unchanged.")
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
      expect(line).toContain(`expected to be skipped as a duplicate; "${old}" in "plugin" (line 5) is expected to load`)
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
    expect(result.output).toContain(FINISH)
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
    const steps = result.output.split(FINISH)[1] ?? ""
    for (const line of [3, 4]) expect(steps).toContain(`Delete "${old}" from "plugin" in ${JSON.stringify(file)} (line ${line}).`)
    expect(result.output).toContain('is still configured: expected to be skipped as a duplicate;')
    expect(result.output).not.toContain('still configured and expected to fail as')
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
    expect(result.output).toContain(`[warn]  ${resultLine("kept")} The saved pin needs no change.`)
    expect(result.output).toContain('1 other Corvus entry is still configured and expected to fail as a duplicate.')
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
    expect(result.output).toContain(`${args.length ? "Would save" : "Saved"} "${ENTRY}" in "opencode.json", but OpenCode 2 is expected to load "${old}" from the "plugin" key instead.`)
    expect(result.output).toContain(`1. Delete "${old}" from "plugin" in ${JSON.stringify(target)} (line 1).`)
    expect(result.output).toContain("2. Restart opencode.")
    expect(result.output.indexOf(FINISH)).toBeGreaterThan(result.output.indexOf(args.length ? "Would save" : "Saved"))
    if (args.length) {
      expect(result.output.indexOf("Dry run complete.")).toBeGreaterThan(result.output.indexOf(FINISH))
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
    expectOnly(sandbox, before, { [cleanup]: native([]) })
  })

  test.each([0o500, 0o300].flatMap(mode => RUN_MODES.map(({ args }) => ({ mode, args }))))("a restricted config directory needs no write when the pin is already saved, whatever else it holds: %j", ({ mode, args }) => {
    const sandbox = createSandbox({ xdg: true })
    COMMIT_INSTALLED.forEach((text, index) => seed(sandbox, text, index ? "opencode.jsonc" : "opencode.json"))
    plantFormerRecord(sandbox)
    writeFixture(join(sandbox.configDir, FORMER_RECORD_TEMPORARY), "user draft")
    const before = snapshot(sandbox)
    chmodSync(sandbox.configDir, mode)
    const result = (() => { try { return run(sandbox, args) } finally { chmodSync(sandbox.configDir, 0o755) } })()
    expect(result.status).toBe(0)
    expect(result.output).toContain(`${resultLine("kept")} Nothing to change.`)
    expect(result.output).not.toMatch(/update record|[Cc]leared|refused|so it can remove|move it out|Cannot inspect|temporary/)
    expect(result.output).not.toContain(FORMER_RECORD)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(RUN_MODES)("unresolved saved results have adjacent reason lines but no speculative fix: %j", ({ args }) => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, env: { ...base.env, OPENCODE_CONFIG_CONTENT: "PRIVATE_CONTENT" } }
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output.indexOf("Sources not inspected:")).toBeGreaterThan(result.output.indexOf("Config directory:"))
    expect(result.output).toMatch(/\n\n\[warn\]  .*cannot be determined\.\n\[warn\]    What .*cannot be determined because OPENCODE_CONFIG_CONTENT is set, and the installer does not read it\./)
    expect(result.output).not.toMatch(/To finish|PRIVATE_CONTENT|it is expected to load\./)
    if (args.length) expect(snapshot(sandbox)).toEqual(before)
    else expectOnly(sandbox, before, { [configFile(sandbox)]: `{\n  "plugins": ["${ENTRY}"]\n}\n` })
  })
})

describe("installer predictions and what they rest on", () => {
  const FACT = /installed for OpenCode|is installed|already installed|only Corvus entry that loads|: loads\.|: would load\.|loads instead|fails \(Duplicate|would fail|the host ignores|\(not Corvus\)/
  const projectLine = (name: string): string => `[info]  Project config files are left out: ${name} is set in the environment the installer ran in; OpenCode may start in a different environment.`

  test.each([null, [], "text"].flatMap(options => ["ignored first", "ignored last"].flatMap(order => RUN_MODES.map(({ args }) => ({ options, order, args })))))("keeps the entry the host loads and leaves an object with non-object options as written: %j", ({ options, order, args }) => {
    const sandbox = createSandbox({ xdg: true })
    const ignored = JSON.stringify({ package: old, options })
    const entries = (spec: string): string => `{"plugins":[${order === "ignored first" ? `${ignored},"${spec}"` : `"${spec}",${ignored}`}]}`
    const target = seed(sandbox, entries(old))
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output.split(`"plugins": "${old}" (line 1, column ${entries(old).indexOf(ignored) + 1}): malformed Corvus entry; expected to be ignored; left unchanged.`)).toHaveLength(3)
    expect(result.output).toContain(args.length ? `[info]  ${resultLine("planned")}` : `[ok]    ${resultLine()}`)
    expect(result.output).not.toMatch(/not expected to load|To finish/)
    expect(result.output).not.toMatch(FACT)
    expectOnly(sandbox, before, args.length ? {} : { [target]: entries(ENTRY) })
    if (!args.length) expect((parsed(target).plugins as unknown[]).filter(entry => entry === ENTRY)).toHaveLength(1)
  })

  test("appends the pin beside an ignored object when no entry the host loads exists", () => {
    const sandbox = createSandbox({ xdg: true })
    const ignored = `{"package":"${ENTRY}","options":null}`
    const target = seed(sandbox, `{"plugins":[${ignored}]}`)
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`[ok]    ${resultLine()}`)
    expectOnly(sandbox, before, { [target]: `{"plugins":[${ignored}, "${ENTRY}"]}` })
  })

  const outcome = (output: string, token: string, root: string): string[] => output.replaceAll(root, "<root>").replaceAll(token, "<token>").split("\n")
    .filter(line => /^\[(?:ok|warn|error)\]/.test(line)).map(line => line.replace(/^(\[error\] Migration refused\. No files were changed\.).*/, "$1"))
  const outside = [
    { name: "a block comment", text: (spec: string) => `{\n  "plugins": [\n    "${spec}" /* {file:close.txt} , "-corvus" /* */\n  ]\n}\n`, removed: '{\n  "plugins": [\n     /* {file:close.txt} , "-corvus" /* */\n  ]\n}\n' },
    { name: "a line comment", text: (spec: string) => `{\n  "plugins": [\n    "${spec}" // {file:close.txt}\n  ]\n}\n`, removed: '{\n  "plugins": [\n     // {file:close.txt}\n  ]\n}\n' },
  ]
  test.each(outside.flatMap(({ name, text, removed }) => EVERY_FLOW.map(({ args }) => ({ name, args, text, removed }))))("treats a file token in $name as unresolved, as its environment twin: $args", ({ args, text, removed }) => {
    const twin = createSandbox({ xdg: true })
    seed(twin, text(old).replace("{file:close.txt}", "{env:UNSET_TWIN}"))
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, text(old))
    writeFixture(join(sandbox.configDir, "close.txt"), "PRIVATE_FILE_VALUE */")
    for (const box of [sandbox, twin]) if (args.includes("--migrate")) copyPackaged(box, ["agent/corvus.md", "skill/corvus-phase-7"])
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    const twinResult = run(twin, args)
    const migrate = args.includes("--migrate")
    expect(result.status).toBe(migrate ? 1 : 0)
    expect(twinResult.status).toBe(result.status)
    expect(outcome(result.output, "{file:close.txt}", sandbox.root)).toEqual(outcome(twinResult.output, "{env:UNSET_TWIN}", twin.root))
    expect(result.output).not.toMatch(/PRIVATE_FILE_VALUE|\[ok\]|it is expected to load\.|: expected to load\.|No inspected config file is expected to load Corvus/)
    expect(result.output).toContain('substitution "{file:close.txt}"')
    if (migrate) {
      expect(result.output).toContain(`[error] Cannot migrate ${JSON.stringify(target)} at line 3, column ${text(old).split("\n")[2]!.indexOf("{file:") + 1}: substitution "{file:close.txt}" leaves global plugin effects unresolved.`)
      expect(result.output.trimEnd().endsWith(`Migration refused. No files were changed. Remove each "{file:...}" substitution named above, or move it into a string value, then run '${COMMAND} --migrate' again.`)).toBe(true)
      expect(result.output).not.toMatch(/Removed \d+ manual-install|Updated |Would update/)
    } else if (args.includes("--uninstall")) {
      expect(result.output).toContain(`[warn]  ${args.includes("--dry-run") ? "Would remove" : "Removed"} 1 Corvus entry from "opencode.json".`)
    } else {
      expect(result.output).toContain(`[warn]  ${args.length ? "Would save" : "Saved"} "${ENTRY}" in "opencode.json", but what loads cannot be determined.`)
    }
    expectOnly(sandbox, before, migrate || args.includes("--dry-run") ? {} : { [target]: args.includes("--uninstall") ? removed : text(ENTRY) })
  })

  test.each(EVERY_FLOW)("a file token inside an unrelated string value leaves the prediction resolved: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const text = (plugins: string): string => `{"username":"{file:./name.txt}",${plugins}"provider":{"key":"{file:~/.key}"}}`
    const target = seed(sandbox, text(`"plugins":["${old}"],`))
    const items = args.includes("--migrate") ? copyPackaged(sandbox, ["agent/corvus.md"]) : []
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output).not.toMatch(/cannot be determined|unresolved|Migration refused/)
    const dry = args.includes("--dry-run")
    if (args.includes("--uninstall")) expect(result.output).toContain(`${dry ? "[info]  Would remove" : "[ok]    Removed"} 1 Corvus entry from "opencode.json". No inspected config file is expected to load Corvus.`)
    else expect(result.output).toContain(`${dry ? `[info]  ${resultLine("planned")}` : `[ok]    ${resultLine()}`}${items.length ? ` The manual install ${dry ? "would be" : "is"} removed.` : ""}`)
    if (dry) expect(snapshot(sandbox)).toEqual(before)
    else {
      for (const item of items) expect(existsSync(item)).toBe(false)
      expect(readRaw(target)).toBe(text(args.includes("--uninstall") ? "" : `"plugins":["${ENTRY}"],`))
    }
  })

  const flags = [["OPENCODE_DISABLE_PROJECT_CONFIG", "1"], ["OPENCODE_DISABLE_PROJECT_CONFIG", "true"], ["OPENCODE_CONFIG_PROJECT_DISABLE", "true"], ["OPENCODE_CONFIG_PROJECT_DISABLE", "TRUE"]] as const
  test.each([null, ...flags].flatMap(flag => ["project disables", "project re-enables"].map(direction => ({ flag, direction }))))("leaves project configs out of the prediction only when a discovery variable disables them: %j", ({ flag, direction }) => {
    const base = createSandbox({ xdg: true })
    const sandbox = flag ? { ...base, env: { ...base.env, [flag[0]]: flag[1] } } : base
    const disables = direction === "project disables"
    seed(sandbox, native(disables ? [ENTRY] : [ENTRY, "-corvus"]))
    const project = join(sandbox.cwd, "opencode.json")
    writeFixture(project, native(disables ? ["-corvus"] : ["corvus"]))
    const before = snapshot(sandbox)
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    const loads = flag ? disables : !disables
    expect(result.output).toContain(loads ? `[ok]    ${resultLine("kept")} Nothing to change.` : `[warn]  "${ENTRY}" is already saved in "opencode.json", but the pin is not expected to load. Nothing was written.`)
    expect(result.output.split("Project config files are left out")).toHaveLength(flag ? 2 : 1)
    if (flag) expect(result.output).toContain(projectLine(flag[0]))
    expect(result.output.includes(JSON.stringify(project))).toBe(!flag)
    expect(snapshot(sandbox)).toEqual(before)
  })

  const unaccepted: Record<string, string>[] = [{ OPENCODE_DISABLE_PROJECT_CONFIG: "0" }, { OPENCODE_DISABLE_PROJECT_CONFIG: "yes" }, { OPENCODE_CONFIG_PROJECT_DISABLE: "false", OPENCODE_DISABLE_PROJECT_CONFIG: "1" }, { OPENCODE_CONFIG_PROJECT_DISABLE: "", OPENCODE_DISABLE_PROJECT_CONFIG: "true" }]
  test.each(unaccepted)("keeps project configs in the prediction for values the host does not accept: %j", env => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, env: { ...base.env, ...env } }
    seed(sandbox, native([ENTRY]))
    const project = join(sandbox.cwd, "opencode.json")
    writeFixture(project, native(["-corvus"]))
    const result = run(sandbox, [])
    expect(result.status).toBe(0)
    expect(result.output).toContain("but the pin is not expected to load.")
    expect(result.output).toContain(`${JSON.stringify(project)} (project file; not edited by the installer):`)
    expect(result.output).not.toContain("Project config files are left out")
  })

  test.each(EVERY_FLOW)("says once that project configs are left out, and reads none of them for the prediction: %j", ({ args }) => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, env: { ...base.env, OPENCODE_DISABLE_PROJECT_CONFIG: "1" } }
    seed(sandbox, native([old]))
    writeFixture(join(sandbox.cwd, "opencode.json"), '{"plugins": [PRIVATE_PROJECT_TEXT')
    writeFixture(join(sandbox.cwd, ".opencode/opencode.jsonc"), native([old, "-corvus"]))
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output.split(projectLine("OPENCODE_DISABLE_PROJECT_CONFIG"))).toHaveLength(2)
    expect(result.output).not.toMatch(/project file; not edited|Project files keep|Failed to parse|cannot be determined|PRIVATE_PROJECT_TEXT/)
    expect(readRaw(join(sandbox.cwd, "opencode.json"))).toBe('{"plugins": [PRIVATE_PROJECT_TEXT')
  })

  test.each(RUN_MODES)("words a result that rests on a package name as a prediction, with the scope stated once: %j", ({ args }) => {
    for (const name of ["another-plugin", "corvus-ai"]) {
      const sandbox = createSandbox({ xdg: true })
      const file = configFile(sandbox)
      const { spec } = localPluginFixture(sandbox, file, "absolute", name)
      seed(sandbox, native([spec, old]))
      const before = snapshot(sandbox)
      const result = run(sandbox, args)
      expect(result.status).toBe(0)
      expect(result.output.split(SCOPE_LINE)).toHaveLength(2)
      expect(result.output.indexOf(SCOPE_LINE)).toBeLessThan(result.output.indexOf("OpenCode 2 loads now (predicted from the files inspected):"))
      expect(result.output).not.toMatch(FACT)
      if (name === "corvus-ai") {
        expect(result.output).toContain(`${JSON.stringify(spec)}): expected to load; the installer never edits or removes local-path entries.`)
        expect(result.output).toContain(`${DUPLICATE}; ${JSON.stringify(spec)} in "plugins" (line 1) is expected to load instead.`)
        expect(result.output).toContain(`[warn]  ${args.length ? "Would save" : "Saved"} "${ENTRY}" in "opencode.json", but OpenCode 2 is expected to load ${JSON.stringify(spec)} from the "plugins" key instead.`)
        expect(result.output).toContain(`\n  ${FINISH}\n  1. Remove ${JSON.stringify(spec)} from "plugins"`)
      } else {
        expect(result.output).toContain("1 other plugin entry (not named corvus-ai) is left unchanged.")
        expect(result.output).toContain(args.length ? `[info]  ${resultLine("planned")}` : `[ok]    ${resultLine()}`)
        expect(result.output).not.toContain("To finish")
      }
      expectOnly(sandbox, before, args.length ? {} : { [file]: native([spec, ENTRY]) })
    }
  })
})

describe("a backup left beside a config by an interrupted write", () => {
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
    const name = args.includes("--uninstall") ? "Uninstall" : args.includes("--migrate") ? "Migration" : "Install"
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
        ...(identical ? [] : ["To go back to the backup, copy its bytes onto the config file in place, then delete the backup:", `cat -- '${backup}' > '${file}' && rm -- '${backup}'`]),
      ])
    })
    expect(result.output.trimEnd().split("\n").at(-1)).toBe(`[error] ${name} refused. No files were changed. Resolve ${JSON.stringify(expected[0]!.backup)} as described above, then run '${COMMAND}${args.includes("--uninstall") ? " --uninstall" : args.includes("--migrate") ? " --migrate" : ""}' again.`)
    expect(result.output).not.toMatch(/corvus-ai@0\.11\.2|"note"|Failed to parse|hard link|temporary/)
  })

  test.each(points.flatMap(row => (["keep", "restore"] as const).map(choice => ({ ...row, choice }))))("after a kill $name, the printed command to $choice does what its label says and the next run proceeds", ({ point, documents, backups, choice }) => {
    const { sandbox, files } = interrupt(point)
    for (let round = 0; round < 2; round++) {
      const [report] = backupReports(run(sandbox, [...flow, "--dry-run"]).output)
      if (!report) break
      const index = files.map(backupOf).indexOf(report.backup)
      const command = choice === "restore" ? report.restore ?? report.keep : report.keep
      expect(report.restore === undefined).toBe(backups[index] === documents[index])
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
    else expect(files.map(readRaw)).toEqual(readRaw(files[0]!) === "" ? ["", to[1]] : [...to])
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
    expect(reports[0]!.restore).toBe(`cat -- '${backupOf(physical)}' > '${physical}' && rm -- '${backupOf(physical)}'`)
    expect(snapshot(sandbox)).toEqual(before)
  })
})

describe("what an in-place config write keeps", () => {
  const flows: readonly { name: string; args: readonly string[]; next: string }[] = [
    { name: "install", args: [], next: native([ENTRY]) },
    { name: "uninstall", args: ["--uninstall", "--force"], next: "{}" },
    { name: "migrate", args: ["--migrate", "--force"], next: native([ENTRY]) },
  ]
  const prepare = (name: string) => {
    const sandbox = createSandbox({ xdg: true })
    const config = seed(sandbox, native([old]))
    chmodSync(config, 0o640)
    decorate(config)
    const item = name === "migrate" ? copyPackaged(sandbox, ["agent/corvus-review.md"])[0] : undefined
    return { sandbox, config, item }
  }

  test.skipIf(!ATTRIBUTE_TOOLS)("the fixture gives a config an access-control entry and an extended attribute where the platform has the tools", () => {
    const { config } = prepare("install")
    expect(attributesOf(config)).toMatch(/everyone allow read/)
    expect(attributesOf(config)).toMatch(/user\.corvus\.test[\s\S]*kept value/)
  })

  test.each(flows)("$name rewrites a config with its own group, access-control entry and extended attribute in the same file and keeps them, with no backup left", ({ name, args, next }) => {
    const { sandbox, config, item } = prepare(name)
    const attributes = attributesOf(config)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(readRaw(config)).toBe(next)
    expect(attributesOf(config)).toBe(attributes)
    expect(lstatSync(config).mode & 0o7777).toBe(0o640)
    expect(readdirSync(sandbox.configDir)).toEqual(["opencode.json"])
    if (item) expect(existsSync(item)).toBe(false)
  })

  test.each(flows)("a $name write that fails after the new bytes are in the file restores it in place, says so, and keeps inode, owner, group, mode and attributes", ({ name, args }) => {
    const control = prepare(name)
    const trace = runFailingAtCall(control.sandbox, args, 0).calls
    const point = trace.findIndex(call => call.method === "ftruncateSync") + 2
    expect(trace[point - 1]!.method).toBe("fsyncSync")
    const { sandbox, config, item } = prepare(name)
    const attributes = attributesOf(config)
    const before = stateOf(sandbox)
    const result = runFailingAtCall(sandbox, args, point)
    expect(result.status).toBe(1)
    expect(result.output).toContain(name === "migrate"
      ? 'Migration failed. The manual-install items were put back; "opencode.json" was restored in place to its earlier content.'
      : `${name === "install" ? "Install" : "Uninstall"} failed. "opencode.json" was restored in place to its earlier content; no other file was changed.`)
    expect(result.output).not.toMatch(/No files were changed|left as found|\[ok\]/)
    expect(stateOf(sandbox)).toEqual(before)
    expect(attributesOf(config)).toBe(attributes)
    if (item) expect(existsSync(item)).toBe(true)
    expect(run(sandbox, args).status).toBe(0)
    expect(attributesOf(config)).toBe(attributes)
  })

  test.each(flows)("$name writes through a linked directory and a linked file to the physical file, keeps both links, and makes its backup beside that file", ({ name, args, next }) => {
    const sandbox = createSandbox({ xdg: true })
    const physical = join(sandbox.root, "dotfiles/settings.json")
    writeFixture(physical, native([old]))
    decorate(physical)
    rmSync(sandbox.configDir, { recursive: true })
    mkdirSync(join(sandbox.root, "real-config"))
    symlinkSync(join(sandbox.root, "real-config"), sandbox.configDir)
    symlinkSync(physical, configFile(sandbox))
    if (name === "migrate") copyPackaged(sandbox, ["agent/corvus-review.md"])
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
    const control = prepare(name)
    const trace = runFailingAtCall(control.sandbox, args, 0).calls
    const point = trace.findIndex(call => call.method === "unlinkSync" && call.path.endsWith(".corvus-backup")) + 1
    expect(point).toBeGreaterThan(0)
    const { sandbox, config, item } = prepare(name)
    const attributes = attributesOf(config)
    const result = runFailingAtCall(sandbox, args, point)
    expect(result.status).toBe(1)
    expect(result.output).toContain(`[warn]  The config is saved, but its backup ${JSON.stringify(backupOf(config))} could not be removed; delete it by hand once you no longer need the earlier content. The installer reports it and refuses to run while it exists.`)
    expect(result.output).not.toMatch(/restored|rollback|failed|No files were changed|\[ok\]|\[error\]/)
    expect(result.output).toContain(name === "uninstall" ? "\n[warn]  Removed 1 Corvus entry" : `\n[warn]  ${resultLine()}`.replace(/\.$/, ""))
    expect(readRaw(config)).toBe(next)
    expect(readRaw(backupOf(config))).toBe(native([old]))
    expect(attributesOf(config)).toBe(attributes)
    if (item) {
      expect(existsSync(item)).toBe(false)
      expect(existsSync(join(sandbox.configDir, MIGRATION_FOLDER))).toBe(false)
      expect(result.output).toContain("The manual install is removed.")
    }
    const later = run(sandbox, args)
    expect(later.status).toBe(1)
    expect(backupReports(later.output)[0]).toMatchObject({ backup: backupOf(config), keep: `rm -- '${backupOf(config)}'`, restore: expect.stringContaining("cat -- ") })
  })
})
