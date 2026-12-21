import { afterEach, describe, expect, test } from "bun:test"
import * as nodeFs from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"

const BIN = resolve(import.meta.dir, "../../bin")
const load = async <T>(name: string): Promise<T> => (await import(pathToFileURL(join(BIN, name)).href)) as T
type Facade = Pick<typeof nodeFs, "lstatSync" | "statSync" | "fstatSync" | "readlinkSync" | "realpathSync" |
  "readFileSync" | "readdirSync" | "openSync" | "writeSync" | "fsyncSync" | "closeSync" |
  "renameSync" | "unlinkSync" | "mkdirSync" | "rmdirSync" | "ftruncateSync">
interface Failure { step: string; path: string; code: string }
interface Identity { type: string; dev: number; ino: number; size: number; mtimeMs: number; target?: string; files?: { path: string }[] }
interface Proof { kind: string; identity: Identity; verify?: (path: string) => unknown }
interface Item {
  path: string
  type: "link" | "file" | "dir"
  proof: Proof
  class?: string
  location?: string
  name?: string
  label?: string
  identity?: Identity
}
interface Directory { path: string; identity: Identity }
interface Gate { doubts: readonly unknown[]; covers(path: string): unknown; remove(path: string, proof: Proof): unknown; move(from: string, to: string, proof: Proof): unknown }
interface GateInputs {
  configDir: string; documents?: { path: string; global: boolean }[]; plugins?: { spec: string; from: string }[]
  plan?: { links?: string[]; directories?: string[] }; fs?: Facade
}
interface Replacement { path: string; expected: Buffer | null; next: Buffer }
type Commit = (requests: Replacement[], options: { fs: Facade; gate?: Gate }) => { committed: boolean; changed?: boolean; remaining?: string[]; restored?: string[]; backups?: string[]; failure?: Failure }
interface EntryResult { original: string; staged: string; action: "purged" | "restored" | "kept"; reason?: string }
interface Result {
  outcome: "committed" | "restored" | "partial" | "refused"
  failure?: Failure
  moved: string[]
  leftovers: string[]
  emptiedParents: string[]
  entries: EntryResult[]
  remaining: string[]
  restoredConfigs: string[]
  backups: string[]
}
interface FoundEntry { label: string; path: string; type: "file" | "dir" | "link" | "special" | "unreadable"; linkTarget?: string; files?: number; code?: string }
interface Folder { path: string; state: "absent" | "unknown" | "not-directory" | "unreadable" | "listed"; code?: string; type?: string; linkTarget?: string; entries?: FoundEntry[]; shaped?: boolean }
interface Options { configDir: string; items: Item[]; replacements: Replacement[]; directories?: Directory[]; gate?: Gate; commit?: Commit; fs?: Facade }
interface Module {
  stageAndCommit(options: Options): Result
  inspectMigrationFolder(configDir: string, fs?: Facade): Folder
}
const { fsFacade } = await load<{ fsFacade: Facade }>("fs-facade.mjs")
const { commitReplacements } = await load<{ commitReplacements: Commit }>("config-commit.mjs")
const { proveManualInstallItem, scanManualInstall } = await load<{
  proveManualInstallItem(item: Omit<Item, "proof">, options: { corpusRoot: string }): Proof
  scanManualInstall(options: { configDir: string; corpusRoot: string }): { items: Omit<Item, "proof">[] }
}>("manual-install.mjs")
const { capture, createOwnershipGate } = await load<{
  capture(path: string, options?: { files?: boolean }): Identity
  createOwnershipGate(inputs: GateInputs): Gate
}>("ownership-gate.mjs")
const { stageAndCommit, inspectMigrationFolder } = await load<Module>("migration-transaction.mjs")
const roots: string[] = []
const original = Buffer.from("original-private\0\xff", "binary")
const next = Buffer.from("replacement-private\0\xfe", "binary")
const stagingName = ".corvus-ai-migration"
const confirmed = (path: string): Proof => ({ kind: "consent", identity: capture(path, { files: true }) })
const entry = (path: string, type: Item["type"]): Item => ({ path, type, proof: confirmed(path) })
const mutators = new Set<keyof Facade>(["openSync", "writeSync", "fsyncSync", "ftruncateSync", "closeSync", "renameSync", "unlinkSync", "mkdirSync", "rmdirSync"])
let building = false

afterEach(() => { for (const root of roots.splice(0)) nodeFs.rmSync(root, { recursive: true, force: true }) })

interface SnapshotEntry { path: string; type: string; mode: number; bytes?: string; target?: string }
function snapshot(root: string): SnapshotEntry[] {
  const result: SnapshotEntry[] = []
  const visit = (directory: string) => {
    for (const name of nodeFs.readdirSync(directory).sort()) {
      const path = join(directory, name)
      const stat = nodeFs.lstatSync(path)
      const type = stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "dir" : "file"
      result.push({ path: relative(root, path), type, mode: stat.mode & 0o7777,
        ...(type === "file" ? { bytes: nodeFs.readFileSync(path).toString("hex") } : {}),
        ...(type === "link" ? { target: nodeFs.readlinkSync(path) } : {}) })
      if (type === "dir") visit(path)
    }
  }
  visit(root)
  return result
}

function fixture(count = 2) {
  const root = nodeFs.realpathSync(nodeFs.mkdtempSync(join(tmpdir(), "mt-")))
  roots.push(root)
  const configDir = join(root, "c")
  const checkout = join(root, "checkout")
  for (const name of ["c/agent", "c/commands", "c/skills/deep/nested", "c/empty", "checkout/skill"]) nodeFs.mkdirSync(join(root, name), { recursive: true })
  for (const name of ["checkout/a.md", "checkout/skill/SKILL.md", "c/commands/b.md", "c/skills/deep/SKILL.md", "c/skills/deep/nested/data", "c/agent/user.md"]) nodeFs.writeFileSync(join(root, name), original, { mode: 0o640 })
  nodeFs.symlinkSync("../../checkout/a.md", join(configDir, "agent/a.md"))
  nodeFs.symlinkSync("../checkout/skill", join(configDir, "skill"))
  nodeFs.symlinkSync("../../../../checkout", join(configDir, "skills/deep/nested/escape"))
  const items = [["agent/a.md", "link"], ["commands/b.md", "file"], ["skills/deep", "dir"], ["skill", "link"]].map(([name, type]) => entry(join(configDir, name!), type as Item["type"]))
  const directories: Directory[] = ["agent", "commands", "skills"].map(name => ({ path: join(configDir, name), identity: capture(join(configDir, name)) }))
  const replacements: Replacement[] = Array.from({ length: count }, (_, index) => {
    const path = join(configDir, index === 0 ? "opencode.json" : "opencode.jsonc")
    nodeFs.writeFileSync(path, original, { mode: 0o600 })
    return { path, expected: original, next }
  })
  return { root, configDir, checkout, items, replacements, directories, staging: join(configDir, stagingName) }
}
type Fixture = ReturnType<typeof fixture>

