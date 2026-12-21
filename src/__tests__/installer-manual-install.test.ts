import { afterEach, describe, expect, test } from "bun:test"
import * as nodeFs from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const REPO = resolve(import.meta.dir, "../..")
const load = async <T>(name: string): Promise<T> => (await import(pathToFileURL(join(REPO, "bin", name)).href)) as T
type Facade = Pick<typeof nodeFs, "lstatSync" | "statSync" | "readlinkSync" | "realpathSync" | "readFileSync" |
  "readdirSync" | "openSync" | "writeSync" | "renameSync" | "linkSync" | "unlinkSync" | "mkdirSync" | "rmdirSync" | "ftruncateSync">
interface Item {
  path: string
  label: string
  location: string
  name: string
  type: "link" | "file" | "dir" | "other" | "unknown"
  class: string
  reason: string
  code?: string
  linkTarget?: string
  checkoutRoot?: string
  resolvedTarget?: string
  hidden?: string[]
  hiddenDetails?: { label: string; packaged: boolean }[]
  packagedName?: string
  identity?: { type: string; dev: number; ino: number; size: number; mtimeMs: number; target?: string; files?: { path: string; type: string }[] } | null
}
interface Scan {
  root: string | null
  rootStatus: string
  reason?: string
  code?: string
  corpus: { status: string; reason?: string; path?: string; code?: string }
  items: Item[]
  mentions: Item[]
  locations: { label: string; type: string; class: string; reason?: string; path?: string; identity?: Item["identity"] }[]
}
interface ManualModule {
  comparePackagedItems(found: { label: string; path: string }[], options?: { corpusRoot?: string; fs?: Facade }): string[]
  verifyManualInstallItem(item: Item, stagedPath: string, options?: { corpusRoot?: string; fs?: Facade }): boolean
  proveManualInstallItem(item: Item, options?: { corpusRoot?: string; fs?: Facade }): { kind: string; identity: Item["identity"]; verify?: (path: string) => boolean } | undefined
  scanManualInstall(options: { configDir: string; corpusRoot?: string; fs?: Facade }): Scan
  selectManualInstallItems(scan: Scan, consent?: { differing?: boolean }): Item[]
  retainedManualInstallItems(scan: Scan, consent?: { differing?: boolean }): Item[]
}
const { fsFacade } = await load<{ fsFacade: Facade }>("fs-facade.mjs")
const { scanManualInstall, selectManualInstallItems, retainedManualInstallItems, verifyManualInstallItem, proveManualInstallItem, comparePackagedItems } = await load<ManualModule>("manual-install.mjs")
const { secondConsent } = await load<{ secondConsent(input: { inputTTY: boolean; outputTTY: boolean; answer?: string }): boolean }>("prompt.mjs")
const roots: string[] = []
const kinds = ["agent", "command", "skill"] as const
const mutators = new Set(["openSync", "writeSync", "ftruncateSync", "renameSync", "linkSync", "unlinkSync", "mkdirSync", "rmdirSync", "fchmodSync", "fsyncSync"])

afterEach(() => {
  for (const root of roots.splice(0)) nodeFs.rmSync(root, { recursive: true, force: true })
})

