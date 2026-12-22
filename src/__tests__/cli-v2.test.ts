import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import jsonc from "jsonc-parser"
import {
  CLI, NODE, ROOT, ENTRY, COMMAND, RUN_MODES, EVERY_FLOW, cleanupSandboxes, createSandbox, run, runAfterPrompt, runKilledAtCall, stateOf,
  configFile, seed, readRaw, readData, snapshot, writeFixture, backupOf,
  selectTemporaryRoot, assertIsolatedAncestors, stageInstaller,
  type Sandbox, type Result,
} from "./fixtures/installer-sandbox"

const LEGACY_KEY = '"plugin": ["corvus-ai@latest"]'
const savedLine = `[ok]    Saved "${ENTRY}" in "opencode.json".`
const noPackages = '[info]  No package is inspected or deleted; uninstall only edits "plugins" in the global config files.'
const listHeading = "[warn]  Other Corvus entries, left as written:"
const installAdvice = '[warn]  These entries may load instead of, or duplicate, the pin. Remove the ones you do not want by hand; the installer does not edit them.'
const uninstallAdvice = `[warn]  These entries stay configured and may still load Corvus (a project file's entries in that project). Remove the ones you do not want by hand; the installer never edits the "plugin" key or a project file.`
const notice = (target: string): string => [
  `[info]  This installer writes the OpenCode 2 "plugins" key into ${JSON.stringify(target)}.`,
  '[warn]  OpenCode 1 users: 1.18.15 and older reject a config containing "plugins"; later 1.x ignore it.',
  '[warn]  Keep corvus-ai@0.11.2 in "plugin" for OpenCode 1; remove the "plugins" key if the installer added it.',
].join("\n")

afterEach(cleanupSandboxes)

function expectCompatibilityNoticeBefore(result: Result, target: string, report: string): void {
  expect(result.output.split(notice(target))).toHaveLength(2)
  expect(result.output.indexOf(report)).toBeGreaterThan(result.output.indexOf(notice(target)) + notice(target).length)
}

function expectOnly(sandbox: Sandbox, before: Record<string, string>, edits: Record<string, string>): void {
  const expected = { ...before }
  for (const [file, text] of Object.entries(edits)) expected[relative(sandbox.root, file)] = `file:${Buffer.from(text).toString("base64")}`
  expect(snapshot(sandbox)).toEqual(expected)
}

