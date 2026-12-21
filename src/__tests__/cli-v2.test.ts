import { afterEach, describe, expect, test } from "bun:test"
import {
  cpSync,
  chmodSync,
  existsSync,
  mkdirSync,
  symlinkSync,
  rmSync,
} from "node:fs"
import { dirname, join, relative, sep } from "node:path"
import jsonc from "jsonc-parser"
import {
  CLI, ROOT, ENTRY, COMMAND, RUN_MODES, LOAD_CLAUSE, DUPLICATE, FINISH, resultLine, cleanupSandboxes, createSandbox, run, runAfterPrompt,
  configFile, seed, readRaw, readData, snapshot, writeFixture,
  selectTemporaryRoot, assertIsolatedAncestors, stageInstaller,
  type Sandbox, type Result,
} from "./fixtures/installer-sandbox"

// Exclude the neighbouring comma, which may move when the plugins key is removed.
const LEGACY_KEY = '"plugin": ["corvus-ai@latest"]'
const shownFile = (target: string): string => JSON.stringify(target.split("/").at(-1))
const savedLine = resultLine()

afterEach(cleanupSandboxes)

function seedManualItems(sandbox: Sandbox): string[] {
  const items = ["agent/corvus.md", "command/summary.md", "skill/corvus-phase-0"]
  for (const item of items) {
    mkdirSync(dirname(join(sandbox.configDir, item)), { recursive: true })
    cpSync(join(ROOT, item), join(sandbox.configDir, item), { recursive: true })
  }
  writeFixture(join(sandbox.configDir, "AGENTS.md"), "Corvus manual installation\n")
  return items
}

function seedUnrelatedFiles(sandbox: Sandbox): Record<string, string> {
  const files = {
    "agent/other.md": "Other agent\n",
    "command/other.md": "Other command\n",
    "skill/other/SKILL.md": "Other skill\n",
    "notes.txt": "Keep this file.\n",
  }
  for (const [file, contents] of Object.entries(files)) writeFixture(join(sandbox.configDir, file), contents)
  return files
}

function seedPackages(sandbox: Sandbox): string[] {
  const dirs = [sandbox.configDir, join(sandbox.env.XDG_CACHE_HOME, "opencode"), join(sandbox.cwd, ".opencode")]
  for (const dir of dirs) {
    writeFixture(join(dir, "package.json"), `${JSON.stringify({
      private: true,
      dependencies: { "corvus-ai": "0.0.1", "other-package": "1.2.3" },
      devDependencies: { "dev-package": "4.5.6" },
    }, null, 2)}\n`)
    writeFixture(join(dir, "node_modules/corvus-ai/index.js"), "corvus package\n")
    writeFixture(join(dir, "node_modules/corvus-ai/package.json"), '{"name":"corvus-ai"}')
    writeFixture(join(dir, "node_modules/other-package/index.js"), "other package\n")
    writeFixture(join(dir, "keep.txt"), "Keep this file.\n")
  }
  return dirs
}

function expectCompatibilityNoticeBefore(result: Result, target: string, report: string): void {
  const notice = [
    `[info]  This installer writes the OpenCode 2 "plugins" key into ${JSON.stringify(target)}.`,
    '[warn]  OpenCode 1 users: 1.18.15 and older reject a config containing "plugins"; later 1.x ignore it.',
    '[warn]  Keep corvus-ai@0.11.2 in "plugin" for OpenCode 1; remove the "plugins" key if the installer added it.',
  ].join("\n")
  expect(result.output).toContain(notice)
  expect(result.output.split(notice)).toHaveLength(2)
  expect(result.output.indexOf(report)).toBeGreaterThan(result.output.indexOf(notice) + notice.length)
}

function expectLegacyUninstallWarning(result: Result, target: string, entry = "corvus-ai@latest", global = true): void {
  expect(result.output).toContain(global ? `${shownFile(target)}:` : `${JSON.stringify(target)} (project file; not edited by the installer):`)
  expect(result.output).toContain(`"plugin": "${entry}"`)
  expect(result.output).toContain(`Delete "${entry}" from "plugin" in ${JSON.stringify(target)}`)
  expect(result.output).toMatch(/is still configured: expected to load\./)
  const saved = result.output.indexOf("OpenCode 2 loads after saving (predicted):")
  expect(result.output.slice(saved < 0 ? result.output.indexOf("OpenCode 2 loads now") : saved)).not.toContain("Duplicate plugin ID: corvus")
  expect(result.output).not.toContain("This installer writes the OpenCode 2")
}

function expectUninstallChanges(sandbox: Sandbox, before: Record<string, string>, edits: Record<string, string>, removed: string[] = []): void {
  const prefixes = removed.map(file => relative(sandbox.root, file))
  const expected = Object.fromEntries(Object.entries(before).filter(([file]) => !prefixes.some(prefix => file === prefix || file.startsWith(`${prefix}${sep}`))))
  for (const [file, text] of Object.entries(edits)) expected[relative(sandbox.root, file)] = `file:${Buffer.from(text).toString("base64")}`
  expect(snapshot(sandbox)).toEqual(expected)
}

function expectInstallLegacyWarning(result: Result, target: string, entry: string): void {
  expect(result.output).toContain(`${shownFile(target)}:`)
  expect(result.output).not.toContain('Legacy "plugin" entries are left untouched;')
  expect(result.output).toContain(`"plugin": "${entry}"`)
  if (entry === ENTRY) {
    expect(result.output).toContain(`[warn]    "plugin": "${entry}"`)
    expect(result.output).toContain('expected to be skipped as a duplicate;')
    expect(result.output).toContain('; the installer never edits the OpenCode 1 "plugin" key.')
    expect(result.output).not.toContain("Duplicate plugin ID: corvus")
  } else {
    expect(result.output).toContain(DUPLICATE)
    expect(result.output).toMatch(/"plugin":.*: expected to load\./)
    expect(result.output).toContain(` in ${shownFile(target)}, but OpenCode 2 is expected to load "${entry}" from the "plugin" key instead.`)
  }
}

