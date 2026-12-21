import { afterEach, describe, expect, test } from "bun:test"
import * as nodeFs from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"

const BIN = resolve(import.meta.dir, "../../bin")
const load = async <T>(name: string): Promise<T> => (await import(pathToFileURL(join(BIN, name)).href)) as T
type Facade = Pick<typeof nodeFs, "lstatSync" | "statSync" | "fstatSync" | "readlinkSync" | "realpathSync" |
  "readFileSync" | "readdirSync" | "openSync" | "writeSync" | "fsyncSync" | "fchmodSync" | "closeSync" |
  "renameSync" | "linkSync" | "unlinkSync" | "mkdirSync" | "rmdirSync">
interface Failure { step: string; path: string; code: string }
interface Item {
  path: string
  type: "link" | "file" | "dir"
  fingerprint: { dev: number; ino: number; size: number; mtimeMs: number; nlink: number }
  class?: string
  location?: string
  name?: string
  label?: string
}
type Verify = (item: Item, stagedPath: string) => boolean | { ok: false; code: string }
interface Replacement { path: string; expected: Buffer | null; next: Buffer }
type Commit = (requests: Replacement[], options: { fs: Facade }) => { committed: boolean; changed?: boolean; remaining?: string[]; failure?: Failure }
interface EntryResult { original: string; staged: string; action: "purged" | "restored" | "kept"; reason?: string }
interface Result {
  outcome: "committed" | "restored" | "partial" | "refused" | "unrecoverable"
  failure?: Failure
  moved: string[]
  retained: string[]
  leftovers: string[]
  emptiedParents: string[]
  entries: EntryResult[]
  remaining: string[]
}
interface RecordEntry { original: string; staged: string; type: Item["type"]; state: string; [key: string]: unknown }
interface Manifest { version: number; phase: string; entries: RecordEntry[]; emptiedParents: string[]; [key: string]: unknown }
interface Inspection { present: boolean; readable?: boolean; phase?: string; entries?: RecordEntry[]; staged?: string[]; retained?: string[]; safeToDelete?: boolean; reason?: string }
interface Recovery { configDir: string; verify?: Verify; finishRemoval?: boolean; fs?: Facade }
interface Module {
  stageAndCommit(options: { configDir: string; items: Item[]; replacements: Replacement[]; verify?: Verify; commit?: Commit; fs?: Facade }): Result
  inspectStaging(configDir: string, fs?: Facade): Inspection
  recoverStaging(options: Recovery): Result
}
const { fsFacade } = await load<{ fsFacade: Facade }>("fs-facade.mjs")
const { commitReplacements } = await load<{ commitReplacements: Commit }>("config-commit.mjs")
const { verifyManualInstallItem, scanManualInstall } = await load<{
  verifyManualInstallItem(item: Item, staged: string, options: { corpusRoot: string }): boolean
  scanManualInstall(options: { configDir: string; corpusRoot: string }): { items: Item[] }
}>("manual-install.mjs")
const { stageAndCommit, inspectStaging, recoverStaging } = await load<Module>("migration-transaction.mjs")
const roots: string[] = []
const original = Buffer.from("original-private\0\xff", "binary")
const next = Buffer.from("replacement-private\0\xfe", "binary")
const stagingName = ".corvus-ai-migration"
const locations = ["agent", "agents", "command", "commands", "skill", "skills"]
const fingerprint = (path: string) => {
  const { dev, ino, size, mtimeMs, nlink } = nodeFs.lstatSync(path)
  return { dev, ino, size, mtimeMs, nlink }
}
const mutators = new Set<keyof Facade>(["openSync", "writeSync", "fsyncSync", "fchmodSync", "closeSync", "renameSync", "linkSync", "unlinkSync", "mkdirSync", "rmdirSync"])
const recordTemp = () => `.manifest-${randomUUID()}.tmp`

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
  const items = [["agent/a.md", "link"], ["commands/b.md", "file"], ["skills/deep", "dir"], ["skill", "link"]].map(([name, type]) => {
    const path = join(configDir, name!)
    return { path, type: type as Item["type"], fingerprint: fingerprint(path) }
  })
  const replacements: Replacement[] = Array.from({ length: count }, (_, index) => {
    const path = join(configDir, index === 0 ? "opencode.json" : "opencode.jsonc")
    nodeFs.writeFileSync(path, original, { mode: 0o600 })
    return { path, expected: original, next }
  })
  return { root, configDir, checkout, items, replacements, staging: join(configDir, stagingName) }
}
type Fixture = ReturnType<typeof fixture>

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
  f.items = f.items.map(item => scanned.items.find(observed => observed.path === item.path)!)
  const verify: Verify = (item, staged) => verifyManualInstallItem(item, staged, { corpusRoot: corpus })
  return { ...f, corpus, verify }
}