describe("staged manual ownership", () => {
  test.each(["unchanged", "empty", "reference-only", "skill-only", "extra", "changed", "link"])("a found skill directory is compared with the packaged skill from its present bytes only: %s", change => {
    const fx = fixture()
    nodeFs.cpSync(join(fx.corpus, "skill"), join(fx.config, "skill"), { recursive: true })
    const found = item(scan(fx), "skill/demo/")
    const staged = join(fx.config, ".corvus-ai-migration/skill/demo")
    nodeFs.mkdirSync(dirname(staged), { recursive: true })
    nodeFs.renameSync(found.path, staged)
    if (change === "skill-only") nodeFs.rmSync(join(staged, "reference"), { recursive: true })
    else if (change !== "unchanged") nodeFs.unlinkSync(join(staged, "SKILL.md"))
    if (change === "empty") nodeFs.rmSync(join(staged, "reference"), { recursive: true })
    if (change === "extra") put(staged, "user.txt", "user data")
    if (change === "changed") put(staged, "reference/details.md", "detailX")
    if (change === "link") {
      nodeFs.unlinkSync(join(staged, "reference/details.md"))
      nodeFs.symlinkSync(join(fx.corpus, "skill/demo/reference/details.md"), join(staged, "reference/details.md"))
    }
    const before = snapshot(fx.root)
    const { fs, calls } = wrapped()
    const expected = change === "unchanged" ? "identical" : ["empty", "reference-only", "skill-only"].includes(change) ? "partial" : "differs"
    expect(comparePackagedItems([{ label: "skill/demo/", path: staged }, { label: "skills/demo", path: staged }], { corpusRoot: fx.corpus, fs })).toEqual([expected, expected])
    expect(verifyManualInstallItem(found, staged, { corpusRoot: fx.corpus, fs })).toBe(change === "unchanged")
    expect(calls.filter(call => mutators.has(call.method))).toEqual([])
    expect(snapshot(fx.root)).toEqual(before)
  })

  test("found entries are compared by location and name, and nothing outside the packaged names counts as packaged", () => {
    const fx = fixture()
    const same = put(fx.root, "found/agents/beta.md", "beta")
    const edited = put(fx.root, "found/agent/beta.md", "beta, edited")
    const foreign = put(fx.root, "found/agent/mine.md", "beta")
    const record = put(fx.root, "found/manifest.json", "{}")
    nodeFs.mkdirSync(join(fx.root, "found/command/alpha.md"), { recursive: true })
    const before = snapshot(fx.root)
    const { fs, calls } = wrapped()
    const found = [
      { label: "agents/beta.md", path: same }, { label: "agent/beta.md", path: edited }, { label: "agent/mine.md", path: foreign },
      { label: "manifest.json", path: record }, { label: "command/alpha.md/", path: join(fx.root, "found/command/alpha.md") },
      { label: "agent/beta.md/extra", path: same }, { label: "plugins/beta.md", path: same }, { label: "agent", path: same },
      { label: "agent/beta.md", path: join(fx.root, "found/missing") },
    ]
    expect(comparePackagedItems(found, { corpusRoot: fx.corpus, fs })).toEqual(
      ["identical", "differs", "not-packaged", "not-packaged", "differs", "not-packaged", "not-packaged", "not-packaged", "unreadable"])
    expect(comparePackagedItems(found, { corpusRoot: join(fx.root, "no-corpus"), fs })).toEqual(
      ["unverifiable", "unverifiable", "unverifiable", "not-packaged", "unverifiable", "not-packaged", "not-packaged", "not-packaged", "unverifiable"])
    expect(calls.filter(call => mutators.has(call.method))).toEqual([])
    expect(snapshot(fx.root)).toEqual(before)
  })

  test.each(["reference-only", "skill-only", "empty"])("live incomplete copies are differing and selected only by separate consent: %s", remaining => {
    const fx = fixture()
    nodeFs.mkdirSync(join(fx.config, "skill/demo"), { recursive: true })
    if (remaining === "skill-only") put(fx.config, "skill/demo/SKILL.md", "demo")
    if (remaining === "reference-only") put(fx.config, "skill/demo/reference/details.md", "details")
    const result = scan(fx)
    const found = item(result, "skill/demo/")
    expect(found.class).toBe("differing")
    expect(found.reason).toBe("incomplete-copy")
    expect(found.packagedName).toBe("demo")
    expect(selectManualInstallItems(result)).toEqual([])
    expect(selectManualInstallItems(result, { differing: false })).toEqual([])
    expect(selectManualInstallItems(result, { differing: true })).toEqual([found])
    for (const answer of ["no", undefined]) expect(selectManualInstallItems(result, { differing: secondConsent({ inputTTY: true, outputTTY: true, answer }) })).toEqual([])
    expect(retainedManualInstallItems(result)).toEqual([found])
    expect(retainedManualInstallItems(result, { differing: false })).toEqual([found])
    expect(retainedManualInstallItems(result, { differing: true })).toEqual([])
    const staged = join(fx.config, ".corvus-ai-migration/skill/demo")
    nodeFs.mkdirSync(dirname(staged), { recursive: true })
    nodeFs.renameSync(found.path, staged)
    const before = snapshot(fx.root)
    expect(verifyManualInstallItem({ ...found, class: "owned-copy" }, staged, { corpusRoot: fx.corpus })).toBe(false)
    expect(verifyManualInstallItem(found, staged, { corpusRoot: fx.corpus })).toBe(true)
    expect(snapshot(fx.root)).toEqual(before)
  })
  test.each([false, true])("rechecks a staged file against its packaged bytes: edited=%j", edited => {
    const fx = fixture()
    const original = put(fx.config, "agent/beta.md", "beta")
    const found = item(scan(fx), "agent/beta.md")
    const staged = join(fx.config, ".corvus-ai-migration/agent/beta.md")
    nodeFs.mkdirSync(dirname(staged), { recursive: true })
    nodeFs.renameSync(original, staged)
    if (edited) nodeFs.writeFileSync(staged, "user-edit")
    const before = snapshot(fx.root)
    const { fs, calls } = wrapped()
    expect(verifyManualInstallItem(found, staged, { corpusRoot: fx.corpus, fs })).toBe(!edited)
    expect(calls.filter(call => mutators.has(call.method))).toEqual([])
    expect(snapshot(fx.root)).toEqual(before)
  })

  test.each(["unchanged", "edited-file", "extra-file", "inner-link", "missing-file", "non-regular"])("rechecks the entire staged skill tree: %s", change => {
    const fx = fixture()
    nodeFs.cpSync(join(fx.corpus, "skill"), join(fx.config, "skill"), { recursive: true })
    const found = item(scan(fx), "skill/demo/")
    const staged = join(fx.config, ".corvus-ai-migration/skill/demo")
    nodeFs.mkdirSync(dirname(staged), { recursive: true })
    nodeFs.renameSync(found.path, staged)
    const nested = join(staged, "reference/details.md")
    if (change === "edited-file") nodeFs.writeFileSync(nested, "changed")
    if (change === "extra-file") put(staged, "extra", "extra")
    if (change === "inner-link" || change === "missing-file") nodeFs.unlinkSync(nested)
    if (change === "inner-link") nodeFs.symlinkSync(join(fx.corpus, "skill/demo/reference/details.md"), nested)
    const { fs: base, calls } = wrapped()
    const fs = new Proxy(base, { get(target, method: keyof Facade) {
      if (method !== "lstatSync" || change !== "non-regular") return target[method]
      return (...args: unknown[]) => {
        const stat = Reflect.apply(target[method], target, args)
        return args[0] === nested ? new Proxy(stat, { get(value, key) {
          return ["isFile", "isDirectory", "isSymbolicLink"].includes(String(key)) ? () => false : Reflect.get(value, key)
        } }) : stat
      }
    } })
    const before = snapshot(fx.root)
    expect(verifyManualInstallItem(found, staged, { corpusRoot: fx.corpus, fs })).toBe(change === "unchanged")
    expect(calls.filter(call => mutators.has(call.method))).toEqual([])
    expect(snapshot(fx.root)).toEqual(before)
  })

  test.each(["unchanged", "retargeted", "changed-checkout", "changed-metadata"])("rechecks a staged relative location link using its original location: %s", change => {
    const fx = fixture()
    nodeFs.symlinkSync("../checkout/agent", join(fx.config, "agent"))
    const found = item(scan(fx), "agent/")
    const staged = join(fx.config, ".corvus-ai-migration/agent")
    nodeFs.mkdirSync(dirname(staged))
    nodeFs.renameSync(found.path, staged)
    if (change === "retargeted") { nodeFs.unlinkSync(staged); nodeFs.symlinkSync("../corpus/agent", staged) }
    if (change === "changed-checkout") {
      nodeFs.renameSync(join(fx.checkout, "agent"), join(fx.checkout, "old-agent"))
      nodeFs.symlinkSync(join(fx.corpus, "agent"), join(fx.checkout, "agent"))
    }
    if (change === "changed-metadata") put(fx.checkout, "package.json", '{"name":"other"}')
    const before = snapshot(fx.root)
    expect(verifyManualInstallItem(found, staged, { corpusRoot: fx.corpus })).toBe(change === "unchanged")
    expect(snapshot(fx.root)).toEqual(before)
  })

  test("separately consented differing items require no corpus comparison", () => {
    const fx = fixture()
    put(fx.config, "agent/beta.md", "user version")
    const found = item(scan(fx), "agent/beta.md")
    const { fs, calls } = wrapped(() => { throw new Error("unexpected read") })
    const before = snapshot(fx.root)
    expect(verifyManualInstallItem(found, found.path, { corpusRoot: fx.corpus, fs })).toBe(true)
    expect(calls).toEqual([])
    expect(snapshot(fx.root)).toEqual(before)
  })

  test("an unreadable packaged corpus cannot verify a staged copy", () => {
    const fx = fixture()
    put(fx.config, "agent/beta.md", "beta")
    const found = item(scan(fx), "agent/beta.md")
    nodeFs.rmSync(join(fx.corpus, "skill"), { recursive: true })
    const before = snapshot(fx.root)
    expect(verifyManualInstallItem(found, found.path, { corpusRoot: fx.corpus })).toBe(false)
    expect(snapshot(fx.root)).toEqual(before)
  })
})

