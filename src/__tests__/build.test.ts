import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

const ROOT = resolve(import.meta.dir, "../..")
const DIST = resolve(ROOT, "dist")

describe("build output", () => {
  test.each(["index.js", "index.d.ts", "index.d.ts.map"])("dist/%s is absent", (entry) => {
    expect(existsSync(resolve(DIST, entry))).toBe(false)
  })
})

describe("v2 entry (dist/server.js)", () => {
  test("dist/server.js exists", () => {
    expect(existsSync(resolve(DIST, "server.js"))).toBe(true)
  })

  test("dist/server.d.ts exists", () => {
    expect(existsSync(resolve(DIST, "server.d.ts"))).toBe(true)
  })

  test("published entry declarations have no imports or SDK references", () => {
    const source = readFileSync(resolve(DIST, "server.d.ts"), "utf-8")
    expect(source).not.toMatch(/@opencode(?:-ai)?\//)
    expect(source).not.toMatch(/\bimport\b/)
    expect(source).toContain("setup(context: object)")
  })

  test("default export contains only id \"corvus\" and a setup function", async () => {
    const mod = await import(resolve(DIST, "server.js"))
    const plugin = mod.default
    expect(typeof plugin).toBe("object")
    expect(typeof plugin.id).toBe("string")
    expect(plugin.id).toBe("corvus")
    expect(Object.keys(plugin).sort()).toEqual(["id", "setup"])
    expect(typeof plugin.setup).toBe("function")
    expect("tui" in plugin).toBe(false)
  })

  test("root server.js shim re-exports the dist default unchanged", async () => {
    // OpenCode 2.0.20 and 2.0.32 load local directories through server.*, not package exports.
    const shim = await import(resolve(ROOT, "server.js"))
    const dist = await import(resolve(DIST, "server.js"))
    expect(shim.default).toBe(dist.default)
  })

  test("server.js carries no runtime OpenCode SDK or zod dependency", () => {
    const source = readFileSync(resolve(DIST, "server.js"), "utf-8")
    expect(source).not.toMatch(/@opencode(?:-ai)?\/|zod/)
  })
})

describe("package.json", () => {
  const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf-8"))

  test("build cleans dist before emitting the server entry", () => {
    expect(pkg.scripts.build).toMatch(/^rm -rf dist && bun build src\/server\.ts --outdir dist --target node && /)
  })

  test("packing builds first and keeps build output off pack stdout", () => {
    expect(pkg.scripts.prepack).toBe("[ ! -f src/server.ts ] || bun run build >&2")
  })

  test("files field covers required directories", () => {
    expect(pkg.files).toContain("dist")
    expect(pkg.files).toContain("agent")
    expect(pkg.files).toContain("command")
    expect(pkg.files).toContain("skill")
    expect(pkg.files).toContain("docs/decisions")
    expect(pkg.files).toContain("docs/CORVUS-REVIEW-SKILL-SET.md")
  })

  test("files field ships the root server.js shim", () => {
    expect(pkg.files).toContain("server.js")
  })

  test("entry metadata resolves to the server bundle and declarations", () => {
    expect(pkg.main).toBe("dist/server.js")
    expect(pkg.module).toBe("dist/server.js")
    expect(pkg.types).toBe("dist/server.d.ts")
  })

  test.each([".", "./server"])("exports[\"%s\"] declares types, import and default in that order", (entry) => {
    // Condition order is significant: `types` must precede the runtime
    // conditions so type resolution wins before `import`/`default` match.
    const subpath = pkg.exports[entry]
    expect(Object.keys(subpath)).toEqual(["types", "import", "default"])
    expect(subpath.types).toBe("./dist/server.d.ts")
    expect(subpath.import).toBe("./dist/server.js")
    expect(subpath.default).toBe("./dist/server.js")
  })

  test("stable v2 SDK is pinned as a dev-only dependency", () => {
    expect(pkg.devDependencies["@opencode/plugin"]).toBe("2.0.20")
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      expect(pkg[field] ?? {}).not.toHaveProperty("@opencode-ai/plugin")
      expect(pkg[field] ?? {}).not.toHaveProperty("@opencode-ai/plugin-v2")
      if (field !== "devDependencies") expect(pkg[field] ?? {}).not.toHaveProperty("@opencode/plugin")
    }
  })

  test("requires OpenCode 2.0.20 or newer", () => {
    expect(pkg.engines.opencode).toBe(">=2.0.20")
  })
})
