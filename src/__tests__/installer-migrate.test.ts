import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join, relative } from "node:path"
import { pathToFileURL } from "node:url"
import {
  CLI, ENTRY, COMMAND, ROOT, RUN_MODES, LOAD_CLAUSE, DUPLICATE, FINISH, resultLine, cleanupSandboxes, configFile, createSandbox, fakeCheckout,
  readRaw, run, runAfterPrompt, seed, snapshot, stageInstaller, writeFixture, plantFormerRecord, backupOf, backupLines, COMMIT_ORIGINAL,
  localPluginFixture, copyPackaged, interruptMigration, runKilledAtCall, runFailingAtCall, stateOf, EVERY_FLOW, MIGRATION_FOLDER, type Sandbox,
} from "./fixtures/installer-sandbox"

afterEach(cleanupSandboxes)
const legacy = '"plugin" : [["corvus-ai@0.11.2", {"keep":true}]]'
const initial = `{${legacy},"plugins":["corvus-ai@0.0.1"],"note":"keep"}`
const installed = `{${legacy},"plugins":["${ENTRY}"],"note":"keep"}`
const expectOnly = (sandbox: Sandbox, before: Record<string, string>, edits: Record<string, string> = {}, removed: string[] = []): void => {
  const prefixes = removed.map(path => relative(sandbox.root, path))
  const expected = Object.fromEntries(Object.entries(before).filter(([path]) => !prefixes.some(prefix => path === prefix || path.startsWith(`${prefix}/`))))
  for (const [path, text] of Object.entries(edits)) expected[relative(sandbox.root, path)] = `file:${Buffer.from(text).toString("base64")}`
  expect(snapshot(sandbox)).toEqual(expected)
  expect(readdirSync(sandbox.cwd)).toEqual([])
}
const copy = (sandbox: Sandbox, name: string, target = name): string => {
  const path = join(sandbox.configDir, target)
  mkdirSync(dirname(path), { recursive: true })
  cpSync(join(ROOT, name), path, { recursive: true })
  return path
}
const setup = (): Sandbox => {
  const sandbox = createSandbox({ xdg: true })
  seed(sandbox, initial)
  return sandbox
}
const ownedCopies = (sandbox: Sandbox): string[] => [
  copy(sandbox, "agent/corvus-review.md"), copy(sandbox, "command/summary.md"), copy(sandbox, "skill/corvus-review-r2"),
]
const fixture = (sandbox: Sandbox, plural: boolean): string[] => {
  const checkout = fakeCheckout(sandbox)
  return ["agent", "command", "skill"].map(kind => {
    const path = join(sandbox.configDir, plural ? `${kind}s` : kind)
    symlinkSync(join(checkout, kind), path)
    return path
  })
}
const USER_CONTENT_CASES = ["edited skill", "nested foreign name", "nested packaged name", "top-level skill file", "unrelated nested skill", "incomplete with entry", "incomplete without entry", "edited agent", "edited command", "foreign link", "non-regular agent", "dangling link"] as const
type UserContentCase = typeof USER_CONTENT_CASES[number]
const USER_CONTENT_FORBIDDEN = /overrid|does not load|still loads|not loaded|no longer loads|loads it/i

function userContentFixture(sandbox: Sandbox, kind: UserContentCase) {
  const skill = join(sandbox.configDir, "skill/corvus-phase-7")
  const frontmatter = (name: string) => `---\nname: ${name}\ndescription: Personal skill\n---\nPersonal instructions.\n`
  if (kind === "edited agent" || kind === "edited command") {
    const file = copy(sandbox, kind === "edited agent" ? "agent/corvus.md" : "command/summary.md")
    writeFixture(file, readRaw(file) + "\nPersonal instructions.\n")
    return { file, category: "edited", count: 1 }
  }
  if (kind === "top-level skill file") {
    const file = join(sandbox.configDir, "skill/corvus-phase-7.md")
    writeFixture(file, frontmatter("corvus-phase-7"))
    return { file, category: "named", count: 1 }
  }
  if (kind === "unrelated nested skill") {
    const file = join(sandbox.configDir, "skill/zz-a/zz-b/SKILL.md")
    writeFixture(file, frontmatter("zz-b"))
    return { file, category: "unrelated", count: 0 }
  }
  if (kind === "non-regular agent") {
    const file = join(sandbox.configDir, "agent/corvus.md")
    writeFixture(join(file, "personal.txt"), "personal data")
    return { file, category: "named", count: 1 }
  }
  if (kind === "foreign link" || kind === "dangling link") {
    mkdirSync(dirname(skill), { recursive: true })
    if (kind === "foreign link") {
      const target = join(sandbox.root, "foreign")
      writeFixture(join(target, "SKILL.md"), frontmatter("corvus-phase-7"))
      symlinkSync(target, skill)
    } else symlinkSync("missing", skill)
    return { file: skill, category: kind === "foreign link" ? "named" : "unrelated", count: kind === "foreign link" ? 1 : 0 }
  }
  copy(sandbox, "skill/corvus-phase-7")
  if (kind === "incomplete with entry") rmSync(join(skill, "remediation.md"))
  else if (kind === "incomplete without entry") rmSync(join(skill, "SKILL.md"))
  else if (kind === "edited skill") writeFixture(join(skill, "SKILL.md"), frontmatter("corvus-phase-7"))
  else {
    rmSync(join(skill, "SKILL.md"))
    writeFixture(join(skill, "sub/SKILL.md"), frontmatter(kind === "nested foreign name" ? "personal-foreign" : "corvus-phase-7"))
  }
  return { file: skill, category: kind.startsWith("incomplete") ? "incomplete" : "edited", count: 1 }
}

