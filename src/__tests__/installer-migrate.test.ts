import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { pathToFileURL } from "node:url"
import {
  CLI, ENTRY, COMMAND, ROOT, RUN_MODES, cleanupSandboxes, configFile, createSandbox, fakeCheckout,
  readRaw, run, runAfterPrompt, seed, seedInterruptedMigration, snapshot, stageInstaller, writeFixture, seedCommitRecord, COMMIT_ORIGINAL, COMMIT_INSTALLED, migrationCrashFixture,
  localPluginFixture, type Sandbox,
} from "./fixtures/installer-sandbox"

afterEach(cleanupSandboxes)
const legacy = '"plugin" : [["corvus-ai@0.11.2", {"keep":true}]]'
const initial = `{${legacy},"plugins":["corvus-ai@0.0.1"],"note":"keep"}`
const installed = `{${legacy},"plugins":["${ENTRY}"],"note":"keep"}`
const installedLine = "Corvus 0.12.0 installed for OpenCode 2."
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
const inspection = async (sandbox: Sandbox) => {
  const module = await import(pathToFileURL(join(ROOT, "bin/migration-transaction.mjs")).href)
  return module.inspectStaging(sandbox.configDir)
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
    else if (manual && (/^\[info\]  (?:OpenCode 2 |Would (?:update|create)|Updated |Created |Removed )/.test(line) || /^  (?:Remove|Keep|Save) .*\[y\/N\]/.test(line) || /^\[(?:warn|ok|info)\]  (?:Corvus |Saved |"corvus-ai@)/.test(line))) manual = false
    if (manual || line.includes("listed above")) text.push(line)
  }
  return text.join("\n")
}
const reasonWords = {
  restore: "it puts these items back or finishes removing them", committed: "it puts these items back or finishes removing them", empty: "holds only bookkeeping from an interrupted migration",
  ERECORD: "the recovery record is missing, unreadable or malformed", EVERSION: "the recovery record uses an unsupported version",
  EENTRY: "the recorded manual-install items do not match their locations", EFOREIGN: "the migration folder contains unrecognized content",
  ESTAGING: "the migration folder path is not a real directory",
  ENOTDIR: "the recovery evidence could not be read safely",
}
const evidence = async (sandbox: Sandbox, reason: keyof typeof reasonWords) => {
  const staging = join(sandbox.configDir, ".corvus-ai-migration")
  const links = ["empty", "ESTAGING"].includes(reason) ? [] : reason === "ENOTDIR" ? ownedCopies(sandbox) : fixture(sandbox, false)
  if (reason === "ESTAGING") writeFixture(join(sandbox.root, "user-staging/keep"), "user data")
  const original = snapshot(sandbox)
  if (reason === "empty") writeFixture(join(staging, ".manifest-01234567-89ab-4cde-8fab-0123456789ab.tmp"), "{")
  else if (reason === "ESTAGING") symlinkSync(join(sandbox.root, "user-staging"), staging)
  else {
    await seedInterruptedMigration(sandbox, reason === "committed" ? "committed" : "not-committed")
    const manifest = join(staging, "manifest.json")
    const record = JSON.parse(readRaw(manifest)) as { version: number; entries: { original: string }[] }
    if (reason === "ERECORD") writeFixture(manifest, "{")
    if (reason === "EVERSION") { record.version = 99; writeFixture(manifest, JSON.stringify(record)) }
    if (reason === "EENTRY") { record.entries[0]!.original = "AGENTS.md"; writeFixture(manifest, JSON.stringify(record)) }
    if (reason === "EFOREIGN") writeFixture(join(staging, "foreign"), "user data")
    if (reason === "ENOTDIR") {
      rmSync(join(sandbox.configDir, "agent"), { recursive: true })
      writeFixture(join(sandbox.root, "outside/keep"), "user data")
      symlinkSync(join(sandbox.root, "outside"), join(sandbox.configDir, "agent"))
    }
  }
  return { staging, original, links }
}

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
    expect(block).toContain(`[warn]  Corvus 0.12.0 ${args.length ? "would be installed" : "installed"} for OpenCode 2.\n`)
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
    expect(predicted).toContain(args.length ? "would fail (Duplicate plugin ID: corvus)" : "fails (Duplicate plugin ID: corvus)")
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
    expect(result.output).toContain(args.length ? "would fail (Duplicate plugin ID: corvus)" : "fails (Duplicate plugin ID: corvus)")
    expect(result.output.split("To finish:")[1]).toContain(`${JSON.stringify(spec)} from ${JSON.stringify(key)} in ${JSON.stringify(file)} (line 1).`)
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
    expect(result.output.split("To finish:")[1]).toContain(`Check whether ${JSON.stringify(spec)}`)
    expect(result.output).toContain("cannot be determined")
    expect(result.output).not.toMatch(/\[ok\]|installed for OpenCode 2|PRIVATE_MANIFEST_CONTENT|rm (?:-rf )?--/)
    expectOnly(sandbox, before, args.length ? {} : { [target]: kind === "substitution" ? `{"plugins":["${ENTRY}"]}` : text.replace("corvus-ai@0.11.2", ENTRY) }, args.length ? [] : items.map(dirname))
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
      expect(result.output.indexOf("Corvus 0.12.0 would be installed for OpenCode 2. The manual install would be removed.")).toBeLessThan(result.output.indexOf("Dry run complete."))
      expectOnly(sandbox, before)
    } else {
      expect(result.output.split(`[info]  Removed ${counts.reduce((sum, count) => sum + count, 0)} manual-install items:`)).toHaveLength(2)
      expect(result.output).toContain("[ok]    Corvus 0.12.0 installed for OpenCode 2. The manual install is removed.")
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

  test("migration delete commands name only proven installer artifacts and not retained manual items", () => {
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
    const proofs = new Map([[`rm -- '${temporary}'`, "installer-artifact"]])
    expect(commands.sort()).toEqual([...proofs.keys()].sort())
    for (const command of commands) expect(["package-link", "corvus-package", "verified-staged", "installer-artifact"].includes(proofs.get(command) ?? "")).toBe(true)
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
    expect(result.output).toContain(`[warn]  Corvus 0.12.0 ${args.length ? 'would be installed' : 'installed'} for OpenCode 2.\n[warn]    ${args.length ? '1 item listed above would be kept and' : '1 kept item listed above'} may still load instead of, or alongside, packaged files.`)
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
      expect(result.output).toContain("would load")
      expectOnly(sandbox, before)
      expectOnly(control, otherBefore)
    } else {
      expect(result.output).toContain(installedLine)
      expect(installedResult.output).toContain(installedLine)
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
    expect(result.output).toContain('"AGENTS.md" is left in place; the migration never removes AGENTS.md.')
    expect(result.output).toContain(args.length ? "Would update" : withLegacy ? `Saved "${ENTRY}"` : installedLine)
    if (withLegacy || args.length) expect(result.output).not.toContain("Corvus 0.12.0 installed for OpenCode 2")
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
    expect(result.output).toContain("the migration never removes AGENTS.md")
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
    if (!args.length) expect(result.output).toContain(installedLine)
    expectOnly(sandbox, before, args.length ? {} : { [configFile(sandbox)]: `{"plugins":["${ENTRY}"],"note":"keep"}` })
  })

  test("creates a first config beside manual items and removes only newly emptied item parents", () => {
    const sandbox = createSandbox({ xdg: true })
    ownedCopies(sandbox)
    mkdirSync(join(sandbox.configDir, "agents"))
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain(installedLine)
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

  const commonRefusals = ["malformed", "duplicate key", "root array", "comments only", "non-array", "invalid utf8", "too deep", "hardlink", "dangling", "directory", "loop", "unreadable config", "unreadable directory", "empty override", "record link", "record directory", "record hardlink", "record permission", "temporary hardlink", "unknown flag", "conflicting flags"]
  const migrationRefusals = ["folder malformed", "folder foreign", "folder version", "folder entry", "folder phase", "folder missing record", "folder link", "folder file", "folder manifest link", "folder manifest hardlink", "folder manifest directory", "folder unreadable", "recovery occupied", "recovery occupied with retained", "recovery missing parent", "recovery filesystem", "manual filesystem", "global effect unresolved"]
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
    let permissionMode = 0
    if (kind === "unreadable config") permission = config
    if (kind === "unreadable directory") permission = sandbox.configDir
    if (kind.startsWith("record ") || kind === "temporary hardlink") {
      COMMIT_INSTALLED.forEach((text, index) => seed(sandbox, text, index ? "opencode.jsonc" : "opencode.json"))
      const record = seedCommitRecord(sandbox, COMMIT_ORIGINAL, COMMIT_INSTALLED)
      if (kind === "record link") { rmSync(record); symlinkSync(config, record) }
      if (kind === "record directory") { rmSync(record); mkdirSync(record); writeFixture(join(record, "user"), "keep") }
      if (kind === "record hardlink") linkSync(record, join(sandbox.root, "record-copy"))
      if (kind === "record permission") { permission = sandbox.configDir; permissionMode = 0o500 }
      if (kind === "temporary hardlink") {
        const temporary = join(sandbox.configDir, ".opencode.json.corvus-01234567-89ab-4cde-8fab-0123456789ab.tmp")
        writeFixture(temporary, "private config copy")
        linkSync(temporary, join(sandbox.root, "temporary-copy"))
      }
    }
    if (kind.startsWith("folder ")) {
      const folder = join(sandbox.configDir, ".corvus-ai-migration")
      const manifest = join(folder, "manifest.json")
      const record = { version: kind === "folder version" ? 99 : 1, phase: kind === "folder phase" ? "invalid" : "staging", entries: kind === "folder entry" ? [{ original: "AGENTS.md" }] : [], emptiedParents: [] }
      if (kind === "folder link") symlinkSync(sandbox.cwd, folder)
      else if (kind === "folder file") writeFixture(folder, "keep")
      else {
        writeFixture(manifest, kind === "folder malformed" ? "{" : JSON.stringify(record))
        if (kind === "folder foreign" || kind === "folder missing record") writeFixture(join(folder, "foreign"), "keep")
        if (kind === "folder missing record") rmSync(manifest)
        if (kind === "folder manifest hardlink") linkSync(manifest, join(sandbox.root, "manifest-copy"))
        if (kind === "folder manifest link") { rmSync(manifest); symlinkSync(config, manifest) }
        if (kind === "folder manifest directory") { rmSync(manifest); mkdirSync(manifest) }
        if (kind === "folder unreadable") permission = manifest
      }
    }
    if (kind.startsWith("recovery ")) {
      seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
      const partial = kind === "recovery occupied with retained"
      const original = partial ? fixture(sandbox, false)[0]! : copy(sandbox, "agent/corvus.md")
      await seedInterruptedMigration(sandbox, partial ? "some-items" : "not-committed")
      if (kind.startsWith("recovery occupied")) writeFixture(original, "new personal content")
      else if (kind === "recovery missing parent") rmSync(dirname(original), { recursive: true })
    }
    if (kind === "manual filesystem") copy(sandbox, "agent/corvus.md")
    if (kind === "manual filesystem" || kind === "recovery filesystem") {
      cli = stageInstaller(sandbox)
      for (const name of ["agent", "command", "skill"]) cpSync(join(ROOT, name), join(dirname(dirname(cli)), name), { recursive: true })
      const facade = join(dirname(cli), "fs-facade.mjs")
      const parent = join(sandbox.configDir, "agent")
      writeFixture(facade, readRaw(facade) + `\nconst stat = fsFacade.lstatSync, rename = fsFacade.renameSync;
fsFacade.lstatSync = file => { const value = stat(file); return file === ${JSON.stringify(parent)} ? new Proxy(value, { get(target, key) { return key === 'dev' ? target.dev + 1 : Reflect.get(target, key); } }) : value; };
fsFacade.renameSync = (from, to) => { if (from.includes('/.corvus-ai-migration/item-') && to.startsWith(${JSON.stringify(parent + "/")})) throw Object.assign(new Error('cross-device'), {code:'EXDEV'}); return rename(from, to); };
`)
    }
    const before = snapshot(sandbox, { modes: true })
    const mode = permission ? lstatSync(permission).mode & 0o777 : 0
    const endings: string[] = []
    for (const dry of [true, false]) {
      if (permission) chmodSync(permission, permissionMode)
      let result
      try { result = run(sandbox, [...args, ...(kind === "unknown flag" ? ["--unknown"] : kind === "conflicting flags" ? ["--uninstall", "--migrate"] : []), ...(dry ? ["--dry-run"] : [])], cli) }
      finally { if (permission) chmodSync(permission, mode) }
      expect(result.status).toBe(1)
      expect(snapshot(sandbox, { modes: true })).toEqual(before)
      expect(result.output).not.toMatch(/would be installed|\[ok\]|Dry run complete/)
      if (kind === "recovery occupied with retained") {
        expect(result.output).toContain('[info]  Not moved by the interrupted run (still in place): "command", "skill".')
        expect(result.output).not.toContain('They are checked again below.')
      }
      endings.push(result.output.trimEnd().split("\n").at(-1)!)
      expect(endings.at(-1)).toContain(COMMAND)
    }
    expect(endings[0]).toBe(endings[1])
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
    expect(result.output).not.toMatch(/installed for OpenCode 2|Removed \d+ manual-install/)
    expectOnly(sandbox, before)
  })

  test("qualifies an unresolved other-scope document instead of refusing migration", () => {
    const sandbox = createSandbox({ xdg: true })
    const link = fixture(sandbox, false)
    writeFixture(join(sandbox.root, "opencode.json"), '{"note":"{env:MISSING}"}')
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`Saved "${ENTRY}", but what loads cannot be determined.`)
    expect(result.output).toContain("cannot be determined")
    expect(result.output).not.toContain("installed for OpenCode 2")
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
    expect(result.output).toContain("permission to read the record was denied")
    expect(result.output).toContain("Cannot clear update record")
    expect(result.output).not.toMatch(/installed for OpenCode 2|Removed \d+ manual-install/)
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
    expect(result.output).not.toMatch(/PRIVATE_VALUE|PRIVATE_ENV_VALUE|installed for OpenCode 2|Removed \d+ manual-install/)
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
      expect(result.output).toContain("Corvus 0.12.0 would be installed for OpenCode 2.")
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
    expect(result.output).toContain(installedLine)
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
  test.each([false, true])("a failed temporary cleanup names its leftovers without claiming no files changed: migrate=%j", migrate => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
    copy(sandbox, "agent/corvus.md")
    const cli = stageInstaller(sandbox)
    for (const name of ["agent", "command", "skill"]) cpSync(join(ROOT, name), join(dirname(dirname(cli)), name), { recursive: true })
    const facade = join(dirname(cli), "fs-facade.mjs")
    writeFixture(facade, readRaw(facade) + `\nconst unlink = fsFacade.unlinkSync;
fsFacade.writeSync = () => { throw Object.assign(new Error('write denied'), {code:'EIO'}); };
fsFacade.unlinkSync = file => { if (file.endsWith('.tmp')) throw Object.assign(new Error('cleanup denied'), {code:'EACCES'}); return unlink(file); };
`)
    const before = snapshot(sandbox, { modes: true })
    const result = run(sandbox, migrate ? ["--migrate", "--force"] : [], cli)
    expect(result.status).toBe(1)
    expect(result.output).toContain(migrate ? 'No config file was changed; migration leftovers are reported above.' : 'No config file was changed; cleanup problems are reported above.')
    expect(result.output).not.toContain('No files were changed.')
    expect(result.output.trimEnd()).toMatch(/(?:Install|Migration) failed\. .*then run 'npx corvus-ai@0\.12\.0(?: --migrate)?' again\.$/)
    const directory = migrate ? join(sandbox.configDir, ".corvus-ai-migration") : sandbox.configDir
    const temporaries = readdirSync(directory).filter(name => name.endsWith(".tmp"))
    expect(temporaries).toHaveLength(1)
    expect(readRaw(join(directory, temporaries[0]!))).toBe("")
    const expected = { ...before, [relative(sandbox.root, join(directory, temporaries[0]!))]: "mode:600;file:" }
    if (migrate) expected[relative(sandbox.root, directory)] = "mode:700;directory"
    expect(snapshot(sandbox, { modes: true })).toEqual(expected)
  })

  test("an unfinished config rollback is not described as unchanged after the manual-install items are put back", () => {
    const sandbox = createSandbox({ xdg: true })
    const first = seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
    const second = seed(sandbox, '{"plugins":["corvus-ai@0.11.2"],"note":"keep"}', "opencode.jsonc")
    fixture(sandbox, false)
    const cli = stageInstaller(sandbox)
    for (const name of ["agent", "command", "skill"]) cpSync(join(ROOT, name), join(dirname(dirname(cli)), name), { recursive: true })
    const facade = join(dirname(cli), "fs-facade.mjs")
    writeFixture(facade, readRaw(facade) + `\nconst rename = fsFacade.renameSync;
fsFacade.renameSync = (from, to) => { if (to === ${JSON.stringify(second)} || (to === ${JSON.stringify(first)} && fs.readFileSync(to, 'utf8').includes(${JSON.stringify(ENTRY)}))) throw Object.assign(new Error('rollback denied'), { code:'EACCES' }); return rename(from,to); };
`)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force"], cli)
    expect(result.status).toBe(1)
    expect(result.output).toContain(`Config rollback is unfinished at ${JSON.stringify(first)}`)
    expect(result.output).toContain('The manual-install items were put back; unfinished config rollback paths are listed above.')
    expect(result.output).not.toMatch(/config files were left as found for this attempt|No files were changed|\[ok\]/)
    expect(result.output.trimEnd()).toMatch(/Migration failed\. .*then run 'npx corvus-ai@0\.12\.0 --migrate' again\.$/)
    expectOnly(sandbox, before, { [first]: `{"plugins":["${ENTRY}"]}` })
  })

  test("a hard-linked config is reported as a config-file problem, not a temporary-file problem", () => {
    const sandbox = createSandbox({ xdg: true })
    const config = seed(sandbox, `{"plugins":["${ENTRY}"]}`)
    linkSync(config, join(sandbox.root, "config-copy"))
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(1)
    expect(result.output).toContain(`Cannot inspect config file ${JSON.stringify(config)}: the file has more than one hard link; leftover temporary files were not inspected.`)
    expect(result.output).not.toContain(`Cannot inspect leftover temporary files at ${JSON.stringify(config)}`)
    expect(result.output).not.toContain("EMLINK")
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
    expect(result.output).not.toMatch(/installed for OpenCode 2|Updated "opencode|Removed \d+ manual-install|rm -rf/)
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
      expect(result.output).not.toContain("installed for OpenCode 2")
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
      expect(result.output).not.toMatch(/installed for OpenCode 2|Removed \d+ manual-install|Removing /)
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
      expect(result.output).not.toMatch(/installed for OpenCode 2|Removed \d+ manual-install|Removing /)
      expect(readlinkSync(target)).toBe(physical)
      expect(lstatSync(physical).mode & 0o777).toBe(0o640)
      expectOnly(sandbox, before)
    } finally { chmodSync(dirname(physical), 0o755) }
  })

  test.each([false, true])("a post-commit purge failure keeps the saved config and reports recoverable staging leftovers: differing=%j", differing => {
    const sandbox = setup()
    if (differing) {
      seed(sandbox, '{"plugins":["corvus-ai@0.0.1"],"note":"keep"}')
      writeFixture(join(sandbox.configDir, "agent/corvus.md"), "user edit")
    }
    const savedConfig = differing ? `{"plugins":["${ENTRY}"],"note":"keep"}` : installed
    const skill = copy(sandbox, "skill/corvus-phase-4")
    const before = snapshot(sandbox)
    chmodSync(join(skill, "reference"), 0o500)
    const staging = join(sandbox.configDir, ".corvus-ai-migration")
    try {
      const result = run(sandbox, ["--migrate", "--force"])
      expect(result.status).toBe(1)
      expect(result.output).toContain('[warn]  Migration failed while removing set-aside items')
      expect(result.output).toContain(`cleanup is incomplete in ${JSON.stringify(staging)}`)
      expect(result.output.split("\n").filter(line => /rm (?:-rf )?--/.test(line) && line.includes(staging))).toEqual([])
      expect(result.output).toContain('[warn]    Migration cleanup remains incomplete.')
      if (differing) expect(result.output.split(`[warn]    ${JSON.stringify(join(sandbox.configDir, "agent/corvus.md"))}\n`)).toHaveLength(2)
      expect(result.output).not.toContain("[ok]")
      expect(result.output).not.toContain("The manual install is removed.")
      expect(readRaw(configFile(sandbox))).toBe(savedConfig)
      const after = snapshot(sandbox)
      const stagedEntries = Object.fromEntries(Object.entries(before).filter(([path]) => path !== relative(sandbox.root, join(skill, "SKILL.md")) && (path === relative(sandbox.root, skill) || path.startsWith(`${relative(sandbox.root, skill)}/`)))
        .map(([path, bytes]) => [path.replace(relative(sandbox.root, skill), relative(sandbox.root, join(staging, "item-0"))), bytes]))
      const expected = { ...before, [relative(sandbox.root, configFile(sandbox))]: `file:${Buffer.from(savedConfig).toString("base64")}` }
      for (const path of Object.keys(expected)) if (path === relative(sandbox.root, skill) || path.startsWith(`${relative(sandbox.root, skill)}/`)) delete expected[path]
      expect(after).toEqual({ ...expected, ...stagedEntries,
        [relative(sandbox.root, staging)]: "directory",
        [relative(sandbox.root, join(staging, "manifest.json"))]: after[relative(sandbox.root, join(staging, "manifest.json"))]!,
      })
      const record = JSON.parse(readRaw(join(staging, "manifest.json"))) as { phase: string; entries: { original: string; staged: string }[]; configs?: unknown }
      expect(record.configs).toBeUndefined()
      expect(record.phase).toBe("purging")
      expect(record.entries.map(item => [item.original, item.staged])).toEqual([["skill/corvus-phase-4", ".corvus-ai-migration/item-0"]])
      expect(readdirSync(sandbox.cwd)).toEqual([])
    } finally { if (existsSync(join(staging, "item-0/reference"))) chmodSync(join(staging, "item-0/reference"), 0o755) }
  })
})

