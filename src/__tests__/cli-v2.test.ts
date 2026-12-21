import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve, sep } from "node:path"

/**
 * Installer subprocesses replace the environment and cwd with a fresh sandbox; PATH exposes only node.
 */

const ROOT = resolve(import.meta.dir, "../..")
const CLI = resolve(ROOT, "bin", "cli.mjs")

const packageJson = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf-8")) as { version: string }

// The installer pins its own version rather than a moving dist-tag.
const ENTRY = `corvus-ai@${packageJson.version}`

// Exclude the neighbouring comma, which may move when the plugins key is removed.
const LEGACY_KEY = '"plugin": ["corvus-ai@latest"]'

const NODE = Bun.which("node") ?? process.execPath
const RUN_MODES: readonly { readonly args: readonly string[] }[] = [{ args: [] }, { args: ["--dry-run"] }]

interface Sandbox {
  readonly root: string
  readonly cwd: string
  readonly configDir: string
  readonly env: Record<string, string>
}

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function createSandbox(options: { readonly xdg: boolean }): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "corvus-cli-v2-")))
  roots.push(root)

  const home = join(root, "home")
  const cwd = join(root, "work")
  const xdgConfig = join(root, "xdg-config")
  const configDir = options.xdg ? join(xdgConfig, "opencode") : join(home, ".config", "opencode")
  const bin = join(root, "bin")
  const temp = join(root, "tmp")

  mkdirSync(cwd, { recursive: true })
  mkdirSync(configDir, { recursive: true })
  mkdirSync(bin)
  mkdirSync(temp)
  symlinkSync(NODE, join(bin, "node"))

  return {
    root,
    cwd,
    configDir,
    env: {
      HOME: home,
      PATH: bin,
      TMPDIR: temp,
      XDG_CACHE_HOME: join(root, "cache"),
      ...(options.xdg ? { XDG_CONFIG_HOME: xdgConfig } : {}),
    },
  }
}

interface Result {
  readonly status: number | null
  readonly output: string
}

/**
 * Always check ancestor config existence before each spawn; throw to refuse external discovery.
 */