describe("cli install", () => {
  test("warns before flagless install creates the pinned global plugins entry without a project config", () => {
    const sandbox = createSandbox({ xdg: true })
    const target = configFile(sandbox)

    const result = run(sandbox, [])

    expect(result.status).toBe(0)
    expect(readData(target)).toEqual({ plugins: [ENTRY] })
    expect(result.output).toContain("Corvus AI - Plugin Installer (OpenCode 2)")
    expect(result.output).toContain(`Config directory: ${JSON.stringify(sandbox.configDir)} (global, from XDG_CONFIG_HOME)`)
    expectCompatibilityNoticeBefore(result, target, savedLine)
    expect(result.output).toContain(`\n${savedLine}\n\n  Next steps:\n  1. Restart opencode; it reads its config when it starts.\n  2. Start with @corvus for multi-agent orchestration.\n  Docs: https://github.com/NachoFLizaur/corvus\n`)
    expect(result.output).not.toContain("XDG_CONFIG_HOME=<dir>")
    for (const name of ["opencode.json", "opencode.jsonc", ".opencode"]) expect(existsSync(join(sandbox.cwd, name))).toBe(false)
  })

  test.each([
    ["--v2", "[info]  --v2 is deprecated and no longer needed; OpenCode 2 is the only supported host (no-op)."],
    ["--global", "[info]  The installer always targets the global OpenCode 2 config, so --global is implied (no-op)."],
    ["--force", undefined],
  ])("%s changes nothing about what install writes", (flag, note) => {
    const sandbox = createSandbox({ xdg: true })
    const result = run(sandbox, [flag])
    expect(result.status).toBe(0)
    if (note) expect(result.output.split(note)).toHaveLength(2)
    expect(result.output).toContain(savedLine)
    expect(readRaw(configFile(sandbox))).toBe(`{\n  "plugins": ["${ENTRY}"]\n}\n`)
  })

  test("sets an older pin in place and preserves comments and unrelated settings byte-for-byte", () => {
    const sandbox = createSandbox({ xdg: true })
    const text = '{\n  // my settings\n  "theme": "dark", /* keep */\n  "plugins": ["first", "corvus-ai@0.0.1", "last"],\n}\n'
    const target = seed(sandbox, text, "opencode.jsonc")
    const before = snapshot(sandbox)

    const result = run(sandbox, [])

    expect(result.status).toBe(0)
    expect(result.output).toContain(`[ok]    Saved "${ENTRY}" in "opencode.jsonc".`)
    expectOnly(sandbox, before, { [target]: text.replace("corvus-ai@0.0.1", ENTRY) })
  })

  test.each(["corvus-ai@0.0.1", "corvus-ai@0.11.2", "corvus-ai@latest", ENTRY])("lists legacy %s before saving the pin, keeps the key byte-identical and ends with a warning", entry => {
    const sandbox = createSandbox({ xdg: true })
    const legacy = `"plugin": ["${entry}"]`
    const target = seed(sandbox, `{\n  ${legacy}\n}\n`)

    const result = run(sandbox, [])

    expect(result.status).toBe(0)
    const listed = `${listHeading}\n[warn]    "plugin" in "opencode.json", line 2: "${entry}"\n${installAdvice}\n`
    expect(result.output).toContain(`${notice(target)}\n${listed}\n[warn]  Saved "${ENTRY}" in "opencode.json". Other Corvus entries are listed above.\n`)
    expect(result.output).not.toContain("[ok]")
    expect(readRaw(target)).toBe(`{\n  ${legacy},\n  "plugins": ["${ENTRY}"]\n}\n`)
  })

  test("a plugin key without Corvus stays byte-identical and is not listed", () => {
    const sandbox = createSandbox({ xdg: true })
    const legacy = '"plugin": ["some-other-plugin", ["tuple-plugin", {}]]'
    const target = seed(sandbox, `{\n  ${legacy}\n}\n`)

    const result = run(sandbox, [])

    expect(result.status).toBe(0)
    expect(result.output).toContain(savedLine)
    expect(result.output).not.toMatch(/Other Corvus entries|some-other-plugin|tuple-plugin/)
    expect(readRaw(target)).toContain(legacy)
  })

  test("uses ~/.config/opencode and a custom-directory tip pinned to this version when XDG_CONFIG_HOME is unset", () => {
    const sandbox = createSandbox({ xdg: false })

    const result = run(sandbox, [])

    expect(result.status).toBe(0)
    expect(readData(configFile(sandbox))).toEqual({ plugins: [ENTRY] })
    expect(result.output).toContain(`Config directory: ${JSON.stringify(sandbox.configDir)} (global, default under HOME)`)
    expect(result.output).toContain(`  Does OpenCode run with a different XDG_CONFIG_HOME or OPENCODE_CONFIG_DIR? Re-run with the same value, e.g.:\n    XDG_CONFIG_HOME=<dir> ${COMMAND}\n`)
  })

  test.each(RUN_MODES)("refuses to edit a non-array plugins key and leaves the file untouched: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, '{\n  "plugins": "corvus-ai@0.0.1"\n}\n')
    const before = snapshot(sandbox)

    const result = run(sandbox, args)

    expect(result.status).toBe(1)
    expect(result.output).toContain(`[error] "plugins" in ${JSON.stringify(target)} is not an array at line 2, column 14.\n[error] OpenCode 2 expects "plugins": ["corvus-ai@1.2.3"]. Fix the key manually, then re-run.\n[error] Install refused. No files were changed. Fix the "plugins" key manually, then run '${COMMAND}' again.\n`)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("installs beside a plugin whose string contains a closing bracket", () => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, '{"plugins": ["odd]name"], "theme": "dark"}\n')

    const result = run(sandbox, [])

    expect(result.status).toBe(0)
    expect(readRaw(target)).toBe(`{"plugins": ["odd]name", "${ENTRY}"], "theme": "dark"}\n`)
  })

  test.each(["absent", "existing"])("install dry-run warns before previewing an %s config and writes nothing", state => {
    const sandbox = createSandbox({ xdg: true })
    const target = configFile(sandbox)
    if (state === "existing") seed(sandbox, '{"theme": "dark"}\n')
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--dry-run"])

    expect(result.status).toBe(0)
    const planned = `[info]  Would save "${ENTRY}" in "opencode.json".`
    expectCompatibilityNoticeBefore(result, target, planned)
    expect(result.output).toContain(`\n${planned}\n  Docs: https://github.com/NachoFLizaur/corvus\n[info]  Dry run complete. No files were changed.\n`)
    expect(result.output).not.toMatch(/Next steps|\[ok\]/)
    expect(snapshot(sandbox)).toEqual(before)
  })
})

