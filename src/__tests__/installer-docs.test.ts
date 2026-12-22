import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync, type StdioOptions } from "node:child_process"
import { mkdirSync, readFileSync, symlinkSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { cleanupSandboxes, createSandbox, snapshot, writeFixture } from "./fixtures/installer-sandbox"

const ROOT = resolve(import.meta.dir, "../..")
const version = (JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")) as { version: string }).version
const readme = readFileSync(resolve(ROOT, "README.md"), "utf8").replace(/<!--[\s\S]*?-->/g, "")
const section = readme.match(/^### Plugin Install \(Recommended\)\s*\n([\s\S]*?)(?=^#{1,3} |$(?![\s\S]))/m)?.[1] ?? ""

describe("documented installer commands", () => {
  test("pins the primary and custom config-home commands to the package version", () => {
    expect(section.length > 0).toBe(true)
    expect(section.match(/```bash\s*\n([^\n]+)\n```/)?.[1]).toBe(`npx corvus-ai@${version}`)
    expect(section).toMatch(new RegExp(`XDG_CONFIG_HOME=[^\n\x60]* npx corvus-ai@${version.replaceAll(".", "\\.")}\x60`))
  })

  test("every recommended installer invocation is pinned except the sentence warning about the bare command", () => {
    const warning = section.match(/[^\n.!?]*unqualified `npx corvus-ai`[^\n.!?]*\./g) ?? []
    expect(warning).toHaveLength(1)
    const instructions = section.replace(warning[0] ?? "", "")
    const invocations = [...instructions.matchAll(/\bnpx corvus-ai(?:@[^\s`]+)?/g)].map(match => match[0])
    expect(invocations.length >= 3).toBe(true)
    for (const invocation of invocations) expect(invocation).toBe(`npx corvus-ai@${version}`)
    expect(instructions).not.toMatch(/\bnpx corvus-ai(?![@\w-])/)
  })
})

describe("documented manual-install cleanup snippets", () => {
  afterEach(cleanupSandboxes)
  const snippets = [...(readme.split("#### Coming From A Manual Install\n")[1]?.split("\n### ")[0] ?? "").matchAll(/```bash\n([\s\S]*?)```/g)].map(match => match[1]!)
  const [links, copies] = [snippets[0] ?? "", snippets[1] ?? ""]
  const prepare = () => {
    const sandbox = createSandbox({ xdg: false })
    const home = sandbox.env.HOME!
    const env: Record<string, string> = { HOME: home, PATH: [dirname(Bun.which("git") ?? "/usr/bin/git"), "/usr/bin", "/bin"].join(":") }
    const stdio: StdioOptions = ["ignore", "pipe", "pipe"]
    const withoutTerminal = { cwd: home, env, stdio, detached: true, timeout: 10000 }
    const start = (command: string, args: string[]) => spawnSync(command, args, withoutTerminal)
    for (const root of [home, join(home, "my corvus")]) writeFixture(join(root, "skill/packaged/SKILL.md"), "packaged\n")
    writeFixture(join(home, "notes/mine.md"), "mine\n")
    for (const args of [["init", "-q"], ["add", "skill"]]) expect(start("git", args).status).toBe(0)
    mkdirSync(join(sandbox.configDir, "skill/packaged"), { recursive: true })
    symlinkSync(join(home, "my corvus/skill"), join(sandbox.configDir, "skills"))
    symlinkSync(join(home, "notes"), join(sandbox.configDir, "agent"))
    const paste = (shell: readonly string[], snippet: string, source: string) => {
      expect(snippet.split("SRC=/path/to/corvus\nCFG=\"$HOME/.config/opencode\"\n")).toHaveLength(2)
      const result = start(Bun.which(shell[0]!)!, [...shell.slice(1), "-c", snippet.replace("SRC=/path/to/corvus", `SRC=${source}`)])
      expect([result.error, result.signal]).toEqual([undefined, null])
    }
    return { sandbox, paste }
  }

  for (const shell of [["sh"], ["bash"], ["zsh", "-f"]]) {
    const available = Bun.which(shell[0]!) !== null

    test.skipIf(!available)(`${shell.join(" ")}: the link snippet removes a link into the checkout and keeps an unrelated one`, () => {
      const { sandbox, paste } = prepare()
      const { [join("home", ".config", "opencode", "skills")]: removed, ...kept } = snapshot(sandbox)
      expect(removed).toStartWith("symlink:")
      paste(shell, links, '"$HOME/my corvus"')
      expect(snapshot(sandbox)).toEqual(kept)
    })

    test.skipIf(!available).each([["link", links], ["copies", copies]])(`${shell.join(" ")}: the %s snippet removes nothing when SRC is empty, with the home directory itself a repository of the same names`, (_name, snippet) => {
      const { sandbox, paste } = prepare()
      const before = snapshot(sandbox)
      paste(shell, snippet, "")
      expect(snapshot(sandbox)).toEqual(before)
    })
  }
})