function assertIsolatedAncestors(sandbox: Sandbox): void {
  let current = dirname(sandbox.root)
  while (true) {
    for (const name of ["opencode.json", "opencode.jsonc", ".opencode/opencode.json", ".opencode/opencode.jsonc"]) {
      const candidate = join(current, name)
      if (existsSync(candidate)) throw new Error(`Config outside installer sandbox: ${candidate}`)
    }
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

function run(sandbox: Sandbox, args: readonly string[], cli = CLI): Result {
  assertIsolatedAncestors(sandbox)
  const result = spawnSync(NODE, [cli, ...args], {
    cwd: sandbox.cwd,
    env: sandbox.env,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  })

  if (result.error !== undefined) throw result.error

  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

const configFile = (sandbox: Sandbox, name = "opencode.json"): string => join(sandbox.configDir, name)

const seed = (sandbox: Sandbox, contents: string, name = "opencode.json"): string => {
  const file = configFile(sandbox, name)
  writeFileSync(file, contents)
  return file
}

const readRaw = (file: string): string => readFileSync(file, "utf-8")

const readData = (file: string): Record<string, unknown> => JSON.parse(readRaw(file)) as Record<string, unknown>

function snapshot(sandbox: Sandbox): Record<string, string> {
  const contents: Record<string, string> = {}
  const visit = (relative: string): void => {
    for (const entry of readdirSync(join(sandbox.root, relative), { withFileTypes: true })) {
      const name = join(relative, entry.name)
      const file = join(sandbox.root, name)
      if (entry.isDirectory()) {
        contents[name] = "directory"
        visit(name)
      } else if (entry.isSymbolicLink()) {
        contents[name] = `symlink:${readlinkSync(file)}`
      } else {
        contents[name] = `file:${readFileSync(file).toString("base64")}`
      }
    }
  }
  visit("")
  return contents
}

function writeFixture(file: string, contents: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, contents)
}

function seedManualItems(sandbox: Sandbox): string[] {
  const files = ["agent/corvus.md", "command/summary.md", "AGENTS.md", "skill/corvus-phase-0/SKILL.md"]
  for (const file of files) writeFixture(join(sandbox.configDir, file), "Corvus manual installation\n")
  writeFixture(join(sandbox.configDir, "skill/corvus-phase-0/references/notes.md"), "Corvus reference\n")
  return ["agent/corvus.md", "command/summary.md", "AGENTS.md", "skill/corvus-phase-0"]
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

function seedManagedPackages(sandbox: Sandbox): string[] {
  const dirs = [sandbox.configDir, join(sandbox.env.XDG_CACHE_HOME, "opencode"), join(sandbox.cwd, ".opencode")]
  for (const dir of dirs) {
    writeFixture(join(dir, "package.json"), `${JSON.stringify({
      private: true,
      dependencies: { "corvus-ai": "0.0.1", "other-package": "1.2.3" },
      devDependencies: { "dev-package": "4.5.6" },
    }, null, 2)}\n`)
    writeFixture(join(dir, "node_modules/corvus-ai/index.js"), "corvus package\n")
    writeFixture(join(dir, "node_modules/other-package/index.js"), "other package\n")
    writeFixture(join(dir, "keep.txt"), "Keep this file.\n")
  }
  return dirs
}

function expectCompatibilityNoticeBefore(result: Result, target: string, report: string): void {
  const notice = [
    `[info]  This installer writes the OpenCode 2 "plugins" key into ${target}.`,
    '[warn]  OpenCode 1 users: 1.18.15 and older reject a config containing "plugins"; later 1.x ignore it.',
    '[warn]  Keep corvus-ai@0.11.2 in "plugin" for OpenCode 1; remove the "plugins" key if the installer added it.',
  ].join("\n")
  expect(result.output).toContain(notice)
  expect(result.output.split(notice)).toHaveLength(2)
  expect(result.output.indexOf(report)).toBeGreaterThan(result.output.indexOf(notice) + notice.length)
}

function expectLegacyWarning(result: Result, target: string, entry = "corvus-ai@latest"): void {
  expect(result.output).toContain(`${target} also lists "${entry}" under the legacy "plugin" key. The installer never edits that key.`)
  if (entry === ENTRY) {
    expect(result.output).toContain(`OpenCode 2 loads "${entry}" once; identical specs in both keys are deduplicated.`)
    expect(result.output).toContain('You can remove it from "plugin" to keep one source.')
    expect(result.output).not.toContain("Duplicate plugin ID: corvus")
  } else {
    expect(result.output).toContain(`On OpenCode 2, "${entry}" loads instead of "${ENTRY}", even when the legacy entry is older; the "plugins" entry is marked failed ("Duplicate plugin ID: corvus").`)
    expect(result.output).toContain('For OpenCode 2, remove it from "plugin" yourself, then restart opencode.')
  }
}

function expectLegacyUninstallWarning(result: Result, target: string, entry = "corvus-ai@latest"): void {
  expect(result.output).toContain(`${target} still lists "${entry}" under the legacy "plugin" key. The installer never edits that key.`)
  expect(result.output).toContain('On OpenCode 2, that entry still loads Corvus; remove it to finish uninstalling. OpenCode 1 users can leave it only as the exact pin corvus-ai@0.11.2.')
  expect(result.output).not.toContain("Duplicate plugin ID: corvus")
  expect(result.output).not.toContain("This installer writes the OpenCode 2")
}

describe("cli install", () => {
  test("warns before flagless install creates the pinned global plugins entry without a project config", () => {
    const sandbox = createSandbox({ xdg: true })
    const target = configFile(sandbox)

    const result = run(sandbox, [])

    expect(result.status).toBe(0)
    expect(readData(target)).toEqual({ plugins: [ENTRY] })
    expect(result.output).toContain(target)
    expect(result.output).toContain("Corvus AI — Plugin Installer (OpenCode 2)")
    expect(result.output).toContain(`Target: ${target} (global)`)
    expect(result.output).toContain("Plugin installed for OpenCode 2!")
    expectCompatibilityNoticeBefore(result, target, "Plugin installed for OpenCode 2!")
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
    expect(readRaw(target)).toBe(`${prefix}[\n    "before",\n    "${ENTRY}",\n    "between",\n    "after"\n  ]${suffix}`)
  })

  test.each(["corvus-ai@0.0.1", "corvus-ai@0.11.2", "corvus-ai@latest"])("keeps legacy %s byte-identical and explains how to activate the saved pin", (entry) => {
    const sandbox = createSandbox({ xdg: true })
    const legacy = `"plugin": ["${entry}"]`
    const target = seed(sandbox, `{\n  ${legacy},\n  "model": "acme/model"\n}\n`)

    const result = run(sandbox, [])

    expect(result.status).toBe(0)
    expect(readRaw(target)).toBe(`{\n  "plugins": [\n    "${ENTRY}"\n  ],\n  ${legacy},\n  "model": "acme/model"\n}\n`)
    expectLegacyWarning(result, target, entry)
    expect(result.output).toContain("Plugin entry saved; legacy entry still loads on OpenCode 2.")
    expect(result.output).toContain(`  1. Remove "${entry}" from the legacy "plugin" key in ${target} for OpenCode 2.\n  2. Restart opencode to load "${ENTRY}".`)
    expect(result.output).not.toContain("Plugin installed for OpenCode 2!")
    expect(result.output).not.toContain("now available")
  })

  test("identical legacy and pinned specs load once and can be reduced to one source", () => {
    const sandbox = createSandbox({ xdg: true })
    const legacy = `"plugin": ["${ENTRY}"]`
    const target = seed(sandbox, `{\n  ${legacy}\n}\n`)

    const result = run(sandbox, [])

    expect(result.status).toBe(0)
    expectLegacyWarning(result, target, ENTRY)
    expect(readRaw(target)).toContain(legacy)
    expect(readData(target)).toEqual({ plugin: [ENTRY], plugins: [ENTRY] })
    expect(result.output).toContain("Plugin installed for OpenCode 2!")
    expect(result.output).toContain("1. Restart opencode to load the plugin.")
  })

  test("a legacy key without Corvus gets one informational line and remains byte-identical", () => {
    const sandbox = createSandbox({ xdg: true })
    const legacy = '"plugin" : [ "other-plugin" ]'
    const target = seed(sandbox, `{\n  ${legacy}\n}\n`)

    const result = run(sandbox, [])

    expect(result.status).toBe(0)
    expect(readRaw(target)).toContain(legacy)
    expect(result.output.split("\n").filter((line) => line.includes('legacy "plugin" key'))).toEqual([
      `[info]  ${target} has a legacy "plugin" key — left untouched. The installer never edits that key.`,
    ])
    expect(result.output).not.toContain("Duplicate plugin ID: corvus")
    expect(result.output).toContain("Plugin installed for OpenCode 2!")
  })

  test("uses ~/.config/opencode and a host-neutral custom-directory tip when XDG_CONFIG_HOME is unset", () => {
    const sandbox = createSandbox({ xdg: false })
    const target = seed(sandbox, "{}\n")

    const result = run(sandbox, [])

    expect(result.status).toBe(0)
    expect(target).toBe(join(sandbox.env.HOME, ".config", "opencode", "opencode.json"))
    expect(readData(target)).toEqual({ plugins: [ENTRY] })
    expect(result.output).not.toContain("Config dir from")
    expect(result.output).toContain("Run OpenCode with a custom XDG_CONFIG_HOME? Re-run with the same value:\n    XDG_CONFIG_HOME=<dir> npx corvus-ai")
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

    expect(result.output).toContain(`Current "plugins": "other-plugin@1.0.0", "${ENTRY}"`)
    if (entry !== null) {
      expectLegacyWarning(result, target, entry)
      expect(result.output.indexOf(`${target} also lists`)).toBeLessThan(result.output.indexOf(`"${ENTRY}" is already in the plugins array.`))
    }
    if (entry !== null && entry !== ENTRY) {
      expect(result.output).toContain("Nothing to write; remove the legacy entry above for OpenCode 2.")
      expect(result.output).not.toContain("Nothing to do.")
    } else {
      expect(result.output).toContain("Nothing to do.")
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
    expect(result.output).toContain(`"plugins" in ${target} is not an array.`)
    expect(result.output).toContain('OpenCode 2 expects "plugins": ["corvus-ai@1.2.3"]. Fix the key manually, then re-run.')
  })

  test("refuses an edit that would produce invalid JSON and writes nothing", () => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, '{"plugins":["other]plugin"], "theme":"unchanged"}\n', "opencode.jsonc")
    const before = snapshot(sandbox)

    const result = run(sandbox, [])

    expect(result.status).toBe(1)
    expect(result.output).toContain(`Refusing to edit ${target}: the change would produce invalid JSON (`)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("refuses an unparsable existing config and writes nothing", () => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, '{"plugins": [\n', "opencode.jsonc")
    const before = snapshot(sandbox)

    const result = run(sandbox, [])

    expect(result.status).toBe(1)
    expect(result.output).toContain(`Failed to parse ${target}:`)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(["absent", "existing"])("install dry-run warns before previewing an %s config and writes nothing", (state) => {
    const sandbox = createSandbox({ xdg: true })
    if (state === "existing") seed(sandbox, '{"plugins":["other", "corvus-ai@0.0.1"], "theme":"custom"}\n')
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--dry-run"])

    expect(result.status).toBe(0)
    expect(result.output).toContain("Dry run complete. No files were changed.")
    expectCompatibilityNoticeBefore(result, configFile(sandbox), state === "existing" ? "Will replace" : "Will add")
    expect(snapshot(sandbox)).toEqual(before)
  })
})

describe("cli uninstall", () => {
  test.each(["corvus-ai@latest", "corvus-ai@0.11.2"])("drops a corvus-only plugins key but reports legacy %s still loads on OpenCode 2", (entry) => {
    const sandbox = createSandbox({ xdg: true })
    const legacy = `"plugin": ["${entry}"]`
    const target = seed(sandbox, `{\n  ${legacy},\n  "plugins": ["corvus-ai@0.0.1"]\n}\n`)

    const result = run(sandbox, ["--uninstall", "--force"])

    expect(result.status).toBe(0)

    expect(readData(target)).toEqual({ plugin: [entry] })
    expect(readRaw(target)).toContain(legacy)
    expect(result.output).toContain(`Removed "corvus-ai@0.0.1" from ${target}`)
    expectLegacyUninstallWarning(result, target, entry)
    expect(result.output).toContain('Corvus removed from "plugins"; a legacy "plugin" entry still loads it on OpenCode 2 (see above).')
    expect(result.output).not.toContain("Plugin removed!")
    expect(result.output).not.toContain("Identical corvus specs")
    expect(result.output).not.toContain("This installer writes the OpenCode 2")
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

    const result = run(sandbox, ["--uninstall", "--force"])

    expect(result.status).toBe(0)
    for (const target of targets) {
      expect(readRaw(target)).toBe(`${prefix}[\n    "before",\n    "middle",\n    "corvus-ai-helper",\n    "after"\n  ]${suffix}`)
    }
    expect(result.output).not.toContain("Duplicate plugin ID: corvus")
  })

  test.each(["corvus-ai@latest", "corvus-ai@0.11.2"])("legacy-only %s gets host-specific guidance and nothing-to-remove without writes", (entry) => {
    const sandbox = createSandbox({ xdg: true })
    const target = join(sandbox.cwd, "opencode.json")
    const contents = `{\n  "plugin": ["${entry}"],\n  "model": "acme/model"\n}\n`
    writeFixture(target, contents)
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--uninstall", "--force"])

    expect(result.status).toBe(0)
    expectLegacyUninstallWarning(result, target, entry)
    expect(result.output).toContain('Nothing to remove from "plugins" or managed packages.')
    expect(result.output).not.toContain("Plugin removed!")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("reports successful removal and cleans managed packages while keeping unrelated dependencies and files", () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `${JSON.stringify({ plugins: [ENTRY] })}\n`)
    const dirs = seedManagedPackages(sandbox)

    const result = run(sandbox, ["--uninstall", "--force"])

    expect(result.status).toBe(0)
    expect(result.output).toContain("Corvus AI — Plugin Uninstaller (OpenCode 2)")
    expect(result.output).toContain("Plugin removed!")
    expect(readData(configFile(sandbox))).toEqual({})
    for (const dir of dirs) {
      expect(readData(join(dir, "package.json"))).toEqual({
        private: true,
        dependencies: { "other-package": "1.2.3" },
        devDependencies: { "dev-package": "4.5.6" },
      })
      expect(existsSync(join(dir, "node_modules/corvus-ai"))).toBe(false)
      expect(readRaw(join(dir, "node_modules/other-package/index.js"))).toBe("other package\n")
      expect(readRaw(join(dir, "keep.txt"))).toBe("Keep this file.\n")
    }
  })

  test("reports nothing to remove instead of success when no entries or managed packages exist", () => {
    const sandbox = createSandbox({ xdg: true })
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--uninstall", "--force"])

    expect(result.status).toBe(0)
    expect(result.output).toContain('corvus-ai was not found in any "plugins" array.')
    expect(result.output).toContain('Nothing to remove from "plugins" or managed packages.')
    expect(result.output).not.toContain("Plugin removed!")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("managed-only cleanup reports that a legacy entry still loads Corvus", () => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, `{\n  ${LEGACY_KEY}\n}\n`)
    seedManagedPackages(sandbox)

    const result = run(sandbox, ["--uninstall", "--force"])

    expect(result.status).toBe(0)
    expect(readRaw(target)).toBe(`{\n  ${LEGACY_KEY}\n}\n`)
    expectLegacyUninstallWarning(result, target)
    expect(result.output).toContain('Managed packages cleaned; a legacy "plugin" entry still loads Corvus on OpenCode 2 (see above).')
    expect(result.output).not.toContain("Plugin removed!")
  })

  test("warns about an unmanaged ancestor package without deleting it", () => {
    const sandbox = createSandbox({ xdg: true })
    const stale = join(sandbox.root, "node_modules/corvus-ai")
    writeFixture(join(stale, "index.js"), "unmanaged package\n")
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--uninstall", "--force"])

    expect(result.status).toBe(0)
    expect(result.output).toContain(stale)
    expect(result.output).toContain("These are outside OpenCode's managed directories.")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("uninstall dry-run writes nothing to configs or managed and unmanaged packages", () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{\n  ${LEGACY_KEY},\n  "plugins": ["other", "${ENTRY}"]\n}\n`)
    writeFixture(join(sandbox.cwd, "opencode.json"), `${JSON.stringify({ plugins: [ENTRY], theme: "custom" })}\n`)
    seedManagedPackages(sandbox)
    writeFixture(join(sandbox.root, "node_modules/corvus-ai/index.js"), "unmanaged package\n")
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--uninstall", "--dry-run", "--force"])

    expect(result.status).toBe(0)
    expect(result.output).toContain("Dry run complete. No files were changed.")
    expect(result.output).not.toContain("This installer writes the OpenCode 2")
    expect(snapshot(sandbox)).toEqual(before)
  })
})

describe("cli migrate", () => {
  test.each([
    ["an unparsable config", '{"plugins": [\n', "Failed to parse"],
    ["a non-array plugins value", '{"plugins": "corvus-ai"}\n', 'is not an array.'],
  ])("migration refuses %s before cleanup with install-equivalent diagnostics", (_label, contents, diagnostic) => {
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
    expect(result.output.split("\n").filter((line) => line.startsWith("[error]"))).toEqual(
      installResult.output.split(installTarget).join(target).split("\n").filter((line) => line.startsWith("[error]")),
    )
    expect(snapshot(sandbox)).toEqual(before)
    expect(snapshot(installSandbox)).toEqual(installBefore)
    for (const item of manualItems) expect(existsSync(join(sandbox.configDir, item))).toBe(true)
  })

  test("migration leaves config bytes intact but removes manual items before an invalid-result refusal", () => {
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

    expect([result.status, installResult.status]).toEqual([1, 1])
    expect(result.output).toContain(`Refusing to edit ${target}: the change would produce invalid JSON (`)
    expect(result.output.split("\n").filter((line) => line.startsWith("[error]"))).toEqual(
      installResult.output.split(installTarget).join(target).split("\n").filter((line) => line.startsWith("[error]")),
    )
    expect(result.output.indexOf("[ok]    Removed:")).toBeLessThan(result.output.indexOf("[error] Refusing to edit"))
    expect(readRaw(target)).toBe(contents)
    expect(snapshot(sandbox)).toEqual(expected)
    expect(snapshot(installSandbox)).toEqual(installBefore)
    for (const item of manualItems) expect(existsSync(join(sandbox.configDir, item))).toBe(false)
  })

  test("warns before removing enumerated manual items and pins plugins while preserving unrelated files and settings", () => {
    const sandbox = createSandbox({ xdg: true })
    const manualItems = seedManualItems(sandbox)
    const unrelated = seedUnrelatedFiles(sandbox)
    const prefix = `{\n  // Keep this comment.\n  ${LEGACY_KEY},\n  "plugins": `
    const suffix = ',\n  "theme" : "custom",\n  /* Keep this too. */\n  "model": "acme/model"\n}\n'
    const target = seed(sandbox, `${prefix}["before", "corvus-ai@0.0.1", "between", "corvus-ai", "after"]${suffix}`, "opencode.jsonc")

    const result = run(sandbox, ["--migrate", "--force"])

    expect(result.status).toBe(0)
    expect(result.output).toContain("Corvus AI — Migration Tool (OpenCode 2)")
    expect(result.output).toContain(`Plugin target: ${target} (global)`)
    expect(result.output).toContain("Migration complete; legacy entry still loads on OpenCode 2.")
    expect(result.output).toContain(`1. Remove "corvus-ai@latest" from the legacy "plugin" key in ${target} for OpenCode 2.\n  2. Restart opencode to load "${ENTRY}".`)
    expect(result.output).not.toContain("are now loaded")
    expectCompatibilityNoticeBefore(result, target, "[ok]    Removed:")
    for (const item of manualItems) expect(existsSync(join(sandbox.configDir, item))).toBe(false)
    for (const [file, contents] of Object.entries(unrelated)) expect(readRaw(join(sandbox.configDir, file))).toBe(contents)
    expect(readRaw(target)).toBe(`${prefix}[\n    "before",\n    "${ENTRY}",\n    "between",\n    "after"\n  ]${suffix}`)
    expectLegacyWarning(result, target)
  })

  test("warns before installing the pinned entry when migration finds no manual items", () => {
    const sandbox = createSandbox({ xdg: true })
    const unrelated = seedUnrelatedFiles(sandbox)
    writeFixture(join(sandbox.configDir, "AGENTS.md"), "# Other project instructions\n")

    const result = run(sandbox, ["--migrate", "--force"])

    expect(result.status).toBe(0)
    expect(result.output).toContain(`No manual corvus files found in ${sandbox.configDir}`)
    expect(result.output).toContain("Migration complete!")
    expect(result.output).toContain("1. Restart opencode to load the plugin.")
    expectCompatibilityNoticeBefore(result, configFile(sandbox), `[ok]    Added "${ENTRY}"`)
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
    expectCompatibilityNoticeBefore(result, configFile(sandbox), hasConfig ? "Would replace" : "Would add")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(RUN_MODES.flatMap(({ args }) => [null, ENTRY, "corvus-ai@latest"].map((entry) => ({ args, entry }))))("current migration distinguishes legacy action from nothing to do without a notice or writes: %j", ({ args, entry }) => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, `${JSON.stringify({ ...(entry === null ? {} : { plugin: [entry] }), plugins: [ENTRY], model: "acme/model" })}\n`)
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--migrate", "--force", ...args])

    expect(result.status).toBe(0)
    expect(result.output).toContain("is already in the plugins array")
    if (entry !== null) expectLegacyWarning(result, target, entry)
    if (entry !== null && entry !== ENTRY) {
      expect(result.output).toContain("Nothing to write; remove the legacy entry above for OpenCode 2.")
      expect(result.output).not.toContain("Nothing to do.")
    } else {
      expect(result.output).toContain("Nothing to do.")
      expect(result.output).not.toContain("Nothing to write;")
    }
    expect(result.output).not.toContain("This installer writes the OpenCode 2")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("warns before migration cleanup even when the plugin entry is current", () => {
    const sandbox = createSandbox({ xdg: true })
    const manualItems = seedManualItems(sandbox)
    const contents = `${JSON.stringify({ plugins: [ENTRY] })}\n`
    const target = seed(sandbox, contents)

    const result = run(sandbox, ["--migrate", "--force"])

    expect(result.status).toBe(0)
    expectCompatibilityNoticeBefore(result, target, "[ok]    Removed:")
    for (const item of manualItems) expect(existsSync(join(sandbox.configDir, item))).toBe(false)
    expect(readRaw(target)).toBe(contents)
    expect(result.output).toContain(`Removed ${manualItems.length} corvus item(s) from ${sandbox.configDir}`)
    expect(result.output).toContain(`Manual files removed: ${manualItems.length}`)
    expect(result.output).not.toContain("Nothing to do.")
  })
})

describe("cli output order", () => {
  test.each([
    { migrate: false, dryRun: false },
    { migrate: false, dryRun: true },
    { migrate: true, dryRun: false },
    { migrate: true, dryRun: true },
  ])("notice and recovery guidance precede legacy instructions and the plan: %j", ({ migrate, dryRun }) => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, `{\n  ${LEGACY_KEY}\n}\n`)
    if (migrate) seedManualItems(sandbox)
    const before = snapshot(sandbox)
    const args = [...(migrate ? ["--migrate", "--force"] : []), ...(dryRun ? ["--dry-run"] : [])]

    const result = run(sandbox, args)

    expect(result.status).toBe(0)
    const legacyStart = `${target} also lists "corvus-ai@latest"`
    const legacyEnd = 'For OpenCode 2, remove it from "plugin" yourself, then restart opencode.'
    expectCompatibilityNoticeBefore(result, target, legacyStart)
    expectLegacyWarning(result, target)
    expect(result.output.indexOf(legacyEnd)).toBeLessThan(result.output.indexOf(migrate ? "Would add" : "Will add"))
    if (dryRun) expect(snapshot(sandbox)).toEqual(before)
    else expect(readRaw(target)).toContain(LEGACY_KEY)
  })
})

describe("cli options", () => {
  test("help explains the OpenCode 1 hazard, exact pin and recovery without writing anything", () => {
    const sandbox = createSandbox({ xdg: true })
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--help"])

    expect(result.status).toBe(0)
    expect(result.output).toContain([
      'This installer writes the OpenCode 2 "plugins" key into the global config.',
      'OpenCode 1 users: 1.18.15 and older reject a config containing "plugins"; later 1.x ignore it.',
      'Keep corvus-ai@0.11.2 in "plugin" for OpenCode 1; remove the "plugins" key if the installer added it.',
    ].join("\n"))
    expect(result.output).not.toContain('OpenCode 1 users: keep corvus-ai@0.11.2 in your "plugin" array; this installer writes the OpenCode 2 "plugins" key.')
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(RUN_MODES)("an unreadable own version warns about the moving tag and uses latest only as fallback: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const cli = join(sandbox.root, "installer/bin/cli.mjs")
    writeFixture(cli, readRaw(CLI))
    expect(existsSync(join(sandbox.root, "installer/package.json"))).toBe(false)
    const before = snapshot(sandbox)

    const result = run(sandbox, args, cli)

    expect(result.status).toBe(0)
    expect(result.output).toContain('Could not read this package\'s version; using "corvus-ai@latest". A moving tag can change the installed version on a later resolution; pin an explicit version in "plugins" to keep it fixed.')
    expect(result.output).not.toContain('Pin an explicit version in "plugins" if v2 support is missing.')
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
    expect(result.output).toContain("Unknown option: --unknown")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("rejects combining uninstall and migrate without writing anything", () => {
    const sandbox = createSandbox({ xdg: true })
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--uninstall", "--migrate", "--force"])

    expect(result.status).toBe(1)
    expect(result.output).toContain("--uninstall and --migrate cannot be used together.")
    expect(snapshot(sandbox)).toEqual(before)
  })
})