describe("interrupted migration reporting", () => {
  test.each([false, true])("an interrupted skill purge preserves user content, finishes removable remainders or reports incomplete copies without host predictions: finishRemoval=%j", finishRemoval => {
    const reference = migrationCrashFixture()
    expect(reference.result.status).toBe(0)
    const point = reference.calls.find(call => call.method === "unlinkSync" && call.path.endsWith("item-3/SKILL.md"))!
    expect(point).toBeDefined()
    const row = migrationCrashFixture(point.at, "after")
    expect(row.result.status).toBeNull()
    if (!finishRemoval) seed(row.sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
    const before = snapshot(row.sandbox)
    const result = run(row.sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(0)
    expect(existsSync(row.staging)).toBe(false)
    expect(existsSync(join(row.sandbox.configDir, "skill/corvus-phase-7"))).toBe(!finishRemoval)
    expect(result.output).not.toMatch(/edited cop/)
    expect(manualReportText(result.output)).not.toMatch(USER_CONTENT_FORBIDDEN)
    expect(readRaw(configFile(row.sandbox))).toContain(ENTRY)
    if (finishRemoval) expect(result.output).toContain('Finished removing "skill/corvus-phase-7", "skills".')
    else {
      expect(result.output).toContain('Put back "skill/corvus-phase-7", "skills".')
      expect(result.output).toContain('Kept 1 incomplete copy')
      expect(result.output).toContain('OpenCode may load it instead of, or alongside, the packaged skill of the same name until removed.')
      expect(result.output).toContain('1 kept item listed above may still load instead of, or alongside, packaged files.')
      expect(result.output).not.toMatch(/To remove: incomplete|Would remove incomplete|rm (?:-rf )?--/)
    }
    const after = snapshot(row.sandbox)
    for (const [file, bytes] of Object.entries(before).filter(([file]) => file.startsWith("checkout/") || file.endsWith("AGENTS.md") || file.includes("skill/user/"))) expect(after[file]).toBe(bytes)
  })

  test("every interruption preserves user content, finishes removable remainders or reports incomplete copies without host predictions", () => {
    const reference = migrationCrashFixture()
    expect(reference.result.status).toBe(0)
    expect(reference.calls.length > 75).toBe(true)
    const distribution: Record<string, number> = {}
    for (const allowFinish of [true, false]) for (const timing of ["before", "after"]) for (const point of reference.calls) {
      const row = migrationCrashFixture(point.at, timing)
      expect(row.result.status).toBeNull()
      expect(row.calls.at(-1)?.at).toBe(point.at)
      if (!allowFinish) seed(row.sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
      const partial = ["corvus-phase-4", "corvus-phase-7"].filter((name, index) => {
        const staged = join(row.staging, `item-${index + 2}`)
        return existsSync(staged) && ["SKILL.md", name === "corvus-phase-4" ? "reference/dispatch-templates.md" : "remediation.md"].some(file => !existsSync(join(staged, file)))
      })
      const before = snapshot(row.sandbox)
      const preview = run(row.sandbox, ["--migrate", "--dry-run"])
      expect(preview.status).toBe(0)
      expect(snapshot(row.sandbox)).toEqual(before)
      const result = run(row.sandbox, ["--migrate", "--force"])
      expect(result.status).toBe(0)
      expect(readRaw(configFile(row.sandbox))).toContain(ENTRY)
      expect(readRaw(configFile(row.sandbox, "opencode.jsonc"))).toBe('{"note":"keep"}')
      expect(existsSync(row.staging)).toBe(false)
      for (const name of ["agent", "command", "skills", "skill/corvus-phase-4", "skill/corvus-phase-7"]) expect(existsSync(join(row.sandbox.configDir, name))).toBe(!allowFinish && partial.some(skill => name === `skill/${skill}`))
      expect([...preview.output.matchAll(/edited cop/g), ...result.output.matchAll(/edited cop/g)]).toEqual([])
      expect(manualReportText(preview.output)).not.toMatch(USER_CONTENT_FORBIDDEN)
      expect(manualReportText(result.output)).not.toMatch(USER_CONTENT_FORBIDDEN)
      const after = snapshot(row.sandbox)
      if (!allowFinish && partial.length) {
        expect(result.output).toContain(`Kept ${partial.length} incomplete ${partial.length === 1 ? 'copy' : 'copies'}`)
        for (const name of partial) {
          const index = ["corvus-phase-4", "corvus-phase-7"].indexOf(name) + 2
          const staged = relative(row.sandbox.root, join(row.staging, `item-${index}`))
          const original = relative(row.sandbox.root, join(row.sandbox.configDir, "skill", name))
          for (const [file, bytes] of Object.entries(before).filter(([file]) => file === staged || file.startsWith(`${staged}/`))) expect(after[file.replace(staged, original)]).toBe(bytes)
          if (!existsSync(join(row.sandbox.configDir, "skill", name, "SKILL.md"))) {
            expect(result.output).toContain('OpenCode may load')
            expect(result.output).toContain('kept items listed above may still load instead of, or alongside, packaged files.'.replace('items', partial.length === 1 ? 'item' : 'items'))
          }
        }
      }
      for (const [file, bytes] of Object.entries(before).filter(([file]) => file.startsWith("checkout/") || file.endsWith("AGENTS.md") || file.includes("skill/user/"))) expect(after[file]).toBe(bytes)
      const outcome = result.output.includes("Put back ") ? "put-back" : result.output.includes("Finished removing ") ? "finished-removal" : result.output.includes("Removed leftover migration bookkeeping") ? "bookkeeping" : "fresh";
      const key = `${allowFinish ? 'original-config' : 'changed-config'}:${timing}:${!allowFinish && partial.length ? 'kept-incomplete' : outcome}`
      distribution[key] = (distribution[key] ?? 0) + 1
    }
    console.log("Migration call-boundary interruption states:", distribution, "calls:", reference.calls.length)
  }, 300000)

  test.each([[], ["--dry-run"], ["--uninstall", "--force"], ["--uninstall", "--force", "--dry-run"], ["--migrate", "--force"], ["--migrate", "--dry-run"]])("permission-denied recovery evidence gives hand-restoration guidance without attempting recovery: %j", (...args: string[]) => {
    const sandbox = createSandbox({ xdg: true })
    const config = seed(sandbox, `{"plugins":["${ENTRY}"]}`)
    const manifest = join(sandbox.configDir, ".corvus-ai-migration/manifest.json")
    writeFixture(manifest, '{"version":1,"phase":"staging","entries":[],"emptiedParents":[]}')
    const before = snapshot(sandbox)
    chmodSync(manifest, 0)
    let result
    try { result = run(sandbox, args) }
    finally { chmodSync(manifest, 0o644) }
    const recovering = args.includes("--migrate") && !args.includes("--dry-run")
    expect(result.status).toBe(args.includes("--migrate") ? 1 : 0)
    expect(result.output).toContain("permission to inspect the recovery evidence was denied. Corvus will not change it.")
    expect(result.output).toContain(`To restore by hand, move the items inside it back into ${JSON.stringify(sandbox.configDir)}. Keep the folder until you have.`)
    expect(result.output).not.toMatch(/Run '.*--migrate'|to recover it|Migration recovery failed|rm (?:-rf )?--|To finish:/)
    if (args.includes("--migrate")) expect(result.output.trimEnd()).toMatch(/\[error\] Migration refused\. .*resolve the migration folder contents, then run 'npx corvus-ai@0\.12\.0 --migrate' again\.$/)
    expectOnly(sandbox, before, args.includes("--uninstall") && !args.includes("--dry-run") ? { [config]: "{}" } : {})
  })

  test.each(["not-committed", "some-items"].flatMap(decision => ["n\n", undefined].map(input => ({ decision, input }))))("cancelled and unanswered prompts describe preceding recovery changes without claiming no writes: %j", async ({ decision, input }) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{"plugins":["${decision === "some-items" ? ENTRY : "corvus-ai@0.11.2"}"]}`)
    const links = fixture(sandbox, false)
    const original = snapshot(sandbox)
    const staging = await seedInterruptedMigration(sandbox, decision)
    const result = run(sandbox, ["--migrate"], CLI, input)
    expect(result.status).toBe(input === undefined ? 1 : 0)
    expect(result.output).toContain(decision === "some-items" ? 'Recovery finished removing "agent".' : 'Recovery put back "agent", "command", "skill".')
    expect(result.output).toContain("Config files were not changed by the recovery. Nothing else was changed.")
    expect(result.output).toContain(input === undefined ? "[error] Migration refused." : "[info]  Migration cancelled.")
    expect(result.output).not.toMatch(/No files were changed|rm (?:-rf )?--|To finish:/)
    expect(result.output.indexOf("Recovery finished; continuing with the migration.")).toBeLessThan(result.output.indexOf("[y/N]"))
    expect(existsSync(staging)).toBe(false)
    expectOnly(sandbox, original, {}, decision === "some-items" ? links.slice(0, 1) : [])
  })

  test.each(["not-committed", "committed"])("a preview discloses set-aside inventory and an incomplete migration outcome: %s", async decision => {
    const sandbox = createSandbox({ xdg: true })
    fixture(sandbox, false)
    const staging = await seedInterruptedMigration(sandbox, decision)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--dry-run"])
    expect(result.status).toBe(0)
    expect(result.output).toContain(`[warn]  A previous migration was interrupted. 3 items are set aside in the migration folder ${JSON.stringify(staging)}:`)
    expect(result.output).toContain('[warn]    "agent", "command", "skill"')
    expect(result.output).toContain("3 items are set aside by an interrupted migration. A real run first puts them back or finishes removing them, then inspects the manual install. This preview cannot list those items.")
    expect(result.output).toContain("[warn]    3 set-aside items need recovery before the manual install can be inspected; this preview cannot determine its removal or the edited-copy count among those items.")
    expect(result.output.indexOf("3 set-aside items need recovery")).toBeLessThan(result.output.indexOf("Dry run complete."))
    expect(result.output).not.toMatch(/No removable|No .*manual-install items found|Nothing to change|0 items|0 manual|rm (?:-rf )?--|To finish:/)
    expectOnly(sandbox, before)
  })

  test.each(["malformed", "foreign", "unsupported version", "bad entry", "link", "empty"])("an unrecoverable migration folder is never passed to recovery and keeps the complete sandbox: %s", kind => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{"plugins":["${ENTRY}"]}`)
    const folder = join(sandbox.configDir, ".corvus-ai-migration")
    const manifest = join(folder, "manifest.json")
    const record = { version: kind === "unsupported version" ? 99 : 1, phase: "staging", entries: kind === "bad entry" ? [{ original: "AGENTS.md" }] : [], emptiedParents: [] }
    if (kind === "link") {
      writeFixture(join(sandbox.root, "outside/keep"), "private")
      symlinkSync(join(sandbox.root, "outside"), folder)
    } else {
      writeFixture(manifest, kind === "malformed" ? "{" : JSON.stringify(record))
      if (kind === "foreign" || kind === "empty") writeFixture(join(folder, kind === "empty" ? "item-0" : "foreign"), "private")
      if (kind === "empty") rmSync(manifest)
    }
    const cli = stageInstaller(sandbox)
    const module = join(dirname(cli), "migration-transaction.mjs")
    writeFixture(module, readRaw(module).replace('export function recoverStaging({ configDir, verify, finishRemoval = false, fs = fsFacade }) {', 'export function recoverStaging({ configDir, verify, finishRemoval = false, fs = fsFacade }) { throw new Error("unexpected recovery call");'))
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force"], cli)
    expect(result.status).toBe(1)
    expect(result.output).toContain("Corvus will not change it.")
    expect(result.output).toContain(`To restore by hand, move the items inside it back into ${JSON.stringify(sandbox.configDir)}. Keep the folder until you have.`)
    expect(result.output.trimEnd()).toMatch(/\[error\] Migration refused\. No files were changed\. Restore the items by hand as described above and resolve the migration folder contents, then run 'npx corvus-ai@0\.12\.0 --migrate' again\.$/)
    expect(result.output).not.toMatch(/unexpected recovery call|Operation failed|Migration recovery failed|Run '.*--migrate'|to recover it|rm (?:-rf )?--|To finish:/)
    expectOnly(sandbox, before)
  })

  test.each([[], ["--dry-run"]])("an already-installed pin still warns about a recoverable migration pending: %j", async (...args: string[]) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{"plugins":["${ENTRY}"]}`)
    fixture(sandbox, false)
    await seedInterruptedMigration(sandbox)
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output).toContain(`[ok]    "${ENTRY}" is already installed and is the only Corvus entry that loads. Nothing to change.`)
    expect(result.output.split(`[warn]  The interrupted migration above still needs '${COMMAND} --migrate'.`)).toHaveLength(2)
    expect(result.output.indexOf("still needs")).toBeGreaterThan(result.output.indexOf("Nothing to change."))
    expectOnly(sandbox, before)
  })

  test.each([[], ["--dry-run"]])("an uninstall with no Corvus entry still names the pending migration after its result: %j", async (...args: string[]) => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, '{"plugins":["other"]}')
    fixture(sandbox, false)
    await seedInterruptedMigration(sandbox)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--uninstall", "--force", ...args])
    expect(result.status).toBe(0)
    expect(result.output).toContain('Nothing to remove from global Corvus entries in "plugins".')
    expect(result.output.split(`[warn]  The interrupted migration above still needs '${COMMAND} --migrate'.`)).toHaveLength(2)
    expect(result.output.indexOf("still needs")).toBeGreaterThan(result.output.indexOf("Nothing to remove"))
    expect(result.output).not.toMatch(/rm (?:-rf )?--|Put back |Finished removing|To finish:/)
    expectOnly(sandbox, before)
  })

  test("recovery preserves an occupied original and explains why its unproven staged item was kept", async () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{"plugins":["${ENTRY}"]}`)
    const original = copy(sandbox, "agent/corvus.md")
    const staging = await seedInterruptedMigration(sandbox, "committed")
    writeFixture(join(staging, "item-0"), "unproven staged content")
    writeFixture(original, "occupied original content")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(1)
    expect(result.output).toContain(`Kept in the migration folder at ${JSON.stringify(join(staging, "item-0"))} because its original location is occupied.`)
    expect(result.output).not.toMatch(/Finished removing|rm (?:-rf )?--/)
    expectOnly(sandbox, before)
  })

  test("a migration preview says an unproven set-aside item would be kept where the real run keeps it", async () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{"plugins":["${ENTRY}"]}`)
    const original = copy(sandbox, "agent/corvus.md")
    const item = join(await seedInterruptedMigration(sandbox, "committed"), "item-0")
    writeFixture(item, "unproven staged content")
    writeFixture(original, "occupied original content")
    const before = snapshot(sandbox)
    const preview = run(sandbox, ["--migrate", "--force", "--dry-run"])
    expect(preview.status).toBe(1)
    expect(preview.output).toContain(`[warn]  Would keep in the migration folder at ${JSON.stringify(item)} because its original location is occupied.`)
    expect(preview.output).not.toContain("[warn]  Kept in the migration folder")
    expectOnly(sandbox, before)
    const result = run(sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(1)
    expect(result.output).toContain(`[warn]  Kept in the migration folder at ${JSON.stringify(item)} because its original location is occupied.`)
    expect(result.output).not.toContain("Would keep in the migration folder")
    expectOnly(sandbox, before)
  })

  test.each([[], ["--uninstall", "--force"], ["--migrate", "--force"]])("a commit record cannot authorize cleanup inside unsafe migration staging: %j", (...args: string[]) => {
    const sandbox = createSandbox({ xdg: true })
    const staging = join(sandbox.configDir, ".corvus-ai-migration")
    const referent = join(staging, "config-0.bak")
    writeFixture(referent, "{invalid")
    writeFixture(join(staging, "manifest.json"), "{invalid")
    symlinkSync(referent, configFile(sandbox))
    seed(sandbox, COMMIT_ORIGINAL[1], "opencode.jsonc")
    const record = seedCommitRecord(sandbox, COMMIT_ORIGINAL, COMMIT_INSTALLED)
    const value = JSON.parse(readRaw(record))
    value.documents[0].referent = ".corvus-ai-migration/config-0.bak"
    writeFixture(record, JSON.stringify(value))
    const temporary = join(staging, ".config-0.bak.corvus-01234567-89ab-4cde-8fab-0123456789ab.tmp")
    writeFixture(temporary, "private staged content")
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(1)
    expect(result.output).toContain("Files changed after an earlier, unfinished config update")
    expect(result.output).toContain(`Leftover temporary file from an interrupted config write: ${JSON.stringify(temporary)}`)
    expect(result.output).not.toContain("Removed leftover temporary file")
    expect(result.output).not.toContain("No files were changed.")
    expect(result.output.split("\n").filter(line => /rm (?:-rf )?--/.test(line) && line.includes(staging))).toEqual([])
    expectOnly(sandbox, before, {}, [record])
  })

  test.each(RUN_MODES)("an interruption before the commit is reported or put back then migrated in the same run: %j", async ({ args }) => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
    const items = fixture(sandbox, false)
    const original = snapshot(sandbox)
    const staging = await seedInterruptedMigration(sandbox)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force", ...args])
    expect(result.status).toBe(0)
    for (const item of items) expect(result.output).toContain(JSON.stringify(relative(sandbox.configDir, item)))
    if (args.length) {
      expect(result.output).toContain("it puts these items back or finishes removing them. This run leaves that folder alone.")
      expect(result.output).not.toContain("Put back ")
      expectOnly(sandbox, before)
    } else {
      expect(result.output).toContain('[info]    Put back "agent", "command", "skill". Config files were not changed by the recovery.')
      expect(result.output.indexOf('Put back "')).toBeLessThan(result.output.indexOf("To remove:"))
      expect(result.output).toContain(installedLine)
      expect(existsSync(staging)).toBe(false)
      expectOnly(sandbox, original, { [target]: `{"plugins":["${ENTRY}"]}` }, items)
    }
  })

  test("a forged committed marker on user content puts it back instead of granting removal", async () => {
    const sandbox = createSandbox({ xdg: true })
    seed(sandbox, `{"plugins":["${ENTRY}"]}`)
    copy(sandbox, "agent/corvus.md")
    const staging = await seedInterruptedMigration(sandbox, "committed")
    writeFixture(join(staging, "item-0"), "personal instructions")
    const manifest = join(staging, "manifest.json")
    const record = JSON.parse(readRaw(manifest))
    record.entries[0].state = "verified"
    record.entries[0].consented = true
    record.entries[0].class = "differing"
    writeFixture(manifest, JSON.stringify(record))
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain('Put back "agent/corvus.md". Config files were not changed by the recovery.')
    expect(result.output).toContain("Kept 1 edited copy")
    expect(result.output).not.toMatch(/Finished removing|rm (?:-rf )?--/)
    const original = join(sandbox.configDir, "agent/corvus.md")
    expectOnly(sandbox, before, { [original]: "personal instructions" }, [staging])
  })

  test.each(["invalid", "missing pin with failing commit", "unresolved", "not editable"])("a forged committed marker cannot purge proven copies with %s configuration", async kind => {
    const sandbox = createSandbox({ xdg: true })
    const target = seed(sandbox, '{"plugins":["corvus-ai@0.11.2"]}')
    const items = ownedCopies(sandbox)
    const original = snapshot(sandbox)
    const staging = await seedInterruptedMigration(sandbox)
    const manifest = join(staging, "manifest.json")
    const record = JSON.parse(readRaw(manifest))
    record.phase = "committed"
    for (const entry of record.entries) entry.state = "verified"
    writeFixture(manifest, JSON.stringify(record))
    let physical = target
    let current = "{invalid"
    if (kind === "unresolved") current = '{"plugins":["corvus-ai@0.11.2"],"note":"{env:MISSING}"}'
    if (kind === "not editable") current = '{"plugins":["{file:SPEC}"]}'
    if (kind === "missing pin with failing commit") {
      current = '{"plugins":["corvus-ai@0.11.2"]}'
      rmSync(target)
      physical = join(sandbox.root, "dotfiles/config.json")
      writeFixture(physical, current)
      symlinkSync(physical, target)
    } else seed(sandbox, current)
    const before = snapshot(sandbox)
    if (physical !== target) chmodSync(dirname(physical), 0o500)
    try {
      const result = run(sandbox, ["--migrate", "--force"])
      expect(result.status).toBe(1)
      expect(result.output).toContain('Put back "agent/corvus-review.md", "command/summary.md", "skill/corvus-review-r2".')
      expect(result.output).not.toMatch(/Finished removing|installed for OpenCode 2|rm (?:-rf )?--|Removing |Removed \d+ manual-install/)
      expect(readRaw(physical)).toBe(current)
      for (const item of items) expect(existsSync(item)).toBe(true)
      const expected = { ...before }
      for (const [file, bytes] of Object.entries(original)) if (items.some(item => file === relative(sandbox.root, item) || file.startsWith(`${relative(sandbox.root, item)}/`))) expected[file] = bytes
      expectOnly(sandbox, expected, {}, [staging])
    } finally { if (physical !== target) chmodSync(dirname(physical), 0o755) }
  })

  const recordedConfigClaims = async (sandbox: Sandbox) => {
    const target = seed(sandbox, `{"plugins":["${ENTRY}"]}`)
    const item = copy(sandbox, "agent/corvus.md")
    const original = snapshot(sandbox)
    const staging = await seedInterruptedMigration(sandbox, "committed")
    rmSync(target)
    const external = join(sandbox.root, "dotfiles/config.json")
    writeFixture(external, `{"plugins":["${ENTRY}"]}`)
    symlinkSync(external, target)
    const unrelated = join(sandbox.root, "private/config.json")
    writeFixture(unrelated, "private referent bytes")
    const manifest = join(staging, "manifest.json")
    const record = JSON.parse(readRaw(manifest))
    record.configs = [external, unrelated].map((referent, index) => ({ referent, existed: false, originalSha256: null,
      plannedSha256: createHash("sha256").update(readRaw(referent)).digest("hex"), backup: `config-${index}.bak` }))
    writeFixture(manifest, JSON.stringify(record))
    expect(original[relative(sandbox.root, item)]).toBeDefined()
    return { target, item, staging, external, unrelated }
  }

  test("config referents, digests and backup names recorded in a recovery record are ignored while owned items are recovered", async () => {
    const sandbox = createSandbox({ xdg: true })
    const { target, item, staging, external, unrelated } = await recordedConfigClaims(sandbox)
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain('[info]    Finished removing "agent/corvus.md". Config files were not changed by the recovery.')
    expect(readRaw(external)).toBe(`{"plugins":["${ENTRY}"]}`)
    expect(readRaw(unrelated)).toBe("private referent bytes")
    expect(readlinkSync(target)).toBe(external)
    expect(existsSync(item)).toBe(false)
    expectOnly(sandbox, before, {}, [staging, dirname(item)])
  })

  test("files named like config backups beside a recovery record stop recovery, so nothing is removed and the set-aside item stays in the migration folder", async () => {
    const sandbox = createSandbox({ xdg: true })
    const { target, item, staging, external, unrelated } = await recordedConfigClaims(sandbox)
    writeFixture(join(staging, "config-0.bak"), "forged backup")
    writeFixture(join(staging, "config-1.bak"), "another forged backup")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(1)
    expect(result.output).toContain(`[warn]  An interrupted migration left ${JSON.stringify(staging)}, but it cannot be recovered automatically: ${reasonWords.EFOREIGN}. Corvus will not change it.`)
    expect(result.output).toContain(`[warn]  To restore by hand, move the items inside it back into ${JSON.stringify(sandbox.configDir)}. Keep the folder until you have.`)
    expect(result.output).not.toMatch(/Finished removing|Put back |recovering it first|rm (?:-rf )?--/)
    expect(readRaw(external)).toBe(`{"plugins":["${ENTRY}"]}`)
    expect(readRaw(unrelated)).toBe("private referent bytes")
    expect(readlinkSync(target)).toBe(external)
    expect(existsSync(item)).toBe(false)
    expect(before[relative(sandbox.root, join(staging, "item-0"))]).toBeDefined()
    expectOnly(sandbox, before)
  })

  const everyFlow = [[], ["--dry-run"], ["--uninstall", "--force"], ["--uninstall", "--force", "--dry-run"], ["--migrate", "--force"], ["--migrate", "--force", "--dry-run"]].map(args => ({ args }))
  const runBesideUnwrittenName = async (name: string, record: string | undefined, args: string[]) => {
    const sandbox = setup()
    const staging = join(sandbox.configDir, ".corvus-ai-migration")
    if (record) {
      fixture(sandbox, false)
      await seedInterruptedMigration(sandbox, record)
    }
    writeFixture(join(staging, name), "personal config backup")
    const inFolder = (files: Record<string, string>) => Object.entries(files).filter(([file]) => file.startsWith(relative(sandbox.root, staging)))
    const before = snapshot(sandbox)
    const folder = inFolder(snapshot(sandbox, { modes: true }))
    const result = run(sandbox, args)
    return { sandbox, staging, before, result, folderKept: () => expect(inFolder(snapshot(sandbox, { modes: true }))).toEqual(folder),
      text: result.output.split(sandbox.root).join("<root>").split(name).join("<name>") }
  }
  const expectBackupNameKept = async (record: string | undefined, args: string[]) => {
    const { sandbox, staging, before, result, folderKept, text } = await runBesideUnwrittenName("config-0.bak", record, args)
    const migrating = args.includes("--migrate")
    for (const name of record ? ["item-0", "item-1", "item-2"] : []) expect(before[relative(sandbox.root, join(staging, name))]).toBeDefined()
    expect(result.status).toBe(migrating ? 1 : 0)
    expect(result.output).toContain(`[warn]  An interrupted migration left ${JSON.stringify(staging)}, but it cannot be recovered automatically: ${reasonWords.EFOREIGN}. Corvus will not change it.`)
    expect(result.output).toContain(`[warn]  To restore by hand, move the items inside it back into ${JSON.stringify(sandbox.configDir)}. Keep the folder until you have.`)
    expect(result.output).not.toMatch(/rm (?:-rf )?--|holds only bookkeeping|[Rr]emoved leftover migration bookkeeping|Put back |Finished removing|recovering it first/)
    if (migrating) expect(result.output.trimEnd()).toMatch(/\[error\] Migration refused\. No files were changed\. .*resolve the migration folder contents, then run 'npx corvus-ai@0\.12\.0 --migrate' again\.$/)
    folderKept()
    const next = args.includes("--uninstall") ? `{${legacy},"note":"keep"}` : installed
    expectOnly(sandbox, before, args.includes("--dry-run") || migrating ? {} : { [configFile(sandbox)]: next })
    expect(text).toBe((await runBesideUnwrittenName("notes.txt", record, args)).text)
  }

  test.each(everyFlow)("a migration folder holding only a file named like a config backup is reported as unrecognized content, kept unchanged and given no delete command, like any other file the installer did not write: %j", async ({ args }) => {
    await expectBackupNameKept(undefined, args)
  })

  test.each(["not-committed", "committed"].flatMap(record => everyFlow.map(({ args }) => ({ record, args }))))("a file named like a config backup beside a valid recovery record keeps the migration folder and its set-aside items unchanged, reported as unrecognized content with no delete command: %j", async ({ record, args }) => {
    await expectBackupNameKept(record, args)
  })

  test("recorded verification does not grant deletion hints for items set aside", async () => {
    for (const committed of [false, true]) {
      const sandbox = setup()
      fixture(sandbox, false)
      const staging = await seedInterruptedMigration(sandbox, committed ? "committed" : "not-committed")
      const temporary = join(sandbox.configDir, ".opencode.json.corvus-01234567-89ab-4cde-8fab-0123456789ab.tmp")
      writeFixture(temporary, "private config copy")
      const proof = await inspection(sandbox)
      expect(proof.safeToDelete).toBe(false)
      const before = snapshot(sandbox)
        const result = run(sandbox, ["--migrate", "--dry-run"])
        expect(result.status).toBe(0)
        const commands = result.output.split("\n").map(line => line.replace(/^\[\w+\]\s+/, "")).filter(line => /^rm (?:-rf )?-- /.test(line))
        const proofs = new Map([[`rm -- '${temporary}'`, "installer-artifact"]])
        expect(commands.sort()).toEqual([...proofs.keys()].sort())
        for (const command of commands) expect(["package-link", "corvus-package", "verified-staged", "installer-artifact"].includes(proofs.get(command) ?? "")).toBe(true)
        expect(result.output).toContain(`Run '${COMMAND} --migrate' to finish it.`)
        expect(result.output).toContain(JSON.stringify(staging))
        expectOnly(sandbox, before)
    }
  })

  test("an unsafe staging path does not gain a deletion hint through config temporary reporting", async () => {
    const sandbox = setup()
    fixture(sandbox, false)
    const staging = await seedInterruptedMigration(sandbox)
    const backup = join(staging, "config-0.bak")
    writeFixture(backup, "{}")
    symlinkSync(backup, configFile(sandbox, "opencode.jsonc"))
    const temporary = join(staging, ".config-0.bak.corvus-01234567-89ab-4cde-8fab-0123456789ab.tmp")
    writeFixture(temporary, "PRIVATE_COPY")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--dry-run"])
    expect(result.status).toBe(1)
    expect(result.output).toContain(`Leftover temporary file from an interrupted config write: ${JSON.stringify(temporary)}.`)
    expect(result.output).toContain("Corvus will not change it")
    expect(result.output.split("\n").filter(line => /rm (?:-rf )?--/.test(line) && line.includes(staging))).toEqual([])
    expect(result.output).not.toContain("PRIVATE_COPY")
    expectOnly(sandbox, before)
  })

  test.each((Object.keys(reasonWords) as (keyof typeof reasonWords)[]).flatMap(reason => [
    ["--migrate"], ["--migrate", "--dry-run"], [], ["--dry-run"], ["--uninstall", "--force"], ["--uninstall", "--dry-run", "--force"],
  ].map(args => ({ reason, args }))))("describes recovery evidence plainly and offers deletion only when safe: %j", async ({ reason, args }) => {
    const sandbox = setup()
    const { staging, original, links } = await evidence(sandbox, reason)
    const inspected = await inspection(sandbox)
    const before = snapshot(sandbox)
    const result = run(sandbox, args, CLI, "n\n")
    const recovering = args.includes("--migrate") && !args.includes("--dry-run")
    const refused = reason.startsWith("E")
    expect(result.status).toBe(args.includes("--migrate") && refused ? 1 : 0)
    expect(result.output.toLowerCase()).toContain(recovering && !refused
      ? reason === "empty" ? "removed leftover migration bookkeeping" : reason === "restore" ? 'put back "agent", "command", "skill".' : 'finished removing "agent", "command", "skill".'
      : reasonWords[reason])
    expect(result.output).toContain(JSON.stringify(!recovering || refused || reason === 'empty' ? staging : sandbox.configDir))
    expect(result.output).not.toMatch(/ERECORD|EVERSION|EENTRY|EREFERENT|EBACKUP|EFOREIGN|ESTAGING|ECONFIGCHANGED|decision:|Migration "|corpus-missing|name-not-packaged/)
    if (inspected.safeToDelete && !inspected.staged.length && !args.includes('--dry-run') && !recovering) expect(result.output).toContain(`rm -rf -- '${staging}'`)
    else {
      expect(result.output.split("\n").filter(line => /rm (?:-rf )?--/.test(line) && line.includes(staging))).toEqual([])
      if (refused) expect(result.output).toContain(`To restore by hand, move the items inside it back into ${JSON.stringify(sandbox.configDir)}. Keep the folder until you have.`)
    }
    if (refused) {
      expect(result.output).toContain("Corvus will not change it")
      expect(result.output).not.toMatch(/Run '.*--migrate'|to recover it|Migration recovery failed/)
      if (recovering) expect(result.output).not.toContain('To finish:')
      if (args.includes("--migrate")) expect(result.output.trimEnd()).toMatch(/\[error\] Migration refused\. .*resolve the migration folder contents, then run 'npx corvus-ai@0\.12\.0 --migrate' again\.$/)
    }
    if (!recovering || refused) {
      const next = args.includes("--uninstall") ? `{${legacy},"note":"keep"}` : installed
      expectOnly(sandbox, before, args.includes("--dry-run") || recovering ? {} : { [configFile(sandbox)]: next })
    } else if (reason === "committed") expectOnly(sandbox, original, { [configFile(sandbox)]: installed }, links)
    else if (reason === "empty") expectOnly(sandbox, original, { [configFile(sandbox)]: installed })
    else expectOnly(sandbox, original)
  })

  test("a later install can commit recorded bytes without removing never-staged manual items during recovery", async () => {
    const sandbox = setup()
    const links = fixture(sandbox, false)
    const original = snapshot(sandbox)
    const staging = await seedInterruptedMigration(sandbox, "some-items")
    const pending = links.slice(1)
    const installedRun = run(sandbox, [])
    expect(installedRun.status).toBe(0)
    expect(installedRun.output).toContain("it puts these items back or finishes removing them")
    const interrupted = await inspection(sandbox)
    expect(interrupted.readable).toBe(true)
    expect(interrupted.staged).toEqual(links.slice(0, 1))
    expect(interrupted.retained).toEqual(pending)
    const result = run(sandbox, ["--migrate"], CLI, "n\n")
    expect(result.status).toBe(0)
    expect(result.output).toContain(`[info]  Not moved by the interrupted run (still in place): ${pending.map(path => JSON.stringify(relative(sandbox.configDir, path))).join(', ')}. They are checked again below.`)
    expect(result.output.split('Not moved by the interrupted run')).toHaveLength(2)
    expect(existsSync(staging)).toBe(false)
    expectOnly(sandbox, original, { [configFile(sandbox)]: installed }, links.slice(0, 1))
  })

  test("a recovery purge failure puts the remaining item back and reports the incomplete removal", async () => {
    const sandbox = setup()
    copy(sandbox, "skill/corvus-phase-4")
    const staging = await seedInterruptedMigration(sandbox, "committed")
    const parent = join(staging, "item-0/reference")
    const before = snapshot(sandbox)
    chmodSync(parent, 0o500)
    try {
      const result = run(sandbox, ["--migrate", "--force"])
      expect(result.status).toBe(1)
      expect(result.output).toContain('[warn]  Migration recovery failed while removing set-aside items')
      expect(result.output).toContain('Put back "skill/corvus-phase-4".')
      expect(result.output).not.toMatch(/Manual install found:|Manual-install inspection:/)
      expect(result.output.trimEnd()).toMatch(/Migration refused\. Recovery put back .*Nothing else was changed\..*again\.$/)
      expect(result.output).not.toMatch(/Finished removing|installed for OpenCode 2|No files were changed/)
      expect(readRaw(configFile(sandbox))).toBe(installed)
      const after = snapshot(sandbox)
      const expected = Object.fromEntries(Object.entries(before).filter(([file]) => file !== relative(sandbox.root, join(staging, "manifest.json")) && file !== relative(sandbox.root, staging) && file !== relative(sandbox.root, join(staging, "item-0/SKILL.md")))
        .map(([file, bytes]) => [file.replace(relative(sandbox.root, join(staging, "item-0")), relative(sandbox.root, join(sandbox.configDir, "skill/corvus-phase-4"))), bytes]))
      expect(after).toEqual(expected)
    } finally { chmodSync(join(sandbox.configDir, "skill/corvus-phase-4/reference"), 0o755) }
  })

  test.each(["not-committed", "committed", "interrupted"])("recovers a %s previous run and scans afresh", async decision => {
    const sandbox = setup()
    const links = fixture(sandbox, false)
    const before = snapshot(sandbox)
    const staging = await seedInterruptedMigration(sandbox, decision)
    const result = run(sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(0)
    expect(result.output).toContain('[warn]  A previous migration was interrupted; recovering it first.')
    expect(result.output).toContain(decision === "committed" ? 'Finished removing "agent", "command", "skill".' : 'Put back "agent", "command", "skill".')
    expect(result.output).toContain('[info]  Recovery finished; continuing with the migration.')
    expect(existsSync(staging)).toBe(false)
    expect(readRaw(configFile(sandbox))).toContain(legacy)
    expectOnly(sandbox, before, { [configFile(sandbox)]: installed, ...(decision === "interrupted" ? { [configFile(sandbox, "opencode.jsonc")]: '{}' } : {}) }, links)
  })

  test.each([
    ["--migrate", "--dry-run", "--force"], ["--dry-run"], ["--uninstall", "--dry-run", "--force"], [], ["--uninstall", "--force"],
  ])("only reports an interrupted migration while completing the requested flow: %j", async (...args: string[]) => {
    const sandbox = setup()
    fixture(sandbox, false)
    const staging = await seedInterruptedMigration(sandbox)
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output).toContain(`[warn]  A previous migration was interrupted. 3 items are set aside in the migration folder ${JSON.stringify(staging)}:`)
    expect(result.output).toContain('it puts these items back or finishes removing them')
    expect(result.output).not.toContain(`rm -rf -- '${staging}'`)
    expect(result.output).toContain(`Run '${COMMAND} --migrate' to finish it.`)
    expect(result.output).not.toMatch(/Put back |Finished removing|recovering it first/)
    const next = args.includes("--uninstall") ? `{${legacy},"note":"keep"}` : installed
    expectOnly(sandbox, before, args.includes("--dry-run") ? {} : { [configFile(sandbox)]: next })
  })

  test("refuses unrecoverable staging and leaves every item and config for inspection", () => {
    const sandbox = setup()
    fixture(sandbox, false)
    writeFixture(join(sandbox.configDir, ".corvus-ai-migration/manifest.json"), "{")
    const before = snapshot(sandbox)
    const result = run(sandbox, ["--migrate", "--force"])
    expect(result.status).toBe(1)
    expect(result.output).toContain('the recovery record is missing, unreadable or malformed')
    expect(result.output).toContain("Corvus will not change it")
    expect(result.output).not.toContain("rm -rf")
    expect(result.output).not.toContain("installed for OpenCode 2")
    expectOnly(sandbox, before)
  })

  test.each([[], ["--dry-run"], ["--uninstall", "--force"], ["--uninstall", "--dry-run", "--force"], ["--migrate", "--force"], ["--migrate", "--dry-run", "--force"]])("reports but retains a leftover config temporary in every flow: %j", (...args: string[]) => {
    const sandbox = setup()
    const temporary = join(sandbox.configDir, ".opencode.json.corvus-01234567-89ab-4cde-8fab-0123456789ab.tmp")
    writeFixture(temporary, "PRIVATE_CONFIG_COPY")
    const before = snapshot(sandbox)
    const result = run(sandbox, args)
    expect(result.status).toBe(0)
    expect(result.output).toContain(`[warn]  Leftover temporary file from an interrupted config write: ${JSON.stringify(temporary)}.`)
    expect(result.output).toContain("OpenCode does not read it; it may contain a copy of your config.")
    expect(result.output).toContain(`rm -- '${temporary}'`)
    expect(result.output).not.toContain("PRIVATE_CONFIG_COPY")
    const next = args.includes("--uninstall") ? `{${legacy},"note":"keep"}` : installed
    expectOnly(sandbox, before, args.includes("--dry-run") ? {} : { [configFile(sandbox)]: next })
  })
})