function gateFor(f: Fixture, fs: Facade = fsFacade, inputs: Partial<GateInputs> = {}): Gate {
  building = true
  try {
    return createOwnershipGate({ configDir: f.configDir, documents: f.replacements.map(replacement => ({ path: replacement.path, global: true })),
      plan: { links: f.items.filter(item => item.type === "link").map(item => item.path), directories: f.directories.map(directory => directory.path) }, fs, ...inputs })
  } finally { building = false }
}
const transact = (f: Fixture, options: Partial<Options> = {}): Result => stageAndCommit({ ...f, gate: gateFor(f, options.fs), ...options })

function corpusFixture() {
  const f = fixture()
  const corpus = join(f.root, "package")
  for (const path of ["agent", "command", "skill/deep/nested"]) nodeFs.mkdirSync(join(corpus, path), { recursive: true })
  for (const path of ["agent/a.md", "command/b.md", "skill/deep/SKILL.md", "skill/deep/nested/data"]) nodeFs.writeFileSync(join(corpus, path), original)
  nodeFs.mkdirSync(join(f.checkout, "agent"))
  nodeFs.renameSync(join(f.checkout, "a.md"), join(f.checkout, "agent/a.md"))
  nodeFs.writeFileSync(join(f.checkout, "package.json"), JSON.stringify({ name: "corvus-ai" }))
  nodeFs.unlinkSync(f.items[0]!.path)
  nodeFs.symlinkSync("../../checkout/agent/a.md", f.items[0]!.path)
  nodeFs.unlinkSync(join(f.items[2]!.path, "nested/escape"))
  const scanned = scanManualInstall({ configDir: f.configDir, corpusRoot: corpus })
  f.items = f.items.map(item => {
    const observed = scanned.items.find(observed => observed.path === item.path)!
    return { ...observed, proof: proveManualInstallItem(observed, { corpusRoot: corpus }) }
  })
  return { ...f, corpus }
}

interface Call { method: keyof Facade; at: number; args: unknown[]; path: string; afterCommit: boolean }
function wrapped(before: (call: Call) => void = () => {}, committed: () => boolean = () => false) {
  const calls: Call[] = []
  const counts = new Map<keyof Facade, number>()
  const descriptors = new Map<number, string>()
  const fs = new Proxy(fsFacade, { get(target, method: keyof Facade) { return (...args: unknown[]) => {
    if (building) return Reflect.apply(target[method], target, args)
    const at = (counts.get(method) ?? 0) + 1
    counts.set(method, at)
    const path = typeof args[0] === "number" ? descriptors.get(args[0]) ?? "" : String(args[0])
    const call = { method, at, args, path, afterCommit: committed() }
    calls.push(call)
    before(call)
    const result = Reflect.apply(target[method], target, args)
    if (method === "openSync") descriptors.set(Number(result), path)
    if (method === "closeSync") descriptors.delete(Number(args[0]))
    return result
  } } })
  return { fs, calls }
}
const fault = (method: keyof Facade, at: number) => wrapped(call => {
  if (call.method === method && call.at === at) throw Object.assign(new Error("original-private"), { code: "EIO" })
})
const within = (root: string, path: string) => path === root || path.startsWith(`${root}${sep}`)

function expectRestored(f: Fixture, before: SnapshotEntry[], result: Result) {
  expect(result.outcome).toBe("restored")
  expect(result.leftovers).toEqual([])
  expect(snapshot(f.root)).toEqual(before)
  expect(inspectMigrationFolder(f.configDir)).toEqual({ path: f.staging, state: "absent" })
  expect("configs" in result).toBe(false)
  expect(JSON.stringify(result).includes("original-private")).toBe(false)
}
function expectedRemoval(f: Fixture, before: SnapshotEntry[], result: Result, committed = false) {
  const removed = [...result.entries.filter(entry => entry.action === "purged").map(entry => relative(f.root, entry.original)), ...result.emptiedParents.map(path => relative(f.root, path))]
  return before.filter(entry => !removed.some(path => entry.path === path || entry.path.startsWith(`${path}/`))).map(entry =>
    committed && f.replacements.some(replacement => relative(f.root, replacement.path) === entry.path) ? { ...entry, bytes: next.toString("hex") } : entry)
}
const mirrored = (f: Fixture, item: Item) => join(f.staging, relative(f.configDir, item.path))
const subtree = (entries: SnapshotEntry[], path: string) => entries.filter(entry => entry.path === path || entry.path.startsWith(`${path}/`))
  .map(entry => ({ ...entry, path: relative(path, entry.path) }))
const mutations = (calls: Call[]) => calls.filter(call => mutators.has(call.method))

