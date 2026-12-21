import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { cleanupSandboxes, createSandbox, snapshot, writeFixture } from "./fixtures/installer-sandbox"

type Failure = { step: string; code: string }
type Item = { path: string; kind: "location" | "manifest" | "modules" | "package" | "link"; lines?: number[]; target?: string; failure?: Failure }
type Options = { fs?: Record<string, unknown> }
interface ReportModule {
  inspectPackage(path: string, options?: Options): { kind: "link"; target: string } | { kind: "package" } | null
  inspectPackageLocation(root: string, options?: Options): Item[]
}
const bin = resolve(import.meta.dir, "../../bin")
const report = await import(pathToFileURL(join(bin, "package-report.mjs")).href) as ReportModule
const { inspectPackage, inspectPackageLocation } = report
const { fsFacade } = await import(pathToFileURL(join(bin, "fs-facade.mjs")).href) as { fsFacade: Record<string, (...args: any[]) => any> }
afterEach(cleanupSandboxes)
const packageAt = (root: string): string => join(root, "node_modules/corvus-ai")
const seedPackage = (root: string, name = "corvus-ai"): string => {
  const path = packageAt(root)
  writeFixture(join(path, "package.json"), JSON.stringify({ name }))
  writeFixture(join(path, "nested/index.js"), "packaged code\n")
  return path
}
const readOnly = (calls: string[] = []) => new Proxy(fsFacade, { get(target, method: string) {
  return (...args: any[]) => {
    calls.push(method)
    if (!["lstatSync", "readFileSync", "readlinkSync"].includes(method)) throw new Error(`unexpected inspection operation ${method}`)
    return target[method](...args)
  }
} })

