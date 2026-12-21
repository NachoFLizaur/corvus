import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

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