describe("migration transaction", () => {
  test("stages and purges links and nested directories while leaving checkout targets and unrelated items intact", () => {
    const f = fixture()
    const before = snapshot(f.root)
    const checkout = snapshot(f.checkout)
    const result = transact(f)
    expect(result.outcome).toBe("committed")
    expect(result.entries.map(entry => entry.action)).toEqual(f.items.map(() => "purged"))
    expect(result.moved).toEqual(f.items.map(item => item.path))
    expect(result.emptiedParents.sort()).toEqual([join(f.configDir, "commands"), join(f.configDir, "skills")].sort())
    expect(result.leftovers).toEqual([])
    expect(snapshot(f.root)).toEqual(expectedRemoval(f, before, result, true))
    expect(snapshot(f.checkout)).toEqual(checkout)
    expect(nodeFs.existsSync(join(f.configDir, "empty"))).toBe(true)
  })

  test("set-aside items keep their relative path inside a private folder that holds nothing else", () => {
    const f = fixture()
    const before = snapshot(f.root)
    const result = transact(f, { commit: () => {
      const found = snapshot(f.staging)
      expect(found.filter(entry => !entry.path.includes("/")).map(entry => [entry.path, entry.type, entry.type === "dir" ? entry.mode : undefined])).toEqual(
        [["agent", "dir", 0o700], ["commands", "dir", 0o700], ["skill", "link", undefined], ["skills", "dir", 0o700]])
      expect(nodeFs.lstatSync(f.staging).mode & 0o777).toBe(0o700)
      for (const item of f.items) {
        const name = relative(f.root, item.path)
        expect(subtree(found, relative(f.configDir, item.path))).toEqual(subtree(before, name))
        expect(nodeFs.existsSync(item.path)).toBe(false)
      }
      expect(found.filter(entry => entry.type !== "dir" || !["agent", "commands", "skills"].includes(entry.path)).length)
        .toBe(f.items.reduce((count, item) => count + subtree(before, relative(f.root, item.path)).length, 0))
      expect(inspectMigrationFolder(f.configDir)).toEqual({ path: f.staging, state: "listed", shaped: true, entries: [
        { label: "agent/a.md", path: join(f.staging, "agent/a.md"), type: "link", linkTarget: "../../checkout/a.md" },
        { label: "commands/b.md", path: join(f.staging, "commands/b.md"), type: "file" },
        { label: "skill", path: join(f.staging, "skill"), type: "link", linkTarget: "../checkout/skill" },
        { label: "skills/deep/", path: join(f.staging, "skills/deep"), type: "dir", files: 3 },
      ] })
      return { committed: false }
    } })
    expectRestored(f, before, result)
  })

  test("folder creation, every item recheck and every move can fail with full item restoration", () => {
    const reference = fixture()
    let committing = false
    const trace = wrapped(() => {}, () => committing)
    transact(reference, { fs: trace.fs, commit: (requests, options) => { committing = true; return commitReplacements(requests, options) } })
    const points = trace.calls.filter(call => !call.afterCommit && (
      (within(reference.staging, call.path) && call.method === "mkdirSync") ||
      (reference.items.some(item => item.path === call.path) && ["lstatSync", "renameSync"].includes(call.method))))
    expect(points.filter(point => point.method === "mkdirSync").map(point => relative(reference.staging, point.path))).toEqual(["", "agent", "commands", "skills"])
    expect(points.filter(point => point.method === "renameSync").length).toBe(reference.items.length)
    for (const item of reference.items) expect(points.filter(point => point.method === "lstatSync" && point.path === item.path).length).toBeGreaterThanOrEqual(2)
    const steps = new Set<string>()
    for (const point of points) {
      const f = fixture()
      const before = snapshot(f.root)
      const result = transact(f, { fs: fault(point.method, point.at).fs })
      steps.add(result.failure!.step)
      if (point.method === "mkdirSync" || result.failure?.step === "validate") {
        expect(result.outcome).toBe("refused")
        expect(result.moved).toEqual([])
        expect(snapshot(f.root)).toEqual(before)
      } else expectRestored(f, before, result)
      expect(result.failure?.code).toBe("EIO")
    }
    expect(steps).toEqual(new Set(["staging", "validate", "recheck", "move"]))
  })

  test("every purge, emptied-parent and folder-removal failure keeps the commit and reports what is left where it lies", () => {
    const reference = fixture()
    let committed = false
    const trace = wrapped(() => {}, () => committed)
    transact(reference, { fs: trace.fs, commit: (requests, options) => { const value = commitReplacements(requests, options); committed = true; return value } })
    const points = trace.calls.filter(call => call.afterCommit && ["unlinkSync", "rmdirSync", "readdirSync"].includes(call.method) &&
      !(call.method === "readdirSync" && call.path === reference.staging))
    expect(new Set(points.map(point => point.method))).toEqual(new Set(["unlinkSync", "rmdirSync", "readdirSync"]))
    const steps = new Set<string>()
    for (const point of points) {
      const f = fixture()
      const checkout = snapshot(f.checkout)
      const result = transact(f, { fs: fault(point.method, point.at).fs })
      expect(result.outcome).toBe("committed")
      expect(["purge", "parents", "cleanup"].includes(result.failure?.step ?? "")).toBe(true)
      steps.add(result.failure!.step)
      expect(result.failure?.code).toBe("EIO")
      for (const replacement of f.replacements) expect(nodeFs.readFileSync(replacement.path)).toEqual(next)
      expect(snapshot(f.checkout)).toEqual(checkout)
      for (const item of f.items) expect(nodeFs.existsSync(item.path)).toBe(false)
      expect(result.leftovers.length > 0).toBe(true)
      for (const leftover of result.leftovers) {
        expect(within(f.staging, leftover)).toBe(true)
        nodeFs.lstatSync(leftover)
      }
      const left = snapshot(f.root)
      const audit = wrapped()
      const again = transact(f, { items: [], replacements: [], fs: audit.fs })
      expect(again.outcome).toBe("refused")
      expect(again.failure).toEqual({ step: "staging", path: f.staging, code: "EEXIST" })
      expect(mutations(audit.calls)).toEqual([])
      expect(snapshot(f.root)).toEqual(left)
    }
    expect(steps).toEqual(new Set(["purge", "parents", "cleanup"]))
  })

  test("purging deletes in the same order whatever order the filesystem lists entries in", () => {
    const order = (reverse: boolean) => {
      const f = fixture()
      nodeFs.writeFileSync(join(f.configDir, "skills/deep/a"), original)
      nodeFs.writeFileSync(join(f.configDir, "skills/deep/z"), original)
      f.items[2]!.proof = confirmed(f.items[2]!.path)
      const { fs, calls } = wrapped()
      const listed = new Proxy(fs, { get(target, method: keyof Facade) {
        if (method !== "readdirSync" || !reverse) return target[method]
        return (...args: unknown[]) => (Reflect.apply(target[method], target, args) as string[]).reverse()
      } })
      expect(transact(f, { fs: listed }).outcome).toBe("committed")
      return calls.filter(call => ["unlinkSync", "rmdirSync"].includes(call.method) && within(f.staging, call.path)).map(call => `${call.method} ${relative(f.staging, call.path)}`)
    }
    const removed = order(false)
    expect(removed).toEqual([
      "unlinkSync agent/a.md", "unlinkSync commands/b.md",
      "unlinkSync skills/deep/SKILL.md", "unlinkSync skills/deep/a", "unlinkSync skills/deep/nested/data", "unlinkSync skills/deep/nested/escape", "rmdirSync skills/deep/nested",
      "unlinkSync skills/deep/z", "rmdirSync skills/deep", "unlinkSync skill",
      "rmdirSync skills", "rmdirSync commands", "rmdirSync agent", "rmdirSync ",
    ])
    expect(order(true)).toEqual(removed)
  })

  for (const mode of ["false", "throw", "partial", "changed-without-paths"]) {
    test(`a ${mode} commit failure restores items and surfaces trusted unfinished paths`, () => {
      const f = fixture()
      const before = snapshot(f.root)
      let commits = 0
      const result = transact(f, { commit: () => {
        commits++
        if (mode === "throw") throw Object.assign(new Error("original-private"), { code: "EIO" })
        return { committed: false, changed: mode === "partial" || mode === "changed-without-paths", remaining: mode === "partial" ? [f.replacements[0]!.path] : [] }
      } })
      expectRestored(f, before, result)
      expect(result.failure?.step).toBe("commit")
      expect(result.remaining).toEqual(mode === "partial" ? [f.replacements[0]!.path] : mode === "changed-without-paths" ? f.replacements.map(replacement => replacement.path) : [])
      expect(commits).toBe(1)
    })
  }

  for (const mode of ["false", "throw"]) {
    test(`a ${mode} reported after config writes is not overridden by reading config bytes`, () => {
      const f = fixture()
      const expected = snapshot(f.root).map(entry => f.replacements.some(replacement => relative(f.root, replacement.path) === entry.path) ? { ...entry, bytes: next.toString("hex") } : entry)
      const result = transact(f, { commit: (requests, options) => {
        commitReplacements(requests, options)
        if (mode === "throw") throw Object.assign(new Error("original-private"), { code: "EIO" })
        return { committed: false, changed: true, remaining: requests.map(request => request.path) }
      } })
      expectRestored(f, expected, result)
      expect(result.failure?.step).toBe("commit")
    })
  }

  test("a nested edit that leaves the directory itself unchanged is caught before the item moves", () => {
    const f = fixture()
    const seen = capture(f.items[2]!.path)
    nodeFs.writeFileSync(join(f.items[2]!.path, "nested/data"), "user-edit")
    expect(capture(f.items[2]!.path)).toEqual(seen)
    const before = snapshot(f.root)
    let commits = 0
    const result = transact(f, { commit: () => { commits++; return { committed: true } } })
    expectRestored(f, before, result)
    expect(result.failure).toEqual({ step: "verify", path: f.items[2]!.path, code: "ESTALE" })
    expect(result.moved).toEqual(f.items.slice(0, 2).map(item => item.path))
    expect(commits).toBe(0)
  })

  for (const response of ["false", "another value", "throw"]) {
    test(`a verification ${response} restores prior moves without committing`, () => {
      const f = fixture()
      const before = snapshot(f.root)
      let commits = 0
      const checked: string[] = []
      f.items[1]!.proof = { kind: "corpus", identity: capture(f.items[1]!.path), verify: path => {
        checked.push(path)
        if (response === "throw") throw Object.assign(new Error("original-private"), { code: "EACCES" })
        return response === "another value" ? { ok: true } : false
      } }
      const result = transact(f, { commit: () => { commits++; return { committed: true } } })
      expectRestored(f, before, result)
      expect(result.failure).toEqual({ step: "verify", path: f.items[1]!.path, code: response === "throw" ? "EACCES" : "ESTALE" })
      expect(checked).toEqual([f.items[1]!.path])
      expect(result.moved).toEqual([f.items[0]!.path])
      expect(commits).toBe(0)
    })
  }

  test("an item verified at the move is verified again where it was set aside, immediately before it is deleted", () => {
    const f = fixture()
    const checked: string[] = []
    f.items[1]!.proof = { kind: "corpus", identity: capture(f.items[1]!.path), verify: path => { checked.push(path); return true } }
    expect(transact(f).outcome).toBe("committed")
    expect(checked).toEqual([f.items[1]!.path, mirrored(f, f.items[1]!)])
  })

  test("a changed item restores earlier moves and is itself left where it was", () => {
    const f = fixture()
    nodeFs.writeFileSync(f.items[1]!.path, "changed")
    const before = snapshot(f.root)
    const result = transact(f)
    expectRestored(f, before, result)
    expect(result.failure).toEqual({ step: "recheck", path: f.items[1]!.path, code: "ESTALE" })
  })

  for (const invalid of ["outside", "nested", "duplicate", "linked-parent", "existing-staging", "hardlinked-config", "no proof", "proof of another kind of entry", "no gate", "malformed directory list"]) {
    test(`${invalid} input refuses the transaction without moving items`, () => {
      const f = fixture()
      const options: Partial<Options> = {}
      if (invalid === "outside") f.items.push(entry(join(f.checkout, "a.md"), "file"))
      if (invalid === "nested") f.items.push(entry(join(f.items[2]!.path, "SKILL.md"), "file"))
      if (invalid === "duplicate") f.items.push(f.items[0]!)
      if (invalid === "linked-parent") { nodeFs.symlinkSync("../checkout", join(f.configDir, "agents")); f.items.push(entry(join(f.configDir, "agents/a.md"), "file")) }
      if (invalid === "existing-staging") { nodeFs.mkdirSync(f.staging); nodeFs.writeFileSync(join(f.staging, "foreign"), original) }
      if (invalid === "hardlinked-config") nodeFs.linkSync(f.replacements[0]!.path, join(f.root, "other-name"))
      if (invalid === "no proof") f.items[1] = { path: f.items[1]!.path, type: "file" } as Item
      if (invalid === "proof of another kind of entry") f.items[1]!.proof = confirmed(f.items[2]!.path)
      if (invalid === "no gate") options.gate = undefined
      if (invalid === "malformed directory list") options.directories = [{ path: f.directories[0]!.path } as Directory]
      const before = snapshot(f.root)
      const audit = wrapped()
      const result = transact(f, { fs: audit.fs, ...options })
      expect(result.outcome).toBe("refused")
      expect(result.moved).toEqual([])
      expect(mutations(audit.calls)).toEqual([])
      expect(snapshot(f.root)).toEqual(before)
    })
  }

  test.each(["a configured local plugin directory", "a directory that contains one", "a directory inside one"])("an item that is %s refuses the transaction before anything moves", relation => {
    const f = fixture()
    const item = f.items[2]!.path
    const spec = relation === "a configured local plugin directory" ? item : relation === "a directory that contains one" ? join(item, "nested") : dirname(item)
    const before = snapshot(f.root)
    const audit = wrapped()
    const gate = gateFor(f, audit.fs, { plugins: [{ spec, from: f.replacements[0]!.path }] })
    const result = stageAndCommit({ ...f, gate, fs: audit.fs })
    expect(result).toMatchObject({ outcome: "refused", failure: { step: "validate", path: item, code: "EINVAL" }, moved: [] })
    expect(mutations(audit.calls)).toEqual([])
    expect(snapshot(f.root)).toEqual(before)
  })

  test("an item that becomes protected only at the move is not moved and earlier moves are put back", () => {
    const f = fixture()
    const before = snapshot(f.root)
    const real = gateFor(f)
    let asked = 0
    const gate: Gate = { ...real, covers: path => { asked++; return real.covers(path) },
      move: (from, to, proof) => from === f.items[1]!.path ? { ok: false, code: "protected", path: from, member: "plugin", relation: "inside" } : real.move(from, to, proof) }
    const result = stageAndCommit({ ...f, gate })
    expectRestored(f, before, result)
    expect(asked).toBe(f.items.length)
    expect(result.failure).toEqual({ step: "move", path: f.items[1]!.path, code: "EPROTECTED" })
    expect(result.moved).toEqual([f.items[0]!.path])
  })

  test("a different parent device refuses the transaction before moving an item", () => {
    const f = fixture()
    const before = snapshot(f.root)
    const fs = new Proxy(fsFacade, { get(target, method: keyof Facade) {
      if (method !== "lstatSync") return target[method]
      return (...args: unknown[]) => {
        const stat = Reflect.apply(target[method], target, args)
        return args[0] === dirname(f.items[1]!.path) ? new Proxy(stat, { get(value, key) { return key === "dev" ? value.dev + 1 : Reflect.get(value, key) } }) : stat
      }
    } })
    const result = transact(f, { fs })
    expect(result.outcome).toBe("refused")
    expect(result.failure?.code).toBe("EXDEV")
    expect(snapshot(f.root)).toEqual(before)
  })

  test("a symlinked config and its alias keep their links during the trusted in-process commit", () => {
    const f = fixture(1)
    const referent = join(f.root, "external.json")
    nodeFs.renameSync(f.replacements[0]!.path, referent)
    nodeFs.symlinkSync("../external.json", f.replacements[0]!.path)
    const alias = join(f.configDir, "opencode.jsonc")
    nodeFs.symlinkSync("opencode.json", alias)
    f.replacements.push({ ...f.replacements[0]!, path: alias })
    expect(transact(f).outcome).toBe("committed")
    expect(nodeFs.readlinkSync(f.replacements[0]!.path)).toBe("../external.json")
    expect(nodeFs.readlinkSync(alias)).toBe("opencode.json")
    expect(nodeFs.readFileSync(referent)).toEqual(next)
  })

  test("empty and unchanged replacement sets use the in-process commit result", () => {
    for (const changed of [false, true]) {
      const f = fixture(changed ? 1 : 0)
      if (changed) f.replacements[0]!.next = original
      const before = snapshot(f.root)
      expectRestored(f, before, transact(f, { commit: () => ({ committed: false }) }))
      const result = transact(f)
      expect(result.outcome).toBe("committed")
      expect(result.leftovers).toEqual([])
    }
  })
})