function manualReportText(output: string): string {
  const text: string[] = []
  let manual = false
  for (const line of output.split("\n")) {
    if (/^\[info\]  Manual(?: install found|-install inspection):/.test(line)) manual = true
    else if (manual && (/^\[info\]  (?:OpenCode 2 |Would (?:update|create)|Updated |Created |Removed )/.test(line) || /^  (?:Remove|Keep|Save) .*\[y\/N\]/.test(line) || /^\[(?:warn|ok|info)\]  (?:Would save |Saved |"corvus-ai@)/.test(line))) manual = false
    if (manual || line.includes("listed above")) text.push(line)
  }
  return text.join("\n")
}
const folderReport = (output: string): string[] => {
  const lines = output.split("\n")
  const start = lines.findIndex(line => /^\[warn\]  (?:The migration folder |"[^"]*" exists but is not a directory|Cannot check for a migration folder )/.test(line))
  if (start < 0) return []
  let end = start
  while (lines[end + 1]?.startsWith("[warn]  ")) end++
  return lines.slice(start, end + 1)
}
const shellCommands = (output: string): string[] => output.split("\n").map(line => line.replace(/^\[\w+\]\s+/, "")).filter(line => /^(?:rm|rmdir|mv|cp|unlink|ln)\s/.test(line))
const EARLIER_RUN_ACTIONS = /Put back|Finished removing|[Rr]ecover|Removed leftover|bookkeeping|set aside by an interrupted|finish it\. Depending/
const UNIQUE_NOTE = "[warn]  Nothing in it is unique: every entry is a link, an empty directory or holds only files identical to packaged ones. To delete it:"
const pinLine = (sandbox: Sandbox, name = "opencode.json"): string => existsSync(configFile(sandbox, name)) && readRaw(configFile(sandbox, name)).includes(`"${ENTRY}"`)
  ? `[warn]  The global config currently has "${ENTRY}" in "plugins" ("${name}").` : `[warn]  The global config currently does not have "${ENTRY}" in "plugins".`
const undoLine = (sandbox: Sandbox): string => `[warn]  The labels are the names found in the folder, not a verified record of where the entries came from. To undo the migration, move each entry back to the same relative path under ${JSON.stringify(sandbox.configDir)} without overwriting anything; to finish it, delete the folder. Then run '${COMMAND} --migrate' again.`
const reviewLine = `[warn]  Review it by hand: move anything you want to keep out of it, then delete the folder. Then run '${COMMAND} --migrate' again.`
const foundLine = (sandbox: Sandbox, count: number, shaped = true): string => {
  const folder = JSON.stringify(join(sandbox.configDir, MIGRATION_FOLDER))
  if (!count) return `[warn]  The migration folder ${folder} exists and is empty; an earlier migration may have been interrupted. This run leaves it as found.`
  return `[warn]  The migration folder ${folder} ${shaped ? "exists; an earlier migration may have been interrupted." : "exists and holds content the installer does not recognize."} This run leaves it as found. It holds ${count} ${count === 1 ? "entry" : "entries"}, listed as found:`
}
const refusalLine = (sandbox: Sandbox): string => `[error] Migration refused. No files were changed. Resolve the migration folder ${JSON.stringify(join(sandbox.configDir, MIGRATION_FOLDER))} as described above (move its entries back or remove them, then delete it), then run '${COMMAND} --migrate' again.`
const withoutConfigs = (state: Record<string, string>, sandbox: Sandbox, configs: readonly string[]): Record<string, string> =>
  Object.fromEntries(Object.entries(state).filter(([name]) => !configs.some(config => relative(sandbox.root, config) === name)))

describe("manual install migration", () => {
  test.each(USER_CONTENT_CASES.flatMap(kind => RUN_MODES.map(({ args }) => ({ kind, args }))))("keeps $kind and reports only packaged-name conflicts: %j", ({ kind, args }) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{"plugins":["${ENTRY}"]}`)
    const content = userContentFixture(sandbox, kind)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force", ...args])
    expect(result.status).toBe(0)
    expect(manualReportText(result.output)).not.toMatch(USER_CONTENT_FORBIDDEN)
    expect(result.output).not.toMatch(/rm (?:-rf )?--/)
    if (content.category === "edited") expect(result.output).toContain(`${args.length ? "Would keep" : "Kept"} 1 edited copy (same name as a Corvus file, different content). OpenCode may load it instead of, or alongside, the packaged version until removed:`)
    if (content.category === "incomplete") {
      expect(result.output).toContain(`${args.length ? "Would keep" : "Kept"} 1 incomplete copy (some bundled skill files are missing; every file present is unchanged):`)
      expect(result.output.split("OpenCode may load it instead of, or alongside, the packaged skill of the same name until removed.")).toHaveLength(2)
    }
    if (content.category === "named") {
      expect(result.output).toContain(`[warn]  ${args.length ? "Would keep" : "Kept"} ${JSON.stringify(content.file)} (`)
      expect(result.output).toContain(`; OpenCode may load it instead of, or alongside, the packaged ${kind === "non-regular agent" ? "agent" : "skill"} of the same name until it is removed.`)
      if (kind === "top-level skill file") expect(result.output).toContain("a skill file with a packaged skill's name")
    }
    if (content.count) {
      expect(result.output).toContain(JSON.stringify(content.file))
      expect(result.output).toContain(`[warn]    ${args.length ? "1 item listed above would be kept and" : "1 kept item listed above"} may still load instead of, or alongside, packaged files.`)
    } else {
      expect(manualReportText(result.output)).not.toContain("OpenCode may load")
      expect(result.output).not.toMatch(/may still (?:load instead of|take precedence)/)
    }
    expectOnly(sandbox, before)
  })

  test("a generated migration matrix makes no definitive loading or precedence claims about user content", () => {
    let scenarios = 0
    for (const kind of USER_CONTENT_CASES) for (const current of [false, true]) for (const { args } of RUN_MODES) {
      const sandbox = createSandbox({ xdg: true })
      const file = seed(sandbox, `{"plugins":["${current ? ENTRY : "corvus-ai@0.11.2"}"]}`)
      userContentFixture(sandbox, kind)
      const before = snapshot(sandbox)
      const result = run(sandbox, ["--migrate", "--force", ...args])
      expect(result.status).toBe(0)
      expect(result.output).toContain("Manual install found:")
      expect(manualReportText(result.output)).not.toMatch(USER_CONTENT_FORBIDDEN)
      expectOnly(sandbox, before, args.length || current ? {} : { [file]: `{"plugins":["${ENTRY}"]}` })
      scenarios++
    }
    expect(scenarios).toBe(48)
  }, 60000)

  test.each(RUN_MODES)("keeps a top-level skill markdown file without describing it as unsupported or ignored: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{"plugins":["${ENTRY}"]}`)
    const file = join(sandbox.configDir, "skill/corvus-phase-7.md")
    writeFixture(file, "personal skill markdown\n")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`[warn]  ${args.length ? "Would keep" : "Kept"} ${JSON.stringify(file)} (a skill file with a packaged skill's name); OpenCode may load it instead of, or alongside, the packaged skill of the same name until it is removed.`)
    expect(result.output).toContain(args.length ? '1 item listed above would be kept and may still load instead of, or alongside, packaged files.' : '1 kept item listed above may still load instead of, or alongside, packaged files.')
    expect(manualReportText(result.output)).not.toMatch(USER_CONTENT_FORBIDDEN)
    expectOnly(sandbox, before)
  })

  test.each(["absent", "nested", "linked", "directory named SKILL.md"])("reports kept same-name skill layouts uniformly without changing ownership: %s", kind => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{"plugins":["${ENTRY}"]}`)
    const skill = copy(sandbox, "skill/corvus-phase-7")
    rmSync(join(skill, "SKILL.md"))
    writeFixture(join(skill, "remediation.md"), "edited reference")
    if (kind === "nested") writeFixture(join(skill, "sub/SKILL.md"), "nested personal skill")
    if (kind === "linked") {
      writeFixture(join(sandbox.root, "outside/SKILL.md"), "outside skill")
      mkdirSync(join(skill, "sub"))
      symlinkSync(join(sandbox.root, "outside/SKILL.md"), join(skill, "sub/SKILL.md"))
    }
    if (kind === "directory named SKILL.md") mkdirSync(join(skill, "SKILL.md"))
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain("Kept 1 edited copy")
    expect(result.output).toContain("OpenCode may load it instead of, or alongside, the packaged version until removed:")
    expect(result.output).toContain("1 kept item listed above may still load instead of, or alongside, packaged files.")
    expect(manualReportText(result.output)).not.toMatch(USER_CONTENT_FORBIDDEN)
    expectOnly(sandbox, before)
  })

  test.each([null, [], "text"].flatMap(options => ["ignored first", "ignored last"].flatMap(order => RUN_MODES.map(({ args }) => ({ options, order, args })))))("removes manual items beside a pin the host loads and leaves an object with non-object options as written: %j", ({ options, order, args }) => {
    const sandbox = createSandbox({ xdg: true })
    const ignored = JSON.stringify({ package: "corvus-ai@0.11.2", options })
    const entries = (spec: string): string => `{"plugins":[${order === "ignored first" ? `${ignored},"${spec}"` : `"${spec}",${ignored}`}]}`
    const target = seed(sandbox, entries("corvus-ai@0.11.2"))
    const items = ownedCopies(sandbox)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output).toContain(args.length ? `[info]  ${resultLine("planned")} The manual install would be removed.` : `[ok]    ${resultLine()} The manual install is removed.`)
    expect(result.output).toContain("malformed Corvus entry; expected to be ignored; left unchanged.")
    expect(result.output).not.toMatch(/not expected to load|To finish/)
    expectOnly(sandbox, before, args.length ? {} : { [target]: entries(ENTRY) }, args.length ? [] : items.map(dirname))
  })

  test.each(RUN_MODES)("states one kept-item warning for incomplete copies regardless of entry-file layout: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{"plugins":["${ENTRY}"]}`)
    const loaded = copy(sandbox, "skill/corvus-phase-7")
    rmSync(join(loaded, "remediation.md"))
    const unloaded = copy(sandbox, "skill/corvus-phase-4")
    rmSync(join(unloaded, "SKILL.md"))
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force", ...args])
    expect(result.status).toBe(0)
    const block = result.output.slice(result.output.lastIndexOf("\n\n[warn]"))
    expect(block).toContain(`[warn]  ${resultLine("kept")}\n`)
    expect(block.split(args.length ? '2 items listed above would be kept and may still load instead of, or alongside, packaged files.' : '2 kept items listed above may still load instead of, or alongside, packaged files.')).toHaveLength(2)
    expect(manualReportText(result.output)).not.toMatch(USER_CONTENT_FORBIDDEN)
    expect(block).not.toContain(", but 2 incomplete")
    expectOnly(sandbox, before)
  })

  test.each(["string", "object"].flatMap(form => RUN_MODES.map(({ args }) => ({ form, args }))))("migration write reports do not imply a retained local Corvus entry was removed: %j", ({ form, args }) => {
    const sandbox = createSandbox({ xdg: true })
    const file = configFile(sandbox)
    const { spec } = localPluginFixture(sandbox, file, "url")
    const local = form === "object" ? { package: spec, options: { keep: true } } : spec
    const text = JSON.stringify({ plugins: [local, "corvus-ai@0.11.2"] })
    seed(sandbox, text)
    const items = ownedCopies(sandbox)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force", ...args])
    expect(result.status).toBe(0)
    const writes = result.output.split("\n").filter(line => /^\[info\]  (?:Would update|Updated) /.test(line))
    expect(writes).toEqual([`[info]  ${args.length ? "Would update" : "Updated"} "opencode.json".`])
    expect(result.output).not.toMatch(/only one Corvus entry remains|only (?:Corvus )?entry in "plugins"/)
    const predicted = result.output.slice(result.output.indexOf(args.length ? "OpenCode 2 would load after this change" : "OpenCode 2 loads after saving"))
    expect(predicted).toContain(`"plugins": ${JSON.stringify(spec)}`)
    expect(predicted).toContain(`"plugins": "${ENTRY}"`)
    expect(predicted).toContain(DUPLICATE)
    expectOnly(sandbox, before, args.length ? {} : { [file]: text.replace("corvus-ai@0.11.2", ENTRY) }, args.length ? [] : items.map(dirname))
  })

  test.each(["url", "relative", "absolute"].flatMap(form => ["legacy string", "legacy tuple", "native string", "native object"].flatMap(entry => ["global", "project"].flatMap(scope => RUN_MODES.map(({ args }) => ({ form: form as "url" | "relative" | "absolute", entry, scope, args }))))))("migration reports local Corvus entries but changes only package specs and owned manual items: %j", ({ form, entry, scope, args }) => {
    const sandbox = createSandbox({ xdg: true })
    const file = scope === "global" ? configFile(sandbox) : join(sandbox.root, "opencode.json")
    const { directory, spec } = localPluginFixture(sandbox, file, form)
    const key = entry.startsWith("legacy") ? "plugin" : "plugins"
    const value = entry.endsWith("tuple") ? [spec, {}] : entry.endsWith("object") ? { package: spec, options: {} } : spec
    const text = JSON.stringify({ [key]: [value], ...(key === "plugin" ? { plugins: ["corvus-ai@0.11.2"] } : {}) })
    writeFixture(file, text)
    const target = scope === "global" ? file : seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
    const items = ownedCopies(sandbox)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`resolved path ${JSON.stringify(directory)}`)
    expect(result.output).toContain(DUPLICATE)
    expect(result.output.split(FINISH)[1]).toContain(`${JSON.stringify(spec)} from ${JSON.stringify(key)} in ${JSON.stringify(file)} (line 1).`)
    expect(result.output).not.toMatch(/\[ok\]|rm (?:-rf )?--/)
    const next = scope === "project" ? `{"plugins":["${ENTRY}"]}` : key === "plugin" ? text.replace("corvus-ai@0.11.2", ENTRY) : text.replace("]}", `, "${ENTRY}"]}`)
    expectOnly(sandbox, before, args.length ? {} : { [target]: next }, args.length ? [] : items.map(dirname))
  })

  test.each(["missing", "unreadable", "no manifest", "malformed manifest", "substitution"].flatMap(kind => RUN_MODES.map(({ args }) => ({ kind, args }))))("migration qualifies unidentified local plugins and never claims activation: %j", ({ kind, args }) => {
    const sandbox = createSandbox({ xdg: true })
    const file = kind === "substitution" ? join(sandbox.root, "opencode.json") : configFile(sandbox)
    const fixture = localPluginFixture(sandbox, file, "relative")
    const manifest = join(fixture.directory, "package.json")
    if (kind === "missing") rmSync(fixture.directory, { recursive: true })
    if (kind === "no manifest") rmSync(manifest)
    if (kind === "malformed manifest") writeFileSync(manifest, "{PRIVATE_MANIFEST_CONTENT")
    const spec = kind === "substitution" ? "./{env:LOCAL_PLUGIN}" : fixture.spec
    const text = JSON.stringify({ plugin: [spec], plugins: ["corvus-ai@0.11.2"] })
    writeFixture(file, text)
    const target = kind === "substitution" ? seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}') : file
    const items = ownedCopies(sandbox)
    const before = snapshot(sandbox)
    if (kind === "unreadable") chmodSync(fixture.directory, 0)
    let result
    try { result = run(sandbox, ["--migrate", "--force", ...args]) } finally { if (kind === "unreadable") chmodSync(fixture.directory, 0o755) }
    expect(result.status).toBe(0)
    expect(result.output).toContain("local plugin entry the installer could not identify")
    expect(result.output.split(FINISH)[1]).toContain(`Check whether ${JSON.stringify(spec)}`)
    expect(result.output).toContain("cannot be determined")
    expect(result.output).not.toMatch(/\[ok\]|it is expected to load\.|PRIVATE_MANIFEST_CONTENT|rm (?:-rf )?--/)
    const doubt = `[warn]  ${args.length ? "Would keep" : "Kept"} 3 items, each of which may be configured as a local plugin, because a plugin entry could not be resolved or identified (${JSON.stringify(spec)} in ${JSON.stringify(file)}):\n[warn]    "agent/corvus-review.md", "command/summary.md", "skill/corvus-review-r2/"\n`
    expect(result.output.split(doubt)).toHaveLength(kind === "substitution" ? 2 : 1)
    expect(result.output.includes("Kept 3 items") || result.output.includes("Would keep 3 items")).toBe(kind === "substitution")
    expectOnly(sandbox, before, args.length ? {} : { [target]: kind === "substitution" ? `{"plugins":["${ENTRY}"]}` : text.replace("corvus-ai@0.11.2", ENTRY) },
      args.length || kind === "substitution" ? [] : items.map(dirname))
  })

  test.each(["extra", "changed", "link"])("keeps an unproven same-name skill remainder with the uniform warning: %s", change => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{"plugins":["${ENTRY}"]}`)
    const skill = copy(sandbox, "skill/corvus-phase-7")
    rmSync(join(skill, "SKILL.md"))
    if (change === "extra") writeFixture(join(skill, "personal.md"), "personal data")
    if (change === "changed") writeFixture(join(skill, "remediation.md"), "changed bytes")
    if (change === "link") {
      rmSync(join(skill, "remediation.md"))
      symlinkSync(join(ROOT, "skill/corvus-phase-7/remediation.md"), join(skill, "remediation.md"))
    }
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain('Kept 1 edited copy')
    expect(result.output).toContain('OpenCode may load it instead of, or alongside, the packaged version until removed:')
    expect(result.output).toContain('1 kept item listed above may still load instead of, or alongside, packaged files.')
    expect(manualReportText(result.output)).not.toMatch(USER_CONTENT_FORBIDDEN)
    expect(result.output).not.toMatch(/To remove: incomplete|Removed \d+ manual-install|rm (?:-rf )?--/)
    expectOnly(sandbox, before)
  })

  test.each(["SKILL.md", "remediation.md", "empty"].flatMap(remaining => ["forced", "piped", "piped with owned", "preview", "second declined", "second yes"].map(mode => ({ remaining, mode }))))("a live incomplete skill is kept unless separately confirmed and reports its loading consequence: %j", ({ remaining, mode }) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{"plugins":["${ENTRY}"]}`)
    const skill = copy(sandbox, "skill/corvus-phase-7")
    for (const name of ["SKILL.md", "remediation.md"]) if (name !== remaining) rmSync(join(skill, name))
    const owned = mode === "piped with owned" ? copy(sandbox, "agent/corvus-review.md") : undefined
    let cli = CLI
    if (mode.startsWith("second")) {
      cli = stageInstaller(sandbox)
      for (const kind of ["agent", "command", "skill"]) cpSync(join(ROOT, kind), join(dirname(dirname(cli)), kind), { recursive: true })
      writeFixture(cli, readRaw(cli).replace('const output = createOutput();', 'const output = createOutput({ color: false }); Object.defineProperty(process.stdin, "isTTY", { value: true }); Object.defineProperty(process.stdout, "isTTY", { value: true });'))
      writeFixture(join(dirname(cli), "prompt.mjs"), `export { secondConsent } from ${JSON.stringify(pathToFileURL(join(ROOT, "bin/prompt.mjs")).href)};
let questions = 0;
export async function confirm(question, { force = false } = {}) {
  if (force) return { confirmed: true, reason: "forced" };
  process.stdout.write("  " + question + " [y/N] ");
  return { confirmed: ++questions === 1 || ${mode === "second yes"}, reason: "answered" };
}
`)
    }
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", ...(["forced", "preview"].includes(mode) ? ["--force"] : []), ...(mode === "preview" ? ["--dry-run"] : [])], cli, mode.startsWith("piped") ? "y\n" : undefined)
    expect(result.status).toBe(0)
    expect(result.output).toContain(`[warn]  ${mode.startsWith("second") ? "Found" : mode === "preview" ? "Would keep" : "Kept"} 1 incomplete copy (some bundled skill files are missing; every file present is unchanged):`)
    expect(result.output).toContain(`[warn]    ${JSON.stringify(skill)}`)
    expect(result.output).toContain('OpenCode may load it instead of, or alongside, the packaged skill of the same name until removed.')
    expect(manualReportText(result.output)).not.toMatch(USER_CONTENT_FORBIDDEN)
    const review = `run '${COMMAND} --migrate' in a terminal without --force and answer yes to the second question.`
    if (["preview", "second yes"].includes(mode)) expect(result.output).not.toContain(review)
    else expect(result.output).toContain(review)
    expect(result.output).not.toMatch(/To remove: incomplete|Would remove incomplete/)
    expect(result.output).not.toContain('No removable Corvus files found.')
    expect(result.output).not.toMatch(/edited cop|rm (?:-rf )?--/)
    if (mode.startsWith("second")) {
      expect(result.output).toContain('Separate confirmation for edited or incomplete copies:')
      expect(result.output).toContain('Also remove these edited or incomplete copies? [y/N]')
      const beforeQuestion = result.output.slice(0, result.output.indexOf('Also remove these edited or incomplete copies?'))
      expect(beforeQuestion).not.toMatch(/Kept 1 incomplete|Review it and remove|run 'npx .*--migrate' in a terminal/)
    } else expect(result.output).not.toContain('Also remove these edited or incomplete copies?')
    if (mode === "second yes") {
      expect(result.output).toContain('Removed 1 manual-install item:')
      expectOnly(sandbox, before, {}, [dirname(skill)])
    } else {
      expect(result.output).toContain(mode === "preview" ? '1 item listed above would be kept and may still load instead of, or alongside, packaged files.' : '1 kept item listed above may still load instead of, or alongside, packaged files.')
      expectOnly(sandbox, before, {}, owned ? [dirname(owned)] : [])
    }
  })

  test.each(["forced", "prompted", "preview"])("groups more than ten unchanged copies by location with quoted wrapped names: %s", mode => {
    const sandbox = createSandbox({ xdg: true })
    for (const kind of ["agent", "command", "skill"]) copy(sandbox, kind)
    const before = snapshot(sandbox)
    const args = ["--migrate", ...(mode === "prompted" ? [] : ["--force"]), ...(mode === "preview" ? ["--dry-run"] : [])]
    const result = run(sandbox, args, CLI, mode === "prompted" ? "yes\n" : undefined)
    expect(result.status).toBe(0)
    const counts = ["agent", "command", "skill"].map(kind => readdirSync(join(ROOT, kind)).length)
    expect(counts[0]! > 10).toBe(true)
    for (const [index, kind] of ["agent", "command", "skill"].entries()) {
      expect(result.output).toContain(`[info]  ${mode === "forced" ? "To remove:" : "Would remove"} ${counts[index]} unchanged copies from "${kind}/":`)
      for (const name of readdirSync(join(ROOT, kind))) expect(result.output).toContain(JSON.stringify(`${name}${kind === "skill" ? "/" : ""}`))
    }
    const names = result.output.split("\n").filter(line => line.startsWith('[info]    "'))
    expect(names.length > 3).toBe(true)
    for (const line of names) expect(line.length <= 100).toBe(true)
    expect(result.output).not.toMatch(/Removing |manual item|byte-identical|proven-owned/)
    if (mode === "prompted") expect(result.output).toContain(`Remove the ${counts.reduce((sum, count) => sum + count, 0)} manual-install items listed above and save "${ENTRY}" in "opencode.json"? [y/N]`)
    if (mode === "preview") {
      expect(result.output.indexOf(`[info]  ${resultLine("planned")} The manual install would be removed.`)).toBeLessThan(result.output.indexOf("Dry run complete."))
      expectOnly(sandbox, before)
    } else {
      expect(result.output.split(`[info]  Removed ${counts.reduce((sum, count) => sum + count, 0)} manual-install items:`)).toHaveLength(2)
      expect(result.output).toContain(`[ok]    ${resultLine()} The manual install is removed.`)
      expect(result.output.indexOf("Removed ")).toBeGreaterThan(result.output.indexOf(mode === "forced" ? "To remove:" : "[y/N]"))
      expect(result.output).toContain("  Docs: https://github.com/NachoFLizaur/corvus\n")
      expectOnly(sandbox, before, { [configFile(sandbox)]: `{\n  "plugins": ["${ENTRY}"]\n}\n` }, ["agent", "command", "skill"].map(kind => join(sandbox.configDir, kind)))
    }
  })

  test.each(["refusal", "failure", "success"])("a forced migration reports removal only after the actual outcome: %s", outcome => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, outcome === "refusal" ? "{invalid" : '{}')
    const items = fixture(sandbox, false)
    const before = snapshot(sandbox)
    if (outcome === "failure") chmodSync(sandbox.configDir, 0o500)
    let result
    try { result = run(sandbox, ["--migrate", "--force"]) }
    finally { chmodSync(sandbox.configDir, 0o755) }
    expect(result.status).toBe(outcome === "success" ? 0 : 1)
    expect(result.output).not.toContain("Removing ")
    if (outcome === "success") {
      expect(result.output).toContain('[info]  Removed 3 manual-install items:')
      expect(result.output.indexOf("Removed 3")).toBeGreaterThan(result.output.indexOf("To remove: links"))
      expectOnly(sandbox, before, { [target]: `{"plugins": ["${ENTRY}"]}` }, items)
    } else {
      expect(result.output).not.toMatch(/Removed \d+ manual-install|The manual install is removed|\[ok\]/)
      if (outcome === "failure") expect(result.output).toContain("To remove: links")
      expectOnly(sandbox, before)
    }
  })

  test("migration prints no delete command for a retained manual item and does not mention a file shaped like a former config temporary", () => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
    const owned = copy(sandbox, "agent/corvus-review.md")
    const differing = join(sandbox.configDir, "agent/corvus.md")
    writeFixture(differing, "user data")
    writeFixture(join(sandbox.root, "outside/keep"), "outside data")
    symlinkSync(join(sandbox.root, "outside"), join(sandbox.configDir, "command"))
    const temporary = join(sandbox.configDir, ".opencode.json.corvus-01234567-89ab-4cde-8fab-0123456789ab.tmp")
    writeFixture(temporary, "private config copy")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(0)
    const commands = result.output.split("\n").map(line => line.replace(/^\[\w+\]\s+/, "")).filter(line => /^rm (?:-rf )?-- /.test(line))
    expect(commands).toEqual([])
    expect(result.output).not.toContain(temporary)
    expect(result.output).toContain("Review it and remove it by hand if you no longer need it")
    expect(result.output.split(`[warn]    ${JSON.stringify(differing)}\n`)).toHaveLength(2)
    expectOnly(sandbox, before, { [target]: `{"plugins":["${ENTRY}"]}` }, [owned])
  })

  test.each(RUN_MODES)("retained differing items qualify an otherwise active pin and are listed only once: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, '{"plugins":["corvus-ai@0.0.1"]}')
    const owned = copy(sandbox, "agent/corvus-review.md")
    writeFixture(join(sandbox.configDir, "agent/corvus.md"), "edited prompt")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output.split(`[warn]    ${JSON.stringify(join(sandbox.configDir, "agent/corvus.md"))}\n`)).toHaveLength(2)
    expect(result.output.split("\n").filter(line => /rm (?:-rf )?--/.test(line) && line.includes(join(sandbox.configDir, "agent/corvus.md")))).toEqual([])
    const review = `Review it and remove it by hand if you no longer need it, or run '${COMMAND} --migrate' in a terminal without --force and answer yes to the second question.`
    if (args.length) expect(result.output).not.toContain(review)
    else expect(result.output).toContain(review)
    expect(result.output).toContain(args.length ? '1 item listed above would be kept and may still load instead of, or alongside, packaged files.' : '1 kept item listed above may still load instead of, or alongside, packaged files.')
    expect(result.output).toContain(`[warn]  ${resultLine(args.length ? "planned" : "saved")}\n[warn]    ${args.length ? '1 item listed above would be kept and' : '1 kept item listed above'} may still load instead of, or alongside, packaged files.`)
    if (args.length) expect(result.output.indexOf('1 item listed above would be kept')).toBeLessThan(result.output.indexOf('Dry run complete.'))
    expect(result.output).not.toMatch(/Keeping differing|\[ok\]|name-not-packaged|content-differs|corpus-missing|dangling-link/)
    expectOnly(sandbox, before, args.length ? {} : { [target]: `{"plugins":["${ENTRY}"]}` }, args.length ? [] : [owned])
  })

  test.each([false, true].flatMap(absent => RUN_MODES.map(({ args }) => ({ absent, args }))))("migration without manual items agrees with install and creates no staging: %j", ({ absent, args }) => {
    const sandbox = createSandbox({ xdg: true })
    const control = createSandbox({ xdg: true })
    if (absent) { rmSync(sandbox.configDir, { recursive: true }); rmSync(control.configDir, { recursive: true }) }
    const before = snapshot(sandbox)
    const otherBefore = snapshot(control)
    const result = run(sandbox, ["--migrate", ...args])
    const installedResult = run(control, args)
    expect([result.status, installedResult.status]).toEqual([0, 0])
    expect(result.output).not.toContain("[y/N]")
    expect(result.output).toContain(`Config directory: ${JSON.stringify(sandbox.configDir)} (global, from XDG_CONFIG_HOME)`)
    expect(result.output).toContain('Manual-install files are looked for in the same directory.')
    expect(result.output).toContain('Manual-install inspection:')
    expect(result.output).not.toContain('Manual install found:')
    expect(existsSync(join(sandbox.configDir, ".corvus-ai-migration"))).toBe(false)
    if (args.length) {
      expect(result.output).toContain("Would create")
      expect(result.output).toContain("OpenCode 2 would load after this change (predicted):")
      expectOnly(sandbox, before)
      expectOnly(control, otherBefore)
    } else {
      expect(result.output).toContain(`[ok]    ${resultLine()}\n`)
      expect(installedResult.output).toContain(`[ok]    ${resultLine()}\n`)
      expect(readRaw(configFile(sandbox))).toBe(readRaw(configFile(control)))
      const parents = absent ? { [relative(sandbox.root, sandbox.configDir)]: "directory" } : {}
      const otherParents = absent ? { [relative(control.root, control.configDir)]: "directory" } : {}
      expectOnly(sandbox, { ...before, ...parents }, { [configFile(sandbox)]: `{\n  "plugins": ["${ENTRY}"]\n}\n` })
      expectOnly(control, { ...otherBefore, ...otherParents }, { [configFile(control)]: `{\n  "plugins": ["${ENTRY}"]\n}\n` })
    }
  })

  test.each([false, true].flatMap(plural => [false, true].flatMap(withLegacy => RUN_MODES.map(({ args }) => ({ plural, withLegacy, args })))))("removes only directory links into a checkout and reports hidden edits and extras: %j", ({ plural, withLegacy, args }) => {
    const sandbox = setup()
    if (!withLegacy) seed(sandbox, '{"plugins":["corvus-ai@0.0.1"],"note":"keep"}')
    const links = fixture(sandbox, plural)
    writeFixture(join(sandbox.configDir, "AGENTS.md"), "corvus is one of my tools\n")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`${args.length ? 'Would remove' : 'To remove:'} links`)
    expect(result.output.split(`(the checkout ${JSON.stringify(join(sandbox.root, "checkout"))} is kept).`)).toHaveLength(2)
    for (const name of [plural ? "agents/corvus.md" : "agent/corvus.md", plural ? "skills/user-extra/" : "skill/user-extra/"]) {
      expect(result.output).toContain(`${JSON.stringify(name)}${name.includes('corvus.md') ? ' in the checkout differs from the packaged version; after the link is removed this copy is no longer read from the config directory.' : ' exists only in the checkout; after the link is removed it is no longer read from the config directory.'}`)
    }
    expect(result.output).toContain('"AGENTS.md" is left in place; the migration never removes it.')
    expect(result.output).toContain(args.length ? "Would update" : 'Updated "opencode.json".')
    expect(result.output).toContain(withLegacy ? `${args.length ? "Would save" : "Saved"} "${ENTRY}" in "opencode.json", but OpenCode 2 is expected to load "corvus-ai@0.11.2" from the "plugin" key instead.`
      : `${resultLine(args.length ? "planned" : "saved")}\n`)
    if (withLegacy) expect(result.output).not.toContain(LOAD_CLAUSE)
    if (args.length) expectOnly(sandbox, before)
    else expectOnly(sandbox, before, { [configFile(sandbox)]: withLegacy ? installed : `{"plugins":["${ENTRY}"],"note":"keep"}` }, links)
    if (withLegacy) expect(readRaw(configFile(sandbox))).toContain(legacy)
  })

  test.each(RUN_MODES)("removes file and skill-directory links inside real directories while retaining other links: %j", ({ args }) => {
    const sandbox = setup()
    const checkout = fakeCheckout(sandbox)
    const links = ["agent/corvus.md", "command/summary.md", "skill/corvus-review-r0"].map(name => {
      const path = join(sandbox.configDir, name)
      mkdirSync(dirname(path), { recursive: true })
      symlinkSync(join(checkout, name), path)
      return path
    })
    const external = join(sandbox.root, "other")
    writeFixture(join(external, "user.md"), "not Corvus\n")
    symlinkSync(external, join(sandbox.configDir, "agents"))
    symlinkSync("missing", join(sandbox.configDir, "commands"))
    writeFixture(join(sandbox.configDir, "skill/user/SKILL.md"), "keep\n")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force", ...args])
    expect(result.status).toBe(0)
    const keep = args.length ? "Would keep" : "Kept"
    expect(result.output).toContain(`[info]  ${keep} "agents/"`)
    expect(result.output).toContain(`[info]  ${keep} "commands" (the link has no target)`)
    expect(result.output).toContain(`[info]  ${keep} "skill/user/"`)
    expect(result.output).not.toContain(`[info]  ${args.length ? "Kept" : "Would keep"} "`)
    expect(readlinkSync(join(sandbox.configDir, "agents"))).toBe(external)
    expectOnly(sandbox, before, args.length ? {} : { [configFile(sandbox)]: installed }, args.length ? [] : [...links, join(sandbox.configDir, "agent"), join(sandbox.configDir, "command")])
  })

  test.each([{ args: ["--force"], input: undefined }, { args: [], input: "y\n" }, { args: ["--force", "--dry-run"], input: undefined }])("keeps differing copies and same-named user files with uniform warnings and review guidance: %j", ({ args, input }) => {
    const sandbox = setup()
    const owned = ownedCopies(sandbox)
    const differing = ["agent/corvus.md", "command/git-commit.md", "skill/corvus-phase-0"]
    copy(sandbox, "skill/corvus-phase-0")
    writeFixture(join(sandbox.configDir, "skill/corvus-phase-0/user-extra"), "extra\n")
    writeFixture(join(sandbox.configDir, differing[0]!), "edited agent\n")
    writeFixture(join(sandbox.configDir, differing[1]!), "same-named user command\n")
    for (const name of ["agent/user.md", "command/user.md", "skill/user/SKILL.md"]) writeFixture(join(sandbox.configDir, name), "unrelated\n")
    for (let index = 0; index < 4; index++) writeFixture(join(sandbox.configDir, `agent/unrelated-${index}.md`), "unrelated\n")
    writeFixture(join(sandbox.configDir, "AGENTS.md"), "personal instructions\n")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", ...args], CLI, input)
    expect(result.status).toBe(0)
    expect(result.output).toContain(`[warn]  ${args.some(arg => arg === "--dry-run") ? "Would keep" : "Kept"} 3 edited copies (same name as a Corvus file, different content). OpenCode may load them instead of, or alongside, the packaged version until removed:`)
    expect(result.output).toContain(args.some(arg => arg === "--dry-run") ? '3 items listed above would be kept and may still load instead of, or alongside, packaged files.' : '3 kept items listed above may still load instead of, or alongside, packaged files.')
    expect(result.output).toContain('5 other files in "agent/" are left untouched.')
    for (const name of differing) {
      const path = join(sandbox.configDir, name)
      expect(result.output.split(`[warn]    ${JSON.stringify(path)}\n`)).toHaveLength(2)
      expect(result.output.split("\n").filter(line => /rm (?:-rf )?--/.test(line) && line.includes(path))).toEqual([])
    }
    expect(result.output.split(`Review them and remove them by hand if you no longer need them, or run '${COMMAND} --migrate' in a terminal without --force and answer yes to the second question.`)).toHaveLength(args.some(arg => arg === "--dry-run") ? 1 : 2)
    expect(result.output).not.toContain("Also remove these edited copies?")
    expect(result.output).toContain("the migration never removes it.")
    const preview = args.some(arg => arg === "--dry-run")
    expectOnly(sandbox, before, preview ? {} : { [configFile(sandbox)]: installed }, preview ? [] : owned)
  })

  test.each(RUN_MODES)("never reports nothing to do while differing items remain: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{"plugins":["${ENTRY}"]}`)
    writeFixture(join(sandbox.configDir, "agent/corvus.md"), "user version\n")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`${args.length ? "Would keep" : "Kept"} 1 edited copy`)
    expect(result.output).toContain(args.length ? '1 item listed above would be kept and may still load instead of, or alongside, packaged files.' : '1 kept item listed above may still load instead of, or alongside, packaged files.')
    expect(result.output).not.toContain("[ok]")
    expect(result.output).not.toContain("Nothing to change")
    expectOnly(sandbox, before)
  })

  test.each(RUN_MODES)("an unreadable packaged corpus retains every manual item but still installs the entry: %j", ({ args }) => {
    const sandbox = setup()
    seed(sandbox, '{"plugins":["corvus-ai@0.0.1"],"note":"keep"}')
    ownedCopies(sandbox)
    const cli = stageInstaller(sandbox)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force", ...args], cli)
    expect(result.status).toBe(0)
    expect(result.output).toContain("The plugin's bundled files could not be read, so no manual-install item can be verified as a Corvus file.")
    expect(result.output).toContain("Nothing will be removed; the plugin entry can still be installed.")
    expect(result.output).not.toMatch(/Removed \d+ manual-install/)
    expect(result.output).toContain(`${resultLine(args.length ? "planned" : "saved")}\n`)
    expectOnly(sandbox, before, args.length ? {} : { [configFile(sandbox)]: `{"plugins":["${ENTRY}"],"note":"keep"}` })
  })

  test("creates a first config beside manual items and removes only newly emptied item parents", () => {
    const sandbox = createSandbox({ xdg: true })
    ownedCopies(sandbox)
    mkdirSync(join(sandbox.configDir, "agents"))
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`${resultLine()} The manual install is removed.`)
    expectOnly(sandbox, before, { [configFile(sandbox)]: `{\n  "plugins": ["${ENTRY}"]\n}\n` }, ["agent", "command", "skill"].map(name => join(sandbox.configDir, name)))
  })

  test.each(RUN_MODES)("retained unrelated items and instructions are named instead of nothing to do: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{"plugins":["${ENTRY}"]}`)
    writeFixture(join(sandbox.configDir, "agent/user.md"), "user agent\n")
    writeFixture(join(sandbox.configDir, "AGENTS.md"), "personal instructions\n")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`[info]  ${args.length ? "Would keep" : "Kept"} "agent/user.md" (not a Corvus file; left unchanged).`)
    expect(result.output).toContain("Retained items are left in place")
    expect(result.output).not.toMatch(/Nothing to change|OpenCode 2 would load after this change/)
    expectOnly(sandbox, before)
  })

  test("scans and stages under the real global directory without replacing its alias", () => {
    const base = setup()
    ownedCopies(base)
    const alias = join(base.root, "config-alias")
    symlinkSync(base.configDir, alias)
    const sandbox = { ...base, env: { ...base.env, OPENCODE_CONFIG_DIR: alias } }
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(0)
    expect(readlinkSync(alias)).toBe(base.configDir)
    expectOnly(sandbox, before, { [configFile(sandbox)]: installed }, ["agent", "command", "skill"].map(name => join(sandbox.configDir, name)))
  })
})

