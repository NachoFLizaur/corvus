import { describe, expect, test } from "bun:test"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const moduleUrl = pathToFileURL(resolve(import.meta.dir, "../../bin/config-locations.mjs")).href
const { resolveConfigLocations } = await import(moduleUrl)
const home = "/users/person"
const cwd = "/workspace/project"

describe("installer configuration locations", () => {
  test("uses nullish override precedence and nonempty XDG precedence for every variable combination", () => {
    for (const override of [undefined, "", "/custom", "relative", "  "]) {
      for (const xdg of [undefined, "", "/xdg", "relative-xdg", "  "]) {
        const env = { OPENCODE_CONFIG_DIR: override, XDG_CONFIG_HOME: xdg, XDG_CACHE_HOME: "/cache" }
        const before = JSON.stringify(env)
        const result = resolveConfigLocations({ env, home, cwd })
        const directory = override ?? join(xdg || join(home, ".config"), "opencode")
        expect(result.directory).toBe(directory)
        expect(result.absoluteDirectory).toBe(resolve(cwd, directory))
        expect(result.source).toBe(override !== undefined ? "OPENCODE_CONFIG_DIR" : xdg ? "XDG_CONFIG_HOME" : "home")
        expect(result.emptyOverride).toBe(override === "")
        expect(result.globalFiles).toEqual([resolve(cwd, directory, "opencode.json"), resolve(cwd, directory, "opencode.jsonc")])
        expect(JSON.stringify(result)).not.toContain("/cache")
        expect(JSON.stringify(env)).toBe(before)
      }
    }
  })

  test("uses configuration values exactly as given, whitespace included", () => {
    expect(resolveConfigLocations({ env: { XDG_CONFIG_HOME: " config " }, home, cwd }).directory).toBe(" config /opencode")
    expect(resolveConfigLocations({ env: { OPENCODE_CONFIG_DIR: " config " }, home, cwd }).directory).toBe(" config ")
  })

  test("lists the project config names of the current directory and each ancestor, with their hidden folders, nearest first", () => {
    expect(resolveConfigLocations({ home, cwd: "/a/b" }).otherFiles).toEqual([
      "/a/b/opencode.json", "/a/b/opencode.jsonc", "/a/b/.opencode/opencode.json", "/a/b/.opencode/opencode.jsonc",
      "/a/opencode.json", "/a/opencode.jsonc", "/a/.opencode/opencode.json", "/a/.opencode/opencode.jsonc",
      "/opencode.json", "/opencode.jsonc", "/.opencode/opencode.json", "/.opencode/opencode.jsonc",
    ])
    expect(resolveConfigLocations({ home, cwd: "/" }).otherFiles).toEqual([
      "/opencode.json", "/opencode.jsonc", "/.opencode/opencode.json", "/.opencode/opencode.jsonc",
    ])
  })

  test("lists the same project names whatever the global directory or the environment is", () => {
    const plain = resolveConfigLocations({ home, cwd: "/a/b" }).otherFiles
    for (const env of [{ OPENCODE_CONFIG_DIR: "/a" }, { OPENCODE_CONFIG_DIR: "/a/b" }, { OPENCODE_DISABLE_PROJECT_CONFIG: "true" }, { OPENCODE_CONFIG_PROJECT_DISABLE: "1" }]) {
      expect(resolveConfigLocations({ env, home, cwd: "/a/b" }).otherFiles).toEqual(plain)
    }
  })

  test("returns only names of nonempty explicit and inline sources without their values", () => {
    for (const explicit of [undefined, "", "PRIVATE_FILE", " "]) {
      for (const inline of [undefined, "", "PRIVATE_CONTENT", " "]) {
        const result = resolveConfigLocations({ env: { OPENCODE_CONFIG: explicit, OPENCODE_CONFIG_CONTENT: inline }, home, cwd })
        expect(result.uninspectedSources).toEqual([
          ...(explicit ? ["OPENCODE_CONFIG"] : []), ...(inline ? ["OPENCODE_CONFIG_CONTENT"] : []),
        ])
        expect(JSON.stringify(result)).not.toContain("PRIVATE_FILE")
        expect(JSON.stringify(result)).not.toContain("PRIVATE_CONTENT")
      }
    }
  })

  test("resolves relative and empty homes against the supplied cwd without consulting the process", () => {
    for (const home of ["relative", "", "  "]) {
      const result = resolveConfigLocations({ home, cwd })
      expect(result.absoluteDirectory).toBe(resolve(cwd, home, ".config/opencode"))
      expect(result.globalFiles).toEqual(["opencode.json", "opencode.jsonc"].map(name => resolve(cwd, home, ".config/opencode", name)))
    }
    expect(() => resolveConfigLocations({ home, cwd: "relative" })).toThrow(TypeError)
  })

  test("returns only the locations the installer uses", () => {
    expect(Object.keys(resolveConfigLocations({ home, cwd })).sort()).toEqual(["absoluteDirectory", "directory", "emptyOverride", "globalFiles", "otherFiles", "source", "uninspectedSources"])
  })
})