describe("package location report", () => {
  test("exports only the two read-only inspections", () => {
    expect(Object.keys(report).sort()).toEqual(["inspectPackage", "inspectPackageLocation"])
  })

  test.each([
    ['{"private":true, "dependencies" : {"corvus-ai":"1", "other" : "2"}, "devDependencies":{"x":"3"}}\n', [1]],
    ['{ "dependencies":{"other":"2",\n "corvus-ai":"1"},"note":"keep"}', [2]],
    ['{\r\n "dependencies": {\r\n "corvus-ai": "1"\r\n }\r\n}\r\n', [3]],
    ['{"dependencies":{"corvus-ai":"1",\n"other":"2",\n"corvus-ai":"2"}}', [1, 3]],
  ])("names each corvus-ai dependency line of a parsed manifest and the package, reading only: %j", (text, lines) => {
    const sandbox = createSandbox({ xdg: true })
    const root = sandbox.configDir
    const manifest = join(root, "package.json")
    writeFixture(manifest, text)
    const pkg = seedPackage(root)
    writeFixture(join(root, "node_modules/other/index.js"), "other\n")
    const before = snapshot(sandbox)
    const calls: string[] = []
    expect(inspectPackageLocation(root, { fs: readOnly(calls) })).toEqual([{ path: manifest, kind: "manifest", lines }, { path: pkg, kind: "package" }])
    expect(inspectPackageLocation(root)).toEqual([{ path: manifest, kind: "manifest", lines }, { path: pkg, kind: "package" }])
    expect([...new Set(calls)].sort()).toEqual(["lstatSync", "readFileSync"])
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each([
    '{"devDependencies":{"corvus-ai":"1"},"name":"corvus-ai"}', '{"dependencies":"corvus-ai"}', '{"dependencies":["corvus-ai"]}', "{}",
  ])("names no dependency when the manifest's dependencies object has no corvus-ai entry: %j", text => {
    const sandbox = createSandbox({ xdg: true })
    writeFixture(join(sandbox.configDir, "package.json"), text)
    const before = snapshot(sandbox)
    expect(inspectPackageLocation(sandbox.configDir, { fs: readOnly() })).toEqual([])
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(["absent", "file", "link"])("reports nothing for an absent location and does not inspect a %s in its place", kind => {
    const sandbox = createSandbox({ xdg: true })
    const outside = join(sandbox.root, "outside")
    seedPackage(outside)
    const root = join(sandbox.root, "location")
    if (kind === "file") writeFixture(root, "not a directory\n")
    if (kind === "link") symlinkSync(outside, root)
    const before = snapshot(sandbox)
    expect(inspectPackageLocation(root, { fs: readOnly() })).toEqual(kind === "absent" ? []
      : [{ path: root, kind: "location", failure: { step: "classify-root", code: "ENOTDIR" } }])
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("does not inspect a linked node_modules or read anything behind it", () => {
    const sandbox = createSandbox({ xdg: true })
    const outside = join(sandbox.root, "outside")
    seedPackage(outside)
    const modules = join(sandbox.configDir, "node_modules")
    symlinkSync(join(outside, "node_modules"), modules)
    const before = snapshot(sandbox)
    const calls: string[] = []
    expect(inspectPackageLocation(sandbox.configDir, { fs: readOnly(calls) })).toEqual([{ path: modules, kind: "modules", failure: { step: "classify-node-modules", code: "ENOTDIR" } }])
    expect(calls).not.toContain("readFileSync")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(["target", "dangling"])("reports a package link with its %s as written and never reads through it", kind => {
    const sandbox = createSandbox({ xdg: true })
    const outside = join(sandbox.root, "outside")
    if (kind === "target") writeFixture(join(outside, "package.json"), '{"name":"corvus-ai"}')
    mkdirSync(join(sandbox.configDir, "node_modules"))
    const pkg = packageAt(sandbox.configDir)
    symlinkSync("../../../outside", pkg)
    const before = snapshot(sandbox)
    const calls: string[] = []
    expect(inspectPackageLocation(sandbox.configDir, { fs: readOnly(calls) })).toEqual([{ path: pkg, kind: "link", target: "../../../outside" }])
    expect(calls).not.toContain("readFileSync")
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(["other-package", "absent", "linked", "malformed"])("reports a package directory with a %s ownership manifest as unverified", kind => {
    const sandbox = createSandbox({ xdg: true })
    const pkg = packageAt(sandbox.configDir)
    mkdirSync(pkg, { recursive: true })
    const manifest = join(pkg, "package.json")
    if (kind === "other-package") writeFileSync(manifest, '{"name":"other-package"}')
    if (kind === "malformed") writeFileSync(manifest, '{"name":PRIVATE_VALUE}')
    if (kind === "linked") {
      const target = join(sandbox.root, "manifest.json")
      writeFixture(target, '{"name":"corvus-ai"}')
      symlinkSync(target, manifest)
    }
    const before = snapshot(sandbox)
    expect(inspectPackageLocation(sandbox.configDir, { fs: readOnly() })).toEqual([{ path: pkg, kind: "package", failure: { step: kind === "other-package" ? "package-name" : kind === "malformed" ? "parse" : "classify-package-manifest", code: "EINVAL" } }])
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(["malformed", "commented", "invalid-utf8", "array-root", "linked", "directory", "unreadable"])("reports a %s manifest as not inspected, names no dependency and still reports the package", kind => {
    const sandbox = createSandbox({ xdg: true })
    const root = sandbox.configDir
    const manifest = join(root, "package.json")
    if (kind === "malformed") writeFileSync(manifest, '{"dependencies":{"corvus-ai":PRIVATE_VALUE}}')
    if (kind === "commented") writeFileSync(manifest, '{/* note */"dependencies":{"corvus-ai":"1"}}')
    if (kind === "invalid-utf8") writeFileSync(manifest, Buffer.concat([Buffer.from('{"dependencies":{"corvus-ai":"'), Buffer.from([0xff]), Buffer.from('"}}')]))
    if (kind === "array-root") writeFileSync(manifest, '[{"dependencies":{"corvus-ai":"1"}}]')
    if (kind === "unreadable") writeFileSync(manifest, '{"dependencies":{"corvus-ai":"1"}}')
    if (kind === "directory") mkdirSync(manifest)
    if (kind === "linked") {
      writeFixture(join(sandbox.root, "manifest.json"), '{"dependencies":{"corvus-ai":"1"}}')
      symlinkSync(join(sandbox.root, "manifest.json"), manifest)
    }
    const pkg = seedPackage(root)
    const before = snapshot(sandbox)
    const fs = { ...fsFacade, readFileSync: (path: string, ...rest: any[]) => {
      if (kind === "unreadable" && path === manifest) throw Object.assign(new Error("PRIVATE_MESSAGE"), { code: "EACCES" })
      return fsFacade.readFileSync(path, ...rest)
    } }
    const failure = kind === "unreadable" ? { step: "read", code: "EACCES" } : kind === "invalid-utf8" ? { step: "parse", code: "EILSEQ" }
      : kind === "linked" || kind === "directory" ? { step: "classify-manifest", code: "EINVAL" } : { step: "parse", code: "EINVAL" }
    const result = inspectPackageLocation(root, { fs })
    expect(result).toEqual([{ path: manifest, kind: "manifest", failure }, { path: pkg, kind: "package" }])
    expect(JSON.stringify(result)).not.toMatch(/"lines"|PRIVATE/)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("reports a location whose entries cannot be checked without stopping at the first failure", () => {
    const sandbox = createSandbox({ xdg: true })
    const root = sandbox.configDir
    const manifest = join(root, "package.json")
    writeFixture(manifest, '{"dependencies":{"corvus-ai":"1"}}')
    const pkg = seedPackage(root)
    const before = snapshot(sandbox)
    const fs = { ...fsFacade, lstatSync: (path: string, ...rest: any[]) => {
      if (path === manifest || path === pkg) throw Object.assign(new Error("private"), { code: "EACCES" })
      return fsFacade.lstatSync(path, ...rest)
    } }
    expect(inspectPackageLocation(root, { fs })).toEqual([
      { path: manifest, kind: "manifest", failure: { step: "lstat", code: "EACCES" } },
      { path: pkg, kind: "package", failure: { step: "lstat", code: "EACCES" } },
    ])
    expect(snapshot(sandbox)).toEqual(before)
  })
})

describe("package ownership inspection", () => {
  test.each(["absent", "package", "link", "dangling-link"])("describes a %s entry using read-only calls", kind => {
    const sandbox = createSandbox({ xdg: true })
    const path = packageAt(sandbox.configDir)
    const target = join(sandbox.root, kind === "link" ? "outside" : "missing")
    if (kind === "package") seedPackage(sandbox.configDir)
    if (kind === "link" || kind === "dangling-link") {
      mkdirSync(join(sandbox.configDir, "node_modules"))
      if (kind === "link") writeFixture(join(sandbox.root, "outside/keep"), "user data")
      symlinkSync(target, path)
    }
    const before = snapshot(sandbox)
    const calls: string[] = []
    const found: ReturnType<ReportModule["inspectPackage"]> = kind === "absent" ? null : kind === "package" ? { kind: "package" } : { kind: "link", target }
    expect(inspectPackage(path, { fs: readOnly(calls) })).toEqual(found)
    expect(inspectPackage(path)).toEqual(found)
    if (kind !== "package") expect(calls.includes("readFileSync")).toBe(false)
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(["foreign", "missing-manifest", "linked-manifest", "malformed", "file", "read-failure"])("rejects a %s entry without changing the fixture", kind => {
    const sandbox = createSandbox({ xdg: true })
    const path = packageAt(sandbox.configDir)
    const manifest = join(path, "package.json")
    if (kind === "file") writeFixture(path, "user data")
    else {
      mkdirSync(path, { recursive: true })
      if (kind === "foreign") writeFileSync(manifest, '{"name":"other"}')
      if (kind === "malformed") writeFileSync(manifest, '{"name":PRIVATE_VALUE}')
      if (kind === "read-failure") writeFileSync(manifest, '{"name":"corvus-ai"}')
      if (kind === "linked-manifest") {
        const source = join(sandbox.root, "metadata.json")
        writeFixture(source, '{"name":"corvus-ai"}')
        symlinkSync(source, manifest)
      }
    }
    const before = snapshot(sandbox)
    const fs = { ...fsFacade, readFileSync: (...args: any[]) => {
      if (kind === "read-failure") throw Object.assign(new Error("private content"), { code: "EACCES" })
      return fsFacade.readFileSync(...args)
    } }
    let failure: unknown
    try { inspectPackage(path, { fs }) } catch (error) { failure = error }
    expect(failure).toEqual({ step: kind === "file" ? "classify-package" : kind === "foreign" ? "package-name" : kind === "malformed" ? "parse" : kind === "read-failure" ? "read" : "classify-package-manifest",
      code: kind === "read-failure" ? "EACCES" : kind === "file" ? "ENOTDIR" : "EINVAL" })
    expect(snapshot(sandbox)).toEqual(before)
  })
})