describe("cli install", () => {
  test("warns before flagless install creates the pinned global plugins entry without a project config", () => {
    const sandbox = createSandbox({ xdg: true })
    const target = configFile(sandbox)

    const result = run(sandbox, [])

    expect(result.status).toBe(0)
    expect(readData(target)).toEqual({ plugins: [ENTRY] })
    expect(result.output).toContain(target)
    expect(result.output).toContain("Corvus AI - Plugin Installer (OpenCode 2)")
    expect(result.output).toContain(`Config directory: ${JSON.stringify(sandbox.configDir)} (global, from XDG_CONFIG_HOME)`)
    expect(result.output).not.toContain("Target:")
    expect(result.output).toContain(savedLine)
    expectCompatibilityNoticeBefore(result, target, savedLine)
    expect(result.output).toContain("  1. Restart opencode to load the plugin.\n  2. Start with @corvus for multi-agent orchestration.")
    expect(result.output).not.toContain("now available")
    expect(result.output).not.toContain("Run OpenCode with a custom XDG_CONFIG_HOME?")
    for (const name of ["opencode.json", "opencode.jsonc", ".opencode"]) {
      expect(existsSync(join(sandbox.cwd, name))).toBe(false)
    }
  })

  test("--v2 prints one deprecation note and installs the same entry as flagless install", () => {
    const bare = createSandbox({ xdg: true })
    const deprecated = createSandbox({ xdg: true })
    const note = "--v2 is deprecated and no longer needed; OpenCode 2 is the only supported host (no-op)."

    const bareResult = run(bare, [])
    const deprecatedResult = run(deprecated, ["--v2"])

    expect([bareResult.status, deprecatedResult.status]).toEqual([0, 0])
    expect(readData(configFile(deprecated))).toEqual({ plugins: [ENTRY] })
    expect(readRaw(configFile(deprecated))).toBe(readRaw(configFile(bare)))
    expect(deprecatedResult.output.split("\n").filter((line) => line.includes(note))).toEqual([`[info]  ${note}`])
    expect(bareResult.output).not.toContain(note)
  })

  test("keeps other entries and collapses every corvus entry into one current one", () => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(
      sandbox,
      `${JSON.stringify({ plugins: ["other-plugin@1.0.0", "corvus-ai", "corvus-ai@0.0.1"], model: "acme/model" }, null, 2)}\n`,
    )

    const result = run(sandbox, [])

    expect(result.status).toBe(0)
    expect(readData(target)).toEqual({ plugins: ["other-plugin@1.0.0", ENTRY], model: "acme/model" })
  })

  test("preserves comments and unrelated settings byte-for-byte outside the plugins array", () => {
    const sandbox = createSandbox({ xdg: true })
    const prefix = '{\n  // Keep this comment.\n  "theme" : "custom",\n  "plugins": '
    const suffix = ',\n  /* Keep this comment too. */\n  "model" : "acme/model",\n  "agents": { "helper": { "disabled": false } }\n}\n'
    const target = seed(sandbox, `${prefix}["before", "corvus-ai@0.0.1", "between", "corvus-ai", "after"]${suffix}`, "opencode.jsonc")

    const result = run(sandbox, [])

    expect(result.status).toBe(0)
    expect(readRaw(target)).toBe(`${prefix}["before", "${ENTRY}", "between",  "after"]${suffix}`)
  })

  test.each(["corvus-ai@0.0.1", "corvus-ai@0.11.2", "corvus-ai@latest"])("keeps legacy %s byte-identical and explains how to activate the saved pin", (entry) => {
    const sandbox = createSandbox({ xdg: true })
    const legacy = `"plugin": ["${entry}"]`
    const target = seed(sandbox, `{\n  ${legacy},\n  "model": "acme/model"\n}\n`)

    const result = run(sandbox, [])

    expect(result.status).toBe(0)
    expect(readRaw(target)).toBe(`{\n  ${legacy},\n  "model": "acme/model",\n  "plugins": ["${ENTRY}"]\n}\n`)
    expectInstallLegacyWarning(result, target, entry)
    expect(result.output).toContain(`[warn]  Saved "${ENTRY}" in "opencode.json", but OpenCode 2 is expected to load`)
    expect(result.output).toContain(`Delete "${entry}" from "plugin" in ${JSON.stringify(target)} (line 2).`)
    expect(result.output).not.toContain(LOAD_CLAUSE)
    expect(result.output).not.toContain("now available")
  })

  test("warns about a legacy entry equal to the pin without lowering the result", () => {
    const sandbox = createSandbox({ xdg: true })
    const legacy = `"plugin": ["${ENTRY}"]`
    const target = seed(sandbox, `{\n  ${legacy}\n}\n`)

    const result = run(sandbox, [])

    expect(result.status).toBe(0)
    expectInstallLegacyWarning(result, target, ENTRY)
    expect(readRaw(target)).toContain(legacy)
    expect(readData(target)).toEqual({ plugin: [ENTRY], plugins: [ENTRY] })
    expect(result.output).toContain(`[warn]    "plugin": "${ENTRY}" (line 2, column 14): expected to be skipped as a duplicate; "${ENTRY}" in "plugins" (line 3) is expected to load; the installer never edits the OpenCode 1 "plugin" key.`)
    expect(result.output).toContain(`\n\n[ok]    ${savedLine}\n`)
    expect(result.output).toContain("1. Restart opencode to load the plugin.")
  })

  test("a plugin key without Corvus stays byte-identical without an unnecessary warning", () => {
    const sandbox = createSandbox({ xdg: true })
    const legacy = '"plugin" : [ "other-plugin" ]'
    const target = seed(sandbox, `{\n  ${legacy}\n}\n`)

    const result = run(sandbox, [])

    expect(result.status).toBe(0)
    expect(readRaw(target)).toContain(legacy)
    expect(result.output.split("\n").filter((line) => line.includes('legacy "plugin" key'))).toEqual([])
    expect(result.output).toContain(`${shownFile(target)}:`)
    expect(result.output).not.toContain("Duplicate plugin ID: corvus")
    expect(result.output).toContain(savedLine)
  })

  test("uses ~/.config/opencode and a host-neutral custom-directory tip when XDG_CONFIG_HOME is unset", () => {
    const sandbox = createSandbox({ xdg: false })
    const target = seed(sandbox, "{}\n")

    const result = run(sandbox, [])

    expect(result.status).toBe(0)
    expect(target).toBe(join(sandbox.env.HOME, ".config", "opencode", "opencode.json"))
    expect(readData(target)).toEqual({ plugins: [ENTRY] })
    expect(result.output).toContain(`Config directory: ${JSON.stringify(sandbox.configDir)} (global, default under HOME)`)
    expect(result.output).toContain(`Does OpenCode run with a different XDG_CONFIG_HOME or OPENCODE_CONFIG_DIR? Re-run with the same value, e.g.:\n    XDG_CONFIG_HOME=<dir> ${COMMAND}`)
    expect(result.output).not.toContain("oc2")
    expect(result.output).not.toContain("opencode2")
  })

  test("--global prints its no-op message and installs the same entry as flagless install", () => {
    const bare = createSandbox({ xdg: true })
    const implied = createSandbox({ xdg: true })

    const bareResult = run(bare, [])
    const impliedResult = run(implied, ["--global"])

    expect([bareResult.status, impliedResult.status]).toEqual([0, 0])
    expect(readData(configFile(implied))).toEqual({ plugins: [ENTRY] })
    expect(readRaw(configFile(implied))).toBe(readRaw(configFile(bare)))

    const note = "The installer always targets the global OpenCode 2 config, so --global is implied (no-op)."
    expect(impliedResult.output).toContain(note)
    expect(bareResult.output).not.toContain(note)
  })

  test.each(RUN_MODES.flatMap(({ args }) => [null, ENTRY, "corvus-ai@latest"].map((entry) => ({ args, entry }))))("current install distinguishes legacy action from nothing to do without a notice or writes: %j", ({ args, entry }) => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(
      sandbox,
      `${JSON.stringify({ ...(entry === null ? {} : { plugin: [entry] }), plugins: ["other-plugin@1.0.0", ENTRY] }, null, 2)}\n`,
    )
    const before = snapshot(sandbox)

    const result = run(sandbox, args)

    expect(result.status).toBe(0)
    expect(snapshot(sandbox)).toEqual(before)

    expect(result.output).toContain(`${shownFile(target)}:`)
    expect(result.output).toContain('1 other plugin entry (not named corvus-ai) is left unchanged.')
    expect(result.output).toContain(`"plugins": "${ENTRY}"`)
    if (entry !== null) {
      expect(result.output).not.toContain('Legacy "plugin" entries are left untouched;')
      expect(result.output).toContain(entry === ENTRY ? 'skipped as a duplicate;' : `Delete "${entry}" from "plugin"`)
      expect(result.output).toContain(entry === ENTRY ? ": expected to be skipped as a duplicate;" : `: ${DUPLICATE}`)
      if (entry === ENTRY) expect(result.output).not.toContain("Duplicate plugin ID: corvus")
      else expect(result.output).toContain("Duplicate plugin ID: corvus")
      expect(result.output.indexOf('"plugin":')).toBeLessThan(result.output.indexOf(entry === ENTRY ? "Nothing to change." : "Nothing was written."))
    }
    if (entry !== null && entry !== ENTRY) {
      expect(result.output).toContain(`"${ENTRY}" is already saved in "opencode.json", but OpenCode 2 is expected to load "${entry}" from the "plugin" key instead. Nothing was written.`)
      expect(result.output).toContain(`Delete "${entry}" from "plugin" in ${JSON.stringify(target)}`)
      expect(result.output).not.toContain("Nothing to change.")
    } else {
      expect(result.output).toContain(`${resultLine("kept")} Nothing to change.`)
      expect(result.output).not.toContain("Nothing to write;")
    }
    expect(result.output).not.toContain("This installer writes the OpenCode 2")
  })

  test("refuses to edit a non-array plugins key and leaves the file untouched", () => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, `${JSON.stringify({ plugins: "corvus-ai" }, null, 2)}\n`)
    const before = snapshot(sandbox)

    const result = run(sandbox, [])

    expect(result.status).toBe(1)
    expect(snapshot(sandbox)).toEqual(before)
    expect(result.output).toContain(`"plugins" in ${JSON.stringify(target)} is not an array at line 2, column 14.`)
    expect(result.output).toContain('OpenCode 2 expects "plugins": ["corvus-ai@1.2.3"]. Fix the key manually, then re-run.')
    expect(result.output).not.toContain(LOAD_CLAUSE)
  })

  test("installs beside a plugin whose string contains a closing bracket", () => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, '{"plugins":["other]plugin"], "theme":"unchanged"}\n', "opencode.jsonc")
    const before = snapshot(sandbox)
    const result = run(sandbox, [])

    expect(result.status).toBe(0)
    expect(result.output).toContain(resultLine("saved", "opencode.jsonc"))
    const expected = `{"plugins":["other]plugin", "${ENTRY}"], "theme":"unchanged"}\n`
    expect(readRaw(target)).toBe(expected)
    expect(snapshot(sandbox)).toEqual({ ...before, [relative(sandbox.root, target)]: `file:${Buffer.from(expected).toString("base64")}` })
  })

  test("refuses an unparsable existing config and writes nothing", () => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, '{"plugins": [\n', "opencode.jsonc")
    const before = snapshot(sandbox)

    const result = run(sandbox, [])

    expect(result.status).toBe(1)
    expect(result.output).toContain(`Failed to parse ${JSON.stringify(target)}`)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(["absent", "existing"])("install dry-run warns before previewing an %s config and writes nothing", (state) => {
    const sandbox = createSandbox({ xdg: true })
    if (state === "existing") seed(sandbox, '{"plugins":["other", "corvus-ai@0.0.1"], "theme":"custom"}\n')
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--dry-run"])

    expect(result.status).toBe(0)
    expect(result.output).toContain("Dry run complete. No files were changed.")
    expectCompatibilityNoticeBefore(result, configFile(sandbox), state === "existing" ? "Would update" : "Would create")
    expect(snapshot(sandbox)).toEqual(before)
  })
})