interface Call { method: keyof Facade; at: number; args: unknown[]; path: string; afterCommit: boolean }
function wrapped(before: (call: Call) => void = () => {}, committed: () => boolean = () => false) {
  const calls: Call[] = []
  const counts = new Map<keyof Facade, number>()
  const descriptors = new Map<number, string>()
  const fs = new Proxy(fsFacade, { get(target, method: keyof Facade) { return (...args: unknown[]) => {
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

function auditRecovery(f: Fixture, calls: Call[]) {
  const allowed = (path: string) => within(f.staging, path) || locations.some(name => within(join(f.configDir, name), path))
  for (const call of calls) {
    expect(allowed(call.path)).toBe(true)
    if (call.method === "renameSync" || call.method === "linkSync") expect(allowed(String(call.args[1]))).toBe(true)
  }
}
function expectRestored(f: Fixture, before: SnapshotEntry[], result: Result) {
  expect(result.outcome).toBe("restored")
  expect(result.leftovers).toEqual([])
  expect(snapshot(f.root)).toEqual(before)
  expect(inspectStaging(f.configDir)).toEqual({ present: false })
  expect("configs" in result).toBe(false)
  expect(JSON.stringify(result).includes("original-private")).toBe(false)
}
function expectedRemoval(f: Fixture, before: SnapshotEntry[], result: Result, committed = false) {
  const removed = [...result.entries.filter(entry => entry.action === "purged").map(entry => relative(f.root, entry.original)), ...result.emptiedParents.map(path => relative(f.root, path))]
  return before.filter(entry => !removed.some(path => entry.path === path || entry.path.startsWith(`${path}/`))).map(entry =>
    committed && f.replacements.some(replacement => relative(f.root, replacement.path) === entry.path) ? { ...entry, bytes: next.toString("hex") } : entry)
}
function seed(f: Fixture, phase = "staging", moved = f.items.length) {
  nodeFs.mkdirSync(f.staging, { mode: 0o700 })
  const record: Manifest = { version: 1, phase, entries: f.items.map((item, index) => ({ original: relative(f.configDir, item.path),
    staged: join(stagingName, `item-${index}`), type: item.type, state: index < moved ? "verified" : "pending" })), emptiedParents: [] }
  saveSeed(f, record)
  for (let index = 0; index < moved; index++) nodeFs.renameSync(f.items[index]!.path, join(f.staging, `item-${index}`))
  return record
}
function saveSeed(f: Fixture, record: Manifest) { nodeFs.writeFileSync(join(f.staging, "manifest.json"), JSON.stringify(record), { mode: 0o600 }) }
function expectUnrecoverable(f: Fixture, before: SnapshotEntry[], reason: string) {
  const { fs, calls } = wrapped()
  expect(inspectStaging(f.configDir, fs)).toMatchObject({ present: true, readable: false, reason, safeToDelete: false })
  expect(recoverStaging({ ...f, fs }).outcome).toBe("unrecoverable")
  expect(snapshot(f.root)).toEqual(before)
  expect(calls.filter(call => mutators.has(call.method)).length).toBe(0)
  auditRecovery(f, calls)
}

describe("migration transaction", () => {
  test("stages and purges links and nested directories while leaving checkout targets and unrelated items intact", () => {
    const f = fixture()
    const before = snapshot(f.root)
    const checkout = snapshot(f.checkout)
    const result = stageAndCommit(f)
    expect(result.outcome).toBe("committed")
    expect(result.entries.map(entry => entry.action)).toEqual(f.items.map(() => "purged"))
    expect(result.moved).toEqual(f.items.map(item => item.path))
    expect(result.emptiedParents.sort()).toEqual([join(f.configDir, "commands"), join(f.configDir, "skills")].sort())
    expect(result.leftovers).toEqual([])
    expect(snapshot(f.root)).toEqual(expectedRemoval(f, before, result, true))
    expect(snapshot(f.checkout)).toEqual(checkout)
    expect(nodeFs.existsSync(join(f.configDir, "empty"))).toBe(true)
  })

  test("private records contain item paths and states but no config copies or config evidence", () => {
    const f = fixture()
    const before = snapshot(f.root)
    const result = stageAndCommit({ ...f, commit: () => {
      const record = JSON.parse(nodeFs.readFileSync(join(f.staging, "manifest.json"), "utf8")) as Manifest
      expect(Object.keys(record).sort()).toEqual(["emptiedParents", "entries", "phase", "version"])
      expect(record.entries.map(entry => entry.state)).toEqual(f.items.map(() => "verified"))
      expect(record.entries.map(entry => entry.original)).toEqual(f.items.map(item => relative(f.configDir, item.path)))
      expect(nodeFs.readdirSync(f.staging).sort()).toEqual(["item-0", "item-1", "item-2", "item-3", "manifest.json"])
      expect(nodeFs.lstatSync(f.staging).mode & 0o777).toBe(0o700)
      expect(nodeFs.lstatSync(join(f.staging, "manifest.json")).mode & 0o777).toBe(0o600)
      expect(JSON.stringify(record).includes(f.root)).toBe(false)
      expect(JSON.stringify(record).includes("original-private")).toBe(false)
      return { committed: false }
    } })
    expectRestored(f, before, result)
  })

  test("every record operation, item recheck and move can fail with full item restoration", () => {
    const reference = fixture()
    let committing = false
    const trace = wrapped(() => {}, () => committing)
    stageAndCommit({ ...reference, fs: trace.fs, commit: (requests, options) => { committing = true; return commitReplacements(requests, options) } })
    const points = trace.calls.filter(call => !call.afterCommit && (
      (within(reference.staging, call.path) && ["mkdirSync", "openSync", "writeSync", "fsyncSync", "closeSync", "renameSync"].includes(call.method)) ||
      (reference.items.some(item => item.path === call.path) && ["lstatSync", "renameSync"].includes(call.method))))
    expect(points.length > 0).toBe(true)
    for (const point of points) {
      const f = fixture()
      const before = snapshot(f.root)
      const result = stageAndCommit({ ...f, fs: fault(point.method, point.at).fs })
      if (point.method === "mkdirSync") { expect(result.outcome).toBe("refused"); expect(snapshot(f.root)).toEqual(before) }
      else expectRestored(f, before, result)
      expect(result.failure?.code).toBe("EIO")
    }
  })

  test("every post-commit mark, purge, parent and cleanup failure keeps the commit and reports its location", () => {
    const reference = fixture()
    let committed = false
    const trace = wrapped(() => {}, () => committed)
    stageAndCommit({ ...reference, fs: trace.fs, commit: (requests, options) => { const value = commitReplacements(requests, options); committed = true; return value } })
    const points = trace.calls.filter(call => call.afterCommit && ["openSync", "writeSync", "fsyncSync", "closeSync", "renameSync", "unlinkSync", "rmdirSync", "readdirSync"].includes(call.method) &&
      !(call.method === "readdirSync" && call.path === reference.staging) && !(call.method === "unlinkSync" && basename(call.path).startsWith(".manifest-")))
    expect(points.length > 0).toBe(true)
    for (const point of points) {
      const f = fixture()
      const checkout = snapshot(f.checkout)
      const result = stageAndCommit({ ...f, fs: fault(point.method, point.at).fs })
      expect(result.outcome).toBe("committed")
      expect(["mark", "purge", "parents", "cleanup"].includes(result.failure?.step ?? "")).toBe(true)
      expect(result.failure?.code).toBe("EIO")
      for (const replacement of f.replacements) expect(nodeFs.readFileSync(replacement.path)).toEqual(next)
      expect(snapshot(f.checkout)).toEqual(checkout)
      const recovered = recoverStaging(f)
      expect(["restored", "committed"].includes(recovered.outcome)).toBe(true)
      expect(recovered.leftovers).toEqual([])
    }
  })

  for (const mode of ["false", "throw", "partial", "changed-without-paths"]) {
    test(`a ${mode} commit failure restores items and surfaces trusted unfinished paths`, () => {
      const f = fixture()
      const before = snapshot(f.root)
      let commits = 0
      const result = stageAndCommit({ ...f, commit: () => {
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
      const result = stageAndCommit({ ...f, commit: (requests, options) => {
        commitReplacements(requests, options)
        if (mode === "throw") throw Object.assign(new Error("original-private"), { code: "EIO" })
        return { committed: false, changed: true, remaining: requests.map(request => request.path) }
      } })
      expectRestored(f, expected, result)
      expect(result.failure?.step).toBe("commit")
    })
  }

  test("staged verification rejects nested edits that leave the directory fingerprint unchanged", () => {
    const f = fixture()
    nodeFs.writeFileSync(join(f.items[2]!.path, "nested/data"), "user-edit")
    expect(fingerprint(f.items[2]!.path)).toEqual(f.items[2]!.fingerprint)
    const before = snapshot(f.root)
    let commits = 0
    const result = stageAndCommit({ ...f, verify: (item, staged) => item.type !== "dir" || nodeFs.readFileSync(join(staged, "nested/data")).equals(original),
      commit: () => { commits++; return { committed: true } } })
    expectRestored(f, before, result)
    expect(result.failure).toEqual({ step: "verify", path: f.items[2]!.path, code: "ESTALE" })
    expect(commits).toBe(0)
  })

  for (const response of ["false", "code", "throw"]) {
    test(`a verification ${response} restores prior moves without committing`, () => {
      const f = fixture()
      const before = snapshot(f.root)
      let commits = 0
      const result = stageAndCommit({ ...f, verify: item => {
        if (item.path !== f.items[1]!.path) return true
        if (response === "throw") throw Object.assign(new Error("original-private"), { code: "EACCES" })
        return response === "code" ? { ok: false, code: "EOWNERSHIP" } : false
      }, commit: () => { commits++; return { committed: true } } })
      expectRestored(f, before, result)
      expect(result.failure?.step).toBe("verify")
      expect(result.failure?.code).toBe(response === "throw" ? "EACCES" : response === "code" ? "EOWNERSHIP" : "ESTALE")
      expect(commits).toBe(0)
    })
  }

  test("fingerprint changes restore earlier moves and preserve the changed item", () => {
    const f = fixture()
    nodeFs.writeFileSync(f.items[1]!.path, "changed")
    const before = snapshot(f.root)
    const result = stageAndCommit(f)
    expectRestored(f, before, result)
    expect(result.failure?.step).toBe("recheck")
  })

  for (const invalid of ["outside", "nested", "duplicate", "linked-parent", "existing-staging", "hardlinked-config"]) {
    test(`${invalid} input refuses the transaction without moving items`, () => {
      const f = fixture()
      if (invalid === "outside") f.items.push({ path: join(f.checkout, "a.md"), type: "file", fingerprint: fingerprint(join(f.checkout, "a.md")) })
      if (invalid === "nested") f.items.push({ path: join(f.items[2]!.path, "SKILL.md"), type: "file", fingerprint: fingerprint(join(f.items[2]!.path, "SKILL.md")) })
      if (invalid === "duplicate") f.items.push(f.items[0]!)
      if (invalid === "linked-parent") { nodeFs.symlinkSync("../checkout", join(f.configDir, "agents")); f.items.push({ path: join(f.configDir, "agents/a.md"), type: "file", fingerprint: fingerprint(join(f.checkout, "a.md")) }) }
      if (invalid === "existing-staging") { nodeFs.mkdirSync(f.staging); nodeFs.writeFileSync(join(f.staging, "foreign"), original) }
      if (invalid === "hardlinked-config") nodeFs.linkSync(f.replacements[0]!.path, join(f.root, "other-name"))
      const before = snapshot(f.root)
      const result = stageAndCommit(f)
      expect(result.outcome).toBe("refused")
      expect(result.moved).toEqual([])
      expect(snapshot(f.root)).toEqual(before)
    })
  }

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
    const result = stageAndCommit({ ...f, fs })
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
    expect(stageAndCommit(f).outcome).toBe("committed")
    expect(nodeFs.readlinkSync(f.replacements[0]!.path)).toBe("../external.json")
    expect(nodeFs.readlinkSync(alias)).toBe("opencode.json")
    expect(nodeFs.readFileSync(referent)).toEqual(next)
  })

  test("empty and unchanged replacement sets use the in-process commit result", () => {
    for (const changed of [false, true]) {
      const f = fixture(changed ? 1 : 0)
      if (changed) f.replacements[0]!.next = original
      const before = snapshot(f.root)
      expectRestored(f, before, stageAndCommit({ ...f, commit: () => ({ committed: false }) }))
      const result = stageAndCommit(f)
      expect(result.outcome).toBe("committed")
      expect(result.leftovers).toEqual([])
    }
  })
})

describe("independent migration recovery", () => {
  test("a recorded committed phase and forged verified marker cannot prove user content is removable", () => {
    const f = corpusFixture()
    nodeFs.writeFileSync(f.items[1]!.path, "user-owned content")
    const initial = snapshot(f.root)
    seed(f, "committed")
    const { fs, calls } = wrapped()
    const result = recoverStaging({ ...f, finishRemoval: true, fs })
    expect(result.outcome).toBe("committed")
    expect(result.entries.find(entry => entry.original === f.items[1]!.path)).toMatchObject({ action: "restored", reason: "ownership-unproven" })
    expect(nodeFs.readFileSync(f.items[1]!.path, "utf8")).toBe("user-owned content")
    expect(snapshot(f.root)).toEqual(expectedRemoval(f, initial, result))
    auditRecovery(f, calls)
  })

  for (const reason of ["invalid-config", "plan-needs-changes", "unresolved-plan"]) {
    test(`a caller reporting ${reason} restores even independently provable corpus copies`, () => {
      const f = corpusFixture()
      const document = Buffer.from(reason === "invalid-config" ? "{invalid" : reason === "plan-needs-changes" ? '{"plugins":[]}' : '{"plugins":["{env:PIN}"]}')
      nodeFs.writeFileSync(f.replacements[0]!.path, document)
      const initial = snapshot(f.root)
      seed(f, "committed")
      let verifications = 0
      const result = recoverStaging({ ...f, finishRemoval: false, verify: (item, path) => { verifications++; return f.verify(item, path) } })
      expectRestored(f, initial, result)
      expect(verifications).toBe(0)
      expect(result.entries.map(entry => entry.action)).toEqual(f.items.map(() => "restored"))
    })
  }

  test("a forged consented differing classification is ignored when re-proving staged ownership", () => {
    const f = corpusFixture()
    const item = f.items[1]!
    f.items = [item]
    nodeFs.writeFileSync(item.path, "consented but not packaged")
    const initial = snapshot(f.root)
    const record = seed(f, "committed")
    Object.assign(record.entries[0]!, { class: "differing", consented: true, verified: true, location: "commands", name: "b.md" })
    saveSeed(f, record)
    const result = recoverStaging({ ...f, finishRemoval: true })
    expectRestored(f, initial, result)
    expect(result.entries.map(entry => entry.action)).toEqual(["restored"])
    expect(nodeFs.readFileSync(item.path, "utf8")).toBe("consented but not packaged")
  })

  test("finishing recovery without a verifier restores everything regardless of phase and markers", () => {
    const f = corpusFixture()
    const initial = snapshot(f.root)
    seed(f, "committed")
    expectRestored(f, initial, recoverStaging({ configDir: f.configDir, finishRemoval: true }))
  })

  test("fresh ownership proof can finish removing content even when a recorded marker is pending", () => {
    const f = corpusFixture()
    const initial = snapshot(f.root)
    const record = seed(f)
    for (const entry of record.entries) entry.state = "pending"
    saveSeed(f, record)
    const before = snapshot(f.root)
    expect(inspectStaging(f.configDir)).toMatchObject({ phase: "staging", staged: f.items.map(item => item.path), safeToDelete: false })
    expect(snapshot(f.root)).toEqual(before)
    const result = recoverStaging({ ...f, finishRemoval: true })
    expect(result.outcome).toBe("committed")
    expect(result.entries.map(entry => entry.action)).toEqual(f.items.map(() => "purged"))
    expect(snapshot(f.root)).toEqual(expectedRemoval(f, initial, result))
  })

  for (const finishRemoval of [false, true]) {
    test(`legacy config claims never cause config reads or mutations when finishing is ${finishRemoval}`, () => {
      const f = corpusFixture()
      const victim = join(f.root, "external.json")
      nodeFs.writeFileSync(victim, "external-private", { mode: 0o600 })
      nodeFs.unlinkSync(f.replacements[0]!.path)
      nodeFs.symlinkSync("../external.json", f.replacements[0]!.path)
      const initial = snapshot(f.root)
      const record = seed(f, "committed")
      Object.assign(record, { configs: [{ referent: victim, existed: false, committedSha256: createHash("sha256").update("external-private").digest("hex"), originalSha256: null, backup: null }] })
      saveSeed(f, record)
      const { fs, calls } = wrapped()
      const legacyOptions = { ...f, finishRemoval, fs, commit: () => { throw new Error("recovery called config commit") } }
      const inspected = inspectStaging(f.configDir, fs)
      expect("configs" in inspected).toBe(false)
      expect("decision" in inspected).toBe(false)
      expect(inspected.safeToDelete).toBe(false)
      const result = recoverStaging(legacyOptions)
      expect(nodeFs.readFileSync(victim, "utf8")).toBe("external-private")
      expect(nodeFs.readlinkSync(f.replacements[0]!.path)).toBe("../external.json")
      expect(snapshot(f.root)).toEqual(expectedRemoval(f, initial, result))
      expect("configs" in result).toBe(false)
      expect(result.remaining).toEqual([])
      auditRecovery(f, calls)
    })
  }

  test("a restored migration retry still uses the normal commit and restores items when that commit fails", () => {
    const f = corpusFixture()
    for (const replacement of f.replacements) {
      replacement.expected = Buffer.from('{"plugins":[]}')
      replacement.next = Buffer.from('{"plugins":["corvus-ai@0.12.0"]}')
      nodeFs.writeFileSync(replacement.path, replacement.expected)
    }
    const initial = snapshot(f.root)
    seed(f, "committed")
    expectRestored(f, initial, recoverStaging({ ...f, finishRemoval: false }))
    for (const item of f.items) item.fingerprint = fingerprint(item.path)
    let commits = 0
    expectRestored(f, initial, stageAndCommit({ ...f, commit: () => { commits++; return { committed: false } } }))
    expect(commits).toBe(1)
  })

  test("an occupied original preserves its staged copy and does not prevent other items from being restored", () => {
    const f = corpusFixture()
    seed(f)
    nodeFs.writeFileSync(f.items[3]!.path, "new user file")
    const result = recoverStaging(f)
    expect(result.outcome).toBe("partial")
    expect(result.entries.find(entry => entry.original === f.items[3]!.path)).toMatchObject({ action: "kept", reason: "EEXIST" })
    expect(result.entries.filter(entry => entry.action === "restored").length).toBe(3)
    expect(nodeFs.readFileSync(f.items[3]!.path, "utf8")).toBe("new user file")
    expect(nodeFs.lstatSync(join(f.staging, "item-3")).isSymbolicLink()).toBe(true)
    expect(inspectStaging(f.configDir).safeToDelete).toBe(false)
    nodeFs.unlinkSync(f.items[3]!.path)
    expect(recoverStaging(f).outcome).toBe("restored")
  })

  test("verification errors restore remaining content and remove completed recovery bookkeeping", () => {
    const f = corpusFixture()
    const initial = snapshot(f.root)
    seed(f, "committed")
    const result = recoverStaging({ ...f, finishRemoval: true, verify: () => { throw Object.assign(new Error("private content"), { code: "EIO" }) } })
    expectRestored(f, initial, result)
    expect(result.failure?.step).toBe("verify")
    expect(result.entries.every(entry => entry.reason === "verification-failed")).toBe(true)
  })

  test("recorded kinds are not passed to the verifier in place of current staged metadata", () => {
    const f = corpusFixture()
    const initial = snapshot(f.root)
    const record = seed(f, "committed")
    record.entries[1]!.type = "link"
    saveSeed(f, record)
    const observed: Item["type"][] = []
    const result = recoverStaging({ ...f, finishRemoval: true, verify: (item, staged) => { observed.push(item.type); return f.verify(item, staged) } })
    expect(observed).toEqual(f.items.map(item => item.type))
    expect(snapshot(f.root)).toEqual(expectedRemoval(f, initial, result))
  })

  test("inspection reports actual staged and retained items rather than a config decision", () => {
    const f = corpusFixture()
    const initial = snapshot(f.root)
    seed(f, "committed", 2)
    const before = snapshot(f.root)
    const inspection = inspectStaging(f.configDir)
    expect(inspection).toMatchObject({ present: true, readable: true, phase: "committed", staged: f.items.slice(0, 2).map(item => item.path), retained: f.items.slice(2).map(item => item.path), safeToDelete: false })
    expect("decision" in inspection).toBe(false)
    expect(snapshot(f.root)).toEqual(before)
    const result = recoverStaging({ ...f, finishRemoval: true })
    expect(result.retained).toEqual(f.items.slice(2).map(item => item.path))
    expect(snapshot(f.root)).toEqual(expectedRemoval(f, initial, result))
  })

  for (const phase of ["staging", "committed", "purging"]) {
    for (const finishRemoval of [false, true]) {
      test(`a leftover record temporary is removed during ${phase} recovery with finishing ${finishRemoval}`, () => {
        const f = corpusFixture()
        const initial = snapshot(f.root)
        seed(f, phase)
        nodeFs.writeFileSync(join(f.staging, recordTemp()), "{partial")
        const result = recoverStaging({ ...f, finishRemoval })
        expect(result.outcome).toBe(finishRemoval ? "committed" : "restored")
        expect(result.leftovers).toEqual([])
        expect(snapshot(f.root)).toEqual(expectedRemoval(f, initial, result))
      })
    }
  }

  for (const artifacts of ["empty", "temporaries"]) {
    test(`bookkeeping-only staging containing ${artifacts} is safe to clean`, () => {
      const f = fixture()
      const initial = snapshot(f.root)
      nodeFs.mkdirSync(f.staging, { mode: 0o700 })
      if (artifacts === "temporaries") nodeFs.writeFileSync(join(f.staging, recordTemp()), "{")
      const before = snapshot(f.root)
      expect(inspectStaging(f.configDir)).toEqual({ present: true, readable: true, staged: [], retained: [], safeToDelete: true })
      expect(snapshot(f.root)).toEqual(before)
      expectRestored(f, initial, recoverStaging(f))
    })
  }

  for (const beside of ["nothing else", "a record temporary", "an uncommitted record with set-aside items", "a committed record with set-aside items", "a record with no set-aside item"]) {
    for (const finishRemoval of [false, true]) {
      test(`a file named like a config backup beside ${beside} is foreign content that recovery never removes when finishing is ${finishRemoval}`, () => {
        const f = corpusFixture()
        if (beside.includes("record with")) seed(f, beside.startsWith("a committed") ? "committed" : "staging", beside.endsWith("no set-aside item") ? 0 : f.items.length)
        else nodeFs.mkdirSync(f.staging, { mode: 0o700 })
        if (beside === "a record temporary") nodeFs.writeFileSync(join(f.staging, recordTemp()), "{")
        nodeFs.writeFileSync(join(f.staging, "config-0.bak"), original)
        const before = snapshot(f.root)
        const { fs, calls } = wrapped()
        expect(inspectStaging(f.configDir, fs)).toMatchObject({ present: true, readable: false, reason: "EFOREIGN", staged: [], safeToDelete: false })
        const result = recoverStaging({ ...f, finishRemoval, fs })
        expect(result.outcome).toBe("unrecoverable")
        expect(result.failure).toMatchObject({ path: join(f.staging, "config-0.bak"), code: "EFOREIGN" })
        expect(result.leftovers).toEqual([f.staging])
        expect(result.entries).toEqual([])
        expect(snapshot(f.root)).toEqual(before)
        expect(calls.filter(call => mutators.has(call.method)).length).toBe(0)
        auditRecovery(f, calls)
      })
    }
  }

  test("a file named like a config backup that appears during a transaction survives the purge and is reported as a leftover", () => {
    const f = fixture()
    const before = snapshot(f.root)
    const backup = join(f.staging, "config-0.bak")
    const result = stageAndCommit({ ...f, commit: (requests, options) => {
      nodeFs.writeFileSync(backup, original, { mode: 0o600 })
      return commitReplacements(requests, options)
    } })
    expect(result.outcome).toBe("committed")
    expect(result.failure).toEqual({ step: "cleanup", path: backup, code: "EFOREIGN" })
    expect(result.entries.map(entry => entry.action)).toEqual(f.items.map(() => "purged"))
    expect(result.leftovers).toEqual([backup, join(f.staging, "manifest.json")])
    expect(nodeFs.readFileSync(backup).equals(original)).toBe(true)
    expect(inspectStaging(f.configDir)).toMatchObject({ present: true, readable: false, reason: "EFOREIGN", safeToDelete: false })
    const kept = new Set([stagingName, join(stagingName, "config-0.bak"), join(stagingName, "manifest.json")].map(name => join("c", name)))
    expect(snapshot(f.root).filter(entry => !kept.has(entry.path))).toEqual(expectedRemoval(f, before, result, true))
  })

  for (const invalid of ["foreign-file", "foreign-directory", "foreign-link", "linked-temporary", "directory-backup", "hardlinked-backup", "staging-file", "staging-link", "bad-temporary"]) {
    test(`${invalid} staging is left untouched and is not safe to delete`, () => {
      const f = fixture()
      if (invalid === "staging-file") nodeFs.writeFileSync(f.staging, original)
      else if (invalid === "staging-link") nodeFs.symlinkSync("../checkout", f.staging)
      else {
        nodeFs.mkdirSync(f.staging)
        if (invalid === "foreign-file") nodeFs.writeFileSync(join(f.staging, "foreign"), original)
        if (invalid === "foreign-directory") nodeFs.mkdirSync(join(f.staging, "foreign"))
        if (invalid === "foreign-link") nodeFs.symlinkSync("../../checkout", join(f.staging, "foreign"))
        if (invalid === "linked-temporary") nodeFs.symlinkSync("../../checkout/a.md", join(f.staging, recordTemp()))
        if (invalid === "directory-backup") nodeFs.mkdirSync(join(f.staging, "config-0.bak"))
        if (invalid === "hardlinked-backup") nodeFs.linkSync(join(f.checkout, "a.md"), join(f.staging, "config-0.bak"))
        if (invalid === "bad-temporary") nodeFs.writeFileSync(join(f.staging, ".manifest-invalid.tmp"), original)
      }
      expectUnrecoverable(f, snapshot(f.root), invalid.startsWith("staging-") ? "ESTAGING" : "EFOREIGN")
    })
  }

  for (const invalid of ["unreadable", "version", "phase", "staged", "type", "state", "traversal", "root-file", "nested-entry", "foreign-file"]) {
    test(`invalid ${invalid} record evidence authorizes no recovery mutation`, () => {
      const f = fixture()
      const record = seed(f)
      let reason = "EENTRY"
      if (invalid === "unreadable") nodeFs.writeFileSync(join(f.staging, "manifest.json"), "{")
      else {
        if (invalid === "version") { record.version = 99; reason = "EVERSION" }
        if (invalid === "phase") { record.phase = "invalid"; reason = "ERECORD" }
        if (invalid === "staged") record.entries[0]!.staged = "../checkout/a.md"
        if (invalid === "type") Object.assign(record.entries[0]!, { type: "socket" })
        if (invalid === "state") record.entries[0]!.state = "invalid"
        if (invalid === "traversal") record.entries[0]!.original = "agent/../AGENTS.md"
        if (invalid === "root-file") record.entries[0]!.original = "AGENTS.md"
        if (invalid === "nested-entry") record.entries[0]!.original = "skills/deep/nested"
        if (invalid === "foreign-file") { nodeFs.writeFileSync(join(f.staging, "foreign"), original); reason = "EFOREIGN" }
        saveSeed(f, record)
      }
      expectUnrecoverable(f, snapshot(f.root), invalid === "unreadable" ? "ERECORD" : reason)
    })
  }

  test("an absent config directory is not reported as staging", () => {
    const f = fixture()
    expect(inspectStaging(join(f.root, "missing"))).toEqual({ present: false })
  })

  test("bookkeeping cleanup failure does not claim that restored items are still staged", () => {
    const f = corpusFixture()
    seed(f, "committed")
    const { fs } = wrapped(call => {
      if (call.method === "rmdirSync" && call.path === f.staging) throw Object.assign(new Error("cleanup denied"), { code: "EACCES" })
    })
    const result = recoverStaging({ ...f, fs })
    expect(result.outcome).toBe("restored")
    expect(result.failure?.step).toBe("cleanup")
    expect(result.entries.every(entry => entry.action === "restored")).toBe(true)
    expect(inspectStaging(f.configDir)).toMatchObject({ readable: true, staged: [], safeToDelete: true })
    expect(recoverStaging(f).outcome).toBe("restored")
  })

  test("a transient restore failure is retried while persistent failures preserve staged items", () => {
    for (const persistent of [false, true]) {
      const f = corpusFixture()
      const initial = snapshot(f.root)
      seed(f)
      let failed = false
      const { fs } = wrapped(call => {
        if (call.method === "renameSync" && String(call.args[0]).startsWith(join(f.staging, "item-")) && (persistent || !failed)) {
          failed = true
          throw Object.assign(new Error("restore denied"), { code: "EACCES" })
        }
      })
      const result = recoverStaging({ ...f, fs })
      expect(result.outcome).toBe(persistent ? "partial" : "restored")
      if (persistent) {
        expect(result.entries.map(entry => entry.action)).toEqual(f.items.map(() => "kept"))
        expect(inspectStaging(f.configDir).safeToDelete).toBe(false)
        expectRestored(f, initial, recoverStaging(f))
      } else expectRestored(f, initial, result)
    }
  })

  test("recovery is idempotent after item restoration and completed removal", () => {
    for (const finishRemoval of [false, true]) {
      const f = corpusFixture()
      seed(f, "committed")
      expect(recoverStaging({ ...f, finishRemoval }).outcome).toBe(finishRemoval ? "committed" : "restored")
      const completed = snapshot(f.root)
      expect(recoverStaging({ ...f, finishRemoval }).outcome).toBe("restored")
      expect(snapshot(f.root)).toEqual(completed)
    }
  })

  test("every interrupted mutating call remains recoverable with either caller decision and no config access", () => {
    for (const created of [false, true]) for (const finishRemoval of [false, true]) {
      const make = () => {
        const f = corpusFixture()
        if (created) { nodeFs.unlinkSync(f.replacements[1]!.path); f.replacements[1]!.expected = null }
        return f
      }
      const reference = make()
      const trace = wrapped()
      expect(stageAndCommit({ ...reference, fs: trace.fs }).outcome).toBe("committed")
      const mutationCount = trace.calls.filter(call => mutators.has(call.method)).length
      expect(mutationCount > 0).toBe(true)
      let swept = 0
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
        try { stageAndCommit({ ...f, fs }) } catch (error) { expect(error).toBe(death) }
        for (const fd of descriptors) nodeFs.closeSync(fd)
        expect(stopped).toBe(true)
        const interrupted = snapshot(f.root)
        const audit = wrapped()
        const inspection = inspectStaging(f.configDir, audit.fs)
        expect(inspection.readable === false).toBe(false)
        expect(snapshot(f.root)).toEqual(interrupted)
        const result = recoverStaging({ ...f, finishRemoval, fs: audit.fs })
        expect(["restored", "committed"].includes(result.outcome)).toBe(true)
        expect(result.leftovers).toEqual([])
        expect(nodeFs.existsSync(f.staging)).toBe(false)
        expect(snapshot(f.checkout)).toEqual(checkout)
        const current = snapshot(f.root)
        for (const replacement of f.replacements) {
          const name = relative(f.root, replacement.path)
          expect(current.filter(entry => entry.path === name)).toEqual(interrupted.filter(entry => entry.path === name))
        }
        const published = f.replacements.every(replacement => nodeFs.existsSync(replacement.path) && nodeFs.readFileSync(replacement.path).equals(next))
        for (const item of f.items) {
          const name = relative(f.root, item.path)
          for (const entry of initial.filter(entry => entry.path === name || entry.path.startsWith(`${name}/`))) {
            const found = current.find(after => after.path === entry.path)
            if (found) expect(found).toEqual(entry)
            else expect(published || (finishRemoval && result.entries.some(report => report.original === item.path && report.action === "purged"))).toBe(true)
          }
        }
        auditRecovery(f, audit.calls)
        const completed = snapshot(f.root)
        expect(recoverStaging({ ...f, finishRemoval }).outcome).toBe("restored")
        expect(snapshot(f.root)).toEqual(completed)
        swept++
      }
      expect(swept).toBe(mutationCount)
    }
  }, 60000)
})
