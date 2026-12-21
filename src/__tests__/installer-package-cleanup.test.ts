import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, lstatSync, mkdirSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { cleanupSandboxes, createSandbox, readRaw, snapshot, writeFixture, type Sandbox } from "./fixtures/installer-sandbox"

type Item = { path: string; action: string; ok?: boolean; failure?: { step: string; code: string } }
interface CleanupModule {
  inspectPackage(path: string, options?: { fs?: Record<string, unknown> }): "unlink-package" | "remove-package" | null
  cleanupPackages(roots: string[], options?: { fs?: Record<string, unknown>; dryRun?: boolean }): Item[]
  packageLeftovers(root: string, options?: { fs?: Record<string, unknown> }): Item[]
}
const bin = resolve(import.meta.dir, "../../bin")
const { cleanupPackages, inspectPackage, packageLeftovers } = await import(pathToFileURL(join(bin, "package-cleanup.mjs")).href) as CleanupModule
const { fsFacade } = await import(pathToFileURL(join(bin, "fs-facade.mjs")).href) as { fsFacade: Record<string, (...args: any[]) => any> }
afterEach(cleanupSandboxes)
const packageAt = (root: string): string => join(root, "node_modules/corvus-ai")
const seedPackage = (root: string, name = "corvus-ai"): string => {
  const path = packageAt(root)
  writeFixture(join(path, "package.json"), JSON.stringify({ name }))
  writeFixture(join(path, "nested/index.js"), "packaged code\n")
  return path
}
const expectChanges = (sandbox: Sandbox, before: Record<string, string>, edits: Record<string, string>, removed: string[] = []): void => {
  const prefixes = removed.map(path => relative(sandbox.root, path))
  const expected = Object.fromEntries(Object.entries(before).filter(([path]) => !prefixes.some(prefix => path === prefix || path.startsWith(`${prefix}/`))))
  for (const [path, text] of Object.entries(edits)) expected[relative(sandbox.root, path)] = `file:${Buffer.from(text).toString("base64")}`
  expect(snapshot(sandbox)).toEqual(expected)
}