describe("cli uninstall", () => {
  test.each(["corvus-ai@latest", "corvus-ai@0.11.2"])("drops a corvus-only plugins key and lists legacy %s as left behind", entry => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, `{\n  "plugin": ["${entry}"],\n  "plugins": ["corvus-ai@0.0.1"]\n}\n`)

    const result = run(sandbox, ["--uninstall", "--force"])

    expect(result.status).toBe(0)
    expect(readRaw(target)).toBe(`{\n  "plugin": ["${entry}"]\n}\n`)
    expect(result.output).toContain("Corvus AI - Plugin Uninstaller (OpenCode 2)")
    expect(result.output).toContain(`${listHeading}\n[warn]    "plugin" in "opencode.json", line 2: "${entry}"\n${uninstallAdvice}\n${noPackages}\n[info]  The emptied "plugins" key was removed from "opencode.json".\n\n[warn]  Removed 1 Corvus entry from "opencode.json". Other Corvus entries are listed above.\n`)
    expect(result.output).not.toMatch(/\[ok\]|This installer writes the OpenCode 2/)
  })

  test("removes only corvus entries and preserves comments, settings and plugin order", () => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, '{\n  // keep me\n  "theme": "dark",\n  "plugins": ["first", "corvus-ai@0.0.1", "last", {"package": "corvus-ai", "options": {}}]\n}\n', "opencode.jsonc")

    const result = run(sandbox, ["--uninstall", "--force"])

    expect(result.status).toBe(0)
    expect(readRaw(target)).toBe('{\n  // keep me\n  "theme": "dark",\n  "plugins": ["first",  "last" ]\n}\n')
    expect(result.output).toContain(`${noPackages}\n\n[ok]    Removed 2 Corvus entries from "opencode.jsonc".\n  Docs: https://github.com/NachoFLizaur/corvus\n`)
  })

  test.each(EVERY_FLOW.filter(({ args }) => args.includes("--uninstall")))("legacy-only config: nothing to remove, the entry is listed and no byte changes: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{\n  ${LEGACY_KEY}\n}\n`)
    const before = snapshot(sandbox)

    const result = run(sandbox, args)

    expect(result.status).toBe(0)
    expect(result.output).toContain(`[warn]    "plugin" in "opencode.json", line 2: "corvus-ai@latest"\n${uninstallAdvice}\n`)
    expect(result.output).toContain('\n[warn]  No Corvus entry found in "plugins" in the global config files; nothing to remove. Other Corvus entries are listed above.\n')
    expect(result.output).not.toContain("[y/N]")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("reports nothing to remove at ok level when no entry exists anywhere", () => {
    const sandbox = createSandbox({ xdg: true })
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--uninstall"])

    expect(result.status).toBe(0)
    expect(result.output).toContain(`${noPackages}\n\n[ok]    No Corvus entry found in "plugins" in the global config files; nothing to remove.\n`)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("uninstall dry-run names the removal and writes nothing", () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{\n  ${LEGACY_KEY},\n  "plugins": ["${ENTRY}", "other"]\n}\n`)
    const before = snapshot(sandbox)

    const result = run(sandbox, ["--uninstall", "--dry-run"])

    expect(result.status).toBe(0)
    expect(result.output).toContain('\n[warn]  Would remove 1 Corvus entry from "opencode.json". Other Corvus entries are listed above.\n  Docs: https://github.com/NachoFLizaur/corvus\n[info]  Dry run complete. No files were changed.\n')
    expect(result.output).not.toContain("[y/N]")
    expect(snapshot(sandbox)).toEqual(before)
  })
})

describe("the removed --migrate option", () => {
  const removal = /^\[error\] --migrate was removed in \d+\.\d+\.\d+\. Remove manual-install files by hand; see "Manual Install" in the README: https:\/\/github\.com\/NachoFLizaur\/corvus\n$/
  const companions = ["--dry-run", "--force", "--uninstall", "--help", "-h", "--global", "--v2", "--unknown"]
  const combinations = [["--migrate"], ["--migrate", "--migrate"], ...companions.flatMap(flag => [["--migrate", flag], [flag, "--migrate"]]), ["--uninstall", "--force", "--migrate", "--dry-run"]]
  const populate = (sandbox: Sandbox): void => {
    const config = seed(sandbox, '{"plugins": ["corvus-ai@0.0.1"]}\n')
    seed(sandbox, '{"plugins": [', "opencode.jsonc")
    writeFixture(backupOf(config), "{}")
    symlinkSync(join(ROOT, "agent"), join(sandbox.configDir, "agent"))
    writeFixture(join(sandbox.configDir, "commands/summary.md"), "copied command\n")
    writeFixture(join(sandbox.configDir, "skill/corvus-phase-0/SKILL.md"), "copied skill\n")
    writeFixture(join(sandbox.configDir, ".corvus-ai-migration/agent/corvus.md"), "set aside\n")
  }

  test.each(combinations.map(args => ({ args })))("prints one removal line, exits non-zero, and reads and changes nothing: $args", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    populate(sandbox)
    const before = stateOf(sandbox)

    const result = runKilledAtCall(sandbox, args)

    expect(result.output).toMatch(removal)
    expect(result.status).toBe(1)
    expect([result.calls, result.accessed]).toEqual([[], []])
    expect(stateOf(sandbox)).toEqual(before)
  })

  test("writes the line to the error stream and nothing to the output stream", () => {
    const sandbox = createSandbox({ xdg: true })
    const result = spawnSync(NODE, [CLI, "--uninstall", "--migrate"], { cwd: sandbox.cwd, env: sandbox.env, encoding: "utf-8" })
    expect([result.status, result.stdout]).toEqual([1, ""])
    expect(result.stderr).toMatch(removal)
  })

  test("prints the same line whatever the environment and the installer's own version are", () => {
    const base = createSandbox({ xdg: true })
    populate(base)
    const sandbox = { ...base, env: { ...base.env, OPENCODE_CONFIG_DIR: "", OPENCODE_CONFIG: "PRIVATE_FILE" } }
    const cli = stageInstaller(sandbox)
    rmSync(join(dirname(dirname(cli)), "package.json"))
    chmodSync(sandbox.configDir, 0o000)
    try {
      for (const args of [["--migrate"], ["--dry-run", "--migrate"]]) {
        const result = run(sandbox, args, cli)
        expect(result.output).toMatch(removal)
        expect(result.status).toBe(1)
      }
    } finally { chmodSync(sandbox.configDir, 0o755) }
  })

  test("install and uninstall no longer accept it as a way to run, and help does not offer it", () => {
    const sandbox = createSandbox({ xdg: true })
    expect(run(sandbox, ["--help"]).output).not.toMatch(/migrat/i)
    for (const args of [[], ["--uninstall", "--force"]]) expect(run(sandbox, args).output).not.toMatch(/migrat/i)
  })
})

describe("a run that ends early on a pipe that is already full", () => {
  const lateReader = `{ dd if=/dev/zero bs=65536 count=4 2>/dev/null & filler=$!; sleep 0.3; "$0" "$@"; echo "exit=$?"; wait "$filler"; } 2>&1 | { sleep 1; LC_ALL=C tr -d '\\000'; }`

  test.each<{ name: string; args: string[]; env: Record<string, string>; status: number; phrase: string }>([
    { name: "the removed --migrate option", args: ["--migrate"], env: {}, status: 1, phrase: "[error] --migrate was removed in" },
    { name: "an empty OPENCODE_CONFIG_DIR", args: ["--uninstall"], env: { OPENCODE_CONFIG_DIR: "" }, status: 1, phrase: "[error] Uninstall refused. No files were changed." },
    { name: "an unknown option", args: ["--unknown"], env: {}, status: 1, phrase: `[error] Run '${COMMAND} --help' for usage.` },
    { name: "help", args: ["--help"], env: {}, status: 0, phrase: 'Keep corvus-ai@0.11.2 in "plugin" for OpenCode 1' },
  ])("$name still prints its whole text once the reader starts, exits $status, and reads and changes nothing", ({ args, env, status, phrase }) => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, env: { ...base.env, ...env } }
    seed(sandbox, '{"plugins": ["corvus-ai@0.0.1"]}\n')
    const before = stateOf(sandbox)
    const direct = run(sandbox, args)
    expect(direct.status).toBe(status)
    expect(direct.output).toContain(phrase)

    const piped = spawnSync("/bin/sh", ["-c", lateReader, NODE, CLI, ...args], { cwd: sandbox.cwd, env: { ...sandbox.env, PATH: "/usr/bin:/bin" }, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000 })

    expect([piped.status, piped.stderr]).toEqual([0, ""])
    expect(piped.stdout).toBe(`${direct.output}exit=${status}\n`)
    const traced = runKilledAtCall(sandbox, args)
    expect([traced.status, traced.calls, traced.accessed]).toEqual([status, [], []])
    expect(stateOf(sandbox)).toEqual(before)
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
})

describe("cli terminal output", () => {
  test.each([[], ["--uninstall", "--force"]])("closes refusals with sentences and a single unchanged-state statement: %j", (...args: string[]) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, "{invalid")
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(1)
    const closing = result.output.trimEnd().split("\n").at(-1)!
    expect(closing).toBe(`[error] ${args.length ? "Uninstall" : "Install"} refused. No files were changed. Fix the JSON syntax at that position, then run '${COMMAND}${args.length ? " --uninstall" : ""}' again.`)
    expect(snapshot(sandbox)).toEqual(before)
  })

  const controls = "\x1b[2J\x1b]0;title\x07\x85\x7f\u202e\u2028\u2029"
  const escaped = (value: string): string => JSON.stringify(value).replace(/[^\x20-\x7e]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)

  test.each(EVERY_FLOW)("escapes hostile entry specs in the list of other entries: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const entry = `corvus-ai@${controls}`
    seed(sandbox, `${JSON.stringify({ plugin: [entry, [entry, {}]], plugins: ["corvus-ai@0.0.1", { package: entry, options: null }] })}\n`)
    writeFixture(join(sandbox.cwd, "opencode.json"), JSON.stringify({ plugins: [entry] }))
    const before = snapshot(sandbox)

    const result = run(sandbox, args)

    expect(result.status).toBe(0)
    expect(result.output).toMatch(/^[\x20-\x7e\n]*$/)
    expect(result.output.split(escaped(entry))).toHaveLength(4)
    if (args.includes("--dry-run")) expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(EVERY_FLOW)("escapes filesystem path controls from HOME and from XDG_CONFIG_HOME: %j", ({ args }) => {
    for (const xdg of [false, true]) {
      const base = createSandbox({ xdg })
      const moved = join(base.root, `moved-${controls}-dir`)
      const sandbox = { ...base, configDir: join(moved, xdg ? "opencode" : ".config/opencode"), env: { ...base.env, ...(xdg ? { XDG_CONFIG_HOME: moved } : { HOME: moved }) } }
      mkdirSync(sandbox.configDir, { recursive: true })
      const target = seed(sandbox, `${JSON.stringify({ plugins: ["corvus-ai@0.0.1"] })}\n`)
      const before = snapshot(sandbox)

      const result = run(sandbox, args)

      expect(result.status).toBe(0)
      expect(result.output).toMatch(/^[\x20-\x7e\n]*$/)
      expect(result.output).toContain(`Config directory: ${escaped(sandbox.configDir)}`)
      if (!args.includes("--uninstall")) expect(result.output).toContain(escaped(target))
      if (args.includes("--dry-run")) expect(snapshot(sandbox)).toEqual(before)
      else expectOnly(sandbox, before, { [target]: args.includes("--uninstall") ? "{}\n" : `${JSON.stringify({ plugins: [ENTRY] })}\n` })
    }
  })

  test.each(EVERY_FLOW)("escapes unknown argument controls: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const arg = `--unknown-${controls}`
    const before = snapshot(sandbox)

    const result = run(sandbox, [...args, arg])

    expect(result.status).toBe(1)
    expect(result.output).toBe(`[error] Unknown option: ${escaped(arg)}\n[error] Run '${COMMAND} --help' for usage.\n`)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(EVERY_FLOW)("reports malformed config positions without contents: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const badLine = '  "apiKey": "PRIVATE_SENTINEL", !'
    const target = seed(sandbox, `{\r\n  /* private comment */\r\n${badLine}\r\n}\n`, "opencode.jsonc")
    const before = snapshot(sandbox)

    const result = run(sandbox, args)

    expect(result.status).toBe(1)
    expect(result.output.split("\n").filter((line) => line.startsWith("[error]"))).toEqual([
      `[error] Failed to parse ${escaped(target)} at line 3, column ${badLine.indexOf("!") + 1}.`,
      `[error] ${args.includes("--uninstall") ? "Uninstall" : "Install"} refused. No files were changed. Fix the JSON syntax at that position, then run '${COMMAND}${args.includes("--uninstall") ? " --uninstall" : ""}' again.`,
    ])
    expect(result.output).not.toMatch(/PRIVATE|SENTINEL|apiKey/)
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
    expect(result.output).toContain(`[error] Cannot inspect ${escaped(configFile(sandbox))}: it is not a regular file.`)
    expect(result.output).not.toContain("node:fs")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("omits config contents from diagnostics of an unexpected root", () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, '"PRIVATE_SENTINEL"\n')
    const before = snapshot(sandbox)

    const result = run(sandbox, [])

    expect(result.status).toBe(1)
    expect(result.output).not.toMatch(/PRIVATE_SENTINEL|TypeError:/)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(EVERY_FLOW)("the screens state the write and list entries without saying what OpenCode loads: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{"plugin":["corvus-ai@0.11.2"],"plugins":["corvus-ai@0.0.1","-corvus",{"package":"corvus-ai","options":null}]}`)
    writeFixture(join(sandbox.cwd, ".opencode/opencode.json"), '{"plugins":["corvus-ai@0.10.0","-corvus"]}')
    for (const result of [run(sandbox, args), run(sandbox, args)]) {
      expect(result.status).toBe(0)
      expect(result.output).not.toMatch(/\bloads\b|\bloaded\b|will load|expected to|predict|deduplicated|disabled|\bactive\b|\bignores\b|duplicate plugin id|cannot be determined/i)
    }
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
  (no flags)     Install for OpenCode 2 (2.0.20 or later): save ${ENTRY} in "plugins"
                 in the global config ($OPENCODE_CONFIG_DIR, else $XDG_CONFIG_HOME/opencode,
                 default ~/.config/opencode). Valid Corvus entries already there are set to that
                 version in place; none is removed.
  --uninstall    Remove Corvus from "plugins" in the global config files. Project files and the
                 OpenCode 1 "plugin" key are listed, never edited. No package is deleted.
  --dry-run      Show what would change; change nothing.
  --force        Answer yes to the uninstall confirmation.
  --help, -h     Show this help.
  --v2, --global No effect (kept for older scripts).

Run with the same OPENCODE_CONFIG_DIR / XDG_CONFIG_HOME that OpenCode uses.
Use an explicit installer version: an unqualified npx corvus-ai can run an older copy installed in the current project.

Examples:
  ${COMMAND}                       Install plugin globally for OpenCode 2
  ${COMMAND} --uninstall           Remove plugin entry
  ${COMMAND} --dry-run             Preview what would change

This installer writes the OpenCode 2 "plugins" key into the global config.
OpenCode 1 users: 1.18.15 and older reject a config containing "plugins"; later 1.x ignore it.
Keep corvus-ai@0.11.2 in "plugin" for OpenCode 1; remove the "plugins" key if the installer added it.
`)
    expect(run(sandbox, ["-h"]).output).toBe(result.output)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(RUN_MODES)("an unreadable own version warns about the moving tag and uses latest only as fallback: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const cli = stageInstaller(sandbox)
    rmSync(join(dirname(dirname(cli)), "package.json"))
    const before = snapshot(sandbox)

    const result = run(sandbox, args, cli)

    expect(result.status).toBe(0)
    expect(result.output).toContain('Could not read this package\'s version; using "corvus-ai@latest". A moving tag can change the installed version on a later resolution; pin an explicit version in "plugins" to keep it fixed.')
    expect(result.output.split("an unqualified npx corvus-ai can run an older copy installed in the current project.")).toHaveLength(2)
    if (args.includes("--dry-run")) expect(snapshot(sandbox)).toEqual(before)
    else expect(readData(configFile(sandbox))).toEqual({ plugins: ["corvus-ai@latest"] })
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
    expect(examples).toHaveLength(3)
    for (const line of examples) expect(line.trimStart().startsWith(`${command} `)).toBe(true)
    const invalid = run(sandbox, ["--unknown"], cli)
    expect(invalid.status).toBe(1)
    expect(invalid.output).toBe(`${version === null ? "[warn]  Use an explicit installer version: an unqualified npx corvus-ai can run an older copy installed in the current project.\n" : ""}[error] Unknown option: "--unknown"\n[error] Run '${command} --help' for usage.\n`)
    expect(snapshot(sandbox)).toEqual(before)
    const installed = run(sandbox, [], cli)
    expect(installed.status).toBe(0)
    expect(installed.output).toContain(`XDG_CONFIG_HOME=<dir> ${command}\n`)
    expect(readData(configFile(sandbox))).toEqual({ plugins: [`corvus-ai@${version ?? "latest"}`] })
    seed(sandbox, "{broken")
    expect(run(sandbox, ["--uninstall"], cli).output).toContain(`then run '${command} --uninstall' again.`)
  })
})

describe("installer property selection", () => {
  const flows = [{ name: "install", args: [] }, { name: "uninstall", args: ["--uninstall", "--force"] }]

  test.each(flows)("preserves block and line comment examples while editing the real top-level property during $name", ({ name, args }) => {
    const sandbox = createSandbox({ xdg: true })
    const prefix = '{\n /* "plugins": ["corvus-ai@0.11.2"] */\n // "plugins": ["corvus-ai@0.11.2"]\n '
    const target = seed(sandbox, `${prefix}"plugins":["corvus-ai@0.0.1"],"note":true\n}\n`, "opencode.jsonc")
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    const next = `${prefix}${name === "uninstall" ? "" : `"plugins":["${ENTRY}"],`}"note":true\n}\n`
    expect(result.status).toBe(0)
    const errors: jsonc.ParseError[] = []
    expect(jsonc.parse(next, errors)).toEqual(name === "uninstall" ? { note: true } : { plugins: [ENTRY], note: true })
    expect(errors).toEqual([])
    expectOnly(sandbox, before, { [target]: next })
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
    expect(result.output).not.toContain("Other Corvus entries")
    expectOnly(sandbox, before, { [target]: next })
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
  test.each(["an existing config rewritten in place", "a config created by the run"])("the OpenCode 1 notice and the list of legacy entries are on screen when the installer opens %s for writing, with its bytes still as found", kind => {
    const sandbox = createSandbox({ xdg: true })
    const created = kind.startsWith("a config created")
    const original = '{"plugin": ["corvus-ai@0.11.2"]}\n'
    const target = created ? configFile(sandbox) : seed(sandbox, original)
    const cli = stageInstaller(sandbox)
    const facade = join(dirname(cli), "fs-facade.mjs")
    const observed = join(sandbox.root, "observed.json")
    writeFixture(facade, readRaw(facade) + `\nconst open = fsFacade.openSync; fsFacade.openSync = (path, flags, ...rest) => {
      if (path === ${JSON.stringify(target)} && flags !== 'r') {
        const root = ${JSON.stringify(sandbox.env.TMPDIR)};
        const capture = fs.readdirSync(root).find(name => name.startsWith('corvus-cli-output-'));
        fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ flags, output: fs.readFileSync(root + '/' + capture + '/output', 'utf8'), bytes: fs.existsSync(path) ? fs.readFileSync(path, 'utf8') : null }));
      }
      return open(path, flags, ...rest);
    };\n`)

    const result = run(sandbox, [], cli)

    expect(result.status).toBe(0)
    const seen = JSON.parse(readRaw(observed)) as { flags: string; output: string; bytes: string | null }
    expect([seen.flags, seen.bytes]).toEqual(created ? ["wx", null] : ["r+", original])
    expect(seen.output).toContain(notice(target))
    if (!created) expect(seen.output).toContain(`${listHeading}\n[warn]    "plugin" in "opencode.json", line 1: "corvus-ai@0.11.2"\n${installAdvice}\n`)
    expect(seen.output).not.toMatch(/Saved|Next steps/)
    expect(readRaw(target)).toBe(created ? `{\n  "plugins": ["${ENTRY}"]\n}\n` : `{"plugin": ["corvus-ai@0.11.2"], "plugins": ["${ENTRY}"]}\n`)
  })

  test("the OpenCode 1 notice is printed only when a write is planned", () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{"plugins": ["${ENTRY}"]}\n`)
    for (const args of [[], ["--dry-run"], ["--uninstall", "--force"], ["--uninstall", "--dry-run"]]) {
      expect(run(sandbox, args).output).not.toMatch(/OpenCode 1 users|This installer writes/)
    }
  })

  test("shows the list of other entries while uninstall waits for consent with every byte still intact", async () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{\n  ${LEGACY_KEY},\n  "plugins": ["${ENTRY}"]\n}\n`)
    const before = snapshot(sandbox)
    let observed = false
    const result = await runAfterPrompt(sandbox, ["--uninstall"], output => {
      observed = true
      expect(output).toContain(`${uninstallAdvice}\n${noPackages}\n  Remove 1 Corvus entry from "opencode.json"? [y/N] `)
      expect(snapshot(sandbox)).toEqual(before)
    }, "n\n")
    expect(observed).toBe(true)
    expect(result.status).toBe(0)
    expect(result.output).toContain(`[info]  Uninstall cancelled. No files were changed. Nothing needs fixing; run '${COMMAND} --uninstall' again when ready.`)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("prints the compatibility notice before a permission-denied config write and preserves original bytes", () => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, "{}\n")
    const before = snapshot(sandbox)
    chmodSync(sandbox.configDir, 0o500)
    try {
      const result = run(sandbox, [])
      expect(result.status).toBe(1)
      expect(result.output).toContain(`[error] Could not save ${JSON.stringify(target)} while making its backup (permission denied ("EACCES")).`)
      expectCompatibilityNoticeBefore(result, target, "Could not save")
      expect(snapshot(sandbox)).toEqual(before)
    } finally { chmodSync(sandbox.configDir, 0o755) }
  })
})