function put(root: string, label: string, bytes: string | Buffer) {
  const path = join(root, label)
  nodeFs.mkdirSync(dirname(path), { recursive: true })
  nodeFs.writeFileSync(path, bytes)
  return path
}

function fixture() {
  const root = nodeFs.realpathSync(nodeFs.mkdtempSync(join(tmpdir(), "manual-install-")))
  roots.push(root)
  const corpus = join(root, "corpus")
  put(corpus, "agent/alpha.md", Buffer.from([0, 255, 10]))
  put(corpus, "agent/beta.md", "beta")
  put(corpus, "command/alpha.md", "command")
  put(corpus, "skill/demo/SKILL.md", "demo")
  put(corpus, "skill/demo/reference/details.md", "details")
  const checkout = join(root, "checkout")
  nodeFs.cpSync(corpus, checkout, { recursive: true })
  put(checkout, "package.json", JSON.stringify({ name: "corvus-ai" }))
  const config = join(root, "config")
  nodeFs.mkdirSync(config)
  return { root, corpus, checkout, config }
}
type Fixture = ReturnType<typeof fixture>

function snapshot(root: string) {
  const entries: { label: string; type: string; bytes?: string; target?: string; mode: number }[] = []
  const visit = (directory: string) => {
    for (const name of nodeFs.readdirSync(directory).sort()) {
      const path = join(directory, name)
      const stat = nodeFs.lstatSync(path)
      const type = stat.isSymbolicLink() ? "link" : stat.isFile() ? "file" : stat.isDirectory() ? "dir" : "other"
      entries.push({ label: relative(root, path), type, mode: stat.mode & 0o7777,
        ...(type === "file" ? { bytes: nodeFs.readFileSync(path).toString("hex") } : {}),
        ...(type === "link" ? { target: nodeFs.readlinkSync(path) } : {}) })
      if (type === "dir") visit(path)
    }
  }
  visit(root)
  return entries
}

function wrapped(before: (method: keyof Facade, args: unknown[]) => void = () => {}) {
  const calls: { method: keyof Facade; args: unknown[] }[] = []
  const fs = new Proxy(fsFacade, { get(target, method: keyof Facade) {
    return (...args: unknown[]) => {
      calls.push({ method, args })
      before(method, args)
      if (mutators.has(method)) throw new Error("unexpected filesystem write")
      return Reflect.apply(target[method], target, args)
    }
  } })
  return { fs, calls }
}

function scan(fx: Fixture, fs?: Facade) {
  const before = snapshot(fx.root)
  const result = scanManualInstall({ configDir: fx.config, corpusRoot: fx.corpus, fs })
  expect(snapshot(fx.root)).toEqual(before)
  return result
}

function item(result: Scan, label: string) {
  const found = result.items.find(entry => entry.label === label)
  expect(Boolean(found)).toBe(true)
  return found!
}