describe("package cleanup", () => {
  test.each([
    ['{"private":true, "dependencies" : {"corvus-ai":"1", "other" : "2"}, "devDependencies":{"x":"3"}}\n', '{"private":true, "dependencies" : { "other" : "2"}, "devDependencies":{"x":"3"}}\n'],
    ['{ "dependencies":{"other":"2", "corvus-ai":"1"},"note":"keep"}', '{ "dependencies":{"other":"2" },"note":"keep"}'],
    ['{"dependencies":{"corvus-ai":"1"}}', '{"dependencies":{}}'],
    ['{\r\n "dependencies": {\r\n "corvus-ai": "1"\r\n }\r\n}\r\n', '{\r\n "dependencies": {\r\n \r\n }\r\n}\r\n'],
  ])("splices only the owned dependency and preserves every other manifest byte: %j", (text, next) => {
    const sandbox = createSandbox({ xdg: true })
    const root = sandbox.configDir
    const manifest = join(root, "package.json")
    writeFixture(manifest, text)
    const pkg = seedPackage(root)
    writeFixture(join(root, "node_modules/other/index.js"), "other\n")
    const before = snapshot(sandbox)
    const result = cleanupPackages([root, root])
    expect(result).toEqual([{ path: manifest, action: "remove-dependency", ok: true }, { path: pkg, action: "remove-package", ok: true }])
    expect(readRaw(manifest)).toBe(next)
    expectChanges(sandbox, before, { [manifest]: next }, [pkg])
  })

  test("previews all items and read-only leftovers with an identical whole sandbox", () => {
    const sandbox = createSandbox({ xdg: true })
    const root = sandbox.configDir
    writeFixture(join(root, "package.json"), '{"dependencies":{"corvus-ai":"1"}}')
    seedPackage(root)
    const before = snapshot(sandbox)
    const result = cleanupPackages([root], { dryRun: true })
    expect(result).toEqual(packageLeftovers(root))
    expect(result.map(item => item.action)).toEqual(["remove-dependency", "remove-package"])
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("skips linked node_modules without reading or changing its target", () => {
    const sandbox = createSandbox({ xdg: true })
    const outside = join(sandbox.root, "outside")
    seedPackage(outside)
    const modules = join(sandbox.configDir, "node_modules")
    symlinkSync(join(outside, "node_modules"), modules)
    const before = snapshot(sandbox)
    expect(cleanupPackages([sandbox.configDir])).toEqual([{ path: modules, action: "inspect-node-modules", failure: { step: "classify-node-modules", code: "ENOTDIR" } }])
    expect(snapshot(sandbox)).toEqual(before)
  })

  test("unlinks a package link only and leaves its external target byte-identical", () => {
    const sandbox = createSandbox({ xdg: true })
    const outside = join(sandbox.root, "outside")
    writeFixture(join(outside, "keep.txt"), "outside\n")
    mkdirSync(join(sandbox.configDir, "node_modules"))
    const pkg = packageAt(sandbox.configDir)
    symlinkSync(outside, pkg)
    const before = snapshot(sandbox)
    expect(cleanupPackages([sandbox.configDir])).toEqual([{ path: pkg, action: "unlink-package", ok: true }])
    expectChanges(sandbox, before, {}, [pkg])
    expect(readRaw(join(outside, "keep.txt"))).toBe("outside\n")
  })

  test("removes nested links as links rather than visiting their targets", () => {
    const sandbox = createSandbox({ xdg: true })
    const pkg = seedPackage(sandbox.configDir)
    const outside = join(sandbox.root, "outside/keep.txt")
    writeFixture(outside, "keep\n")
    symlinkSync(join(sandbox.root, "outside"), join(pkg, "linked"))
    const before = snapshot(sandbox)
    expect(cleanupPackages([sandbox.configDir])).toEqual([{ path: pkg, action: "remove-package", ok: true }])
    expectChanges(sandbox, before, {}, [pkg])
    expect(readRaw(outside)).toBe("keep\n")
  })

  test.each(["other-package", "absent", "linked", "malformed"])("keeps a package directory with a %s ownership manifest", kind => {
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
    expect(cleanupPackages([sandbox.configDir])[0]).toEqual({ path: pkg, action: "remove-package", failure: { step: kind === "other-package" ? "package-name" : kind === "malformed" ? "parse" : "classify-package-manifest", code: "EINVAL" } })
    expect(snapshot(sandbox)).toEqual(before)
  })

  test.each(["malformed", "linked", "directory", "duplicates"])("reports a %s root manifest while cleaning the independent package item", kind => {
    const sandbox = createSandbox({ xdg: true })
    const root = sandbox.configDir
    const manifest = join(root, "package.json")
    if (kind === "malformed") writeFileSync(manifest, '{"secret":PRIVATE_VALUE}')
    if (kind === "duplicates") writeFileSync(manifest, '{"dependencies":{"corvus-ai":"1","corvus-ai":"2"}}')
    if (kind === "directory") mkdirSync(manifest)
    if (kind === "linked") {
      writeFixture(join(sandbox.root, "manifest.json"), '{"dependencies":{"corvus-ai":"1"}}')
      symlinkSync(join(sandbox.root, "manifest.json"), manifest)
    }
    const pkg = seedPackage(root)
    const before = snapshot(sandbox)
    const result = cleanupPackages([root])
    expect(result[0]).toEqual({ path: manifest, action: "remove-dependency", failure: { step: kind === "malformed" ? "parse" : kind === "duplicates" ? "verify" : "classify-manifest", code: "EINVAL" } })
    expect(result[1]).toEqual({ path: pkg, action: "remove-package", ok: true })
    expectChanges(sandbox, before, {}, [pkg])
    if (kind === "linked") expect(readlinkSync(manifest)).toBe(join(sandbox.root, "manifest.json"))
  })

  test("reports a safe-write failure and still removes the independent package item", () => {
    const sandbox = createSandbox({ xdg: true })
    const root = sandbox.configDir
    const manifest = join(root, "package.json")
    writeFixture(manifest, '{"dependencies":{"corvus-ai":"1"}}')
    const pkg = seedPackage(root)
    const before = snapshot(sandbox)
    const fs = { ...fsFacade, openSync: () => { throw Object.assign(new Error(), { code: "EACCES" }) } }
    expect(cleanupPackages([root], { fs })).toEqual([
      { path: manifest, action: "remove-dependency", failure: { step: "temp", code: "EACCES" } },
      { path: pkg, action: "remove-package", ok: true },
    ])
    expectChanges(sandbox, before, {}, [pkg])
  })

  test("reports a walk failure and continues with the next root", () => {
    const sandbox = createSandbox({ xdg: true })
    const first = sandbox.configDir
    const second = join(sandbox.root, "cache")
    const firstPkg = seedPackage(first)
    const secondPkg = seedPackage(second)
    const before = snapshot(sandbox)
    const fs = { ...fsFacade, readdirSync: (path: string, options: unknown) => {
      if (path === firstPkg) throw Object.assign(new Error(), { code: "EACCES" })
      return fsFacade.readdirSync(path, options)
    } }
    expect(cleanupPackages([first, second], { fs })).toEqual([
      { path: firstPkg, action: "remove-package", failure: { step: "readdir", code: "EACCES" } },
      { path: secondPkg, action: "remove-package", ok: true },
    ])
    expectChanges(sandbox, before, {}, [secondPkg])
    expect(lstatSync(firstPkg).isDirectory()).toBe(true)
    expect(existsSync(secondPkg)).toBe(false)
  })
})

describe("package ownership inspection", () => {
  test.each(["absent", "package", "link", "dangling-link"])("returns the read-only action for a %s entry", kind => {
    const sandbox = createSandbox({ xdg: true })
    const path = packageAt(sandbox.configDir)
    if (kind === "package") seedPackage(sandbox.configDir)
    if (kind === "link" || kind === "dangling-link") {
      mkdirSync(join(sandbox.configDir, "node_modules"))
      if (kind === "link") writeFixture(join(sandbox.root, "outside/keep"), "user data")
      symlinkSync(join(sandbox.root, kind === "link" ? "outside" : "missing"), path)
    }
    const before = snapshot(sandbox)
    const calls: string[] = []
    const fs = new Proxy(fsFacade, { get(target, method: string) {
      return (...args: any[]) => {
        calls.push(method)
        if (!["lstatSync", "readFileSync"].includes(method)) throw new Error("unexpected inspection operation")
        return target[method](...args)
      }
    } })
    const action = kind === "absent" ? null : kind === "package" ? "remove-package" : "unlink-package"
    expect(inspectPackage(path, { fs })).toBe(action)
    expect(inspectPackage(path)).toBe(action)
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