describe("migration refusal and consent", () => {
  test.each(["[]", '"text"', "42", "null"].flatMap(text => RUN_MODES.map(({ args }) => ({ text, args }))))("refuses every non-object config root before moving any manual-install item: %j", ({ text, args }) => {
    const sandbox = setup()
    const items = fixture(sandbox, false)
    const file = seed(sandbox, text, "opencode.jsonc")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force", ...args])
    expect(result.status).toBe(1)
    expect(result.output).toContain("must have an object at the root")
    expect(result.output.trimEnd()).toMatch(/Migration refused\. No files were changed\. Make the file a JSON object, such as \{\}, then run 'npx corvus-ai@0\.12\.0 --migrate' again\.$/)
    expect(readRaw(file)).toBe(text)
    for (const item of items) expect(existsSync(item)).toBe(true)
    expectOnly(sandbox, before)
  })

  test.each(["malformed", "non-array", "valid edit", "appeared", "disappeared", "became link", "unchanged"])("rechecks every global config after the first confirmation before migration moves anything: %s", async kind => {
    const sandbox = setup()
    const items = fixture(sandbox, false)
    const other = kind === "appeared" ? configFile(sandbox, "opencode.jsonc") : seed(sandbox, "{}", "opencode.jsonc")
    const before = snapshot(sandbox)
    let waiting: Record<string, string> = {}
    const result = await runAfterPrompt(sandbox, ["--migrate"], () => {
      expect(snapshot(sandbox)).toEqual(before)
      if (kind === "malformed") writeFileSync(other, "{PRIVATE_PROMPT_CONTENT")
      if (kind === "non-array") writeFileSync(other, '{"plugins":false}')
      if (kind === "valid edit" || kind === "appeared") writeFileSync(other, '{"note":"changed while waiting"}')
      if (kind === "disappeared") rmSync(other)
      if (kind === "became link") { rmSync(other); symlinkSync("opencode.json", other) }
      waiting = snapshot(sandbox)
    })
    expect(result.status).toBe(kind === "unchanged" ? 0 : 1)
    if (kind === "unchanged") expectOnly(sandbox, before, { [configFile(sandbox)]: installed }, items)
    else {
      expect(result.output.trimEnd()).toMatch(/Migration refused\. The installer did not move or write any files\. The configuration changed while the installer was waiting\. Review it, then run 'npx corvus-ai@0\.12\.0 --migrate' again\.$/)
      expect(result.output).not.toMatch(/\[ok\]|PRIVATE_PROMPT_CONTENT|Removed /)
      for (const item of items) expect(existsSync(item)).toBe(true)
      expect(snapshot(sandbox)).toEqual(waiting)
    }
  })

  test.each(["malformed", "non-array", "valid edit", "unchanged"])("rechecks global config after the separate edited-copy confirmation: %s", async kind => {
    const sandbox = setup()
    const owned = copy(sandbox, "agent/corvus-review.md")
    const edited = join(sandbox.configDir, "command/summary.md")
    writeFixture(edited, "edited command")
    const cli = stageInstaller(sandbox)
    for (const part of ["agent", "command", "skill"]) cpSync(join(ROOT, part), join(dirname(dirname(cli)), part), { recursive: true })
    writeFixture(cli, readRaw(cli).replace('const output = createOutput();', 'const output = createOutput({ color: false }); Object.defineProperty(process.stdin, "isTTY", { value: true }); Object.defineProperty(process.stdout, "isTTY", { value: true });'))
    const prompt = join(dirname(cli), "prompt.mjs")
    writeFixture(prompt, readRaw(prompt).replace('terminal: Boolean(input.isTTY && output.isTTY)', 'terminal: false'))
    const before = snapshot(sandbox)
    let waiting: Record<string, string> = {}
    const result = await runAfterPrompt(sandbox, ["--migrate"], () => expect(snapshot(sandbox)).toEqual(before), "y\n", { cli, beforeSecond: () => {
      expect(snapshot(sandbox)).toEqual(before)
      if (kind === "malformed") seed(sandbox, "{PRIVATE_PROMPT_CONTENT")
      if (kind === "non-array") seed(sandbox, '{"plugins":false}')
      if (kind === "valid edit") seed(sandbox, '{"note":"changed at the second prompt"}')
      waiting = snapshot(sandbox)
    } })
    expect(result.status).toBe(kind === "unchanged" ? 0 : 1)
    expect(result.output).toContain("Also remove these edited copies?")
    if (kind === "unchanged") expectOnly(sandbox, before, { [configFile(sandbox)]: installed }, [dirname(owned), dirname(edited)])
    else {
      expect(result.output.trimEnd()).toMatch(/Migration refused\. .*configuration changed while the installer was waiting.*again\.$/)
      expect(result.output).not.toMatch(/PRIVATE_PROMPT_CONTENT|Removed /)
      expect(snapshot(sandbox)).toEqual(waiting)
    }
  })

  const commonRefusals = ["malformed", "duplicate key", "root array", "comments only", "non-array", "invalid utf8", "too deep", "hardlink", "dangling", "directory", "loop", "unreadable config", "unreadable directory", "empty override", "unknown flag", "conflicting flags"]
  const migrationRefusals = ["folder empty", "folder set-aside items", "folder set-aside items beside an occupied location", "folder written record", "folder foreign file", "folder link", "folder file", "folder record link", "folder record directory", "folder unlistable", "folder unreadable entry", "manual filesystem", "global effect unresolved"]
  const flows = [{ flow: "install", args: [] }, { flow: "uninstall", args: ["--uninstall", "--force"] }, { flow: "migrate", args: ["--migrate", "--force"] }]
  test.each(flows.flatMap(flow => [...commonRefusals, ...(flow.flow !== "uninstall" ? ["plugin substitution", "property substitution"] : []), ...(flow.flow === "migrate" ? migrationRefusals : [])].map(kind => ({ ...flow, kind }))))("read-only refusals have matching preview and real exits, final guidance and unchanged snapshots: $flow / $kind", async ({ flow, args, kind }) => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, env: { ...base.env } }
    const config = seed(sandbox, `{"plugins":["${ENTRY}"]}`)
    let cli = CLI
    const documents: Record<string, string> = {
      malformed: "{invalid", "duplicate key": '{"plugins":[],"plugins":[]}', "root array": "[]", "comments only": "// only comments",
      "non-array": '{"plugins":{}}', "too deep": `{"note":${"[".repeat(30000)}0${"]".repeat(30000)}}`,
      "plugin substitution": '{"plugins":["{file:PIN}"]}', "property substitution": '{"{env:KEY}":[]}',
      "global effect unresolved": `{"plugins":["${ENTRY}"],"note":"{env:MISSING}"}`,
    }
    if (documents[kind]) seed(sandbox, documents[kind]!)
    if (kind === "invalid utf8") writeFileSync(config, Buffer.from([123, 255, 125]))
    if (kind === "hardlink") linkSync(config, configFile(sandbox, "opencode.jsonc"))
    if (["dangling", "directory", "loop"].includes(kind)) {
      rmSync(config)
      if (kind === "directory") mkdirSync(config)
      else symlinkSync(kind === "loop" ? "opencode.json" : "missing", config)
    }
    if (kind === "empty override") sandbox.env.OPENCODE_CONFIG_DIR = ""
    let permission: string | undefined
    if (kind === "unreadable config") permission = config
    if (kind === "unreadable directory") permission = sandbox.configDir
    if (kind.startsWith("folder ")) {
      const folder = join(sandbox.configDir, MIGRATION_FOLDER)
      const record = join(folder, "manifest.json")
      if (kind === "folder link") symlinkSync(sandbox.cwd, folder)
      else if (kind === "folder file") writeFixture(folder, "keep")
      else {
        mkdirSync(folder)
        if (kind.startsWith("folder set-aside items")) copyPackaged(sandbox, ["agent/corvus.md", "skills/corvus-phase-7"], folder)
        if (kind.endsWith("occupied location")) writeFixture(join(sandbox.configDir, "agent/corvus.md"), "new personal content")
        if (kind === "folder written record") {
          writeFixture(record, JSON.stringify({ version: 1, phase: "staging", entries: [{ original: "agent/corvus.md", staged: `${MIGRATION_FOLDER}/item-0`, type: "file", state: "verified" }], emptiedParents: [] }))
          cpSync(join(ROOT, "agent/corvus.md"), join(folder, "item-0"))
        }
        if (kind === "folder foreign file") writeFixture(join(folder, "foreign"), "keep")
        if (kind === "folder record link") symlinkSync(config, record)
        if (kind === "folder record directory") mkdirSync(record)
        if (kind === "folder unlistable") permission = folder
        if (kind === "folder unreadable entry") { copyPackaged(sandbox, ["skill/corvus-phase-7"], folder); permission = join(folder, "skill/corvus-phase-7") }
      }
    }
    if (kind === "manual filesystem") {
      copy(sandbox, "agent/corvus.md")
      cli = stageInstaller(sandbox, { corpus: true })
      const facade = join(dirname(cli), "fs-facade.mjs")
      const parent = join(sandbox.configDir, "agent")
      writeFixture(facade, readRaw(facade) + `\nconst stat = fsFacade.lstatSync;
fsFacade.lstatSync = file => { const value = stat(file); return file === ${JSON.stringify(parent)} ? new Proxy(value, { get(target, key) { return key === 'dev' ? target.dev + 1 : Reflect.get(target, key); } }) : value; };
`)
    }
    const before = snapshot(sandbox, { modes: true })
    const mode = permission ? lstatSync(permission).mode & 0o777 : 0
    const endings: string[] = []
    const outputs: string[] = []
    for (const dry of [true, false]) {
      if (permission) chmodSync(permission, 0)
      let result
      try { result = run(sandbox, [...args, ...(kind === "unknown flag" ? ["--unknown"] : kind === "conflicting flags" ? ["--uninstall", "--migrate"] : []), ...(dry ? ["--dry-run"] : [])], cli) }
      finally { if (permission) chmodSync(permission, mode) }
      expect(result.status).toBe(1)
      expect(snapshot(sandbox, { modes: true })).toEqual(before)
      expect(result.output).not.toMatch(/Would save|\[ok\]|Dry run complete/)
      outputs.push(result.output)
      endings.push(result.output.trimEnd().split("\n").at(-1)!)
      expect(endings.at(-1)).toContain(COMMAND)
    }
    expect(endings[0]).toBe(endings[1])
    if (kind.startsWith("folder ")) {
      expect(outputs[0]).toBe(outputs[1])
      expect(endings[0]).toContain(`Resolve the migration folder ${JSON.stringify(join(sandbox.configDir, MIGRATION_FOLDER))} as described above`)
    }
  })

  test.each([false, true])("edited-copy questions name the planned pin and retain separate interactive consent: force=%j", force => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{"plugins":["${ENTRY}"]}`)
    const edited = join(sandbox.configDir, "agent/corvus.md")
    writeFixture(edited, "edited prompt")
    const cli = stageInstaller(sandbox)
    const installer = dirname(dirname(cli))
    for (const kind of ["agent", "command", "skill"]) cpSync(join(ROOT, kind), join(installer, kind), { recursive: true })
    writeFixture(cli, readRaw(cli).replace('const output = createOutput();', 'const output = createOutput({ color: false }); Object.defineProperty(process.stdin, "isTTY", { value: true }); Object.defineProperty(process.stdout, "isTTY", { value: true });'))
    writeFixture(join(installer, "bin/prompt.mjs"), `export { secondConsent } from ${JSON.stringify(pathToFileURL(join(ROOT, "bin/prompt.mjs")).href)};
export async function confirm(question, { force = false } = {}) {
  if (force) return { confirmed: true, reason: "forced" };
  process.stdout.write("  " + question + " [y/N] ");
  return { confirmed: true, reason: "answered" };
}
`)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", ...(force ? ["--force"] : [])], cli)
    expect(result.status).toBe(0)
    expect(result.output).not.toMatch(/Remove the 0|0 manual-install items/)
    if (force) {
      expect(result.output).not.toMatch(/Separate confirmation for edited copies:|Also remove these edited copies\?|\[y\/N\]/)
      expect(result.output).toContain('1 kept item listed above may still load instead of, or alongside, packaged files.')
      expectOnly(sandbox, before)
    } else {
      expect(result.output).toContain(`Keep "${ENTRY}" in "opencode.json"? Edited copies need a separate confirmation. [y/N]`)
      expect(result.output).toContain('[warn]  Separate confirmation for edited copies:')
      expect(result.output).toContain(`[warn]  ${JSON.stringify(edited)}\n`)
      expect(result.output).toContain('Also remove these edited copies? [y/N]')
      expect(result.output.indexOf('Separate confirmation')).toBeGreaterThan(result.output.indexOf('Edited copies need a separate confirmation.'))
      expect(result.output.indexOf('Removed 1 manual-install item:')).toBeGreaterThan(result.output.indexOf('Also remove these edited copies?'))
      expectOnly(sandbox, before, {}, [dirname(edited)])
    }
  })

  test("a confirmed edited skill directory goes with the AGENTS.md inside it, and the screen promises to keep only the config directory's own", () => {
    const sandbox = createSandbox({ xdg: true })
    writeFixture(join(sandbox.configDir, "AGENTS.md"), "personal instructions\n")
    const skill = copy(sandbox, "skill/web-search")
    writeFixture(join(skill, "AGENTS.md"), "skill instructions\n")
    const cli = stageInstaller(sandbox)
    const installer = dirname(dirname(cli))
    for (const kind of ["agent", "command", "skill"]) cpSync(join(ROOT, kind), join(installer, kind), { recursive: true })
    writeFixture(cli, readRaw(cli).replace('const output = createOutput();', 'const output = createOutput({ color: false }); Object.defineProperty(process.stdin, "isTTY", { value: true }); Object.defineProperty(process.stdout, "isTTY", { value: true });'))
    writeFixture(join(installer, "bin/prompt.mjs"), `export { secondConsent } from ${JSON.stringify(pathToFileURL(join(ROOT, "bin/prompt.mjs")).href)};
export async function confirm(question) {
  process.stdout.write("  " + question + " [y/N] ");
  return { confirmed: true, reason: "answered" };
}
`)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate"], cli)
    expect(result.status).toBe(0)
    expect(result.output.split('[info]  "AGENTS.md" is left in place; the migration never removes it.\n')).toHaveLength(2)
    expect(result.output).not.toContain("never removes AGENTS.md")
    expectOnly(sandbox, before, { [configFile(sandbox)]: `{\n  "plugins": ["${ENTRY}"]\n}\n` }, [dirname(skill)])
  })

  test.each(["hardlink", "dangling", "directory"])("refuses a %s global referent before moving any manual item", kind => {
    const sandbox = setup()
    fixture(sandbox, false)
    const other = configFile(sandbox, "opencode.jsonc")
    if (kind === "hardlink") linkSync(configFile(sandbox), other)
    else if (kind === "dangling") symlinkSync("missing", other)
    else mkdirSync(other)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(1)
    expect(result.output).toContain("Cannot inspect")
    expect(result.output).not.toMatch(/it is expected to load\.|Removed \d+ manual-install/)
    expectOnly(sandbox, before)
  })

  test("qualifies an unresolved other-scope document instead of refusing migration", () => {
    const sandbox = createSandbox({ xdg: true })
    const link = fixture(sandbox, false)
    writeFixture(join(sandbox.root, "opencode.json"), '{"note":"{env:MISSING}"}')
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`Saved "${ENTRY}" in "opencode.json", but what loads cannot be determined.`)
    expect(result.output).toContain("cannot be determined")
    expect(result.output).not.toContain(LOAD_CLAUSE)
    expectOnly(sandbox, before, { [configFile(sandbox)]: `{\n  "plugins": ["${ENTRY}"]\n}\n` }, link)
  })

  test("an unreadable global directory refuses migration with every item still in place", () => {
    const sandbox = setup()
    fixture(sandbox, false)
    const before = snapshot(sandbox)
    chmodSync(sandbox.configDir, 0)
    let result
    try { result = run(sandbox, ["--migrate", "--force"]) }
    finally { chmodSync(sandbox.configDir, 0o755) }
    expect(result.status).toBe(1)
    expect(result.output).toContain("[error] Migration refused. No files were changed.")
    expect(result.output).not.toMatch(/it is expected to load\.|Removed \d+ manual-install|update record/)
    expectOnly(sandbox, before)
  })
  test.each([
    { text: '{"secret":PRIVATE_VALUE}', reason: "Failed to parse" },
    { text: '{"plugins":[],"plugins":[]}', reason: "appears more than once" },
    { text: '{"plugins":{}}', reason: "is not an array" },
    { text: '{"plugins":["{env:SPEC}"]}', reason: "is in a plugin entry or property name" },
    { text: '{"{env:SPEC}":[]}', reason: "is in a plugin entry or property name" },
    { text: `{"plugins":["${ENTRY}"],"note":"{env:REST}"}`, reason: "leaves global plugin effects unresolved" },
    { text: '{"note":"{env:MISSING}"}', reason: "leaves global plugin effects unresolved" },
  ].flatMap(row => RUN_MODES.map(({ args }) => ({ ...row, args }))))("refuses unsafe or unresolved global documents before staging: %j", ({ text, reason, args }) => {
    const base = setup()
    const sandbox = { ...base, env: { ...base.env, SPEC: "PRIVATE_ENV_VALUE", REST: '\", "plugins":["-corvus"], "note":"' } }
    fixture(sandbox, false)
    seed(sandbox, text, "opencode.jsonc")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force", ...args])
    expect(result.status).toBe(1)
    expect(result.output).toContain(reason)
    expect(result.output).toMatch(/at line \d+, column \d+/)
    expect(result.output).not.toMatch(/PRIVATE_VALUE|PRIVATE_ENV_VALUE|it is expected to load\.|Removed \d+ manual-install/)
    expectOnly(sandbox, before)
  })

  const replaceRemedy = `Migration refused. No files were changed. Replace each substitution that is in a plugin entry or property name with a literal value, then run '${COMMAND} --migrate' again.`
  const variableRemedy = `Migration refused. No files were changed. Set every environment variable named in those substitutions, in the environment the installer runs in, to a value that keeps the file valid with the same top-level keys and plugin entries, or replace those substitutions with literal values, then run '${COMMAND} --migrate' again.`
  const breaking = { BREAKS: 'PRIVATE"QUOTE', MOVES: 'PRIVATE","plugins":["PRIVATE_OTHER"],"z":"', ADDS: 'PRIVATE","extra":"PRIVATE_EXTRA' }
  test.each([
    { name: "a set variable in a plugin entry", text: '{"plugins":["{env:SPEC}"]}', remedy: replaceRemedy },
    { name: "an unset variable in a legacy tuple entry", text: '{"plugin":[["{env:UNSET_SPEC}",{}]]}', remedy: replaceRemedy },
    { name: "a variable in an entry's options", text: '{"plugins":[{"package":"corvus-ai@0.11.2","options":{"key":"{env:SPEC}"}}]}', remedy: replaceRemedy },
    { name: "a file reference in a plugin entry", text: '{"plugins":["{file:./spec.txt}"]}', remedy: replaceRemedy },
    { name: "a variable in a top-level property name", text: '{"{env:SPEC}":[]}', remedy: replaceRemedy },
    { name: "a file reference in a top-level property name", text: '{"{file:./name.txt}":1}', remedy: replaceRemedy },
    { name: "an unset variable in a provider key", text: '{"plugins":["corvus-ai@0.11.2"],"provider":{"x":{"options":{"apiKey":"{env:UNSET_KEY}"}}}}', remedy: variableRemedy },
    { name: "an unset variable in a nested property name", text: '{"plugins":["corvus-ai@0.11.2"],"provider":{"{env:UNSET_NAME}":1}}', remedy: variableRemedy },
    { name: "an unset variable in a comment", text: '{"plugins":["corvus-ai@0.11.2"] /* {env:UNSET_NOTE} */}', remedy: variableRemedy },
    { name: "an unset variable beside a set one and a file reference", text: '{"plugins":["corvus-ai@0.11.2"],"a":"{env:SPEC}","b":"{env:UNSET_KEY}","c":"{file:./notes.txt}"}', remedy: variableRemedy },
    { name: "a set variable whose value breaks the file", text: '{"plugins":["corvus-ai@0.11.2"],"k":"{env:BREAKS}"}', remedy: variableRemedy },
    { name: "a set variable whose value changes the plugin entries", text: '{"k":"{env:MOVES}","plugins":["corvus-ai@0.11.2"]}', remedy: variableRemedy },
    { name: "a set variable whose value adds a top-level key", text: '{"plugins":["corvus-ai@0.11.2"],"k":"{env:ADDS}"}', remedy: variableRemedy },
  ].flatMap(row => RUN_MODES.map(({ args }) => ({ ...row, args }))))("a migration refused for a substitution ends with the remedy that fits its cause: %j", ({ text, remedy, args }) => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, env: { ...base.env, SPEC: "PRIVATE_ENV_VALUE", ...breaking } }
    seed(sandbox, text, "opencode.jsonc")
    ownedCopies(sandbox)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force", ...args])
    expect(result.status).toBe(1)
    expect(result.output.trimEnd().endsWith(remedy)).toBe(true)
    expect(result.output).toContain(remedy === replaceRemedy ? "is in a plugin entry or property name." : "leaves global plugin effects unresolved.")
    expect(result.output).not.toContain(remedy === replaceRemedy ? "leaves global plugin effects unresolved" : "is in a plugin entry or property name")
    expect(result.output).not.toMatch(/substitution "\{file:[^}]+\}" leaves global plugin effects unresolved|PRIVATE/)
    expectOnly(sandbox, before)
  })

  test("a migration refused for an unset variable proceeds once that variable is set in the installer's environment", () => {
    const base = createSandbox({ xdg: true })
    seed(base, '{"plugins":["corvus-ai@0.11.2"],"provider":{"x":{"options":{"apiKey":"{env:UNSET_KEY}"}}}}')
    ownedCopies(base)
    const before = snapshot(base)
    const refused = run(base, ["--migrate", "--force", "--dry-run"])
    expect(refused.status).toBe(1)
    expect(refused.output.trimEnd().endsWith(variableRemedy)).toBe(true)
    for (const value of ["PRIVATE_ENV_VALUE", ""]) {
      const result = run({ ...base, env: { ...base.env, UNSET_KEY: value } }, ["--migrate", "--force", "--dry-run"])
      expect(result.status).toBe(0)
      expect(result.output).toContain(resultLine("planned"))
      expect(result.output).not.toMatch(/Migration refused|leaves global plugin effects unresolved|PRIVATE_ENV_VALUE/)
    }
    expectOnly(base, before)
  })

  test("a migration that ends with a finish block prints the unnumbered start line after its restart step", () => {
    const sandbox = createSandbox({ xdg: true })
    const file = seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
    const removed = ownedCopies(sandbox)
    writeFixture(join(sandbox.cwd, "opencode.json"), '{"plugin":["corvus-ai@0.11.2"]}')
    const result = run(sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain("\n  2. Restart opencode.\n\n  Then start with @corvus for multi-agent orchestration.\n  Docs: ")
    expect(result.output).not.toMatch(/Next steps:|\d+\. Start with @corvus/)
    expect(readRaw(file)).toBe(`{"plugins":["${ENTRY}"]}`)
    expect(removed.some(path => existsSync(path))).toBe(false)
  })

  test("migrates a matching environment evaluation with one qualification and raw tokens preserved", () => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, env: { ...base.env, KEY: "PRIVATE_ENV_VALUE" } }
    const target = seed(sandbox, `{"plugins":["corvus-ai@0.11.2"],"note":"{env:KEY}"}`)
    const owned = copy(sandbox, "agent/corvus.md")
    writeFixture(join(sandbox.configDir, "agent/user.md"), "keep\n")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain(resultLine())
    expect(result.output.split("This prediction holds for the environment the installer ran in")).toHaveLength(2)
    expect(result.output).not.toContain(sandbox.env.KEY)
    expectOnly(sandbox, before, { [target]: `{"plugins":["${ENTRY}"],"note":"{env:KEY}"}` }, [owned])
  })

  test.each(RUN_MODES)("qualifies an unchanged environment-dependent pin while retaining differing items: %j", ({ args }) => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, env: { ...base.env, KEY: "PRIVATE_ENV_VALUE" } }
    seed(sandbox, `{"plugins":["${ENTRY}"],"note":"{env:KEY}"}`)
    writeFixture(join(sandbox.configDir, "agent/corvus.md"), "user version\n")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output).toContain(args.length ? '1 item listed above would be kept and may still load instead of, or alongside, packaged files.' : '1 kept item listed above may still load instead of, or alongside, packaged files.')
    expect(result.output.split("This prediction holds for the environment the installer ran in")).toHaveLength(2)
    expect(result.output).not.toMatch(/PRIVATE_ENV_VALUE|Nothing to change|OpenCode 2 would load after this change/)
    expectOnly(sandbox, before)
  })

  test.each([
    { input: undefined, status: 1, changed: false, text: "[error] No confirmation answer received.\n[error] Migration refused. No files were changed. Answer the confirmation prompt, or use --force, then run 'npx corvus-ai@0.12.0 --migrate' again." },
    { input: "y\n", status: 0, changed: true, text: `Saved "${ENTRY}"` },
    { input: "n\n", status: 0, changed: false, text: "Migration cancelled. No files were changed." },
  ])("handles piped and unanswered confirmation without losing manual items: %j", ({ input, status, changed, text }) => {
    const sandbox = setup()
    const links = fixture(sandbox, false)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate"], CLI, input)
    expect(result.status).toBe(status)
    expect(result.output).toContain(text)
    if (input === undefined) expect(result.output).toContain(`\n${text}\n`)
    expect(result.output).toContain("Would update")
    if (changed) expect(result.output).not.toContain("OpenCode 2 loads after saving (predicted):")
    expectOnly(sandbox, before, changed ? { [configFile(sandbox)]: installed } : {}, changed ? links : [])
  })
})

describe("migration filesystem failures", () => {
  test.each([false, true])("a backup that cannot be removed after a write that never started is named without claiming no files changed: migrate=%j", migrate => {
    const sandbox = createSandbox({ xdg: true })
    const config = seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
    copy(sandbox, "agent/corvus.md")
    const cli = stageInstaller(sandbox)
    for (const name of ["agent", "command", "skill"]) cpSync(join(ROOT, name), join(dirname(dirname(cli)), name), { recursive: true })
    const facade = join(dirname(cli), "fs-facade.mjs")
    writeFixture(facade, readRaw(facade) + `\nconst unlink = fsFacade.unlinkSync;
const open = fsFacade.openSync;
fsFacade.openSync = (file, ...rest) => { if (rest[0] === 'r+') throw Object.assign(new Error('write denied'), {code:'EIO'}); return open(file, ...rest); };
fsFacade.unlinkSync = file => { if (file.endsWith('.corvus-backup')) throw Object.assign(new Error('cleanup denied'), {code:'EACCES'}); return unlink(file); };
`)
    const before = snapshot(sandbox, { modes: true })
    const result = run(sandbox, migrate ? ["--migrate", "--force"] : [], cli)
    expect(result.status).toBe(1)
    expect(result.output).toContain(`[error] The backup ${JSON.stringify(backupOf(config))} was left in place; review it before making further changes. The installer reports it and refuses to run while it exists.`)
    expect(result.output).toContain(migrate ? 'The manual-install items were put back; config files were left as found for this attempt.' : 'No config file was changed; cleanup problems are reported above.')
    expect(result.output).not.toMatch(/No files were changed\.|restored in place/)
    expect(result.output.trimEnd()).toMatch(/(?:Install|Migration) failed\. .*then run 'npx corvus-ai@0\.12\.0(?: --migrate)?' again\.$/)
    expect(snapshot(sandbox, { modes: true })).toEqual({ ...before, [relative(sandbox.root, backupOf(config))]: `mode:600;file:${Buffer.from('{"plugins":["corvus-ai@0.11.2"]}').toString("base64")}` })
  })

  test("a config that cannot be restored is not described as unchanged after the manual-install items are put back, and its backup is kept and named", () => {
    const sandbox = createSandbox({ xdg: true })
    const first = seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
    const second = seed(sandbox, '{"plugins":["corvus-ai@0.11.2"],"note":"keep"}', "opencode.jsonc")
    fixture(sandbox, false)
    const cli = stageInstaller(sandbox)
    for (const name of ["agent", "command", "skill"]) cpSync(join(ROOT, name), join(dirname(dirname(cli)), name), { recursive: true })
    const facade = join(dirname(cli), "fs-facade.mjs")
    writeFixture(facade, readRaw(facade) + `\nconst open = fsFacade.openSync;
fsFacade.openSync = (file, ...rest) => { if (rest[0] === 'r+' && (file === ${JSON.stringify(second)} || fs.readFileSync(file, 'utf8').includes(${JSON.stringify(ENTRY)}))) throw Object.assign(new Error('write denied'), { code:'EACCES' }); return open(file, ...rest); };
`)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force"], cli)
    expect(result.status).toBe(1)
    expect(result.output).toContain(`Config rollback is unfinished at ${JSON.stringify(first)}`)
    expect(result.output).toContain(`[error] The backup ${JSON.stringify(backupOf(first))} was left in place; review it before making further changes.`)
    expect(result.output).toContain('The manual-install items were put back; unfinished config rollback paths are listed above.')
    expect(result.output).not.toMatch(/config files were left as found for this attempt|No files were changed|restored in place|\[ok\]/)
    expect(result.output.trimEnd()).toMatch(/Migration failed\. .*then run 'npx corvus-ai@0\.12\.0 --migrate' again\.$/)
    expectOnly(sandbox, before, { [first]: `{"plugins":["${ENTRY}"]}`, [backupOf(first)]: '{"plugins":["corvus-ai@0.11.2"]}' })
  })

  test.each(EVERY_FLOW)("a config with a second hard link is refused as a config-file problem and neither name is rewritten: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const config = seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
    linkSync(config, join(sandbox.root, "config-copy"))
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(1)
    expect(result.output).toContain(`[error] Cannot inspect ${JSON.stringify(config)}: the file has more than one hard link.`)
    expect(result.output).toMatch(/refused\. No files were changed\. Make it a file with a single link, then run /)
    expect(result.output).not.toMatch(/temporary|EMLINK|is taken/)
    expectOnly(sandbox, before)
  })

  test("a nested edit made after the preview is restored instead of removed", async () => {
    const sandbox = setup()
    copy(sandbox, "agent/corvus-review.md")
    const skill = copy(sandbox, "skill/corvus-phase-4")
    const nested = join(skill, "reference/dispatch-templates.md")
    const stat = lstatSync(skill)
    const before = snapshot(sandbox)
    const result = await runAfterPrompt(sandbox, ["--migrate"], () => {
      writeFixture(nested, "edited after inspection\n")
      const current = lstatSync(skill)
      expect([current.ino, current.size, current.mtimeMs]).toEqual([stat.ino, stat.size, stat.mtimeMs])
    })
    expect(result.status).toBe(1)
    expect(result.output).toContain('Could not verify manual-install item')
    expect(result.output).toContain('as a Corvus file after inspection:')
    expect(result.output.trimEnd()).toMatch(/Migration failed\. The manual-install items were put back; .*then run 'npx corvus-ai@0\.12\.0 --migrate' again\.$/)
    expect(result.output).toContain("Nothing was removed. Configuration was left unchanged.")
    expect(result.output).not.toMatch(/it is expected to load\.|Updated "opencode|Removed \d+ manual-install|rm -rf/)
    expectOnly(sandbox, before, { [nested]: "edited after inspection\n" })
  })

  test("a staging creation failure changes neither manual items nor configuration", () => {
    const sandbox = setup()
    fixture(sandbox, false)
    const before = snapshot(sandbox)
    chmodSync(sandbox.configDir, 0o500)
    try {
      const result = run(sandbox, ["--migrate", "--force"])
      expect(result.status).toBe(1)
      expect(result.output).toContain('failed while creating the migration folder')
      expect(result.output).toContain("[error] Migration refused. No files were changed. Fix the file access or filesystem problem reported above")
      expect(result.output.trimEnd()).toMatch(/then run 'npx corvus-ai@0\.12\.0 --migrate' again\.$/)
      expect(result.output).not.toContain(LOAD_CLAUSE)
      expectOnly(sandbox, before)
    } finally { chmodSync(sandbox.configDir, 0o755) }
  })

  test("a later move failure restores earlier moves and leaves the checkout intact", () => {
    const sandbox = setup()
    const checkout = fakeCheckout(sandbox)
    for (const name of ["agent/corvus.md", "command/summary.md"]) {
      const path = join(sandbox.configDir, name)
      mkdirSync(dirname(path), { recursive: true })
      symlinkSync(join(checkout, name), path)
    }
    const parent = join(sandbox.configDir, "command")
    const before = snapshot(sandbox)
    chmodSync(parent, 0o500)
    try {
      const result = run(sandbox, ["--migrate", "--force"])
      expect(result.status).toBe(1)
      expect(result.output).toContain('failed while moving a manual-install item')
      expect(result.output).toContain(JSON.stringify(join(parent, "summary.md")))
      expect(result.output).toContain("The manual-install items were put back; config files were left as found for this attempt.")
      expect(result.output).not.toMatch(/it is expected to load\.|Removed \d+ manual-install|Removing /)
      expectOnly(sandbox, before)
    } finally { chmodSync(parent, 0o755) }
  })

  test.each(["first", "second"])("a %s symlinked config commit failure restores every staged manual link and earlier config", position => {
    const sandbox = setup()
    fixture(sandbox, false)
    const target = configFile(sandbox, position === "first" ? "opencode.json" : "opencode.jsonc")
    if (position === "first") rmSync(target)
    const physical = join(sandbox.root, "dotfiles/config.json")
    writeFixture(physical, initial)
    chmodSync(physical, 0o640)
    symlinkSync(physical, target)
    const before = snapshot(sandbox)
    chmodSync(dirname(physical), 0o500)
    try {
      const result = run(sandbox, ["--migrate", "--force"])
      expect(result.status).toBe(1)
      expect(result.output).toContain(`[error] Migration failed while saving configuration for ${JSON.stringify(physical)} (permission denied ("EACCES")).`)
      expect(result.output).toContain("The manual-install items were put back; config files were left as found for this attempt.")
      expect(result.output.trimEnd()).toMatch(/Migration failed\. The manual-install items were put back; .*then run 'npx corvus-ai@0\.12\.0 --migrate' again\.$/)
      expect(result.output).not.toMatch(/it is expected to load\.|Removed \d+ manual-install|Removing /)
      expect(readlinkSync(target)).toBe(physical)
      expect(lstatSync(physical).mode & 0o777).toBe(0o640)
      expectOnly(sandbox, before)
    } finally { chmodSync(dirname(physical), 0o755) }
  })

  test.each([false, true])("a purge failure after the config is saved keeps the config and reports what is left in the folder: differing=%j", differing => {
    const sandbox = setup()
    if (differing) {
      seed(sandbox, '{"plugins":["corvus-ai@0.0.1"],"note":"keep"}')
      writeFixture(join(sandbox.configDir, "agent/corvus.md"), "user edit")
    }
    const savedConfig = differing ? `{"plugins":["${ENTRY}"],"note":"keep"}` : installed
    const skill = copy(sandbox, "skill/corvus-phase-4")
    const before = snapshot(sandbox)
    chmodSync(join(skill, "reference"), 0o500)
    const staging = join(sandbox.configDir, MIGRATION_FOLDER)
    const staged = join(staging, "skill/corvus-phase-4")
    try {
      const result = run(sandbox, ["--migrate", "--force"])
      expect(result.status).toBe(1)
      expect(result.output).toContain('[warn]  Migration failed while removing set-aside items')
      expect(result.output).toContain(`cleanup is incomplete in ${JSON.stringify(staging)}`)
      expect(result.output).toContain(`[warn]  Migration leftover: ${JSON.stringify(staged)}.`)
      const files = readdirSync(join(staged, "reference")).length
      expect(folderReport(result.output)).toEqual([
        `[warn]  The migration folder ${JSON.stringify(staging)} still holds 1 entry:`,
        `[warn]    "skill/corvus-phase-4/": directory (${files} ${files === 1 ? "file" : "files"}), part of the packaged skill; every file present is identical to the packaged one`,
        `[warn]  To finish the removal, delete the folder; to keep an entry instead, first move it back to the same relative path under ${JSON.stringify(sandbox.configDir)} without overwriting anything.`,
        "[warn]  Nothing in it is unique: every entry is a link, an empty directory or holds only files identical to packaged ones. To delete it:",
        `[warn]  rm -rf -- '${staging}'`,
      ])
      expect(result.output).toContain('[warn]    Migration cleanup remains incomplete.')
      if (differing) expect(result.output.split(`[warn]    ${JSON.stringify(join(sandbox.configDir, "agent/corvus.md"))}\n`)).toHaveLength(2)
      expect(result.output).not.toContain("[ok]")
      expect(result.output).not.toContain("The manual install is removed.")
      expect(result.output.trimEnd()).toMatch(/\[error\] Migration failed\. The saved config is left in place; remaining manual-install items are reported above\. Delete what remains in ".*" by hand to finish the removal, then run 'npx corvus-ai@0\.12\.0 --migrate' again\.$/)
      expect(readRaw(configFile(sandbox))).toBe(savedConfig)
      const stagedEntries = Object.fromEntries(Object.entries(before).filter(([path]) => path !== relative(sandbox.root, join(skill, "SKILL.md")) && (path === relative(sandbox.root, skill) || path.startsWith(`${relative(sandbox.root, skill)}/`)))
        .map(([path, bytes]) => [path.replace(relative(sandbox.root, skill), relative(sandbox.root, staged)), bytes]))
      const expected = { ...before, [relative(sandbox.root, configFile(sandbox))]: `file:${Buffer.from(savedConfig).toString("base64")}` }
      for (const path of Object.keys(expected)) if (path === relative(sandbox.root, skill) || path.startsWith(`${relative(sandbox.root, skill)}/`)) delete expected[path]
      expect(snapshot(sandbox)).toEqual({ ...expected, ...stagedEntries,
        [relative(sandbox.root, staging)]: "directory", [relative(sandbox.root, dirname(staged))]: "directory",
      })
      expect(readdirSync(sandbox.cwd)).toEqual([])
    } finally { if (existsSync(join(staged, "reference"))) chmodSync(join(staged, "reference"), 0o755) }
  })

  test("an injected failure at each mutating call leaves items and configs as they were, or the config saved with only a reported leftover", () => {
    const make = () => {
      const sandbox = createSandbox({ xdg: true })
      seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
      copyPackaged(sandbox, ["agent/corvus.md", "skills/corvus-phase-7"])
      return sandbox
    }
    const control = make()
    const uninterrupted = runFailingAtCall(control, ["--migrate", "--force"], 0)
    expect(uninterrupted.status).toBe(0)
    expect(uninterrupted.calls.map(call => call.method)).toEqual([
      "mkdirSync", "mkdirSync", "mkdirSync", "renameSync", "renameSync", "openSync", "writeSync", "fsyncSync", "closeSync",
      "openSync", "writeSync", "ftruncateSync", "fsyncSync", "closeSync", "unlinkSync",
      "unlinkSync", "unlinkSync", "unlinkSync", "rmdirSync", "rmdirSync", "rmdirSync", "rmdirSync", "rmdirSync", "rmdirSync",
    ])
    const outcomes = new Set<string>()
    for (let point = 1; point <= uninterrupted.calls.length; point++) {
      const sandbox = make()
      const before = stateOf(sandbox)
      const result = runFailingAtCall(sandbox, ["--migrate", "--force"], point)
      const after = stateOf(sandbox)
      const staging = join(sandbox.configDir, MIGRATION_FOLDER)
      expect(result.calls.length >= point).toBe(true)
      expect(result.status).toBe(1)
      expect(result.output).not.toContain("[ok]")
      if (readRaw(configFile(sandbox)) === '{"plugins":["corvus-ai@0.11.2"]}') {
        expect(after).toEqual(before)
        expect(result.output).toMatch(point <= 3 ? /\[error\] Migration refused\. No files were changed\./ : point === 4 ? /\[error\] Migration failed\. No files were changed\./
          : point <= 11 ? /\[error\] Migration failed\. The manual-install items were put back; config files were left as found for this attempt\./
            : /\[error\] Migration failed\. The manual-install items were put back; "opencode\.json" was restored in place to its earlier content\./)
        outcomes.add(point <= 3 ? "refused" : point === 4 ? "nothing moved" : point <= 11 ? "put back" : "put back and restored")
        continue
      }
      expect(readRaw(configFile(sandbox))).toBe(`{"plugins":["${ENTRY}"]}`)
      for (const name of ["agent/corvus.md", "skills/corvus-phase-7"]) expect(existsSync(join(sandbox.configDir, name))).toBe(false)
      if (point === 15) {
        expect(after).toEqual({ ...Object.fromEntries(Object.entries(before).filter(([name]) => !/\/(?:agent|skills)(?:\/|$)/.test(name))),
          [relative(sandbox.root, configFile(sandbox))]: after[relative(sandbox.root, configFile(sandbox))]!, [relative(sandbox.root, backupOf(configFile(sandbox)))]: before[relative(sandbox.root, configFile(sandbox))]! })
        expect(result.output).toContain(`[warn]  The config is saved, but its backup ${JSON.stringify(backupOf(configFile(sandbox)))} could not be removed; delete it by hand once you no longer need the earlier content.`)
        expect(result.output).toContain("The manual install is removed.")
        expect(result.output).not.toMatch(/\[error\]|put back|restored/)
        outcomes.add("saved with its backup named")
        continue
      }
      expect(existsSync(staging)).toBe(true)
      const left = Object.keys(after).filter(name => name.startsWith(`${relative(sandbox.root, staging)}/`))
      for (const name of left) expect(before[name.replace(`${MIGRATION_FOLDER}/`, "")]).toBe(after[name]!)
      expect(result.output).toContain(`Configuration saved, but migration cleanup is incomplete in ${JSON.stringify(staging)}.`)
      expect(result.output).toContain("[warn]  Migration leftover: ")
      expect(folderReport(result.output)[0]).toMatch(left.length ? /still holds \d+ entr/ : /exists and is empty\.$/)
      expect(folderReport(result.output).at(-1)).toBe(`[warn]  rm -rf -- '${staging}'`)
      expect(result.output.trimEnd()).toMatch(/\[error\] Migration failed\. The saved config is left in place; remaining manual-install items are reported above\./)
      outcomes.add("saved with a reported leftover")
    }
    expect(outcomes).toEqual(new Set(["refused", "nothing moved", "put back", "put back and restored", "saved with its backup named", "saved with a reported leftover"]))
  }, 120000)
})

describe("a migration folder left by an earlier run", () => {
  test("a two-item migration killed at each mutating call leaves a folder that every later run reports as found and none changes", () => {
    const make = () => {
      const sandbox = createSandbox({ xdg: true })
      seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
      copyPackaged(sandbox, ["agent/corvus.md", "skills/corvus-phase-7"])
      return sandbox
    }
    const uninterrupted = runKilledAtCall(make(), ["--migrate", "--force"])
    expect(uninterrupted.status).toBe(0)
    expect(uninterrupted.calls.length).toBe(24)
    const seen = new Set<string>()
    const points = [...uninterrupted.calls.map(call => ({ point: call.at, timing: "before" as const })), { point: uninterrupted.calls.length, timing: "after" as const }]
    for (const { point, timing } of points) {
      const sandbox = make()
      const original = stateOf(sandbox)
      const killed = runKilledAtCall(sandbox, ["--migrate", "--force"], point, timing)
      expect([killed.status, killed.signal, killed.calls.length]).toEqual([null, "SIGKILL", point])
      const interrupted = stateOf(sandbox)
      const staging = join(sandbox.configDir, MIGRATION_FOLDER)
      const inFolder = (name: string) => interrupted[relative(sandbox.root, join(staging, name))]
      const config = readRaw(configFile(sandbox))
      expect([`{"plugins":["corvus-ai@0.11.2"]}`, `{"plugins":["${ENTRY}"]}`]).toContain(config)
      const saved = config.includes(ENTRY)
      const held = existsSync(backupOf(configFile(sandbox)))
      if (held) expect('{"plugins":["corvus-ai@0.11.2"]}'.startsWith(readRaw(backupOf(configFile(sandbox))))).toBe(true)
      if (held) seen.add("config backup left")
      expect(held && !existsSync(staging)).toBe(false)
      for (const name of Object.keys(interrupted).filter(name => name.startsWith(`${relative(sandbox.root, staging)}/`))) {
        expect(interrupted[name]).toBe(original[name.replace(`${MIGRATION_FOLDER}/`, "")]!)
      }
      for (const name of ["agent/corvus.md", "skills/corvus-phase-7"]) {
        const inPlace = interrupted[relative(sandbox.root, join(sandbox.configDir, name))]
        expect(Boolean(inPlace) && Boolean(inFolder(name))).toBe(false)
        if (!saved) expect(Boolean(inPlace) || Boolean(inFolder(name))).toBe(true)
      }
      if (!existsSync(staging)) {
        seen.add(saved ? "finished" : "not started")
        for (const args of [["--dry-run"], ["--uninstall", "--dry-run"], ["--migrate", "--dry-run"]]) {
          const result = run(sandbox, args)
          expect(result.status).toBe(0)
          expect(result.output).not.toContain("migration folder")
          expect(stateOf(sandbox)).toEqual(interrupted)
        }
        continue
      }
      const files = ["SKILL.md", "remediation.md"].filter(file => inFolder(`skills/corvus-phase-7/${file}`)).length
      const entries = [
        ...(inFolder("agent/corvus.md") ? ['[warn]    "agent/corvus.md": file, identical to the packaged agent'] : inFolder("agent") ? ['[warn]    "agent/": empty directory'] : []),
        ...(!inFolder("skills/corvus-phase-7") ? inFolder("skills") ? ['[warn]    "skills/": empty directory'] : []
          : [`[warn]    "skills/corvus-phase-7/": ${["empty directory", "directory (1 file), part of the packaged skill; every file present is identical to the packaged one", "directory (2 files), identical to the packaged skill"][files]}`]),
      ]
      seen.add(!entries.length ? "empty folder" : files === 1 ? "partial item" : entries.some(line => line.includes("identical to the packaged")) ? "complete items" : "empty directories")
      seen.add(saved ? "config saved" : "config as before")
      const expected = () => [foundLine(sandbox, entries.length), ...entries, pinLine(sandbox), ...(entries.length ? [undoLine(sandbox), UNIQUE_NOTE] : ["[warn]  To delete it:"]), `[warn]  rm -rf -- '${staging}'`]
      const refusals: string[] = []
      for (const args of [["--migrate", "--force", "--dry-run"], ["--migrate", "--force"], ["--migrate"], ["--dry-run"], ["--uninstall", "--force", "--dry-run"], [], ["--uninstall", "--force"]]) {
        const report = expected()
        const result = run(sandbox, args)
        expect(folderReport(result.output)).toEqual(report)
        expect(result.output).not.toMatch(EARLIER_RUN_ACTIONS)
        if (held) {
          expect(result.status).toBe(1)
          expect(backupLines(result.output)).toHaveLength(1)
          expect(result.output.indexOf("is taken:")).toBeLessThan(result.output.indexOf("The migration folder"))
          expect(result.output.trimEnd().split("\n").at(-1)).toMatch(/^\[error\] \w+ refused\. No files were changed\. Resolve ".*opencode\.json\.corvus-backup" as described above, then run /)
          expect(stateOf(sandbox)).toEqual(interrupted)
          continue
        }
        expect(shellCommands(result.output)).toEqual([`rm -rf -- '${staging}'`])
        if (args.includes("--migrate")) {
          expect(result.status).toBe(1)
          expect(result.output.trimEnd().split("\n").at(-1)).toBe(refusalLine(sandbox))
          refusals.push(result.output)
          expect(stateOf(sandbox)).toEqual(interrupted)
        } else {
          expect(result.status).toBe(0)
          expect(result.output).toContain(`[warn]  The migration folder reported above was left as found; '${COMMAND} --migrate' refuses to run while it exists.`)
          expect(withoutConfigs(stateOf(sandbox), sandbox, [configFile(sandbox)])).toEqual(withoutConfigs(interrupted, sandbox, [configFile(sandbox)]))
          if (args.includes("--dry-run")) expect(stateOf(sandbox)).toEqual(interrupted)
          else expect(readRaw(configFile(sandbox))).toBe(args.includes("--uninstall") ? "{}" : `{"plugins":["${ENTRY}"]}`)
        }
      }
      expect(new Set(refusals).size).toBe(held ? 0 : 1)
    }
    expect(seen).toEqual(new Set(["not started", "finished", "empty folder", "empty directories", "complete items", "partial item", "config saved", "config as before", "config backup left"]))
  }, 300000)

  const written = (entries: { original: string; type: string; state?: string }[], phase = "staging", more: Record<string, unknown> = {}) => JSON.stringify({
    version: 1, phase, emptiedParents: [], ...more,
    entries: entries.map((entry, index) => ({ state: "verified", ...entry, staged: `${MIGRATION_FOLDER}/item-${index}` })),
  })
  const handBuilt: Record<string, (sandbox: Sandbox, folder: string) => { entries: string[]; shaped?: boolean; unique?: boolean; configs?: string[]; refuses?: boolean; inside?: string[] }> = {
    "a written record naming two files": (sandbox, folder) => {
      seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
      writeFixture(join(folder, "manifest.json"), written([{ original: "command/planted.md", type: "file" }, { original: "agent/planted.md", type: "file" }]))
      writeFixture(join(folder, "item-0"), "planted command")
      writeFixture(join(folder, "item-1"), "planted agent")
      return { shaped: false, entries: ['"item-0": file, not a packaged name', '"item-1": file, not a packaged name', '"manifest.json": file, not a packaged name'] }
    },
    "a written record naming a location link and a directory": (sandbox, folder) => {
      seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
      writeFixture(join(sandbox.root, "outside/planted.md"), "outside")
      writeFixture(join(folder, "manifest.json"), written([{ original: "agents", type: "link" }, { original: "skill/planted", type: "dir" }]))
      symlinkSync(join(sandbox.root, "outside"), join(folder, "item-0"))
      writeFixture(join(folder, "item-1/SKILL.md"), "planted skill")
      return { shaped: false, entries: [`"item-0": link to ${JSON.stringify(join(sandbox.root, "outside"))}`, '"item-1/": directory (1 file), not a packaged name', '"manifest.json": file, not a packaged name'] }
    },
    "a one-file remainder recorded under a packaged skill name": (sandbox, folder) => {
      seed(sandbox, `{"plugins":["${ENTRY}"]}`)
      writeFixture(join(folder, "manifest.json"), written([{ original: "skill/corvus-review-extras", type: "dir", state: "pending" }]))
      cpSync(join(ROOT, "skill/corvus-review-extras/SKILL.md"), join(folder, "item-0/SKILL.md"), { recursive: true })
      return { shaped: false, entries: ['"item-0/": directory (1 file), not a packaged name', '"manifest.json": file, not a packaged name'] }
    },
    "an empty remainder recorded under a packaged skill name": (sandbox, folder) => {
      seed(sandbox, `{"plugins":["${ENTRY}"]}`)
      writeFixture(join(folder, "manifest.json"), written([{ original: "skill/corvus-review-extras", type: "dir", state: "pending" }]))
      mkdirSync(join(folder, "item-0"))
      return { shaped: false, entries: ['"item-0/": empty directory', '"manifest.json": file, not a packaged name'] }
    },
    "a recorded partial remainder beside a config with another pin": (sandbox, folder) => {
      seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
      writeFixture(join(folder, "manifest.json"), written([{ original: "skill/corvus-review-extras", type: "dir" }], "purging"))
      cpSync(join(ROOT, "skill/corvus-review-extras/SKILL.md"), join(folder, "item-0/SKILL.md"), { recursive: true })
      return { shaped: false, entries: ['"item-0/": directory (1 file), not a packaged name', '"manifest.json": file, not a packaged name'] }
    },
    "a recorded partial remainder beside a config that cannot be parsed": (sandbox, folder) => {
      seed(sandbox, "{invalid")
      writeFixture(join(folder, "manifest.json"), written([{ original: "skill/corvus-review-extras", type: "dir" }], "purging"))
      cpSync(join(ROOT, "skill/corvus-review-extras/SKILL.md"), join(folder, "item-0/SKILL.md"), { recursive: true })
      return { shaped: false, refuses: true, entries: ['"item-0/": directory (1 file), not a packaged name', '"manifest.json": file, not a packaged name'] }
    },
    "a recorded packaged copy beside a directive that disables the pin": (sandbox, folder) => {
      seed(sandbox, `{"plugins":["${ENTRY}","-corvus"]}`)
      writeFixture(join(folder, "manifest.json"), written([{ original: "command/readme.md", type: "file" }], "committed"))
      cpSync(join(ROOT, "command/readme.md"), join(folder, "item-0"))
      return { shaped: false, entries: ['"item-0": file, not a packaged name', '"manifest.json": file, not a packaged name'] }
    },
    "a written record that is also the file a config links to": (sandbox, folder) => {
      const record = join(folder, "manifest.json")
      writeFixture(record, written([], "staging", { plugins: [ENTRY] }))
      symlinkSync(record, configFile(sandbox))
      return { shaped: false, configs: [record], inside: ["opencode.json"], entries: ['"manifest.json": file, not a packaged name'] }
    },
    "two recorded items of which one has an occupied location": (sandbox, folder) => {
      seed(sandbox, `{"plugins":["${ENTRY}"]}`)
      writeFixture(join(folder, "manifest.json"), written([{ original: "command/readme.md", type: "file" }, { original: "agent/corvus.md", type: "file" }]))
      cpSync(join(ROOT, "command/readme.md"), join(folder, "item-0"))
      cpSync(join(ROOT, "agent/corvus.md"), join(folder, "item-1"))
      writeFixture(join(sandbox.configDir, "agent/corvus.md"), "new personal agent")
      return { shaped: false, entries: ['"item-0": file, not a packaged name', '"item-1": file, not a packaged name', '"manifest.json": file, not a packaged name'] }
    },
    "a location-level link": (sandbox, folder) => {
      seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
      writeFixture(join(sandbox.root, "outside/planted.md"), "outside")
      mkdirSync(folder)
      symlinkSync(join(sandbox.root, "outside"), join(folder, "agents"))
      return { unique: false, entries: [`"agents": link to ${JSON.stringify(join(sandbox.root, "outside"))}`] }
    },
    "an incomplete skill directory under its own name": (sandbox, folder) => {
      seed(sandbox, `{"plugins":["${ENTRY}"]}`)
      copyPackaged(sandbox, ["skill/corvus-review-extras/SKILL.md"], folder)
      return { unique: false, entries: ['"skill/corvus-review-extras/": directory (1 file), part of the packaged skill; every file present is identical to the packaged one'] }
    },
    "a partial remainder beside an edited copy": (sandbox, folder) => {
      seed(sandbox, `{"plugins":["${ENTRY}"]}`)
      copyPackaged(sandbox, ["skills/corvus-phase-7/remediation.md"], folder)
      writeFixture(join(folder, "agent/corvus.md"), "personal agent with unique content")
      return { entries: ['"agent/corvus.md": file, differs from the packaged agent', '"skills/corvus-phase-7/": directory (1 file), part of the packaged skill; every file present is identical to the packaged one'] }
    },
    "a set-aside file that a config links to": (sandbox, folder) => {
      const referent = join(folder, "command/settings.json")
      writeFixture(referent, `{"plugins":["${ENTRY}"]}`)
      symlinkSync(referent, configFile(sandbox, "opencode.jsonc"))
      return { configs: [referent], inside: ["opencode.jsonc"], entries: ['"command/settings.json": file, not a packaged name'] }
    },
  }
  test.each(Object.keys(handBuilt))("a hand-built folder is left byte-identical and reported as found by every flow: %s", kind => {
    const sandbox = createSandbox({ xdg: true })
    const folder = join(sandbox.configDir, MIGRATION_FOLDER)
    const { entries, shaped = true, unique = true, configs = [], refuses = false, inside = [] } = handBuilt[kind]!(sandbox, folder)
    const globals = [configFile(sandbox), configFile(sandbox, "opencode.jsonc"), ...configs]
    const planted = snapshot(sandbox)
    let before = planted
    const refusals: string[] = []
    for (const { args } of EVERY_FLOW) {
      const pinned = [configFile(sandbox), configFile(sandbox, "opencode.jsonc")].find(file => existsSync(file) && readRaw(file).includes(`"${ENTRY}"`))
      const result = run(sandbox, args)
      const migrating = args.includes("--migrate")
      expect(result.status).toBe(migrating || refuses ? 1 : 0)
      expect(folderReport(result.output)).toEqual([
        foundLine(sandbox, entries.length, shaped), ...entries.map(entry => `[warn]    ${entry}`),
        ...inside.map(name => `[warn]  The config file ${JSON.stringify(configFile(sandbox, name))} resolves to ${JSON.stringify(configs[0])} inside this folder; moving or deleting that entry changes the config OpenCode reads.`),
        refuses ? `[warn]  Whether the global config has "${ENTRY}" in "plugins" could not be determined: a global config file could not be inspected.`
          : pinned ? `[warn]  The global config currently has "${ENTRY}" in "plugins" ("${relative(sandbox.configDir, pinned)}").` : `[warn]  The global config currently does not have "${ENTRY}" in "plugins".`,
        shaped ? undoLine(sandbox) : reviewLine,
        ...(unique ? [] : [UNIQUE_NOTE, `[warn]  rm -rf -- '${folder}'`]),
      ])
      expect(shellCommands(result.output)).toEqual(unique ? [] : [`rm -rf -- '${folder}'`])
      expect(result.output).not.toMatch(EARLIER_RUN_ACTIONS)
      const after = snapshot(sandbox)
      if (migrating || args.includes("--dry-run") || refuses) expect(after).toEqual(before)
      else expect(withoutConfigs(after, sandbox, globals)).toEqual(withoutConfigs(before, sandbox, globals))
      before = after
      for (const config of configs) expect(lstatSync(config).isFile()).toBe(true)
      for (const name of inside) expect(readlinkSync(configFile(sandbox, name))).toBe(configs[0]!)
      if (migrating) {
        expect(result.output.trimEnd().split("\n").at(-1)).toBe(refusalLine(sandbox))
        refusals.push(result.output)
      }
    }
    expect(refusals).toHaveLength(2)
    expect(refusals[0]).toBe(refusals[1]!)
    expect(withoutConfigs(before, sandbox, globals)).toEqual(withoutConfigs(planted, sandbox, globals))
  })

  test.each([
    { kind: "an empty folder", deletable: true }, { kind: "identical copies", deletable: true }, { kind: "a link", deletable: true },
    { kind: "an incomplete skill", deletable: true }, { kind: "an empty holding directory", deletable: true },
    { kind: "one edited copy among identical ones", deletable: false }, { kind: "one extra file inside a packaged skill", deletable: false },
    { kind: "a file whose name is not packaged", deletable: false }, { kind: "an entry that cannot be read", deletable: false },
    { kind: "a config file that resolves into the folder", deletable: false }, { kind: "a local plugin entry that points into the folder", deletable: false },
  ])("a delete command for the folder is printed only when the run proves nothing in it is unique: $kind", ({ kind, deletable }) => {
    const sandbox = createSandbox({ xdg: true })
    const folder = join(sandbox.configDir, MIGRATION_FOLDER)
    seed(sandbox, `{"plugins":["${ENTRY}"]}`)
    mkdirSync(folder)
    if (kind !== "an empty folder" && kind !== "a link" && kind !== "an empty holding directory") copyPackaged(sandbox, ["agent/corvus.md", "agents/corvus-auto.md", "command/summary.md", "skill/corvus-phase-7"], folder)
    if (kind === "a link") symlinkSync(join(sandbox.root, "anywhere"), join(folder, "skills"))
    if (kind === "an incomplete skill") rmSync(join(folder, "skill/corvus-phase-7/SKILL.md"))
    if (kind === "an empty holding directory") mkdirSync(join(folder, "command"))
    if (kind === "one edited copy among identical ones") writeFixture(join(folder, "agents/corvus-auto.md"), "personal edit")
    if (kind === "one extra file inside a packaged skill") writeFixture(join(folder, "skill/corvus-phase-7/notes.md"), "personal notes")
    if (kind === "a file whose name is not packaged") writeFixture(join(folder, "agent/mine.md"), readRaw(join(ROOT, "agent/corvus.md")))
    if (kind === "a config file that resolves into the folder") symlinkSync(join(folder, "agent/corvus.md"), configFile(sandbox, "opencode.jsonc"))
    if (kind === "a local plugin entry that points into the folder") seed(sandbox, `{"plugins":["${ENTRY}","./${MIGRATION_FOLDER}/skill/corvus-phase-7"]}`)
    const locked = kind === "an entry that cannot be read" ? join(folder, "skill/corvus-phase-7") : undefined
    const before = snapshot(sandbox)
    if (locked) chmodSync(locked, 0)
    try {
      for (const { args } of EVERY_FLOW) {
        const result = run(sandbox, [...args.filter(arg => arg !== "--dry-run"), "--dry-run"])
        const report = folderReport(result.output)
        expect(report.length > 0).toBe(true)
        expect(shellCommands(result.output)).toEqual(deletable ? [`rm -rf -- '${folder}'`] : [])
        expect(report.includes(kind === "an empty folder" ? "[warn]  To delete it:" : UNIQUE_NOTE)).toBe(deletable)
        if (kind === "an entry that cannot be read") expect(report).toContain('[warn]    "skill/corvus-phase-7": cannot be read (permission denied ("EACCES"))')
        if (kind === "one extra file inside a packaged skill") expect(report).toContain('[warn]    "skill/corvus-phase-7/": directory (3 files), differs from the packaged skill')
      }
    } finally { if (locked) chmodSync(locked, 0o755) }
    expectOnly(sandbox, before)
  })

  test("an interrupted migration that set aside an edited file, links and items from singular and plural locations is reported label by label", () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
    const checkout = fakeCheckout(sandbox)
    const edited = join(sandbox.configDir, "agent/corvus.md")
    writeFixture(edited, "personal agent with unique content\n")
    copyPackaged(sandbox, ["agents/corvus-auto.md", "skill/corvus-phase-7"])
    symlinkSync(join(checkout, "command"), join(sandbox.configDir, "command"))
    mkdirSync(join(sandbox.configDir, "skills"))
    symlinkSync(join(checkout, "skill/corvus-phase-1"), join(sandbox.configDir, "skills/corvus-phase-1"))
    const original = stateOf(sandbox)
    const cli = stageInstaller(sandbox, { corpus: true })
    writeFixture(cli, readRaw(cli).replace('const output = createOutput();', 'const output = createOutput({ color: false }); Object.defineProperty(process.stdin, "isTTY", { value: true }); Object.defineProperty(process.stdout, "isTTY", { value: true });'))
    writeFixture(join(dirname(cli), "prompt.mjs"), `export { secondConsent } from ${JSON.stringify(pathToFileURL(join(ROOT, "bin/prompt.mjs")).href)};
export async function confirm(question) {
  process.stdout.write("  " + question + " [y/N] ");
  return { confirmed: true, reason: "answered" };
}
`)
    const killed = runKilledAtCall(sandbox, ["--migrate"], "openSync")
    expect(killed.signal).toBe("SIGKILL")
    expect(killed.output).toContain("Also remove these edited copies?")
    const staging = join(sandbox.configDir, MIGRATION_FOLDER)
    const interrupted = stateOf(sandbox)
    const labels = ["agent/corvus.md", "agents/corvus-auto.md", "command", "skill/corvus-phase-7", "skills/corvus-phase-1"]
    for (const label of labels) {
      const from = relative(sandbox.root, join(sandbox.configDir, label))
      const to = relative(sandbox.root, join(staging, label))
      expect(Object.entries(interrupted).filter(([name]) => name === to || name.startsWith(`${to}/`)).map(([name, value]) => [name.replace(to, from), value]))
        .toEqual(Object.entries(original).filter(([name]) => name === from || name.startsWith(`${from}/`)))
      expect(interrupted[from]).toBeUndefined()
    }
    expect(readRaw(join(staging, "agent/corvus.md"))).toBe("personal agent with unique content\n")
    expect(readdirSync(staging).sort()).toEqual(["agent", "agents", "command", "skill", "skills"])
    for (const { args } of EVERY_FLOW) {
      const result = run(sandbox, [...args.filter(arg => arg !== "--dry-run"), "--dry-run"])
      expect(folderReport(result.output)).toEqual([
        foundLine(sandbox, 5),
        '[warn]    "agent/corvus.md": file, differs from the packaged agent',
        '[warn]    "agents/corvus-auto.md": file, identical to the packaged agent',
        `[warn]    "command": link to ${JSON.stringify(join(checkout, "command"))}`,
        '[warn]    "skill/corvus-phase-7/": directory (2 files), identical to the packaged skill',
        `[warn]    "skills/corvus-phase-1": link to ${JSON.stringify(join(checkout, "skill/corvus-phase-1"))}`,
        pinLine(sandbox), undoLine(sandbox),
      ])
      expect(shellCommands(result.output)).toEqual([])
      expect(result.output).not.toMatch(EARLIER_RUN_ACTIONS)
      expect(result.output).not.toMatch(/originally|was (?:moved|taken) from|came from "|restore it to/)
      expect(stateOf(sandbox)).toEqual(interrupted)
    }
  })

  test.each(EVERY_FLOW)("a folder path that is a link or a file is reported as unrecognized and left alone: %j", ({ args }) => {
    for (const kind of ["link", "file"]) {
      const sandbox = setup()
      const folder = join(sandbox.configDir, MIGRATION_FOLDER)
      writeFixture(join(sandbox.root, "outside/keep"), "private")
      if (kind === "link") symlinkSync(join(sandbox.root, "outside"), folder)
      else writeFixture(folder, "private")
      const before = snapshot(sandbox)
      const pin = pinLine(sandbox)
      const result = run(sandbox, args)
      const migrating = args.includes("--migrate")
      expect(result.status).toBe(migrating ? 1 : 0)
      expect(folderReport(result.output)).toEqual([
        `[warn]  ${JSON.stringify(folder)} exists but is not a directory (it is a ${kind === "link" ? `link to ${JSON.stringify(join(sandbox.root, "outside"))}` : "file"}); the installer does not recognize it. This run leaves it as found.`,
        pin,
        `[warn]  Review ${JSON.stringify(folder)} by hand and move or remove it; '${COMMAND} --migrate' refuses to run while it exists.`,
      ])
      expect(shellCommands(result.output)).toEqual([])
      const next = args.includes("--uninstall") ? `{${legacy},"note":"keep"}` : installed
      expectOnly(sandbox, before, args.includes("--dry-run") || migrating ? {} : { [configFile(sandbox)]: next })
    }
  })

  test.each(EVERY_FLOW)("a file with the former record name authorizes nothing inside a migration folder: %j", ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const staging = join(sandbox.configDir, MIGRATION_FOLDER)
    const referent = join(staging, "config-0.bak")
    writeFixture(referent, "{invalid")
    writeFixture(join(staging, "manifest.json"), "{invalid")
    symlinkSync(referent, configFile(sandbox))
    seed(sandbox, COMMIT_ORIGINAL[1], "opencode.jsonc")
    const record = plantFormerRecord(sandbox)
    const value = JSON.parse(readRaw(record))
    value.documents[0].referent = `${MIGRATION_FOLDER}/config-0.bak`
    writeFixture(record, JSON.stringify(value))
    const temporary = join(staging, ".config-0.bak.corvus-01234567-89ab-4cde-8fab-0123456789ab.tmp")
    writeFixture(temporary, "private staged content")
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(1)
    expect(result.output).not.toMatch(/[Ll]eftover temporary|interrupted config write/)
    expect(folderReport(result.output)[0]).toBe(foundLine(sandbox, 3, false))
    expect(result.output).not.toMatch(/update record|earlier,? (?:unfinished )?config|[Cc]leared|Removed leftover/)
    expect(shellCommands(result.output)).toEqual([])
    expect(result.output).toContain("No files were changed.")
    expectOnly(sandbox, before)
  })

  test("a file shaped like a former config temporary inside a folder with set-aside items is listed as found, without a delete command for either", () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
    copyPackaged(sandbox, ["agent/corvus.md"])
    const staging = interruptMigration(sandbox)
    const backup = join(staging, "config-0.bak")
    writeFixture(backup, "{}")
    symlinkSync(backup, configFile(sandbox, "opencode.jsonc"))
    const temporary = join(staging, ".config-0.bak.corvus-01234567-89ab-4cde-8fab-0123456789ab.tmp")
    writeFixture(temporary, "PRIVATE_COPY")
    const before = stateOf(sandbox)
    const result = run(sandbox, ["--migrate", "--dry-run"])
    expect(result.status).toBe(1)
    expect(result.output).not.toMatch(/[Ll]eftover temporary|interrupted config write/)
    expect(folderReport(result.output)).toContain(`[warn]    ${JSON.stringify(basename(temporary))}: file, not a packaged name`)
    expect(folderReport(result.output)).toContain('[warn]    "agent/corvus.md": file, identical to the packaged agent')
    expect(folderReport(result.output)).toContain(`[warn]  The config file ${JSON.stringify(configFile(sandbox, "opencode.jsonc"))} resolves to ${JSON.stringify(backup)} inside this folder; moving or deleting that entry changes the config OpenCode reads.`)
    expect(shellCommands(result.output)).toEqual([])
    expect(result.output).not.toContain("PRIVATE_COPY")
    expect(stateOf(sandbox)).toEqual(before)
  })

  test("a migration interrupted after the config was saved is finished by deleting the folder by hand and then migrates nothing more", () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
    copyPackaged(sandbox, ["agent/corvus.md", "skills/corvus-phase-7"])
    const staging = interruptMigration(sandbox, "saved")
    expect(readRaw(configFile(sandbox))).toBe(`{"plugins":["${ENTRY}"]}`)
    expect(run(sandbox, ["--migrate", "--force"]).status).toBe(1)
    rmSync(staging, { recursive: true })
    const before = stateOf(sandbox)
    const result = run(sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(0)
    expect(folderReport(result.output)).toEqual([])
    expect(stateOf(sandbox)).toEqual(before)
  })

  test("a migration interrupted before the config was saved is undone by moving the entries back by hand and then migrates as a fresh run", () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
    copyPackaged(sandbox, ["agent/corvus.md", "skills/corvus-phase-7"])
    const original = stateOf(sandbox)
    const staging = interruptMigration(sandbox)
    for (const label of ["agent/corvus.md", "skills/corvus-phase-7"]) renameSync(join(staging, label), join(sandbox.configDir, label))
    rmSync(staging, { recursive: true })
    expect(stateOf(sandbox)).toEqual(original)
    const result = run(sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain("[info]  Removed 2 manual-install items:")
    expect(readRaw(configFile(sandbox))).toBe(`{"plugins":["${ENTRY}"]}`)
    expect(readdirSync(sandbox.configDir)).toEqual(["opencode.json"])
  })

  test.each([[], ["--dry-run"], ["--uninstall", "--force"], ["--uninstall", "--dry-run", "--force"], ["--migrate", "--force"], ["--migrate", "--dry-run", "--force"]])("leaves a file shaped like a former config temporary untouched and unmentioned in every flow: %j", (...args: string[]) => {
    const sandbox = setup()
    const temporary = join(sandbox.configDir, ".opencode.json.corvus-01234567-89ab-4cde-8fab-0123456789ab.tmp")
    writeFixture(temporary, "PRIVATE_CONFIG_COPY")
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output).not.toContain(temporary)
    expect(result.output).not.toMatch(/PRIVATE_CONFIG_COPY|rm (?:-rf )?-- |[Ll]eftover temporary|interrupted|OpenCode does not read it/)
    const next = args.includes("--uninstall") ? `{${legacy},"note":"keep"}` : installed
    expectOnly(sandbox, before, args.includes("--dry-run") ? {} : { [configFile(sandbox)]: next })
  })
})

describe("manual items that the protected set covers", () => {
  const MODES = [
    { mode: "forced", args: ["--migrate", "--force"], input: undefined, dry: false },
    { mode: "answered prompt", args: ["--migrate"], input: "y\n", dry: false },
    { mode: "dry-run", args: ["--migrate", "--force", "--dry-run"], input: undefined, dry: true },
  ] as const
  type Mode = typeof MODES[number]
  const oldPin = '{"plugins":["corvus-ai@0.0.1"]}'
  const currentPin = `{"plugins":["${ENTRY}"]}`
  const packaged = ["agent", "command", "skill"].flatMap(kind => readdirSync(join(ROOT, kind)).sort().map(name => `${kind}/${name}${kind === "skill" ? "/" : ""}`))
  const REMOVAL = /Removed \d+ manual-install|To remove|Would remove|Removed emptied directory|is kept\)|The manual install (?:is|would be) removed|rm (?:-rf )?-- /
  const checkoutAt = (root: string, name = "corvus-ai"): string => {
    for (const kind of ["agent", "command", "skill"]) cpSync(join(ROOT, kind), join(root, kind), { recursive: true })
    writeFixture(join(root, "package.json"), JSON.stringify({ name, version: ENTRY.split("@")[1] }))
    return root
  }
  const configuredAt = (base: Sandbox, configDir: string): Sandbox => ({ ...base, configDir, env: { ...base.env, OPENCODE_CONFIG_DIR: configDir } })
  const keptBlock = (dry: boolean, names: readonly string[], reason: string): string => {
    const lines: string[] = []
    let line = "  "
    for (const name of names.map(name => JSON.stringify(name))) {
      if (line.length > 2 && line.length + name.length + 2 > 92) { lines.push(`${line},`); line = "  " }
      line += `${line.length > 2 ? ", " : ""}${name}`
    }
    lines.push(line)
    return [`[warn]  ${dry ? "Would keep" : "Kept"} ${names.length} ${names.length === 1 ? "item, which" : "items, each of which"} ${reason}:`, ...lines.map(text => `[warn]  ${text}`)].join("\n") + "\n"
  }
  const runMode = (sandbox: Sandbox, { args, input }: Mode): ReturnType<typeof run> => run(sandbox, args, CLI, input)
  const expectState = (sandbox: Sandbox, before: Record<string, string>, edits: Record<string, string> = {}): void => {
    const expected = { ...before }
    for (const [path, text] of Object.entries(edits)) expected[relative(sandbox.root, path)] = `file:${Buffer.from(text).toString("base64")}`
    expect(snapshot(sandbox)).toEqual(expected)
  }
  const keptLines = (output: string): string[] => output.split("\n").filter(line => /^\[warn\]  (?:Kept|Would keep) \d+ item|^\[warn\]    "/.test(line)).map(line => line.replace("Would keep", "Kept"))
  const runBoth = (sandbox: Sandbox, mode: Mode, readable = true): ReturnType<typeof run> => {
    if (mode.dry) return runMode(sandbox, mode)
    const before = readable ? snapshot(sandbox) : undefined
    const preview = runMode(sandbox, MODES[2])
    if (before) expect(snapshot(sandbox)).toEqual(before)
    const result = runMode(sandbox, mode)
    expect(keptLines(result.output)).toEqual(keptLines(preview.output))
    expect(keptLines(result.output).length > 1).toBe(true)
    expect(result.status).toBe(preview.status)
    return result
  }

  test.each([false, true].flatMap(linked => [oldPin, currentPin].flatMap(pin => MODES.map(run => ({ linked, pin: pin === oldPin ? "an older" : "the current", text: pin, mode: run.mode, run })))))(
    "a Corvus checkout used as the config directory keeps every file and is not reported as a removed manual install: agents link $linked, $pin pin, $mode", ({ linked, text, run: mode }) => {
      const base = createSandbox({ xdg: true })
      const sandbox = configuredAt(base, checkoutAt(join(base.root, "checkout")))
      const config = seed(sandbox, text)
      if (linked) symlinkSync("agent", join(sandbox.configDir, "agents"))
      const before = snapshot(sandbox)
      const result = runBoth(sandbox, mode)
      expect(result.status).toBe(0)
      const names = linked ? [...packaged.filter(name => name.startsWith("agent/")), "agents/", ...packaged.filter(name => !name.startsWith("agent/"))] : packaged
      expect(result.output.split(keptBlock(mode.dry, names, `is inside the Corvus checkout or package directory ${JSON.stringify(sandbox.configDir)}, whose files are source, not a manual install`))).toHaveLength(2)
      expect(result.output).not.toMatch(REMOVAL)
      expect(result.output).not.toContain("[y/N]")
      expect(result.output).toContain("[info]  No removable Corvus files found.")
      expect(result.output).toContain(`${packaged.length} ${mode.dry ? "items listed above would be kept" : "kept items listed above"}`)
      expectState(sandbox, before, mode.dry || text === currentPin ? {} : { [config]: currentPin })
    })

  test.each(MODES)("a location link whose target is another location of the same Corvus checkout is kept together with everything in its target: $mode", mode => {
    const base = createSandbox({ xdg: true })
    const sandbox = configuredAt(base, checkoutAt(join(base.root, "checkout")))
    seed(sandbox, currentPin)
    symlinkSync("agent", join(sandbox.configDir, "agents"))
    const before = snapshot(sandbox)
    const result = runMode(sandbox, mode)
    expect(result.status).toBe(0)
    for (const name of ["agents/", ...packaged.filter(name => name.startsWith("agent/"))]) expect(result.output.split(JSON.stringify(name))).toHaveLength(2)
    expect(result.output).not.toMatch(REMOVAL)
    expect(readlinkSync(join(sandbox.configDir, "agents"))).toBe("agent")
    expectState(sandbox, before)
  })

  test.each([oldPin, currentPin].flatMap(pin => MODES.map(run => ({ pin: pin === oldPin ? "an older" : "the current", text: pin, mode: run.mode, run }))))(
    "a location link that the global config file resolves through is kept and the config stays readable: $pin pin, $mode", ({ text, run: mode }) => {
      const sandbox = createSandbox({ xdg: true })
      const checkout = checkoutAt(join(sandbox.root, "checkout"))
      const referent = join(checkout, "agent/config.json")
      writeFixture(referent, text)
      symlinkSync(join(checkout, "agent"), join(sandbox.configDir, "agent"))
      symlinkSync("agent/config.json", configFile(sandbox))
      const before = snapshot(sandbox)
      const result = runBoth(sandbox, mode)
      expect(result.status).toBe(0)
      expect(result.output.split(keptBlock(mode.dry, ["agent/"], `is the config file ${JSON.stringify(configFile(sandbox))} or a link it resolves through`))).toHaveLength(2)
      expect(result.output).not.toMatch(REMOVAL)
      expect(result.output).not.toMatch(/Cannot inspect|points to nothing|could not be verified|\[y\/N\]/)
      expect(readlinkSync(join(sandbox.configDir, "agent"))).toBe(join(checkout, "agent"))
      expect(readlinkSync(configFile(sandbox))).toBe("agent/config.json")
      expect(readRaw(configFile(sandbox))).toBe(mode.dry ? text : currentPin)
      expectState(sandbox, before, mode.dry || text === currentPin ? {} : { [referent]: currentPin })
      if (text === oldPin) expect(result.output).toContain(mode.dry ? '[info]  Would update "opencode.json".' : '[info]  Updated "opencode.json".')
    })

  test.each(["the plugin directory itself, named by ./", "a directory inside the plugin directory, named by an absolute path"].flatMap(shape => MODES.map(run => ({ shape, mode: run.mode, run }))))(
    "manual items are kept when the config directory is $shape: $mode", ({ shape, run: mode }) => {
      const base = createSandbox({ xdg: true })
      const plugin = join(base.root, "plug")
      writeFixture(join(plugin, "package.json"), '{"name":"my-plugin"}')
      const self = shape.startsWith("the plugin directory itself")
      const sandbox = configuredAt(base, self ? plugin : join(plugin, "devcfg"))
      const names = ["agent/corvus.md", "command/summary.md", "skill/corvus-extras/"]
      copyPackaged(sandbox, names.map(name => name.replace(/\/$/, "")))
      const spec = self ? "./" : plugin
      const config = seed(sandbox, JSON.stringify({ plugins: [spec, "corvus-ai@0.0.1"] }))
      const before = snapshot(sandbox)
      const result = runBoth(sandbox, mode)
      expect(result.status).toBe(0)
      expect(result.output.split(keptBlock(mode.dry, names, `is inside a directory configured as a local plugin by ${JSON.stringify(spec)} in ${JSON.stringify(config)}`))).toHaveLength(2)
      expect(result.output).not.toMatch(REMOVAL)
      expect(result.output).not.toContain("[y/N]")
      expectState(sandbox, before, mode.dry ? {} : { [config]: JSON.stringify({ plugins: [spec, ENTRY] }) })
    })

  test.each([false, true])("a project entry still protects its directory when project configs are left out of the prediction: dry=%j", dry => {
    const base = createSandbox({ xdg: true })
    const sandbox = { ...base, env: { ...base.env, OPENCODE_DISABLE_PROJECT_CONFIG: "1" } }
    const removed = copyPackaged(sandbox, ["agent/corvus.md"])
    const [kept] = copyPackaged(sandbox, ["skill/corvus-extras"])
    const config = seed(sandbox, '{"plugins":["corvus-ai@0.0.1"]}')
    const project = join(sandbox.cwd, "opencode.json")
    writeFixture(project, JSON.stringify({ plugins: [kept, "-corvus"] }))
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force", ...(dry ? ["--dry-run"] : [])])
    expect(result.status).toBe(0)
    expect(result.output.split(keptBlock(dry, ["skill/corvus-extras/"], `is a directory configured as a local plugin by ${JSON.stringify(kept)} in ${JSON.stringify(project)}`))).toHaveLength(2)
    expect(result.output.split("Project config files are left out: OPENCODE_DISABLE_PROJECT_CONFIG is set")).toHaveLength(2)
    expect(result.output).not.toMatch(/project file; not edited by the installer|not expected to load/)
    const expected = { ...before }
    if (!dry) for (const name of Object.keys(expected)) if ([removed[0]!, dirname(removed[0]!)].some(path => name === relative(sandbox.root, path))) delete expected[name]
    if (!dry) expected[relative(sandbox.root, config)] = `file:${Buffer.from(`{"plugins":["${ENTRY}"]}`).toString("base64")}`
    expect(snapshot(sandbox)).toEqual(expected)
  })

  test.each(MODES)("an item that is itself a configured local plugin is kept with its location while the other items are removed: $mode", mode => {
    const sandbox = createSandbox({ xdg: true })
    const removed = copyPackaged(sandbox, ["agent/corvus.md", "skill/corvus-phase-7"])
    copyPackaged(sandbox, ["skill/corvus-extras"])
    const config = seed(sandbox, '{"plugins":["./skill/corvus-extras","corvus-ai@0.0.1"]}')
    const before = snapshot(sandbox)
    const result = runMode(sandbox, mode)
    expect(result.status).toBe(0)
    expect(result.output.split(keptBlock(mode.dry, ["skill/corvus-extras/"], `is a directory configured as a local plugin by "./skill/corvus-extras" in ${JSON.stringify(config)}`))).toHaveLength(2)
    expect(result.output.includes("[y/N]")).toBe(mode.mode === "answered prompt")
    if (mode.dry) { expectState(sandbox, before); return }
    expect(result.output).toContain('[info]  Removed 2 manual-install items:\n[info]    "agent/corvus.md", "skill/corvus-phase-7/"\n')
    expect(result.output.split("Removed emptied directory")).toHaveLength(2)
    expect(result.output).toContain(`[info]  Removed emptied directory ${JSON.stringify(join(sandbox.configDir, "agent"))}.`)
    const expected = Object.fromEntries(Object.entries(before).filter(([name]) => ![...removed, join(sandbox.configDir, "agent")].some(path => name === relative(sandbox.root, path) || name.startsWith(`${relative(sandbox.root, path)}/`))))
    expectState(sandbox, expected, { [config]: `{"plugins":["./skill/corvus-extras","${ENTRY}"]}` })
  })

  const doubts: readonly { kind: string; reason: (sandbox: Sandbox) => string; arrange: (sandbox: Sandbox) => Sandbox; lock?: (sandbox: Sandbox) => string; global?: string }[] = [
    { kind: "a local plugin entry holds an environment token that is set", arrange: sandbox => {
      writeFixture(join(sandbox.cwd, "opencode.json"), '{"plugins":["{env:PLUGROOT}/plugin"]}')
      return { ...sandbox, env: { ...sandbox.env, PLUGROOT: join(sandbox.root, "elsewhere") } }
    }, reason: sandbox => `a plugin entry could not be resolved or identified ("{env:PLUGROOT}/plugin" in ${JSON.stringify(join(sandbox.cwd, "opencode.json"))})` },
    { kind: "a local plugin entry cannot be resolved", arrange: sandbox => sandbox, global: '{"plugins":["corvus-ai@0.0.1","~someone/plugin"]}',
      reason: sandbox => `a plugin entry could not be resolved or identified ("~someone/plugin" in ${JSON.stringify(configFile(sandbox))})` },
    { kind: "OPENCODE_CONFIG names a file that is not inspected", arrange: sandbox => {
      writeFixture(join(sandbox.root, "explicit.json"), "{}")
      return { ...sandbox, env: { ...sandbox.env, OPENCODE_CONFIG: join(sandbox.root, "explicit.json") } }
    }, reason: () => "OPENCODE_CONFIG is set and not inspected" },
    { kind: "OPENCODE_CONFIG_CONTENT is set", arrange: sandbox => ({ ...sandbox, env: { ...sandbox.env, OPENCODE_CONFIG_CONTENT: "{}" } }),
      reason: () => "OPENCODE_CONFIG_CONTENT is set and not inspected" },
    { kind: "a project config cannot be read", arrange: sandbox => { writeFixture(join(sandbox.cwd, "opencode.json"), "{}"); return sandbox },
      lock: sandbox => join(sandbox.cwd, "opencode.json"), reason: sandbox => `a config file could not be inspected (${JSON.stringify(join(sandbox.cwd, "opencode.json"))})` },
    { kind: "a project config cannot be parsed", arrange: sandbox => { writeFixture(join(sandbox.cwd, "opencode.json"), '{"plugins":['); return sandbox },
      reason: sandbox => `a config file could not be inspected (${JSON.stringify(join(sandbox.cwd, "opencode.json"))})` },
  ]
  test.each(doubts.flatMap(doubt => MODES.map(run => ({ kind: doubt.kind, mode: run.mode, doubt, run }))))(
    "manual items are kept with the reason named and the pin is still saved when $kind: $mode", ({ doubt, run: mode }) => {
      const sandbox = doubt.arrange(createSandbox({ xdg: true }))
      const text = doubt.global ?? oldPin
      const config = seed(sandbox, text)
      const names = ["agent/corvus.md", "skill/corvus-extras/"]
      copyPackaged(sandbox, names.map(name => name.replace(/\/$/, "")))
      const before = snapshot(sandbox)
      const locked = doubt.lock?.(sandbox)
      if (locked) chmodSync(locked, 0)
      let result
      try { result = runBoth(sandbox, mode, !locked) } finally { if (locked) chmodSync(locked, 0o644) }
      expect(result.status).toBe(0)
      expect(result.output.split(keptBlock(mode.dry, names, `may be configured as a local plugin, because ${doubt.reason(sandbox)}`))).toHaveLength(2)
      expect(result.output).not.toMatch(REMOVAL)
      expect(result.output).not.toContain("[y/N]")
      expect(result.output).toContain(mode.dry ? '[info]  Would update "opencode.json".' : '[info]  Updated "opencode.json".')
      expect(existsSync(join(sandbox.configDir, MIGRATION_FOLDER))).toBe(false)
      expectState(sandbox, before, mode.dry ? {} : { [config]: text.replace("corvus-ai@0.0.1", ENTRY) })
    })

  test.each(MODES)("a relative local entry is also resolved against a project file that is the same file as the global config: $mode", mode => {
    const sandbox = createSandbox({ xdg: false })
    const [named, other] = copyPackaged(sandbox, ["skill/corvus-extras", "skill/corvus-phase-7"])
    const spec = join(relative(join(sandbox.cwd, ".opencode"), named!))
    const config = seed(sandbox, JSON.stringify({ plugins: [spec, "corvus-ai@0.0.1"] }))
    const alias = join(sandbox.cwd, ".opencode/opencode.json")
    mkdirSync(dirname(alias))
    symlinkSync(config, alias)
    expect(existsSync(join(sandbox.configDir, spec))).toBe(false)
    const before = snapshot(sandbox)
    const result = runMode(sandbox, mode)
    expect(result.status).toBe(0)
    expect(result.output.split(keptBlock(mode.dry, ["skill/corvus-extras/"], `is a directory configured as a local plugin by ${JSON.stringify(spec)} in ${JSON.stringify(alias)}`))).toHaveLength(2)
    expect(existsSync(other!)).toBe(mode.dry)
    const expected = mode.dry ? before : Object.fromEntries(Object.entries(before).filter(([name]) => !name.startsWith(relative(sandbox.root, other!))))
    expectState(sandbox, expected, mode.dry ? {} : { [config]: JSON.stringify({ plugins: [spec, ENTRY] }) })
  })

  test.each(EVERY_FLOW)("a found migration folder that holds nothing unique gets no delete command while a source was not inspected: %j", ({ args }) => {
    const base = createSandbox({ xdg: true })
    const sandbox: Sandbox = { ...base, env: { ...base.env, OPENCODE_CONFIG: join(base.root, "explicit.json") } }
    writeFixture(sandbox.env.OPENCODE_CONFIG!, "{}")
    seed(sandbox, currentPin)
    const folder = join(sandbox.configDir, MIGRATION_FOLDER)
    copyPackaged(sandbox, ["agent/corvus.md", "skill/corvus-phase-7"], folder)
    const before = snapshot(sandbox)
    const control = run({ ...sandbox, env: base.env }, [...args.filter(arg => arg !== "--dry-run"), "--dry-run"])
    expect(shellCommands(control.output)).toEqual([`rm -rf -- '${folder}'`])
    const result = run(sandbox, [...args.filter(arg => arg !== "--dry-run"), "--dry-run"])
    expect(folderReport(result.output).length > 0).toBe(true)
    expect(shellCommands(result.output)).toEqual([])
    expect(folderReport(result.output)).not.toContain(UNIQUE_NOTE)
    expectState(sandbox, before)
  })

  test("a set-aside copy edited before it is deleted is kept in the folder and reported, with the pin saved", () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, oldPin)
    copyPackaged(sandbox, ["agent/corvus.md", "skill/corvus-phase-7"])
    const cli = stageInstaller(sandbox, { corpus: true })
    const facade = join(dirname(cli), "fs-facade.mjs")
    const staged = join(sandbox.configDir, MIGRATION_FOLDER, "skill/corvus-phase-7")
    writeFixture(facade, `${readRaw(facade)}
const unlink = fsFacade.unlinkSync;
fsFacade.unlinkSync = file => {
  if (file.endsWith('opencode.json.corvus-backup')) fs.appendFileSync(${JSON.stringify(join(staged, "SKILL.md"))}, 'edited while set aside');
  return unlink(file);
};
`)
    const result = run(sandbox, ["--migrate", "--force"], cli)
    expect(result.status).toBe(1)
    expect(result.output).toContain(`[warn]  Migration failed while removing set-aside items for ${JSON.stringify(staged)}`)
    expect(result.output).toContain('[info]  Removed 1 manual-install item:\n[info]    "agent/corvus.md"\n')
    expect(folderReport(result.output)).toEqual([
      `[warn]  The migration folder ${JSON.stringify(dirname(dirname(staged)))} still holds 2 entries:`,
      '[warn]    "agent/": empty directory',
      '[warn]    "skill/corvus-phase-7/": directory (2 files), differs from the packaged skill',
      `[warn]  To finish the removal, delete the folder; to keep an entry instead, first move it back to the same relative path under ${JSON.stringify(sandbox.configDir)} without overwriting anything.`,
    ])
    expect(shellCommands(result.output)).toEqual([])
    expect(readRaw(join(staged, "SKILL.md")).endsWith("edited while set aside")).toBe(true)
    expect(readRaw(join(staged, "remediation.md"))).toBe(readRaw(join(ROOT, "skill/corvus-phase-7/remediation.md")))
    expect(readRaw(configFile(sandbox))).toBe(currentPin)
    expect(readdirSync(join(sandbox.configDir, "agent"))).toEqual([])
    expect(existsSync(join(sandbox.configDir, "skill/corvus-phase-7"))).toBe(false)
  })
})
