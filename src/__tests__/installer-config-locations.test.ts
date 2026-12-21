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
        for (const cache of [undefined, "", "/cache", "relative-cache", "  "]) {
          const env = { OPENCODE_CONFIG_DIR: override, XDG_CONFIG_HOME: xdg, XDG_CACHE_HOME: cache }
          const before = JSON.stringify(env)
          const result = resolveConfigLocations({ env, home, cwd })
          const directory = override ?? join(xdg || join(home, ".config"), "opencode")
          expect(result.directory).toBe(directory)
          expect(result.absoluteDirectory).toBe(resolve(cwd, directory))
          expect(result.source).toBe(override !== undefined ? "OPENCODE_CONFIG_DIR" : xdg ? "XDG_CONFIG_HOME" : "home")
          expect(result.emptyOverride).toBe(override === "")
          expect(result.globalFiles).toEqual([resolve(cwd, directory, "opencode.json"), resolve(cwd, directory, "opencode.jsonc")])
          expect(result.cacheHome).toBe(cache?.trim() || join(home, ".cache"))
          expect(JSON.stringify(env)).toBe(before)
        }
      }
    }
  })

  test("preserves whitespace in configuration values but keeps the existing cache-home trimming", () => {
    const result = resolveConfigLocations({ env: { XDG_CONFIG_HOME: " config ", XDG_CACHE_HOME: " cache " }, home, cwd })
    expect(result.directory).toBe(" config /opencode")
    expect(result.cacheHome).toBe("cache")
    expect(resolveConfigLocations({ env: { OPENCODE_CONFIG_DIR: " config " }, home, cwd }).directory).toBe(" config ")
  })

  test("lists ancestor direct files before ancestor hidden-directory files in root-to-current order", () => {
    expect(resolveConfigLocations({ home, cwd: "/a/b" }).otherFiles).toEqual([
      "/opencode.json", "/opencode.jsonc", "/a/opencode.json", "/a/opencode.jsonc", "/a/b/opencode.json", "/a/b/opencode.jsonc",
      "/.opencode/opencode.json", "/.opencode/opencode.jsonc", "/a/.opencode/opencode.json", "/a/.opencode/opencode.jsonc",
      "/a/b/.opencode/opencode.json", "/a/b/.opencode/opencode.jsonc",
    ])
    expect(resolveConfigLocations({ home, cwd: "/" }).otherFiles).toEqual([
      "/opencode.json", "/opencode.jsonc", "/.opencode/opencode.json", "/.opencode/opencode.jsonc",
    ])
  })

  test("excludes global files when either ancestor walk reaches their directory", () => {
    for (const directory of ["/a", "/a/.opencode"]) {
      const result = resolveConfigLocations({ env: { OPENCODE_CONFIG_DIR: directory }, home, cwd: "/a/b" })
      expect(result.otherFiles.length).toBe(10)
      for (const path of result.globalFiles) expect(result.otherFiles).not.toContain(path)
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

  test("qualifies version-dependent nested discovery when the current directory is the global directory", () => {
    const result = resolveConfigLocations({ env: { OPENCODE_CONFIG_DIR: cwd }, home, cwd })
    expect(result.otherFiles).toEqual([join(cwd, ".opencode/opencode.json"), join(cwd, ".opencode/opencode.jsonc")])
    expect(result.discoveryQualifications).toEqual([{ code: "version-dependent-project-discovery" }])
    const ordinary = resolveConfigLocations({ home, cwd })
    expect(ordinary.discoveryQualifications).toEqual([])
  })

  test("resolves relative and empty homes against the supplied cwd without consulting the process", () => {
    for (const home of ["relative", "", "  "]) {
      const result = resolveConfigLocations({ home, cwd })
      expect(result.absoluteDirectory).toBe(resolve(cwd, home, ".config/opencode"))
      expect(result.cacheHome).toBe(join(home, ".cache"))
      expect(result.relativeSources).toEqual(["HOME"])
      expect(result.globalFiles).toEqual(["opencode.json", "opencode.jsonc"].map(name => resolve(cwd, home, ".config/opencode", name)))
    }
    expect(() => resolveConfigLocations({ home, cwd: "relative" })).toThrow(TypeError)
  })

  test("reports only relative sources that contribute config or cache paths", () => {
    expect(resolveConfigLocations({ env: { XDG_CONFIG_HOME: "config", XDG_CACHE_HOME: "cache" }, home, cwd }).relativeSources).toEqual(["XDG_CONFIG_HOME", "XDG_CACHE_HOME"])
    expect(resolveConfigLocations({ env: { OPENCODE_CONFIG_DIR: "config" }, home, cwd }).relativeSources).toEqual(["OPENCODE_CONFIG_DIR"])
    expect(resolveConfigLocations({ env: { OPENCODE_CONFIG_DIR: "/config", XDG_CACHE_HOME: "/cache" }, home: "relative", cwd }).relativeSources).toEqual([])
  })
})