function classification(result: Scan, label: string, expected: string, reason?: string) {
  const found = item(result, label)
  expect(found.class).toBe(expected)
  if (reason) expect(found.reason).toBe(reason)
  const stat = nodeFs.lstatSync(found.path)
  if (["owned-link", "owned-copy", "differing"].includes(expected)) {
    expect(found.identity).toMatchObject({ type: found.type, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs,
      ...(found.type === "link" ? { target: nodeFs.readlinkSync(found.path) } : {}) })
    expect(Array.isArray(found.identity?.files)).toBe(found.type === "dir")
  } else expect("identity" in found).toBe(false)
  expect(found.path).toBe(join(result.root!, label.replace(/\/$/, "")))
  return found
}

describe("manual install ownership", () => {
  test.each(["skill file", "foreign link", "non-regular agent", "dangling link", "unrelated directory"])("exposes packaged-name evidence without changing ownership or removal selection: %s", kind => {
    const fx = fixture()
    let label: string
    if (kind === "skill file") { put(fx.config, "skill/demo.md", "personal skill"); label = "skill/demo.md" }
    else if (kind === "non-regular agent") { nodeFs.mkdirSync(join(fx.config, "agent/alpha.md"), { recursive: true }); label = "agent/alpha.md/" }
    else if (kind === "unrelated directory") { put(fx.config, "skill/zz-a/zz-b/SKILL.md", "personal skill"); label = "skill/zz-a/" }
    else {
      nodeFs.mkdirSync(join(fx.config, "skill"))
      if (kind === "foreign link") { put(fx.root, "foreign/SKILL.md", "personal skill"); nodeFs.symlinkSync(join(fx.root, "foreign"), join(fx.config, "skill/demo")); label = "skill/demo/" }
      else { nodeFs.symlinkSync("missing", join(fx.config, "skill/demo")); label = "skill/demo" }
    }
    const result = scan(fx)
    const found = item(result, label)
    expect(found.class).toBe("not-owned")
    expect(found.packagedName).toBe(kind === "unrelated directory" ? undefined : kind === "non-regular agent" ? "alpha.md" : "demo")
    expect(found.reason).toBe(kind === "dangling link" ? "dangling-link" : kind === "foreign link" ? "unexpected-link-target" : kind === "unrelated directory" ? "name-not-packaged" : "non-regular")
    expect(selectManualInstallItems(result, { differing: true })).toEqual([])
    expect(retainedManualInstallItems(result)).toContain(found)
  })

  test("directory links select only the links and disclose edited and added checkout items", () => {
    const fx = fixture()
    const expected: Record<string, string[]> = {}
    for (const kind of kinds) {
      const edited = kind === "skill" ? "demo/SKILL.md" : "alpha.md"
      put(fx.checkout, `${kind}/${edited}`, "edited")
      put(fx.checkout, `${kind}/${kind === "skill" ? "personal/SKILL.md" : "personal.md"}`, "personal")
      nodeFs.symlinkSync(join(fx.checkout, kind), join(fx.config, kind))
      expected[kind] = kind === "skill" ? ["skill/demo/", "skill/personal/"] : [`${kind}/alpha.md`, `${kind}/personal.md`]
    }
    const { fs, calls } = wrapped((method, args) => {
      if (method === "lstatSync" || method === "readdirSync" || method === "readFileSync") {
        expect(String(args[0]).startsWith(`${fx.config}/agent/`)).toBe(false)
        expect(String(args[0]).startsWith(`${fx.config}/command/`)).toBe(false)
        expect(String(args[0]).startsWith(`${fx.config}/skill/`)).toBe(false)
      }
    })
    const result = scan(fx, fs)
    expect(result.items.length).toBe(3)
    for (const kind of kinds) {
      const found = classification(result, `${kind}/`, "owned-link", "corvus-link")
      expect(found.hidden).toEqual(expected[kind])
      expect(found.hiddenDetails).toEqual(expected[kind]!.map((label, index) => ({ label, packaged: index === 0 })))
      expect(found.checkoutRoot).toBe(fx.checkout)
      expect(found.linkTarget).toBe(join(fx.checkout, kind))
    }
    expect(selectManualInstallItems(result)).toEqual(result.items)
    expect(result.locations.map(entry => entry.class)).toEqual(["owned-link", "owned-link", "owned-link"])
    expect(calls.filter(call => mutators.has(call.method))).toEqual([])
  })

  test("individual file and skill links are classified inside real location directories", () => {
    const fx = fixture()
    for (const kind of kinds) {
      nodeFs.mkdirSync(join(fx.config, kind))
      const name = kind === "skill" ? "demo" : "alpha.md"
      nodeFs.symlinkSync(join(fx.checkout, kind, name), join(fx.config, kind, name))
    }
    const result = scan(fx)
    for (const label of ["agent/alpha.md", "command/alpha.md", "skill/demo/"]) {
      const found = classification(result, label, "owned-link")
      expect(found.hidden).toBe(undefined)
      expect(found.checkoutRoot).toBe(fx.checkout)
      expect(found.type).toBe("link")
    }
  })

  test("unowned location links are reported without inspecting their children", () => {
    const fx = fixture()
    nodeFs.symlinkSync(join(fx.corpus, "agent"), join(fx.config, "agent"))
    const { fs, calls } = wrapped((method, args) => {
      if (method === "readdirSync" && args[0] === join(fx.corpus, "agent")) return
      expect(String(args[0]).startsWith(`${fx.config}/agent/`)).toBe(false)
    })
    const result = scan(fx, fs)
    expect(result.items.length).toBe(1)
    classification(result, "agent/", "not-owned", "unverified-checkout")
    expect(calls.filter(call => call.method === "readdirSync" && call.args[0] === join(fx.config, "agent"))).toEqual([])
  })

  test("links elsewhere and dangling links remain unowned", () => {
    const fx = fixture()
    nodeFs.mkdirSync(join(fx.config, "agent"))
    nodeFs.symlinkSync(join(fx.corpus, "agent/alpha.md"), join(fx.config, "agent/alpha.md"))
    nodeFs.symlinkSync(join(fx.root, "absent"), join(fx.config, "agent/beta.md"))
    const result = scan(fx)
    classification(result, "agent/alpha.md", "not-owned", "unverified-checkout")
    classification(result, "agent/beta.md", "not-owned", "dangling-link")
    expect(selectManualInstallItems(result, { differing: true })).toEqual([])
  })

  for (const manifest of ["other-name", "invalid-json", "symlink", "missing"]) {
    test(`a checkout with ${manifest} package metadata does not prove link ownership`, () => {
      const fx = fixture()
      const path = join(fx.checkout, "package.json")
      if (manifest === "other-name") put(fx.checkout, "package.json", '{"name":"other"}')
      if (manifest === "invalid-json") put(fx.checkout, "package.json", "{")
      if (manifest === "missing" || manifest === "symlink") nodeFs.unlinkSync(path)
      if (manifest === "symlink") {
        put(fx.checkout, "metadata.json", '{"name":"corvus-ai"}')
        nodeFs.symlinkSync("metadata.json", path)
      }
      nodeFs.symlinkSync(join(fx.checkout, "agent"), join(fx.config, "agent"))
      classification(scan(fx), "agent/", "not-owned", "unverified-checkout")
    })
  }

  test("link ownership requires the matching kind and name at the package boundary", () => {
    const fx = fixture()
    nodeFs.mkdirSync(join(fx.config, "agent"))
    nodeFs.symlinkSync(join(fx.checkout, "command/alpha.md"), join(fx.config, "agent/alpha.md"))
    nodeFs.symlinkSync(join(fx.checkout, "agent/alpha.md"), join(fx.config, "agent/beta.md"))
    const result = scan(fx)
    classification(result, "agent/alpha.md", "not-owned", "unexpected-link-target")
    classification(result, "agent/beta.md", "not-owned", "unexpected-link-target")
  })

  test("checkout metadata is checked at the kind directory's parent only", () => {
    const fx = fixture()
    put(fx.checkout, "nested/agent/alpha.md", "nested")
    put(fx.checkout, "agent/personal.md", "personal")
    nodeFs.mkdirSync(join(fx.config, "agent"))
    nodeFs.symlinkSync(join(fx.checkout, "nested/agent/alpha.md"), join(fx.config, "agent/alpha.md"))
    nodeFs.symlinkSync(join(fx.checkout, "agent/personal.md"), join(fx.config, "agent/personal.md"))
    const result = scan(fx)
    classification(result, "agent/alpha.md", "not-owned", "unverified-checkout")
    classification(result, "agent/personal.md", "not-owned", "name-not-packaged")
  })

  test("identical binary files and nested skills are owned copies", () => {
    const fx = fixture()
    for (const kind of kinds) nodeFs.cpSync(join(fx.corpus, kind), join(fx.config, kind), { recursive: true })
    const result = scan(fx)
    expect(result.items.length).toBe(4)
    for (const label of ["agent/alpha.md", "agent/beta.md", "command/alpha.md", "skill/demo/"]) classification(result, label, "owned-copy", "identical-copy")
    expect(retainedManualInstallItems(result)).toEqual([])
  })

  test("edited copies and same-named user files are differing items", () => {
    const fx = fixture()
    put(fx.config, "agent/alpha.md", Buffer.from([0, 254, 10]))
    put(fx.config, "agent/beta.md", "a user's prompt")
    const result = scan(fx)
    classification(result, "agent/alpha.md", "differing", "content-differs")
    classification(result, "agent/beta.md", "differing", "content-differs")
  })

  for (const change of ["extra-file", "missing-file", "inner-link", "edited-file", "extra-directory", "wrong-type"]) {
    test(`a skill with an ${change} remains a differing item`, () => {
      const fx = fixture()
      const skill = join(fx.config, "skill/demo")
      nodeFs.mkdirSync(dirname(skill))
      nodeFs.cpSync(join(fx.corpus, "skill/demo"), skill, { recursive: true })
      if (change === "extra-file") put(skill, "extra.md", "extra")
      if (change === "missing-file") nodeFs.unlinkSync(join(skill, "reference/details.md"))
      if (change === "inner-link") {
        nodeFs.unlinkSync(join(skill, "reference/details.md"))
        nodeFs.symlinkSync(join(fx.corpus, "skill/demo/reference/details.md"), join(skill, "reference/details.md"))
      }
      if (change === "edited-file") put(skill, "reference/details.md", "changed")
      if (change === "extra-directory") nodeFs.mkdirSync(join(skill, "extra"))
      if (change === "wrong-type") { nodeFs.unlinkSync(join(skill, "SKILL.md")); nodeFs.mkdirSync(join(skill, "SKILL.md")) }
      classification(scan(fx), "skill/demo/", "differing", change === "missing-file" ? "incomplete-copy" : "content-differs")
    })
  }

  test("singular and plural locations are scanned together", () => {
    const fx = fixture()
    for (const kind of kinds) {
      for (const location of [kind, `${kind}s`]) nodeFs.cpSync(join(fx.corpus, kind), join(fx.config, location), { recursive: true })
    }
    const result = scan(fx)
    expect(result.locations.map(entry => entry.label)).toEqual(["agent/", "agents/", "command/", "commands/", "skill/", "skills/"])
    expect(result.items.length).toBe(8)
    expect(result.items.every(entry => entry.class === "owned-copy")).toBe(true)
  })

  for (const content of ["I use corvus sometimes", "Personal instructions"]) {
    test(`an instructions file containing ${content.includes("corvus") ? "the package name" : "only personal text"} is only mentioned`, () => {
      const fx = fixture()
      put(fx.config, "AGENTS.md", content)
      const result = scan(fx)
      expect(result.items).toEqual([])
      expect(result.mentions.map(entry => [entry.label, entry.class, entry.reason])).toEqual([["AGENTS.md", "mention", "agents-document"]])
      expect(selectManualInstallItems(result, { differing: true })).toEqual([])
      expect(retainedManualInstallItems(result)).toEqual(result.mentions)
    })
  }

  test("linked instructions are mentioned without reading their contents", () => {
    const fx = fixture()
    nodeFs.symlinkSync(join(fx.root, "absent"), join(fx.config, "AGENTS.md"))
    const result = scan(fx)
    expect(result.mentions.map(entry => [entry.type, entry.class])).toEqual([["link", "mention"]])
    expect(selectManualInstallItems(result, { differing: true })).toEqual([])
  })

  test("unrelated names and unsupported entries are kept", () => {
    const fx = fixture()
    put(fx.config, "agent/personal.md", "personal")
    put(fx.config, "agent/notes.txt", "notes")
    put(fx.config, "skill/personal/SKILL.md", "personal")
    put(fx.config, "skill/file", "file")
    nodeFs.mkdirSync(join(fx.config, "agent/alpha.md"))
    const result = scan(fx)
    classification(result, "agent/personal.md", "not-owned", "name-not-packaged")
    classification(result, "agent/notes.txt", "not-owned", "unsupported-entry")
    classification(result, "agent/alpha.md/", "not-owned", "non-regular")
    classification(result, "skill/personal/", "not-owned", "name-not-packaged")
    classification(result, "skill/file", "not-owned", "non-regular")
    expect(selectManualInstallItems(result, { differing: true })).toEqual([])
  })

  for (const kind of kinds) {
    test(`a missing packaged ${kind} directory keeps copies and checkout links`, () => {
      const fx = fixture()
      nodeFs.cpSync(join(fx.corpus, "agent"), join(fx.config, "agent"), { recursive: true })
      nodeFs.symlinkSync(join(fx.checkout, "skill"), join(fx.config, "skills"))
      nodeFs.rmSync(join(fx.corpus, kind), { recursive: true })
      const result = scan(fx)
      expect(result.corpus.status).toBe("unreadable")
      expect(result.corpus.reason).toBe("corpus-missing")
      expect(result.corpus.path).toBe(join(fx.corpus, kind))
      expect(result.items.every(entry => entry.class === "not-owned" && entry.reason === "corpus-missing")).toBe(true)
      expect(result.items.length).toBe(3)
      expect(selectManualInstallItems(result, { differing: true })).toEqual([])
    })
  }

  for (const failure of ["file", "link", "read-error", "list-error", "inner-link"]) {
    test(`a packaged corpus with a ${failure} is unreadable`, () => {
      const fx = fixture()
      nodeFs.symlinkSync(join(fx.checkout, "agent"), join(fx.config, "agent"))
      if (failure === "file" || failure === "link") {
        nodeFs.rmSync(join(fx.corpus, "command"), { recursive: true })
        if (failure === "file") put(fx.corpus, "command", "file")
        else nodeFs.symlinkSync(join(fx.checkout, "command"), join(fx.corpus, "command"))
      }
      if (failure === "inner-link") nodeFs.symlinkSync("SKILL.md", join(fx.corpus, "skill/demo/extra"))
      const { fs } = wrapped((method, args) => {
        if ((failure === "read-error" && method === "readFileSync" && args[0] === join(fx.corpus, "agent/alpha.md")) ||
          (failure === "list-error" && method === "readdirSync" && args[0] === join(fx.corpus, "skill"))) throw Object.assign(new Error("private contents"), { code: "EACCES" })
      })
      const result = scan(fx, fs)
      expect(result.corpus.status).toBe("unreadable")
      expect(result.corpus.reason).toBe(failure === "file" || failure === "link" ? "corpus-not-directory" : failure === "inner-link" ? "corpus-invalid-entry" : "corpus-unreadable")
      expect(result.items.every(entry => entry.class === "not-owned")).toBe(true)
      expect(selectManualInstallItems(result, { differing: true })).toEqual([])
      expect(JSON.stringify(result).includes("private contents")).toBe(false)
    })
  }

  test("a symlinked config directory supplies the trusted physical root", () => {
    const fx = fixture()
    put(fx.config, "agent/beta.md", "beta")
    const alias = join(fx.root, "config-alias")
    nodeFs.symlinkSync(fx.config, alias)
    const result = scan({ ...fx, config: alias })
    expect(result.root).toBe(fx.config)
    classification(result, "agent/beta.md", "owned-copy")
  })

  for (const point of ["item-read", "item-stat", "location-list", "location-stat", "skill-read", "link-read", "hidden-read"]) {
    test(`an unreadable ${point} is kept with a structured failure`, () => {
      const fx = fixture()
      nodeFs.cpSync(join(fx.corpus, "agent"), join(fx.config, "agent"), { recursive: true })
      nodeFs.cpSync(join(fx.corpus, "skill"), join(fx.config, "skill"), { recursive: true })
      if (point === "link-read") { nodeFs.unlinkSync(join(fx.config, "agent/alpha.md")); nodeFs.symlinkSync(join(fx.checkout, "agent/alpha.md"), join(fx.config, "agent/alpha.md")) }
      if (point === "hidden-read") nodeFs.symlinkSync(join(fx.checkout, "command"), join(fx.config, "command"))
      const method = point === "item-stat" || point === "location-stat" ? "lstatSync" : point === "location-list" ? "readdirSync" : point === "link-read" ? "readlinkSync" : "readFileSync"
      const path = point === "location-stat" || point === "location-list" ? join(fx.config, "agent") : point === "skill-read" ? join(fx.config, "skill/demo/SKILL.md") : point === "hidden-read" ? join(fx.checkout, "command/alpha.md") : join(fx.config, "agent/alpha.md")
      const { fs } = wrapped((called, args) => { if (called === method && args[0] === path) throw Object.assign(new Error("private contents"), { code: "EACCES" }) })
      const result = scan(fx, fs)
      const label = point === "location-stat" ? "agent" : point === "location-list" ? "agent/" : point === "skill-read" ? "skill/demo/" : point === "hidden-read" ? "command/" : "agent/alpha.md"
      const found = item(result, label)
      expect(found.class).toBe("not-owned")
      expect(found.reason).toBe("unreadable")
      expect(found.code).toBe("EACCES")
      expect(JSON.stringify(result).includes("private contents")).toBe(false)
      if (point === "item-stat" || point === "location-stat") expect("identity" in found).toBe(false)
    })
  }

  test("an owned item whose identity cannot be read after it was classified is kept instead of selected", () => {
    const fx = fixture()
    nodeFs.cpSync(join(fx.corpus, "agent"), join(fx.config, "agent"), { recursive: true })
    const path = join(fx.config, "agent/beta.md")
    let looked = 0
    const { fs } = wrapped((called, args) => {
      if (called === "lstatSync" && args[0] === path && ++looked === 2) throw Object.assign(new Error("private contents"), { code: "EACCES" })
    })
    const result = scan(fx, fs)
    expect(looked).toBe(2)
    expect(item(result, "agent/beta.md")).toMatchObject({ class: "not-owned", reason: "unreadable", code: "EACCES" })
    expect(selectManualInstallItems(result).map(found => found.label)).toEqual(["agent/alpha.md"])
  })

  test("an unchanged copy, a verified link and an edited copy each offer their own proof, and other items offer none", () => {
    const fx = fixture()
    nodeFs.cpSync(join(fx.corpus, "skill"), join(fx.config, "skill"), { recursive: true })
    put(fx.config, "agent/beta.md", "edited")
    put(fx.config, "agent/mine.md", "personal")
    nodeFs.symlinkSync(join(fx.checkout, "agent/alpha.md"), join(fx.config, "agent/alpha.md"))
    const result = scan(fx)
    const proof = (label: string) => proveManualInstallItem(item(result, label), { corpusRoot: fx.corpus })
    const copy = proof("skill/demo/")!
    expect(copy).toMatchObject({ kind: "corpus", identity: item(result, "skill/demo/").identity! })
    expect(copy.identity?.files?.map(file => file.path)).toEqual(["SKILL.md", "reference", "reference/details.md"])
    expect(copy.verify!(join(fx.config, "skill/demo"))).toBe(true)
    put(fx.config, "skill/demo/SKILL.md", "DEMO")
    expect(copy.verify!(join(fx.config, "skill/demo"))).toBe(false)
    const linked = proof("agent/alpha.md")!
    expect(linked).toMatchObject({ kind: "link", identity: { type: "link", target: join(fx.checkout, "agent/alpha.md") } })
    expect(linked.verify!(join(fx.config, "agent/alpha.md"))).toBe(true)
    expect(Object.keys(proof("agent/beta.md")!).sort()).toEqual(["identity", "kind"])
    expect(proof("agent/beta.md")).toMatchObject({ kind: "consent", identity: { type: "file", size: 6 } })
    expect(proof("agent/mine.md")).toBeUndefined()
  })

  test("listed location directories carry the identity the scan read, and a location that is a link carries none", () => {
    const fx = fixture()
    nodeFs.cpSync(join(fx.corpus, "agent"), join(fx.config, "agents"), { recursive: true })
    nodeFs.symlinkSync(join(fx.checkout, "skill"), join(fx.config, "skill"))
    const result = scan(fx)
    const stat = nodeFs.lstatSync(join(fx.config, "agents"))
    expect(result.locations).toEqual([
      { label: "agents/", type: "dir", class: "container", path: join(fx.config, "agents"), identity: { type: "dir", dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs } },
      { label: "skill/", type: "link", class: "owned-link", reason: "corvus-link" },
    ])
  })

  test("different file sizes are rejected without reading candidate bytes", () => {
    const fx = fixture()
    put(fx.config, "agent/alpha.md", "longer")
    nodeFs.cpSync(join(fx.corpus, "skill"), join(fx.config, "skill"), { recursive: true })
    put(fx.config, "skill/demo/SKILL.md", "much longer")
    const { fs } = wrapped((method, args) => {
      if (method === "readFileSync" && (args[0] === join(fx.config, "agent/alpha.md") || args[0] === join(fx.config, "skill/demo/SKILL.md"))) throw new Error("unexpected byte read")
    })
    const result = scan(fx, fs)
    classification(result, "agent/alpha.md", "differing")
    classification(result, "skill/demo/", "differing")
  })

  test("consent selects differing items separately and keeps mentions and unrelated items", () => {
    const fx = fixture()
    put(fx.config, "agent/beta.md", "beta")
    put(fx.config, "agent/alpha.md", "edited")
    put(fx.config, "agent/personal.md", "personal")
    put(fx.config, "AGENTS.md", "corvus")
    nodeFs.symlinkSync(join(fx.checkout, "command"), join(fx.config, "command"))
    const result = scan(fx)
    const before = JSON.stringify(result)
    for (const differing of [false, true]) {
      expect(selectManualInstallItems(result, { differing }).map(entry => entry.label)).toEqual(differing ? ["agent/alpha.md", "agent/beta.md", "command/"] : ["agent/beta.md", "command/"])
      expect(retainedManualInstallItems(result, { differing }).map(entry => entry.label)).toEqual(differing ? ["agent/personal.md", "AGENTS.md"] : ["agent/alpha.md", "agent/personal.md", "AGENTS.md"])
    }
    expect(JSON.stringify(result)).toBe(before)
  })

  test("the packaged repository inventory includes every nested regular file", () => {
    const fx = fixture()
    for (const kind of kinds) nodeFs.cpSync(join(REPO, kind), join(fx.config, kind), { recursive: true })
    const before = snapshot(fx.root)
    const { fs, calls } = wrapped()
    const result = scanManualInstall({ configDir: fx.config, corpusRoot: REPO, fs })
    expect(result.corpus.status).toBe("readable")
    expect(result.items.length).toBe(41)
    expect(result.items.every(entry => entry.class === "owned-copy")).toBe(true)
    expect(item(result, "skill/corvus-phase-4/").class).toBe("owned-copy")
    expect(scanManualInstall({ configDir: fx.config }).items.map(entry => [entry.label, entry.class])).toEqual(result.items.map(entry => [entry.label, entry.class]))
    expect(calls.filter(call => mutators.has(call.method))).toEqual([])
    expect(snapshot(fx.root)).toEqual(before)
  })

  test("absent and non-directory roots return structured results", () => {
    const fx = fixture()
    const absent = scan({ ...fx, config: join(fx.root, "absent") })
    expect([absent.root, absent.rootStatus, absent.reason]).toEqual([null, "absent", "root-absent"])
    expect(absent.items).toEqual([])
    const path = put(fx.root, "file", "contents")
    const invalid = scan({ ...fx, config: path })
    expect([invalid.rootStatus, invalid.reason]).toEqual(["unreadable", "root-not-directory"])
    expect(selectManualInstallItems(invalid)).toEqual([])
  })

  test("root read errors and non-directory locations are kept as structured results", () => {
    const fx = fixture()
    const { fs } = wrapped((method, args) => {
      if (method === "realpathSync" && args[0] === fx.config) throw Object.assign(new Error("private contents"), { code: "EACCES" })
    })
    const unreadable = scan(fx, fs)
    expect([unreadable.root, unreadable.rootStatus, unreadable.reason, unreadable.code]).toEqual([null, "unreadable", "root-unreadable", "EACCES"])
    expect(unreadable.items).toEqual([])
    put(fx.config, "agent", "not a directory")
    classification(scan(fx), "agent", "not-owned", "non-regular")
  })

  test("non-regular entries inside a skill make the skill differing", () => {
    const fx = fixture()
    nodeFs.cpSync(join(fx.corpus, "skill"), join(fx.config, "skill"), { recursive: true })
    const path = join(fx.config, "skill/demo/reference/details.md")
    const { fs: base } = wrapped()
    const fs = new Proxy(base, { get(target, method: keyof Facade) {
      if (method !== "lstatSync") return target[method]
      return (...args: unknown[]) => {
        const stat = Reflect.apply(target[method], target, args)
        if (args[0] !== path) return stat
        return new Proxy(stat, { get(value, key) {
          return key === "isFile" || key === "isDirectory" || key === "isSymbolicLink" ? () => false : Reflect.get(value, key)
        } })
      }
    } })
    classification(scan(fx, fs), "skill/demo/", "differing", "content-differs")
  })

  test("special entries are classified from metadata rather than canonicalized or read", () => {
    const fx = fixture()
    const path = put(fx.config, "agent/alpha.md", "special")
    const alias = join(fx.config, "agent/beta.md")
    nodeFs.symlinkSync(path, alias)
    const { fs: base, calls } = wrapped((method, args) => {
      if ((method === "realpathSync" || method === "readFileSync") && (args[0] === path || args[0] === alias)) throw new Error("unexpected special-file access")
    })
    const fs = new Proxy(base, { get(target, method: keyof Facade) {
      if (method !== "lstatSync" && method !== "statSync") return target[method]
      return (...args: unknown[]) => {
        const stat = Reflect.apply(target[method], target, args)
        if (args[0] !== path && !(args[0] === alias && method === "statSync")) return stat
        return new Proxy(stat, { get(value, key) {
          return key === "isFile" || key === "isDirectory" || key === "isSymbolicLink" ? () => false : Reflect.get(value, key)
        } })
      }
    } })
    const result = scan(fx, fs)
    classification(result, "agent/alpha.md", "not-owned", "non-regular")
    classification(result, "agent/beta.md", "not-owned", "non-regular")
    expect(calls.filter(call => call.method === "readFileSync" && call.args[0] === path)).toEqual([])
  })
})