describe("cli uninstall", () => {
  test.each(["corvus-ai@latest", "corvus-ai@0.11.2"])("drops a corvus-only plugins key but reports legacy %s still loads on OpenCode 2", (entry) => {
    const sandbox = createSandbox({ xdg: true })
    const legacy = `"plugin": ["${entry}"]`
    const target = seed(sandbox, `{\n  ${legacy},\n  "plugins": ["corvus-ai@0.0.1"]\n}\n`)
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--uninstall", "--force"])

    expect(result.status).toBe(0)

    expect(readData(target)).toEqual({ plugin: [entry] })
    expect(readRaw(target)).toContain(legacy)
    expect(result.output).toContain(`Removed "corvus-ai@0.0.1" from "plugins" in ${shownFile(target)}.`)
    expectLegacyUninstallWarning(result, target, entry)
    expect(result.output).toContain('[warn]  Removed 1 Corvus entry from "opencode.json", but Corvus is still configured:')
    expect(result.output).not.toContain("Plugin removed!")
    expect(result.output).not.toContain("Identical corvus specs")
    expect(result.output).not.toContain("This installer writes the OpenCode 2")
    expectUninstallChanges(sandbox, before, { [target]: `{\n  ${legacy}\n}\n` })
  })

  test("removes only corvus entries and preserves comments, settings and plugin order", () => {
    const sandbox = createSandbox({ xdg: true })
    const prefix = `{\n  // Keep this comment.\n  ${LEGACY_KEY},\n  "plugins": `
    const suffix = ',\n  "model" : "acme/model"\n}\n'
    const targets = [
      configFile(sandbox, "opencode.jsonc"),
      join(sandbox.cwd, "opencode.json"),
      join(sandbox.cwd, ".opencode/opencode.jsonc"),
      join(sandbox.root, "opencode.json"),
    ]
    for (const target of targets) {
      writeFixture(target, `${prefix}["before", "corvus-ai", "middle", "corvus-ai@0.0.1", "corvus-ai-helper", "after"]${suffix}`)
    }
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--uninstall", "--force"])

    expect(result.status).toBe(0)
    const next = `${prefix}["before",  "middle",  "corvus-ai-helper", "after"]${suffix}`
    expectUninstallChanges(sandbox, before, { [targets[0]!]: next })
    expect(result.output).toContain(DUPLICATE)
    expect(result.output).toContain(`in ${JSON.stringify(targets[2])} is still configured: expected to load.`)
  })

  test.each(["corvus-ai@latest", "corvus-ai@0.11.2"])("legacy-only %s gets host-specific guidance and nothing-to-remove without writes", (entry) => {
    const sandbox = createSandbox({ xdg: true })
    const target = join(sandbox.cwd, "opencode.json")
    const contents = `{\n  "plugin": ["${entry}"],\n  "model": "acme/model"\n}\n`
    writeFixture(target, contents)
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--uninstall", "--force"])

    expect(result.status).toBe(0)
    expectLegacyUninstallWarning(result, target, entry, false)
    expect(result.output).toContain('Nothing to remove from global Corvus entries in "plugins"')
    expect(result.output).not.toContain("Plugin removed!")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("reports successful removal and leaves every seeded package, manifest and unrelated file byte-identical", () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `${JSON.stringify({ plugins: [ENTRY] })}\n`)
    const dirs = seedPackages(sandbox)
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--uninstall", "--force"])

    expect(result.status).toBe(0)
    expect(result.output).toContain("Corvus AI - Plugin Uninstaller (OpenCode 2)")
    expect(result.output).toContain('No inspected config file is expected to load Corvus.')
    expect(result.output.split("\n").filter(line => line.startsWith("[ok]"))).toHaveLength(1)
    expect(readData(configFile(sandbox))).toEqual({})
    for (const dir of dirs) {
      const label = dir === join(sandbox.cwd, ".opencode") ? "Project package" : "Package"
      expect(result.output).toContain(`[warn]  ${label} manifest ${JSON.stringify(join(dir, "package.json"))} lists corvus-ai in "dependencies" (line 4) and is left unchanged.`)
      expect(result.output).toContain(`[warn]  ${label} leftover at ${JSON.stringify(join(dir, "node_modules/corvus-ai"))} is left unchanged.\n[info]  rm -rf -- '${join(dir, "node_modules/corvus-ai")}'\n`)
    }
    expect(result.output).toContain("[info]  The corvus-ai package items reported above are left in place; the installer never deletes packages or edits package.json.")
    expect(result.output).not.toMatch(/Removed [^\n]*(?:node_modules|dependenc)/)
    expectUninstallChanges(sandbox, before, { [configFile(sandbox)]: "{}\n" })
  })

  test("reports nothing to remove instead of success when no entries or packages exist", () => {
    const sandbox = createSandbox({ xdg: true })
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--uninstall", "--force"])

    expect(result.status).toBe(0)
    expect(result.output).toContain('Nothing to remove from global Corvus entries in "plugins".')
    expect(result.output).not.toContain("Corvus removed")
    expect(result.output).not.toContain("Plugin removed!")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("leftover packages do not hide that a legacy entry still loads Corvus, and nothing is changed", () => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, `{\n  ${LEGACY_KEY}\n}\n`)
    seedPackages(sandbox)
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--uninstall", "--force"])

    expect(result.status).toBe(0)
    expect(readRaw(target)).toBe(`{\n  ${LEGACY_KEY}\n}\n`)
    expectLegacyUninstallWarning(result, target)
    expect(result.output).toContain('[warn]  Nothing to remove from global Corvus entries in "plugins"')
    expect(result.output).toContain("[info]  The corvus-ai package items reported above are left in place; the installer never deletes packages or edits package.json.")
    expect(result.output).not.toMatch(/Plugin removed!|Removed [^\n]*(?:node_modules|dependenc)/)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("warns about an unmanaged ancestor package without deleting it", () => {
    const sandbox = createSandbox({ xdg: true })
    const stale = join(sandbox.root, "node_modules/corvus-ai")
    writeFixture(join(stale, "index.js"), "unmanaged package\n")
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--uninstall", "--force"])

    expect(result.status).toBe(0)
    expect(result.output).toContain(stale)
    expect(result.output).toContain(`${JSON.stringify(stale)} was not verified as the Corvus package and is left unchanged.`)
    expect(result.output).toContain(`${JSON.stringify(stale)}: review it; remove it by hand if you no longer need it.`)
    expect(result.output.split("\n").filter(line => /rm (?:-rf )?--/.test(line) && line.includes(stale))).toEqual([])
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(["verified", "link"])("offers a kind-aware command for a proven %s ancestor package without deleting it", kind => {
    const sandbox = createSandbox({ xdg: true })
    const stale = join(sandbox.root, "node_modules/corvus-ai")
    if (kind === "verified") writeFixture(join(stale, "package.json"), '{"name":"corvus-ai"}')
    else {
      writeFixture(join(sandbox.root, "outside/keep"), "user data\n")
      mkdirSync(dirname(stale), { recursive: true })
      symlinkSync(join(sandbox.root, "outside"), stale)
    }
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`Stale package ${JSON.stringify(stale)} is left unchanged.`)
    expect(result.output).toContain(`rm ${kind === "verified" ? "-rf " : ""}-- '${stale}'`)
    if (kind === "link") expect(result.output).not.toContain("rm -rf")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("uninstall dry-run writes nothing to configs or packages", () => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, `{\n  ${LEGACY_KEY},\n  "plugins": ["other", "${ENTRY}"]\n}\n`)
    writeFixture(join(sandbox.cwd, "opencode.json"), `${JSON.stringify({ plugins: [ENTRY], theme: "custom" })}\n`)
    seedPackages(sandbox)
    writeFixture(join(sandbox.root, "node_modules/corvus-ai/index.js"), "unmanaged package\n")
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--uninstall", "--dry-run", "--force"])

    expect(result.status).toBe(0)
    expect(result.output).toContain("Dry run complete. No files were changed.")
    expect(result.output).toContain(`Delete "corvus-ai@latest" from "plugin" in ${JSON.stringify(target)}`)
    expect(result.output).toContain('"corvus-ai@latest" in "plugin" (line 2) in "opencode.json" is still configured: expected to load.')
    expect(result.output).toContain(`Would remove:\n[info]    "${ENTRY}" from "plugins" in "opencode.json".`)
    expect(result.output).not.toContain("Corvus removed; no inspected source loads it.")
    expect(result.output).not.toContain("This installer writes the OpenCode 2")
    expect(snapshot(sandbox)).toEqual(before)
  })
})

describe("cli migrate", () => {
  test.each([
    ["an unparsable config", '{"plugins": [\n', "Failed to parse"],
    ["a non-array plugins value", '{"plugins": "corvus-ai"}\n', 'is not an array at line'],
  ])("migration and install refuse %s before cleanup or writes", (_label, contents, diagnostic) => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, contents)
    const manualItems = seedManualItems(sandbox)
    seedUnrelatedFiles(sandbox)
    const before = snapshot(sandbox)
    const installSandbox = createSandbox({ xdg: true })
    const installTarget = seed(installSandbox, contents)
    const installBefore = snapshot(installSandbox)

    const result = run(sandbox, ["--migrate", "--force"])
    const installResult = run(installSandbox, [])

    expect([result.status, installResult.status]).toEqual([1, 1])
    expect(result.output).toContain(diagnostic)
    expect(installResult.output).toContain(JSON.stringify(installTarget))
    expect(installResult.output).toContain(diagnostic)
    expect(installResult.output).toMatch(/at line \d+, column \d+\./)
    expect(snapshot(sandbox)).toEqual(before)
    expect(snapshot(installSandbox)).toEqual(installBefore)
    for (const item of manualItems) expect(existsSync(join(sandbox.configDir, item))).toBe(true)
  })

  test("migration commits a verified bracket-containing config and removes only owned manual items", () => {
    const sandbox = createSandbox({ xdg: true })
    const contents = '{"plugins":["other]plugin"], "theme":"unchanged"}\n'
    const target = seed(sandbox, contents, "opencode.jsonc")
    const manualItems = seedManualItems(sandbox)
    seedUnrelatedFiles(sandbox)
    const before = snapshot(sandbox)
    const removedPaths = manualItems.map((item) => relative(sandbox.root, join(sandbox.configDir, item)))
    const expected = Object.fromEntries(Object.entries(before).filter(([file]) =>
      !removedPaths.some((removed) => file === removed || file.startsWith(`${removed}${sep}`)),
    ))
    const installSandbox = createSandbox({ xdg: true })
    const installTarget = seed(installSandbox, contents, "opencode.jsonc")
    const installBefore = snapshot(installSandbox)

    const result = run(sandbox, ["--migrate", "--force"])
    const installResult = run(installSandbox, [])

    expect([result.status, installResult.status]).toEqual([0, 0])
    expect(result.output).toContain(resultLine("saved", "opencode.jsonc"))
    expect(installResult.output).toContain(resultLine("saved", "opencode.jsonc"))
    const installed = `{"plugins":["other]plugin", "${ENTRY}"], "theme":"unchanged"}\n`
    expect(readRaw(installTarget)).toBe(installed)
    expect(snapshot(installSandbox)).toEqual({ ...installBefore, [relative(installSandbox.root, installTarget)]: `file:${Buffer.from(installed).toString("base64")}` })
    expect(result.output).not.toContain("Refusing to edit")
    expect(readRaw(target)).toBe(installed)
    expect(snapshot(sandbox)).toEqual({ ...expected, [relative(sandbox.root, target)]: `file:${Buffer.from(installed).toString("base64")}` })
    for (const item of manualItems) expect(existsSync(join(sandbox.configDir, item))).toBe(false)
    expect(readRaw(join(sandbox.configDir, "AGENTS.md"))).toBe("Corvus manual installation\n")
  })

  test("warns before removing corpus-owned items and preserves unrelated bytes while reporting the saved pin", () => {
    const sandbox = createSandbox({ xdg: true })
    const manualItems = seedManualItems(sandbox)
    const unrelated = seedUnrelatedFiles(sandbox)
    const prefix = `{\n  // Keep this comment.\n  ${LEGACY_KEY},\n  "plugins": `
    const suffix = ',\n  "theme" : "custom",\n  /* Keep this too. */\n  "model": "acme/model"\n}\n'
    const target = seed(sandbox, `${prefix}["before", "corvus-ai@0.0.1", "between", "corvus-ai", "after"]${suffix}`, "opencode.jsonc")
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--migrate", "--force"])

    expect(result.status).toBe(0)
    expect(result.output).toContain("Corvus AI - Migration Tool (OpenCode 2)")
    expect(result.output).toContain(`Config directory: ${JSON.stringify(sandbox.configDir)} (global, from XDG_CONFIG_HOME)`)
    expect(result.output).toContain('Manual-install files are looked for in the same directory.')
    expect(result.output).toContain(`[warn]  Saved "${ENTRY}" in "opencode.jsonc", but OpenCode 2 is expected to load`)
    expect(result.output).toContain(`Delete "corvus-ai@latest" from "plugin" in ${JSON.stringify(target)}`)
    expect(result.output).not.toContain("Next steps:")
    expect(result.output).not.toContain("are now loaded")
    expectCompatibilityNoticeBefore(result, target, "To remove:")
    for (const item of manualItems) expect(existsSync(join(sandbox.configDir, item))).toBe(false)
    for (const [file, contents] of Object.entries(unrelated)) expect(readRaw(join(sandbox.configDir, file))).toBe(contents)
    const next = `${prefix}["before", "${ENTRY}", "between",  "after"]${suffix}`
    expect(readRaw(target)).toBe(next)
    expectInstallLegacyWarning(result, target, "corvus-ai@latest")
    expectUninstallChanges(sandbox, before, { [target]: next }, manualItems.map(item => join(sandbox.configDir, item)))
  })

  test("warns before installing the pinned entry when migration finds no manual items", () => {
    const sandbox = createSandbox({ xdg: true })
    const unrelated = seedUnrelatedFiles(sandbox)
    writeFixture(join(sandbox.configDir, "AGENTS.md"), "# Other project instructions\n")

    const result = run(sandbox, ["--migrate", "--force"])

    expect(result.status).toBe(0)
    expect(result.output).toContain("No removable Corvus files found.")
    expect(result.output).toContain(savedLine)
    expect(result.output).toContain("1. Restart opencode to load the plugin.")
    expectCompatibilityNoticeBefore(result, configFile(sandbox), savedLine)
    expect(readData(configFile(sandbox))).toEqual({ plugins: [ENTRY] })
    for (const [file, contents] of Object.entries(unrelated)) expect(readRaw(join(sandbox.configDir, file))).toBe(contents)
    expect(readRaw(join(sandbox.configDir, "AGENTS.md"))).toBe("# Other project instructions\n")
  })

  test.each([
    ["with removable inventory and no config", true, false],
    ["without removable inventory or a config", false, false],
    ["with removable inventory and an existing config", true, true],
    ["without removable inventory and with an existing config", false, true],
  ] as const)("migration dry-run warns before previewing changes and writes nothing %s", (_label, hasInventory, hasConfig) => {
    const sandbox = createSandbox({ xdg: true })
    if (hasInventory) seedManualItems(sandbox)
    seedUnrelatedFiles(sandbox)
    if (hasConfig) seed(sandbox, `{\n  ${LEGACY_KEY},\n  "plugins": ["other", "corvus-ai@0.0.1"],\n  "theme": "custom"\n}\n`)
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--migrate", "--dry-run", "--force"])

    expect(result.status).toBe(0)
    expect(result.output).toContain("Dry run complete. No files were changed.")
    expectCompatibilityNoticeBefore(result, configFile(sandbox), hasConfig ? "Would update" : "Would create")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(RUN_MODES.flatMap(({ args }) => [null, ENTRY, "corvus-ai@latest"].map((entry) => ({ args, entry }))))("current migration distinguishes legacy action from nothing to do without a notice or writes: %j", ({ args, entry }) => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, `${JSON.stringify({ ...(entry === null ? {} : { plugin: [entry] }), plugins: [ENTRY], model: "acme/model" })}\n`)
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--migrate", "--force", ...args])

    expect(result.status).toBe(0)
    expect(result.output).toContain(entry !== null && entry !== ENTRY ? `"${ENTRY}" is already saved in "opencode.json", but` : resultLine("kept"))
    if (entry !== null) expectInstallLegacyWarning(result, target, entry)
    if (entry !== null && entry !== ENTRY) {
      expect(result.output).toContain(`"${ENTRY}" is already saved in "opencode.json", but OpenCode 2 is expected to load "${entry}" from the "plugin" key instead. Nothing was written.`)
      expect(result.output).toContain(`Delete "${entry}" from "plugin" in ${JSON.stringify(target)}`)
      expect(result.output).not.toContain("Nothing to change.")
    } else {
      expect(result.output).toContain("Nothing to change.")
      expect(result.output).not.toContain("Nothing to write;")
    }
    expect(result.output).not.toContain("This installer writes the OpenCode 2")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("warns OpenCode 1 users before migration cleanup without announcing a write when the plugin entry is current", () => {
    const sandbox = createSandbox({ xdg: true })
    const manualItems = seedManualItems(sandbox)
    const contents = `${JSON.stringify({ plugins: [ENTRY] })}\n`
    const target = seed(sandbox, contents)

    const result = run(sandbox, ["--migrate", "--force"])

    expect(result.status).toBe(0)
    const notice = '[warn]  OpenCode 1 users: 1.18.15 and older reject a config containing "plugins"; later 1.x ignore it.\n[warn]  Keep corvus-ai@0.11.2 in "plugin" for OpenCode 1; remove the "plugins" key if the installer added it.\n'
    expect(result.output.split(notice)).toHaveLength(2)
    expect(result.output.indexOf(notice)).toBeLessThan(result.output.indexOf("To remove:"))
    expect(result.output).not.toMatch(/This installer writes|Updated |Created |after saving/)
    expect(result.output).toContain(`[ok]    ${resultLine("kept")}\n`)
    for (const item of manualItems) expect(existsSync(join(sandbox.configDir, item))).toBe(false)
    expect(readRaw(target)).toBe(contents)
    expect(result.output.split("\n").filter(line => line.includes("To remove:"))).toHaveLength(manualItems.length)
    expect(result.output).toContain(`[info]  Removed ${manualItems.length} manual-install items:`)
    expect(result.output).toContain("the migration never removes it.")
    expect(result.output).not.toContain("Nothing to change.")
  })
})

describe("cli output order", () => {
  test("captures interleaved stdout and stderr in emission order and accepts stdin", () => {
    const sandbox = createSandbox({ xdg: true })
    const cli = join(sandbox.root, "capture.mjs")
    writeFixture(cli, [
      'import fs from "node:fs";',
      'fs.writeSync(1, "stdout first\\n");',
      'fs.writeSync(2, "stderr second\\n");',
      'fs.writeSync(1, "stdout third\\n");',
      'fs.writeSync(2, fs.readFileSync(0, "utf8"));',
    ].join("\n"))
    const before = snapshot(sandbox)

    const result = run(sandbox, [], cli, "answer\n")

    expect(result.status).toBe(0)
    expect(result.output).toBe("stdout first\nstderr second\nstdout third\nanswer\n")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each([
    { migrate: false, dryRun: false },
    { migrate: false, dryRun: true },
    { migrate: true, dryRun: false },
    { migrate: true, dryRun: true },
  ])("the notice precedes entry rows and actionable guidance follows the outcome: %j", ({ migrate, dryRun }) => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, `{\n  ${LEGACY_KEY}\n}\n`)
    if (migrate) seedManualItems(sandbox)
    const before = snapshot(sandbox)
    const args = [...(migrate ? ["--migrate", "--force"] : []), ...(dryRun ? ["--dry-run"] : [])]

    const result = run(sandbox, args)

    expect(result.status).toBe(0)
    const legacyStart = '"plugin": "corvus-ai@latest"'
    const legacyEnd = 'Delete "corvus-ai@latest" from "plugin"'
    expectCompatibilityNoticeBefore(result, target, legacyStart)
    if (migrate) expectInstallLegacyWarning(result, target, "corvus-ai@latest")
    else {
      expect(result.output).toContain('"plugin": "corvus-ai@latest"')
      expect(result.output).toContain(DUPLICATE)
    }
    if (migrate && dryRun) expect(result.output.indexOf(legacyStart)).toBeLessThan(result.output.indexOf("Would update"))
    else expect(result.output.indexOf(legacyEnd)).toBeGreaterThan(result.output.indexOf(migrate ? "To remove:" : dryRun ? "Would update" : "Updated"))
    if (dryRun) expect(snapshot(sandbox)).toEqual(before)
    else expect(readRaw(target)).toContain(LEGACY_KEY)
  })
})

describe("cli terminal output", () => {
  test.each([[], ["--uninstall", "--force"], ["--migrate", "--force"]])("closes refusals with sentences and a single unchanged-state statement: %j", (...args: string[]) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, "{invalid")
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    const flow = args.includes("--uninstall") ? "Uninstall" : args.includes("--migrate") ? "Migration" : "Install"
    expect(result.status).toBe(1)
    const closing = result.output.trimEnd().split("\n").at(-1)!
    expect(closing).toBe(`[error] ${flow} refused. No files were changed. Fix the JSON syntax at that position, then run '${COMMAND}${flow === "Uninstall" ? " --uninstall" : flow === "Migration" ? " --migrate" : ""}' again.`)
    expect(closing).not.toMatch(/; [A-Z]|Nothing was moved/)
    expect(closing.split("No files were changed.")).toHaveLength(2)
    expect(snapshot(sandbox)).toEqual(before)
  })

  const controls = "\x1b[2J\x1b]0;title\x07\x85\x7f\u202e\u2028\u2029"
  const escaped = (value: string): string => JSON.stringify(value).replace(/[^\x20-\x7e]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
  const modes = [
    { name: "install", args: [] },
    { name: "install preview", args: ["--dry-run"] },
    { name: "uninstall", args: ["--uninstall", "--force"] },
    { name: "uninstall preview", args: ["--uninstall", "--dry-run", "--force"] },
    { name: "migration", args: ["--migrate", "--force"] },
    { name: "migration preview", args: ["--migrate", "--dry-run", "--force"] },
  ]

  test.each(modes)("escapes config entry controls during $name", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const entry = `corvus-ai@${controls}`
    seed(sandbox, `${JSON.stringify({ plugin: [entry], plugins: ["corvus-ai@0.0.1"] })}\n`)
    const before = snapshot(sandbox)

    const result = run(sandbox, args)

    expect(result.status).toBe(0)
    expect(result.output).toMatch(/^[\x20-\x7e\n]*$/)
    expect(result.output).not.toContain(controls)
    expect(result.output).toContain(escaped(entry))
    if (args.includes("--dry-run")) expect(snapshot(sandbox)).toEqual(before)
    else if (args.includes("--uninstall")) expectUninstallChanges(sandbox, before, { [configFile(sandbox)]: `${JSON.stringify({ plugin: [entry] })}\n` })
  })

  test.each(RUN_MODES)("escapes native entry controls when the pin is current: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const entry = `other-plugin@${controls}`
    seed(sandbox, `${JSON.stringify({ plugins: [entry, ENTRY] })}\n`)
    const before = snapshot(sandbox)

    const result = run(sandbox, args)

    expect(result.status).toBe(0)
    expect(result.output).toMatch(/^[\x20-\x7e\n]*$/)
    expect(result.output).toContain('1 other plugin entry (not named corvus-ai) is left unchanged.')
    expect(result.output).toContain(`"plugins": ${escaped(ENTRY)}`)
    expect(result.output).not.toContain(escaped(entry))
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(modes)("escapes filesystem path controls during $name", ({ args }) => {
    const base = createSandbox({ xdg: false })
    const home = join(base.root, `home-${controls}-dir`)
    const sandbox = { ...base, configDir: join(home, ".config/opencode"), env: { ...base.env, HOME: home } }
    mkdirSync(sandbox.configDir, { recursive: true })
    const target = seed(sandbox, `${JSON.stringify({ plugins: ["corvus-ai@0.0.1"] })}\n`)
    const before = snapshot(sandbox)

    const result = run(sandbox, args)

    expect(result.status).toBe(0)
    expect(result.output).toMatch(/^[\x20-\x7e\n]*$/)
    expect(result.output).toContain(args.includes("--uninstall") ? escaped(sandbox.configDir) : escaped(target))
    if (args.includes("--dry-run")) expect(snapshot(sandbox)).toEqual(before)
    else if (args.includes("--uninstall")) expectUninstallChanges(sandbox, before, { [target]: "{}\n" })
  })

  test.each(modes)("escapes config-directory environment controls during $name", ({ args }) => {
    const base = createSandbox({ xdg: true })
    const xdg = join(base.root, `config-${controls}-dir`)
    const sandbox = { ...base, configDir: join(xdg, "opencode"), env: { ...base.env, XDG_CONFIG_HOME: xdg } }
    mkdirSync(sandbox.configDir, { recursive: true })
    seed(sandbox, `${JSON.stringify({ plugins: ["corvus-ai@0.0.1"] })}\n`)
    seedPackages(sandbox)
    const before = snapshot(sandbox)

    const result = run(sandbox, args)

    expect(result.status).toBe(0)
    expect(result.output).toMatch(/^[\x20-\x7e\n]*$/)
    expect(result.output).toContain(escaped(sandbox.configDir).slice(1, -1))
    if (args.includes("--dry-run")) expect(snapshot(sandbox)).toEqual(before)
    else if (args.includes("--uninstall")) expectUninstallChanges(sandbox, before, { [configFile(sandbox)]: "{}\n" })
  })

  test.each(modes)("escapes unknown argument controls before $name", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const arg = `--unknown-${controls}`
    const before = snapshot(sandbox)

    const result = run(sandbox, [...args, arg])

    expect(result.status).toBe(1)
    expect(result.output).toBe(`[error] Unknown option: ${escaped(arg)}\n[error] Run '${COMMAND} --help' for usage.\n`)
    expect(result.output).toMatch(/^[\x20-\x7e\n]*$/)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(modes)("reports malformed config positions without contents during $name", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const badLine = '  "apiKey": "PRIVATE_SENTINEL", !'
    const target = seed(sandbox, `{\r\n  /* private comment */\r\n${badLine}\r\n}\n`, "opencode.jsonc")
    const before = snapshot(sandbox)

    const result = run(sandbox, args)

    expect(result.status).toBe(1)
    expect(result.output.split("\n").filter((line) => line.startsWith("[error]"))).toEqual([
      `[error] Failed to parse ${escaped(target)} at line 3, column ${badLine.indexOf("!") + 1}.`,
      `[error] ${args.includes("--uninstall") ? "Uninstall" : args.includes("--migrate") ? "Migration" : "Install"} refused. No files were changed. Fix the JSON syntax at that position, then run '${COMMAND}${args.includes("--uninstall") ? " --uninstall" : args.includes("--migrate") ? " --migrate" : ""}' again.`,
    ])
    expect(result.output).not.toContain("PRIVATE")
    expect(result.output).not.toContain("SENTINEL")
    expect(result.output).not.toContain("apiKey")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(["space 'quoted' dir", `control-${controls}-dir`])("renders a shell-safe or manual removal hint for %j", (name) => {
    const base = createSandbox({ xdg: true })
    const parent = join(base.root, name)
    const sandbox = { ...base, cwd: join(parent, "project") }
    const stale = join(parent, "node_modules/corvus-ai")
    mkdirSync(sandbox.cwd, { recursive: true })
    writeFixture(join(stale, "index.js"), "unmanaged package\n")
    writeFixture(join(stale, "package.json"), '{"name":"corvus-ai"}')
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--uninstall", "--force"])

    expect(result.status).toBe(0)
    expect(result.output).toMatch(/^[\x20-\x7e\n]*$/)
    if (name.includes(controls)) {
      expect(result.output).toContain(`Remove ${escaped(stale)} manually.`)
      expect(result.output).not.toContain("rm -rf")
    } else {
      expect(result.output.split("\n").filter((line) => line.includes("rm -rf"))).toEqual([
        `[info]  rm -rf -- '${stale.replace(/'/g, `'"'"'`)}'`,
      ])
    }
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("escapes filesystem failures without an uncaught stack or writes", () => {
    const base = createSandbox({ xdg: true })
    const xdg = join(base.root, `failure-${controls}-dir`)
    const sandbox = { ...base, configDir: join(xdg, "opencode"), env: { ...base.env, XDG_CONFIG_HOME: xdg } }
    mkdirSync(configFile(sandbox), { recursive: true })
    const before = snapshot(sandbox)

    const result = run(sandbox, [])

    expect(result.status).toBe(1)
    expect(result.output).toMatch(/^[\x20-\x7e\n]*$/)
    expect(result.output).toContain("[error] Cannot inspect ")
    expect(result.output).toContain('it is not a regular file')
    expect(result.output).not.toContain("node:fs")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("omits config contents from unexpected error diagnostics", () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, '"PRIVATE_SENTINEL"\n')
    const before = snapshot(sandbox)

    const result = run(sandbox, [])

    expect(result.status).toBe(1)
    expect(result.output).toMatch(/^[\x20-\x7e\n]*$/)
    expect(result.output).not.toContain("PRIVATE_SENTINEL")
    expect(result.output).not.toContain("TypeError:")
    expect(snapshot(sandbox)).toEqual(before)
  })
})

describe("cli options", () => {
  test("help explains the OpenCode 1 hazard, exact pin and recovery without writing anything", () => {
    const sandbox = createSandbox({ xdg: true })
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--help"])

    expect(result.status).toBe(0)
    expect(result.output).toBe(`Corvus AI - Plugin Installer for OpenCode

Usage: ${COMMAND} [options]

Options:
  (no flags)     Install for OpenCode 2 (2.0.20 or later): add ${ENTRY} to "plugins"
                 in the global config ($OPENCODE_CONFIG_DIR, else $XDG_CONFIG_HOME/opencode,
                 default ~/.config/opencode).
  --migrate      Replace a manual install (Corvus files copied or linked into the config
                 directory) with the plugin. Removes unchanged copies and links. Edited or
                 incomplete copies are kept unless you confirm them separately in a terminal.
                 Refuses while a migration folder left by an earlier run exists.
  --uninstall    Remove Corvus from "plugins" in the global config files. A corvus-ai package
                 left in the config directory or $XDG_CACHE_HOME/opencode (default
                 ~/.cache/opencode) is reported, never deleted. Project files and the
                 OpenCode 1 "plugin" key are reported, never edited.
  --dry-run      Show what would change; change nothing.
  --force        Answer yes to the confirmation prompt. Edited copies are still kept.
  --help, -h     Show this help.
  --v2, --global No effect (kept for older scripts).

Run with the same OPENCODE_CONFIG_DIR / XDG_CONFIG_HOME / XDG_CACHE_HOME that OpenCode uses.
Use an explicit installer version: an unqualified npx corvus-ai can run an older copy installed in the current project.

Examples:
  ${COMMAND}                       Install plugin globally for OpenCode 2
  ${COMMAND} --migrate             Migrate from manual files to plugin
  ${COMMAND} --uninstall           Remove plugin entry
  ${COMMAND} --dry-run             Preview what would change

This installer writes the OpenCode 2 "plugins" key into the global config.
OpenCode 1 users: 1.18.15 and older reject a config containing "plugins"; later 1.x ignore it.
Keep corvus-ai@0.11.2 in "plugin" for OpenCode 1; remove the "plugins" key if the installer added it.
`)
    expect(result.output).toContain([
      'This installer writes the OpenCode 2 "plugins" key into the global config.',
      'OpenCode 1 users: 1.18.15 and older reject a config containing "plugins"; later 1.x ignore it.',
      'Keep corvus-ai@0.11.2 in "plugin" for OpenCode 1; remove the "plugins" key if the installer added it.',
    ].join("\n"))
    expect(result.output).not.toContain('OpenCode 1 users: keep corvus-ai@0.11.2 in your "plugin" array; this installer writes the OpenCode 2 "plugins" key.')
    expect(result.output).toContain(`Usage: ${COMMAND} [options]`)
    const commands = result.output.split("\n").filter(line => line.trimStart().startsWith("npx "))
    expect(commands).toHaveLength(4)
    for (const line of commands) expect(line.trimStart().startsWith(`${COMMAND} `)).toBe(true)
    expect(result.output).toContain("an unqualified npx corvus-ai can run an older copy installed in the current project.")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(RUN_MODES)("an unreadable own version warns about the moving tag and uses latest only as fallback: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const cli = join(sandbox.root, "installer/bin/cli.mjs")
    cpSync(dirname(CLI), dirname(cli), { recursive: true })
    const parser = join(ROOT, "node_modules/jsonc-parser")
    expect(existsSync(parser)).toBe(true)
    mkdirSync(join(sandbox.root, "installer/node_modules"), { recursive: true })
    symlinkSync(parser, join(sandbox.root, "installer/node_modules/jsonc-parser"))
    expect(existsSync(join(sandbox.root, "installer/package.json"))).toBe(false)
    const before = snapshot(sandbox)

    const result = run(sandbox, args, cli)

    expect(result.status).toBe(0)
    expect(result.output).toContain('Could not read this package\'s version; using "corvus-ai@latest". A moving tag can change the installed version on a later resolution; pin an explicit version in "plugins" to keep it fixed.')
    expect(result.output).not.toContain('Pin an explicit version in "plugins" if v2 support is missing.')
    expect(result.output.split('an unqualified npx corvus-ai can run an older copy installed in the current project.')).toHaveLength(2)
    if (args.includes("--dry-run")) {
      expect(snapshot(sandbox)).toEqual(before)
    } else {
      expect(readData(configFile(sandbox))).toEqual({ plugins: ["corvus-ai@latest"] })
    }
  })

  test("rejects an unknown flag without writing anything", () => {
    const sandbox = createSandbox({ xdg: true })
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--unknown"])

    expect(result.status).toBe(1)
    expect(result.output).toContain('Unknown option: "--unknown"')
    expect(result.output).toContain(`Run '${COMMAND} --help' for usage.`)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("rejects combining uninstall and migrate without writing anything", () => {
    const sandbox = createSandbox({ xdg: true })
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--uninstall", "--migrate", "--force"])

    expect(result.status).toBe(1)
    expect(result.output).toContain("--uninstall and --migrate cannot be used together.")
    expect(result.output).toContain(`Run them one at a time; see '${COMMAND} --help'.`)
    expect(snapshot(sandbox)).toEqual(before)
  })
})

describe("installer property selection", () => {
  const flows = [
    { name: "install", args: [] },
    { name: "uninstall", args: ["--uninstall", "--force"] },
    { name: "migrate", args: ["--migrate", "--force"] },
  ]

  test.each(flows)("preserves block and line comment examples while editing the real top-level property during $name", ({ name, args }) => {
    const sandbox = createSandbox({ xdg: true })
    const prefix = '{\n /* "plugins": ["corvus-ai@0.11.2"] */\n // "plugins": ["corvus-ai@0.11.2"]\n '
    const target = seed(sandbox, `${prefix}"plugins":["corvus-ai@0.0.1"],"note":true\n}\n`, "opencode.jsonc")
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    const next = `${prefix}${name === "uninstall" ? "" : `"plugins":["${ENTRY}"],`}"note":true\n}\n`
    expect(result.status).toBe(0)
    expect(readRaw(target)).toBe(next)
    const errors: jsonc.ParseError[] = []
    expect(jsonc.parse(readRaw(target), errors)).toEqual(name === "uninstall" ? { note: true } : { plugins: [ENTRY], note: true })
    expect(errors).toEqual([])
    expectUninstallChanges(sandbox, before, { [target]: next })
  })

  test.each(flows.flatMap(flow => [false, true].flatMap(present => ["legacy options", "another object", "native options"].map(site => ({ ...flow, present, site })))))("ignores nested plugins in $site with top-level present=$present during $name", ({ name, args, present, site }) => {
    const sandbox = createSandbox({ xdg: true })
    const nested = '"plugins":["corvus-ai@0.11.2"]'
    const legacy = `"plugin" : [["some-plugin",{${site === "legacy options" ? nested : '"keep":true'}}]]`
    const other = site === "another object" ? `,"settings":{${nested}}` : ""
    const native = site === "native options" ? `{"package":"some-native-plugin","options":{${nested}}}` : '"some-native-plugin"'
    const base = `{${legacy}${other}`
    const target = seed(sandbox, `${base}${present || site === "native options" ? `,"plugins":[${native}${present ? ',"corvus-ai@0.0.1"' : ""}]` : ""}}`)
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    const next = name === "uninstall"
      ? `${base}${present || site === "native options" ? `,"plugins":[${native}]` : ""}}`
      : `${base}${present || site === "native options" ? `,"plugins":[${native},${present ? "" : " "}"${ENTRY}"]` : `, "plugins": ["${ENTRY}"]`}}`
    expect(result.status).toBe(0)
    expect(readRaw(target)).toBe(next)
    expect(readRaw(target)).toContain(legacy)
    expect(readRaw(target)).toContain(nested)
    const errors: jsonc.ParseError[] = []
    const value = jsonc.parse(readRaw(target), errors) as { plugins?: unknown[] }
    expect(errors).toEqual([])
    if (name !== "uninstall") expect(value.plugins).toContain(ENTRY)
    else expect(value.plugins ?? []).not.toContain(ENTRY)
    expect(result.output).not.toMatch(/"(?:plugin|plugins)": "corvus-ai@0\.11\.2"/)
    expect(result.output).not.toContain('Legacy "plugin" entries are left untouched;')
    expectUninstallChanges(sandbox, before, { [target]: next })
  })
})

describe("installer sandbox isolation", () => {
  test.each(["opencode.json", "opencode.jsonc", ".opencode"])("selects the next temporary root when an ancestor contains %s", name => {
    const sandbox = createSandbox({ xdg: true })
    const first = join(sandbox.root, "contaminated/temp")
    const second = join(sandbox.root, "clean/temp")
    const config = join(dirname(first), name)
    const checked: string[] = []
    expect(selectTemporaryRoot({ candidates: [first, second], canonicalize: path => path,
      exists: path => { checked.push(path); return path === config },
    })).toBe(second)
    expect(checked).toContain(config)
    expect(checked).toContain(join(second, ".opencode"))
  })

  test("reports the offending ancestor configs when every temporary root is contaminated", () => {
    const sandbox = createSandbox({ xdg: true })
    const candidates = [join(sandbox.root, "first/temp"), join(sandbox.root, "second/temp")]
    const configs = candidates.map(path => join(dirname(path), "opencode.jsonc"))
    expect(() => selectTemporaryRoot({ candidates, canonicalize: path => path, exists: path => configs.includes(path) }))
      .toThrow(`No isolated installer temporary root: ${configs.join("; ")}`)
  })

  test("checks the canonical temporary root instead of its uncontaminated alias", () => {
    const sandbox = createSandbox({ xdg: true })
    const alias = join(sandbox.root, "alias")
    const actual = join(sandbox.root, "actual/temp")
    const clean = join(sandbox.root, "clean")
    expect(selectTemporaryRoot({ candidates: [alias, clean], canonicalize: path => path === alias ? actual : path,
      exists: path => path === join(dirname(actual), "opencode.json"),
    })).toBe(clean)
  })

  test.each(["opencode.json", "opencode.jsonc", ".opencode"])("refuses a spawn if %s appears above an already created sandbox", name => {
    const sandbox = createSandbox({ xdg: true })
    const root = join(sandbox.root, "chosen/sandbox")
    mkdirSync(root, { recursive: true })
    const isolated = { ...sandbox, root }
    expect(() => assertIsolatedAncestors(isolated)).not.toThrow()
    const config = join(dirname(root), name)
    if (name === ".opencode") mkdirSync(config)
    else writeFixture(config, "{}")
    const before = snapshot(sandbox)
    expect(() => assertIsolatedAncestors(isolated)).toThrow(`Config outside installer sandbox: ${config}`)
    expect(() => run(isolated, ["--help"])).toThrow(`Config outside installer sandbox: ${config}`)
    expect(snapshot(sandbox)).toEqual(before)
  })
})

describe("installer warning boundaries", () => {
  test.each([false, true])("the compatibility notice is present at the filesystem move and replacement boundary: migrate=%j", migrate => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, '{}\n')
    const manual = migrate ? seedManualItems(sandbox) : []
    if (migrate) seedUnrelatedFiles(sandbox)
    const cli = stageInstaller(sandbox)
    const installer = dirname(dirname(cli))
    if (migrate) for (const name of ["agent", "command", "skill"]) cpSync(join(ROOT, name), join(installer, name), { recursive: true })
    const facade = join(installer, "bin/fs-facade.mjs")
    writeFixture(facade, readRaw(facade) + `\nconst rename = fsFacade.renameSync; fsFacade.renameSync = (from, to) => {
      if (to === ${JSON.stringify(target)} || ${JSON.stringify(manual.map(name => join(sandbox.configDir, name)))}.includes(from)) {
        const root = ${JSON.stringify(sandbox.env.TMPDIR)};
        const capture = fs.readdirSync(root).find(name => name.startsWith('corvus-cli-output-'));
        const output = capture ? fs.readFileSync(root + '/' + capture + '/output', 'utf8') : '';
        if (!output.includes('OpenCode 1 users: 1.18.15 and older reject a config containing "plugins"') || !output.includes('Keep corvus-ai@0.11.2 in "plugin"')) throw new Error('compatibility notice missing at filesystem boundary');
      }
      return rename(from, to);
    };\n`)
    const before = snapshot(sandbox)
    const result = run(sandbox, migrate ? ["--migrate", "--force"] : [], cli)
    expect(result.status).toBe(0)
    expect(result.output).not.toContain("compatibility notice missing")
    expectCompatibilityNoticeBefore(result, target, savedLine)
    expectUninstallChanges(sandbox, before, { [target]: `{"plugins": ["${ENTRY}"]}\n` }, manual.map(name => join(sandbox.configDir, name)))
  })

  test("shows the compatibility notice while migration waits for consent with every byte still intact", async () => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, '{}\n')
    seedManualItems(sandbox)
    const before = snapshot(sandbox)
    let observed = false
    const result = await runAfterPrompt(sandbox, ["--migrate"], output => {
      observed = true
      expectCompatibilityNoticeBefore({ status: null, output }, target, "[y/N]")
      expect(snapshot(sandbox)).toEqual(before)
    }, "n\n")
    expect(observed).toBe(true)
    expect(result.status).toBe(0)
    expect(result.output).toContain("Migration cancelled. No files were changed.")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each([[], ["--migrate", "--force"]])("prints the compatibility notice before a permission-denied config commit and preserves original bytes: %j", (...args: string[]) => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, '{}\n')
    const before = snapshot(sandbox)
    chmodSync(sandbox.configDir, 0o500)
    try {
      const result = run(sandbox, args)
      expect(result.status).toBe(1)
      expect(result.output).toContain(`Could not save ${JSON.stringify(target)} while making its backup`)
      expect(result.output).toContain('permission denied ("EACCES")')
      expectCompatibilityNoticeBefore(result, target, "Could not save")
      expect(snapshot(sandbox)).toEqual(before)
    } finally { chmodSync(sandbox.configDir, 0o755) }
  })
})

describe("installer command versions", () => {
  test.each([[], ["--migrate", "--force"], ["--uninstall", "--force"]].flatMap(args => RUN_MODES.map(mode => ({ args: [...args, ...mode.args] }))))("keeps global local-path substitutions unedited and names their unidentified identity: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const spec = "./{env:LOCAL_PLUGIN}"
    seed(sandbox, JSON.stringify({ plugin: [spec], plugins: [ENTRY] }))
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(args.includes("--uninstall") ? 0 : 1)
    expect(result.output).toContain("local plugin entry the installer could not identify")
    expect(result.output.split(args.includes("--uninstall") ? FINISH : "To finish:")[1]).toContain(`Check whether ${JSON.stringify(spec)}`)
    expect(result.output).not.toMatch(/\[ok\]|it is expected to load\.|No inspected config file is expected to load Corvus/)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each([[], ["--migrate", "--force"], ["--uninstall", "--force"]].flatMap(args => RUN_MODES.map(mode => ({ args: [...args, ...mode.args] }))))("names both legacy entries and all three entries across global and project files in result guidance: %j", ({ args }) => {
    for (const across of [false, true]) {
      const sandbox = createSandbox({ xdg: true })
      const first = seed(sandbox, JSON.stringify({ plugin: ["corvus-ai@0.11.2", "corvus-ai@0.10.1"], plugins: ["corvus-ai@0.0.1"] }, null, 2))
      const second = configFile(sandbox, "opencode.jsonc")
      const project = join(sandbox.cwd, "opencode.json")
      if (across) {
        seed(sandbox, JSON.stringify({ plugin: [["corvus-ai@0.10.0", {}]] }, null, 2), "opencode.jsonc")
        writeFixture(project, JSON.stringify({ plugins: ["corvus-ai@0.9.0"] }, null, 2))
      }
      const before = snapshot(sandbox)
      const result = run(sandbox, args)
      expect(result.status).toBe(0)
      const guidance = result.output.split(FINISH)[1] ?? ""
      for (const [spec, key, file, line] of [
        ["corvus-ai@0.11.2", "plugin", first, 3], ["corvus-ai@0.10.1", "plugin", first, 4],
        ...(across ? [["corvus-ai@0.10.0", "plugin", second, 3], ["corvus-ai@0.9.0", "plugins", project, 3]] : []),
      ]) expect(guidance).toContain(`${JSON.stringify(spec)} from ${JSON.stringify(key)} in ${JSON.stringify(file)} (line ${line}).`)
      expect(guidance).not.toContain('"corvus-ai@0.0.1"')
      expect(result.output).not.toContain("[ok]")
      const uninstall = args.includes("--uninstall")
      const next = JSON.stringify(uninstall ? { plugin: ["corvus-ai@0.11.2", "corvus-ai@0.10.1"] } : { plugin: ["corvus-ai@0.11.2", "corvus-ai@0.10.1"], plugins: [ENTRY] }, null, 2)
      if (args.includes("--dry-run")) expect(snapshot(sandbox)).toEqual(before)
      else expectUninstallChanges(sandbox, before, { [first]: next })
    }
  })

  test.each([null, "9.8.7"])("pins migration folder guidance to the available installer version without guessing: %j", version => {
    const sandbox = createSandbox({ xdg: true })
    const cli = stageInstaller(sandbox)
    const metadata = join(dirname(dirname(cli)), "package.json")
    if (version === null) rmSync(metadata)
    else writeFixture(metadata, JSON.stringify({ name: "corvus-ai", version }))
    const command = `npx corvus-ai${version === null ? "" : `@${version}`}`
    writeFixture(join(sandbox.configDir, ".corvus-ai-migration/.manifest-01234567-89ab-4cde-8fab-0123456789ab.tmp"), "{")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--dry-run"], cli)
    expect(result.status).toBe(0)
    expect(result.output).toContain(`[warn]  Review it by hand: move anything you want to keep out of it, then delete the folder. Then run '${command} --migrate' again.`)
    expect(result.output).toContain(`[warn]  The migration folder reported above was left as found; '${command} --migrate' refuses to run while it exists.`)
    expect(result.output).not.toMatch(/ERECORD|EVERSION|decision:|bookkeeping/)
    expect(result.output).toContain('[warn]    ".manifest-01234567-89ab-4cde-8fab-0123456789ab.tmp": file, not a packaged name')
    expect(result.output).not.toContain("rm -rf")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each([null, "9.8.7"])("help and rerun hints use only the installer's own available version: %j", version => {
    const sandbox = createSandbox({ xdg: false })
    const cli = stageInstaller(sandbox)
    const metadata = join(dirname(dirname(cli)), "package.json")
    if (version === null) rmSync(metadata)
    else writeFixture(metadata, JSON.stringify({ name: "corvus-ai", version }))
    const command = `npx corvus-ai${version === null ? "" : `@${version}`}`
    const before = snapshot(sandbox)
    const help = run(sandbox, ["--help"], cli)
    expect(help.status).toBe(0)
    expect(help.output).toContain(`Usage: ${command} [options]`)
    const examples = help.output.split("\n").filter(line => line.trimStart().startsWith("npx "))
    expect(examples).toHaveLength(4)
    for (const line of examples) expect(line.trimStart().startsWith(`${command} `)).toBe(true)
    const invalid = run(sandbox, ["--unknown"], cli)
    expect(invalid.status).toBe(1)
    expect(invalid.output).toBe(`${version === null ? '[warn]  Use an explicit installer version: an unqualified npx corvus-ai can run an older copy installed in the current project.\n' : ''}[error] Unknown option: "--unknown"\n[error] Run '${command} --help' for usage.\n`)
    expect(snapshot(sandbox)).toEqual(before)
    const installed = run(sandbox, [], cli)
    expect(installed.status).toBe(0)
    expect(installed.output).toContain(`XDG_CONFIG_HOME=<dir> ${command}\n`)
    expect(readData(configFile(sandbox))).toEqual({ plugins: [`corvus-ai@${version ?? "latest"}`] })
  })

  test.each([[], ["--migrate", "--force"], ["--dry-run"]])("reports later legacy conflicts before an all-clear result even when the first spec matches the pin: %j", (...args: string[]) => {
    const sandbox = createSandbox({ xdg: true })
    const legacy = `"plugin" : ["${ENTRY}","corvus-ai@0.11.2"]`
    const target = seed(sandbox, `{${legacy},"plugins":["${ENTRY}"]}`)
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    const conflict = '"plugin": "corvus-ai@0.11.2"'
    expect(result.output).toContain(conflict)
    expect(result.output).toContain(`${conflict} (line 1, column ${readRaw(target).indexOf('"corvus-ai@0.11.2"') + 1}): ${DUPLICATE}`)
    expect(result.output).toContain(`"plugin": "${ENTRY}"`)
    expect(result.output).not.toContain('Legacy "plugin" entries are left untouched;')
    expect(result.output.indexOf(conflict)).toBeLessThan(result.output.indexOf("The saved pin needs no change."))
    expect(result.output).toContain(`[warn]  ${resultLine("kept")} The saved pin needs no change.`)
    expect(result.output).toContain(`Delete "corvus-ai@0.11.2" from "plugin" in ${JSON.stringify(target)}`)
    expect(readRaw(target)).toBe(`{${legacy},"plugins":["${ENTRY}"]}`)
    expect(snapshot(sandbox)).toEqual(before)
  })
})