describe("migration folder left behind", () => {
  test("an occupied original keeps its set-aside copy at its relative path and does not prevent other items from being put back", () => {
    const f = fixture()
    const before = snapshot(f.root)
    const occupied = f.items[1]!
    const result = transact(f, { commit: () => { nodeFs.writeFileSync(occupied.path, "new user file"); return { committed: false } } })
    expect(result.outcome).toBe("partial")
    expect(result.entries.find(entry => entry.original === occupied.path)).toEqual({ original: occupied.path, staged: mirrored(f, occupied), action: "kept", reason: "EEXIST" })
    expect(result.entries.filter(entry => entry.action === "restored").map(entry => entry.original).sort()).toEqual(f.items.filter(item => item !== occupied).map(item => item.path).sort())
    expect(result.leftovers).toEqual([mirrored(f, occupied)])
    expect(nodeFs.readFileSync(occupied.path, "utf8")).toBe("new user file")
    expect(nodeFs.readFileSync(mirrored(f, occupied))).toEqual(original)
    const kept = [stagingName, join(stagingName, "commands"), join(stagingName, "commands/b.md")].map(name => join("c", name))
    expect(snapshot(f.root).filter(entry => !kept.includes(entry.path) && entry.path !== relative(f.root, occupied.path)))
      .toEqual(before.filter(entry => entry.path !== relative(f.root, occupied.path)))
    for (const replacement of f.replacements) expect(nodeFs.readFileSync(replacement.path)).toEqual(original)
  })

  test("a transient put-back failure is retried while a persistent one keeps every item in the folder under its own label", () => {
    for (const persistent of [false, true]) {
      const f = fixture()
      const initial = snapshot(f.root)
      let failed = false
      const { fs } = wrapped(call => {
        if (call.method === "renameSync" && within(f.staging, call.path) && (persistent || !failed)) {
          failed = true
          throw Object.assign(new Error("restore denied"), { code: "EACCES" })
        }
      })
      const result = transact(f, { fs, commit: () => ({ committed: false }) })
      expect(result.outcome).toBe(persistent ? "partial" : "restored")
      if (!persistent) { expectRestored(f, initial, result); continue }
      expect(result.entries.map(entry => [entry.action, entry.reason])).toEqual(f.items.map(() => ["kept", "EACCES"]))
      expect(result.leftovers.sort()).toEqual(f.items.map(item => mirrored(f, item)).sort())
      const found = snapshot(f.staging)
      for (const item of f.items) {
        expect(subtree(found, relative(f.configDir, item.path))).toEqual(subtree(initial, relative(f.root, item.path)))
        expect(nodeFs.existsSync(item.path)).toBe(false)
      }
      expect(inspectMigrationFolder(f.configDir).entries?.map(entry => entry.label)).toEqual(["agent/a.md", "commands/b.md", "skill", "skills/deep/"])
    }
  })

  test("a folder that cannot be removed after every item is put back is reported as an empty leftover", () => {
    const f = fixture()
    const before = snapshot(f.root)
    const { fs } = wrapped(call => {
      if (call.method === "rmdirSync" && call.path === f.staging) throw Object.assign(new Error("cleanup denied"), { code: "EACCES" })
    })
    const result = transact(f, { fs, commit: () => ({ committed: false }) })
    expect(result.outcome).toBe("restored")
    expect(result.failure).toEqual({ step: "commit", path: f.staging, code: "EIO" })
    expect(result.entries.every(entry => entry.action === "restored")).toBe(true)
    expect(result.leftovers).toEqual([f.staging])
    expect(inspectMigrationFolder(f.configDir)).toEqual({ path: f.staging, state: "listed", entries: [], shaped: true })
    expect(snapshot(f.root).filter(entry => entry.path !== join("c", stagingName))).toEqual(before)
  })

  test("the config is written through the gate the transaction was given, and a commit without it changes nothing", () => {
    const f = fixture()
    const before = snapshot(f.root)
    const gate = gateFor(f)
    const seen: unknown[] = []
    const result = stageAndCommit({ ...f, gate, commit: (requests, options) => {
      seen.push(options.gate)
      return commitReplacements(requests, { fs: options.fs })
    } })
    expect(seen).toEqual([gate])
    expectRestored(f, before, result)
    expect(result.failure).toEqual({ step: "commit", path: "", code: "EINVAL" })
  })

  test("a config write that fails after its bytes are in the file is restored in place and named, and the items are put back", () => {
    const f = fixture()
    const before = snapshot(f.root)
    const { fs } = fault("ftruncateSync", 2)
    const result = transact(f, { fs })
    expectRestored(f, before, result)
    expect(result.failure).toEqual({ step: "commit", path: f.replacements[1]!.path, code: "EIO" })
    expect(result.restoredConfigs).toEqual([f.replacements[1]!.path, f.replacements[0]!.path])
    expect([result.remaining, result.backups]).toEqual([[], []])
  })

  test("a config backup that cannot be removed after the last write is named, nothing is undone, and the set-aside items are still deleted", () => {
    const f = fixture()
    const backup = `${f.replacements[1]!.path}.corvus-backup`
    const { fs } = wrapped(call => { if (call.method === "unlinkSync" && call.path === backup) throw Object.assign(new Error("original-private"), { code: "EACCES" }) })
    const result = transact(f, { fs })
    expect(result.outcome).toBe("committed")
    expect(result.failure).toBeUndefined()
    expect(result.backups).toEqual([backup])
    expect(result.entries.map(entry => entry.action)).toEqual(f.items.map(() => "purged"))
    expect([result.leftovers, result.remaining, result.restoredConfigs]).toEqual([[], [], []])
    for (const replacement of f.replacements) expect(nodeFs.readFileSync(replacement.path)).toEqual(next)
    expect(nodeFs.readFileSync(backup)).toEqual(original)
    expect(nodeFs.existsSync(f.staging)).toBe(false)
  })

  test("a config that cannot be restored keeps its backup, and both are named with the items put back", () => {
    const f = fixture()
    const [first, second] = f.replacements.map(replacement => replacement.path)
    const { fs } = wrapped(call => {
      if (call.method !== "openSync" || call.args[1] !== "r+") return
      if (call.path === second || nodeFs.readFileSync(first!).equals(next)) throw Object.assign(new Error("original-private"), { code: "EACCES" })
    })
    const result = transact(f, { fs })
    expect(result.outcome).toBe("restored")
    expect(result.remaining).toEqual([first!])
    expect(result.backups).toEqual([`${first}.corvus-backup`])
    expect(result.restoredConfigs).toEqual([])
    expect(result.entries.map(entry => entry.action)).toEqual(f.items.map(() => "restored"))
    expect(nodeFs.readFileSync(first!)).toEqual(next)
    expect(nodeFs.readFileSync(`${first}.corvus-backup`)).toEqual(original)
    expect(nodeFs.readFileSync(second!)).toEqual(original)
  })

  test("a set-aside item edited before its deletion is kept in the folder and reported while the saved config stays", () => {
    const f = corpusFixture()
    const edited = mirrored(f, f.items[1]!)
    const result = transact(f, { commit: (requests, options) => {
      nodeFs.writeFileSync(edited, "edited while set aside")
      return commitReplacements(requests, options)
    } })
    expect(result.outcome).toBe("committed")
    expect(result.failure).toEqual({ step: "purge", path: edited, code: "ESTALE" })
    expect(result.entries).toEqual([{ original: f.items[0]!.path, staged: mirrored(f, f.items[0]!), action: "purged" }])
    expect(result.leftovers).toEqual([join(f.staging, "agent"), ...f.items.slice(1).map(item => mirrored(f, item))].sort())
    expect(nodeFs.readFileSync(edited, "utf8")).toBe("edited while set aside")
    for (const replacement of f.replacements) expect(nodeFs.readFileSync(replacement.path)).toEqual(next)
  })

  test("a set-aside copy whose bytes changed without a change of size or time is kept by the re-read at the deletion", () => {
    const f = corpusFixture()
    const whole = new Date(1_700_000_000_000)
    nodeFs.utimesSync(f.items[1]!.path, whole, whole)
    f.items[1]!.proof = { ...f.items[1]!.proof, identity: capture(f.items[1]!.path) }
    const edited = mirrored(f, f.items[1]!)
    const result = transact(f, { commit: (requests, options) => {
      nodeFs.writeFileSync(edited, Buffer.from(original.toString("binary").replace("private", "PRIVATE"), "binary"))
      nodeFs.utimesSync(edited, whole, whole)
      return commitReplacements(requests, options)
    } })
    expect(capture(edited)).toEqual(f.items[1]!.proof.identity)
    expect(result.outcome).toBe("committed")
    expect(result.failure).toEqual({ step: "purge", path: edited, code: "ESTALE" })
    expect(nodeFs.existsSync(edited)).toBe(true)
  })

  test("a file added to a set-aside directory before its deletion keeps the whole directory", () => {
    const f = fixture()
    const before = snapshot(f.root)
    const directory = mirrored(f, f.items[2]!)
    const result = transact(f, { commit: (requests, options) => {
      nodeFs.writeFileSync(join(directory, "added.md"), "user data")
      return commitReplacements(requests, options)
    } })
    expect(result.outcome).toBe("committed")
    expect(result.failure).toEqual({ step: "purge", path: directory, code: "ESTALE" })
    expect(subtree(snapshot(f.staging), relative(f.configDir, f.items[2]!.path)).filter(found => found.path !== "added.md"))
      .toEqual(subtree(before, relative(f.root, f.items[2]!.path)))
    expect(nodeFs.readFileSync(join(directory, "added.md"), "utf8")).toBe("user data")
  })

  test("an item edited while it was set aside is still put back when the config cannot be saved", () => {
    const f = fixture()
    const item = f.items[1]!
    const result = transact(f, { commit: () => { nodeFs.appendFileSync(mirrored(f, item), "edit"); return { committed: false } } })
    expect(result.outcome).toBe("restored")
    expect(result.entries.map(found => found.action)).toEqual(f.items.map(() => "restored"))
    expect(nodeFs.readFileSync(item.path)).toEqual(Buffer.concat([original, Buffer.from("edit")]))
    expect(inspectMigrationFolder(f.configDir)).toEqual({ path: f.staging, state: "absent" })
  })

  test.each(["is not one the gate was told about", "was replaced by another directory", "was replaced by a link", "received a file"])(
    "an emptied location directory that %s is left in place", change => {
      const f = fixture()
      const commands = join(f.configDir, "commands")
      const swap = (make: (fresh: string) => void) => { make(`${commands}.fresh`); nodeFs.renameSync(commands, join(f.root, "earlier")); nodeFs.renameSync(`${commands}.fresh`, commands) }
      const gate = gateFor(f, fsFacade, change === "is not one the gate was told about"
        ? { plan: { directories: f.directories.filter(directory => directory.path !== commands).map(directory => directory.path) } } : {})
      const result = stageAndCommit({ ...f, gate, commit: (requests, options) => {
        if (change === "was replaced by another directory") swap(fresh => nodeFs.mkdirSync(fresh))
        if (change === "was replaced by a link") swap(fresh => nodeFs.symlinkSync("empty", fresh))
        if (change === "received a file") nodeFs.writeFileSync(join(commands, "mine.md"), "user data")
        return commitReplacements(requests, options)
      } })
      expect(result.outcome).toBe("committed")
      expect(result.failure).toBeUndefined()
      expect(result.emptiedParents).toEqual([join(f.configDir, "skills")])
      expect(nodeFs.lstatSync(commands).isSymbolicLink()).toBe(change === "was replaced by a link")
      expect(nodeFs.existsSync(join(f.configDir, "skills"))).toBe(false)
    })

  test("a file that appears in the folder during a transaction survives the purge and is reported as a leftover", () => {
    const f = fixture()
    const before = snapshot(f.root)
    const backup = join(f.staging, "config-0.bak")
    const result = transact(f, { commit: (requests, options) => {
      nodeFs.writeFileSync(backup, original, { mode: 0o600 })
      return commitReplacements(requests, options)
    } })
    expect(result.outcome).toBe("committed")
    expect(result.failure).toEqual({ step: "cleanup", path: f.staging, code: "ENOTEMPTY" })
    expect(result.entries.map(entry => entry.action)).toEqual(f.items.map(() => "purged"))
    expect(result.leftovers).toEqual([backup])
    expect(nodeFs.readFileSync(backup).equals(original)).toBe(true)
    expect(inspectMigrationFolder(f.configDir)).toEqual({ path: f.staging, state: "listed", shaped: false,
      entries: [{ label: "config-0.bak", path: backup, type: "file" }] })
    const kept = new Set([stagingName, join(stagingName, "config-0.bak")].map(name => join("c", name)))
    expect(snapshot(f.root).filter(entry => !kept.has(entry.path))).toEqual(expectedRemoval(f, before, result, true))
  })

  test("a file that appears beside a set-aside item keeps its holding directory and nothing else", () => {
    const f = fixture()
    const foreign = join(f.staging, "commands/user.md")
    const result = transact(f, { commit: (requests, options) => {
      nodeFs.writeFileSync(foreign, "user data")
      return commitReplacements(requests, options)
    } })
    expect(result.outcome).toBe("committed")
    expect(result.failure).toEqual({ step: "cleanup", path: join(f.staging, "commands"), code: "ENOTEMPTY" })
    expect(result.leftovers).toEqual([join(f.staging, "agent"), foreign])
    expect(nodeFs.readFileSync(foreign, "utf8")).toBe("user data")
    expect(inspectMigrationFolder(f.configDir).entries).toEqual([
      { label: "agent/", path: join(f.staging, "agent"), type: "dir", files: 0 },
      { label: "commands/user.md", path: foreign, type: "file" },
    ])
  })

  test("the folder listing reports names, kinds, file counts and link targets as found without writing anything", () => {
    const f = fixture()
    for (const name of ["agent", "skills/deep/nested", "command", "item-0"]) nodeFs.mkdirSync(join(f.staging, name), { recursive: true })
    for (const name of ["agent/a.md", "skills/deep/SKILL.md", "skills/deep/nested/data", "manifest.json", "item-0/SKILL.md"]) nodeFs.writeFileSync(join(f.staging, name), original)
    nodeFs.symlinkSync("../../checkout", join(f.staging, "agents"))
    nodeFs.symlinkSync("../../../checkout/skill", join(f.staging, "skills/linked"))
    const before = snapshot(f.root)
    const { fs, calls } = wrapped()
    const entry = (label: string, type: FoundEntry["type"], more: Partial<FoundEntry> = {}) => ({ label, path: join(f.staging, label.replace(/\/$/, "")), type, ...more })
    expect(inspectMigrationFolder(f.configDir, fs)).toEqual({ path: f.staging, state: "listed", shaped: false, entries: [
      entry("agent/a.md", "file"), entry("agents", "link", { linkTarget: "../../checkout" }), entry("command/", "dir", { files: 0 }),
      entry("item-0/", "dir", { files: 1 }), entry("manifest.json", "file"),
      entry("skills/deep/", "dir", { files: 2 }), entry("skills/linked", "link", { linkTarget: "../../../checkout/skill" }),
    ] })
    nodeFs.rmSync(join(f.staging, "item-0"), { recursive: true })
    nodeFs.rmSync(join(f.staging, "manifest.json"))
    expect(inspectMigrationFolder(f.configDir, fs).shaped).toBe(true)
    nodeFs.writeFileSync(join(f.staging, "skill"), original)
    expect(inspectMigrationFolder(f.configDir, fs).shaped).toBe(false)
    nodeFs.rmSync(join(f.staging, "skill"))
    expect(mutations(calls)).toEqual([])
    expect(snapshot(f.root)).toEqual(before.filter(item => !item.path.startsWith(join("c", stagingName, "item-0")) && item.path !== join("c", stagingName, "manifest.json")))
  })

  test.each(["file", "link", "unlistable", "unreachable", "unreadable entry"])("a folder path that is not a listable directory is reported as found: %s", kind => {
    const f = fixture()
    if (kind === "file") nodeFs.writeFileSync(f.staging, original)
    if (kind === "link") nodeFs.symlinkSync("../checkout", f.staging)
    if (kind === "unlistable" || kind === "unreadable entry") nodeFs.mkdirSync(join(f.staging, "skill/kept"), { recursive: true })
    const before = snapshot(f.root)
    const denied = (method: keyof Facade, path: string) => wrapped(call => {
      if (call.method === method && call.path === path) throw Object.assign(new Error("denied"), { code: "EACCES" })
    })
    const { fs, calls } = kind === "unlistable" ? denied("readdirSync", f.staging) : kind === "unreachable" ? denied("lstatSync", f.staging)
      : kind === "unreadable entry" ? denied("readdirSync", join(f.staging, "skill/kept")) : wrapped()
    const expected: Record<string, Folder> = {
      file: { path: f.staging, state: "not-directory", type: "file" },
      link: { path: f.staging, state: "not-directory", type: "link", linkTarget: "../checkout" },
      unlistable: { path: f.staging, state: "unreadable", code: "EACCES" },
      unreachable: { path: f.staging, state: "unknown", code: "EACCES" },
      "unreadable entry": { path: f.staging, state: "listed", shaped: true, entries: [{ label: "skill/kept", path: join(f.staging, "skill/kept"), type: "unreadable", code: "EACCES" }] },
    }
    expect(inspectMigrationFolder(f.configDir, fs)).toEqual(expected[kind]!)
    expect(mutations(calls)).toEqual([])
    expect(snapshot(f.root)).toEqual(before)
    if (kind === "unreachable") return
    const audit = wrapped()
    expect(transact(f, { fs: audit.fs })).toMatchObject({ outcome: "refused", failure: { step: "staging", path: f.staging, code: "EEXIST" }, moved: [] })
    expect(mutations(audit.calls)).toEqual([])
    expect(snapshot(f.root)).toEqual(before)
  })

  test("an absent config directory has no migration folder", () => {
    const f = fixture()
    expect(inspectMigrationFolder(join(f.root, "missing"))).toEqual({ path: join(f.root, "missing", stagingName), state: "absent" })
  })

  test("a simulated stop at every mutating call leaves each item whole at its original path or under its own label in the folder, and a later call changes nothing", () => {
    for (const created of [false, true]) {
      const make = () => {
        const f = corpusFixture()
        if (created) { nodeFs.unlinkSync(f.replacements[1]!.path); f.replacements[1]!.expected = null }
        return f
      }
      const reference = make()
      const trace = wrapped()
      expect(transact(reference, { fs: trace.fs }).outcome).toBe("committed")
      const mutationCount = mutations(trace.calls).length
      expect(mutationCount > 0).toBe(true)
      const seen = new Set<string>()
      for (let at = 1; at <= mutationCount; at++) {
        const f = make()
        const initial = snapshot(f.root)
        const checkout = snapshot(f.checkout)
        const descriptors = new Set<number>()
        let count = 0
        let stopped = false
        const death = Object.assign(new Error("interrupted"), { code: "EINTERRUPTED" })
        const fs = new Proxy(fsFacade, { get(target, method: keyof Facade) { return (...args: unknown[]) => {
          if (stopped) throw death
          if (mutators.has(method) && ++count === at) { stopped = true; throw death }
          const value = Reflect.apply(target[method], target, args)
          if (method === "openSync") descriptors.add(Number(value))
          if (method === "closeSync") descriptors.delete(Number(args[0]))
          return value
        } } })
        try { transact(f, { fs }) } catch (error) { expect(error).toBe(death) }
        for (const fd of descriptors) nodeFs.closeSync(fd)
        expect(stopped).toBe(true)
        const interrupted = snapshot(f.root)
        const published = f.replacements.every(replacement => nodeFs.existsSync(replacement.path) && nodeFs.readFileSync(replacement.path).equals(next))
        const audit = wrapped()
        const folder = inspectMigrationFolder(f.configDir, audit.fs)
        expect(["absent", "listed"].includes(folder.state)).toBe(true)
        const labels = new Set((folder.entries ?? []).map(entry => entry.label.replace(/\/$/, "")))
        const found = folder.state === "listed" ? snapshot(f.staging) : []
        for (const item of f.items) {
          const label = relative(f.configDir, item.path)
          const whole = subtree(initial, relative(f.root, item.path))
          const inPlace = subtree(interrupted, relative(f.root, item.path))
          const setAside = subtree(found, label)
          if (inPlace.length) { expect(inPlace).toEqual(whole); expect(setAside).toEqual([]); seen.add("in place") }
          else if (setAside.length) {
            expect(labels.has(label)).toBe(true)
            if (published) for (const entry of setAside) expect(whole).toContainEqual(entry)
            else expect(setAside).toEqual(whole)
            seen.add(setAside.length === whole.length ? "set aside whole" : "set aside in part")
          } else { expect(published).toBe(true); seen.add("removed") }
        }
        for (const label of labels) expect(f.items.some(item => relative(f.configDir, item.path) === label) || ["agent", "commands", "skills"].includes(label)).toBe(true)
        expect(snapshot(f.checkout)).toEqual(checkout)
        const again = transact(f, { fs: audit.fs })
        if (folder.state === "listed") {
          expect(again.outcome).toBe("refused")
          const configsAsBefore = f.replacements.every(replacement => {
            const name = relative(f.root, replacement.path)
            return JSON.stringify(interrupted.filter(entry => entry.path === name)) === JSON.stringify(initial.filter(entry => entry.path === name))
          })
          if (configsAsBefore) expect(again.failure).toEqual({ step: "staging", path: f.staging, code: "EEXIST" })
          expect(mutations(audit.calls)).toEqual([])
          expect(snapshot(f.root)).toEqual(interrupted)
        }
      }
      expect(seen).toEqual(new Set(["in place", "set aside whole", "set aside in part", "removed"]))
    }
  }, 60000)
})
