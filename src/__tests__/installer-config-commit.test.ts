import { afterEach, describe, expect, test } from "bun:test"
import * as nodeFs from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { MUTATING_CALLS } from "./fixtures/installer-sandbox"

const BIN = resolve(import.meta.dir, "../../bin")
const load = async <T>(name: string): Promise<T> => (await import(pathToFileURL(join(BIN, name)).href)) as T
type Facade = Pick<typeof nodeFs, "lstatSync" | "statSync" | "fstatSync" | "readlinkSync" | "realpathSync" |
  "readFileSync" | "openSync" | "writeSync" | "fsyncSync" | "ftruncateSync" | "closeSync" | "unlinkSync" | "mkdirSync" | "rmdirSync">
interface Failure { step: string; path: string; code: string; refused?: string }
interface Result {
  committed: boolean
  changed: boolean
  written: string[]
  restored: string[]
  remaining: string[]
  backups: string[]
  failure?: Failure
  restoreFailures: Failure[]
  cleanupFailures: Failure[]
}
interface Referent { path: string; referent?: string; kind?: "regular" | "absent"; dev?: number; ino?: number; mode?: number; refused?: string; code?: string }
interface Request { path: string; inspected?: Referent; expected: Buffer | null; next: Buffer | null }
interface Observed { path: string; kind: string; nlink?: number; size?: number; mtimeMs?: number; code?: string }
interface Found { path: string; referent: string; backup: Observed; config: Observed; identical: boolean | null; usedBy?: string }
interface CommitModule {
  findConfigBackups(paths: string[], fs?: Facade): Found[]
  resolveReferent(path: string, fs?: Facade): Referent
  commitReplacements(requests: Request[], options?: { fs?: Facade }): Result
}
const { fsFacade } = await load<{ fsFacade: Facade }>("fs-facade.mjs")
const commitModule = await load<CommitModule>("config-commit.mjs")
const { resolveReferent, commitReplacements, findConfigBackups } = commitModule
const roots: string[] = []
const original = Buffer.from("private-original\0\xff", "binary")
const next = Buffer.from("replacement\0\xfe", "binary")
const sizes: [string, Buffer][] = [["shorter than", next], ["as long as", Buffer.from("replacement-long\0\xfe", "binary")], ["longer than", Buffer.from("replacement-much-longer\0\xfe", "binary")]]
const mutators = new Set<keyof Facade>(MUTATING_CALLS)
const backupOf = (path: string) => `${path}.corvus-backup`

afterEach(() => {
  for (const root of roots.splice(0)) nodeFs.rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = nodeFs.realpathSync(nodeFs.mkdtempSync(join(tmpdir(), "config-commit-")))
  roots.push(root)
  return root
}

function seed(root: string, name: string, bytes = original, mode = 0o600) {
  const path = join(root, name)
  nodeFs.writeFileSync(path, bytes, { mode })
  nodeFs.chmodSync(path, mode)
  return path
}

interface Entry { path: string; kind: string; mode: number; ino?: number; bytes?: string; target?: string }
function snapshot(root: string): Entry[] {
  const entries: Entry[] = []
  const visit = (directory: string) => {
    for (const name of nodeFs.readdirSync(directory).sort()) {
      const path = join(directory, name)
      const stat = nodeFs.lstatSync(path)
      const entry: Entry = { path: relative(root, path), kind: stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "special", mode: stat.mode & 0o7777 }
      if (entry.kind === "symlink") entry.target = nodeFs.readlinkSync(path)
      if (entry.kind === "file") Object.assign(entry, { ino: stat.ino, bytes: nodeFs.readFileSync(path).toString("hex") })
      entries.push(entry)
      if (entry.kind === "directory") visit(path)
    }
  }
  visit(root)
  return entries
}

function replaced(before: Entry[], names: string[], bytes: Buffer = next): Entry[] {
  return before.map(entry => names.includes(entry.path) ? { ...entry, bytes: bytes.toString("hex") } : entry)
}

interface Call { method: keyof Facade; args: unknown[]; path: string; at: number; index: number }
function wrapped(before: (call: Call) => void = () => {}) {
  const calls = new Map<keyof Facade, number>()
  const trace: Call[] = []
  const descriptors = new Map<number, string>()
  const fs = new Proxy(fsFacade, {
    get(target, method: keyof Facade) {
      return (...args: unknown[]) => {
        const at = (calls.get(method) ?? 0) + 1
        calls.set(method, at)
        const call = { method, args, path: typeof args[0] === "number" ? descriptors.get(args[0]) ?? "" : String(args[0]), at, index: trace.length + 1 }
        if (mutators.has(method)) trace.push(call)
        before(call)
        const value = Reflect.apply(target[method], target, args)
        if (method === "openSync") descriptors.set(Number(value), call.path)
        return value
      }
    },
  })
  return { fs, calls, trace }
}

const injected = (code = "EIO") => Object.assign(new Error("private-original"), { code })
function faults(points: { method: keyof Facade; at: number; code?: string }[]) {
  return wrapped(call => {
    const point = points.find(point => point.method === call.method && point.at === call.at)
    if (point) throw injected(point.code)
  })
}

function inspect(path: string): Referent {
  const seen = resolveReferent(path)
  return seen.refused ? { path: seen.path, referent: seen.path, kind: "absent" } : seen
}

function commit(requests: Request[], { fs = fsFacade }: { fs?: Facade } = {}): Result {
  return commitReplacements(requests.map(request => typeof request?.path === "string" ? { inspected: inspect(request.path), ...request } : request), { fs })
}

function mutations(calls: Map<keyof Facade, number>) {
  return [...calls].filter(([method]) => mutators.has(method)).reduce((total, [, count]) => total + count, 0)
}

function expectRestored(root: string, before: Entry[], result: Result, step: string) {
  expect(result.committed).toBe(false)
  expect(result.changed).toBe(false)
  expect(result.failure?.step).toBe(step)
  expect(result.remaining).toEqual([])
  expect(result.backups).toEqual([])
  expect(snapshot(root)).toEqual(before)
  expect(JSON.stringify(result).includes("private-original")).toBe(false)
}

const done = (written: string[]): Result => ({ committed: true, changed: written.length > 0, written, restored: [], remaining: [], backups: [], restoreFailures: [], cleanupFailures: [] })
const states = (from: Buffer, to: Buffer) => new Set([to.toString("hex"), ...Array.from({ length: to.length + 1 }, (_, written) =>
  Buffer.concat([to.subarray(0, written), from.subarray(written)]).toString("hex"))])

function watched(documents: { path: string; from: Buffer | null; to: Buffer }[]) {
  const problems: string[] = []
  const io = wrapped(call => {
    if (!mutators.has(call.method)) return
    const finished = documents.every(({ path, to }) => nodeFs.existsSync(path) && nodeFs.readFileSync(path).equals(to))
    for (const { path, from, to } of documents.filter(document => document.from !== null)) {
      const bytes = nodeFs.readFileSync(path)
      if (!states(from!, to).has(bytes.toString("hex")) && !states(to, from!).has(bytes.toString("hex"))) problems.push(`${call.index}: ${relative(dirname(path), path)} holds bytes no write produces`)
      if (!bytes.length) problems.push(`${call.index}: ${path} is empty`)
      if (bytes.equals(from!) || finished) continue
      if (!nodeFs.existsSync(backupOf(path)) || !nodeFs.readFileSync(backupOf(path)).equals(from!)) problems.push(`${call.index}: ${path} changed without a complete backup`)
    }
  })
  return { ...io, problems }
}

describe("a backup name found beside a config", () => {
  test("is looked for beside the physical file, once per document, without changing or opening anything for writing", () => {
    const root = fixture()
    nodeFs.mkdirSync(join(root, "physical"))
    nodeFs.symlinkSync("physical", join(root, "linked"))
    const path = seed(root, "physical/config.json")
    const alias = join(root, "alias.json")
    nodeFs.symlinkSync("linked/config.json", alias)
    const backup = seed(root, "physical/config.json.corvus-backup", next)
    seed(root, "alias.json.corvus-backup", next)
    const before = snapshot(root)
    const { fs, calls } = wrapped()
    const found = findConfigBackups([alias, path, join(root, "linked/config.json")], fs)
    expect(found).toEqual([{ path: alias, referent: path, identical: false,
      backup: { path: backup, kind: "file", nlink: 1, size: next.length, mtimeMs: nodeFs.lstatSync(backup).mtimeMs },
      config: { path, kind: "file", nlink: 1, size: original.length, mtimeMs: nodeFs.lstatSync(path).mtimeMs } }])
    expect(calls.get("readFileSync") ?? 0).toBe(0)
    expect(mutations(calls)).toBe(0)
    expect(snapshot(root)).toEqual(before)
  })

  test("says whether the two files hold the same bytes only when both are regular files of one size", () => {
    const root = fixture()
    const path = seed(root, "config.json")
    seed(root, "config.json.corvus-backup")
    expect(findConfigBackups([path])[0]!.identical).toBe(true)
    seed(root, "config.json.corvus-backup", Buffer.from(original.toString("binary").replace("p", "q"), "binary"))
    expect(findConfigBackups([path])[0]!.identical).toBe(false)
  })

  test.each(["link", "dangling link", "directory", "hard-linked file"])("reports a %s under the backup name by its kind and never reads through it", kind => {
    const root = fixture()
    const path = seed(root, "config.json")
    const backup = backupOf(path)
    const outside = seed(root, "outside", next)
    if (kind === "link") nodeFs.symlinkSync("outside", backup)
    if (kind === "dangling link") nodeFs.symlinkSync("missing", backup)
    if (kind === "directory") nodeFs.mkdirSync(backup)
    if (kind === "hard-linked file") nodeFs.linkSync(outside, backup)
    const before = snapshot(root)
    const { fs, calls } = wrapped(call => { if (call.method !== "lstatSync" && call.path === backup && kind !== "hard-linked file") throw new Error("followed") })
    const [found] = findConfigBackups([path], fs)
    expect(found!.backup).toMatchObject({ path: backup, kind: kind.endsWith("link") ? "link" : kind === "directory" ? "dir" : "file", nlink: kind === "hard-linked file" ? 2 : expect.any(Number) })
    expect(found!.identical).toBe(kind === "hard-linked file" ? false : null)
    expect(mutations(calls)).toBe(0)
    expect(snapshot(root)).toEqual(before)
  })

  test("is looked for where an absent config would be created, and beside a config name that is not a usable file", () => {
    const root = fixture()
    nodeFs.mkdirSync(join(root, "physical"))
    nodeFs.symlinkSync("physical", join(root, "linked"))
    const absent = join(root, "linked/new.json")
    const backup = seed(root, "physical/new.json.corvus-backup")
    expect(findConfigBackups([absent])).toEqual([{ path: absent, referent: join(root, "physical/new.json"), identical: null,
      backup: expect.objectContaining({ path: backup, kind: "file" }), config: { path: join(root, "physical/new.json"), kind: "absent" } }])
    const directory = join(root, "folder.json")
    nodeFs.mkdirSync(directory)
    seed(root, "folder.json.corvus-backup")
    expect(findConfigBackups([directory])[0]).toMatchObject({ referent: directory, config: { kind: "dir" }, identical: null })
    const shared = seed(root, "shared.json")
    nodeFs.linkSync(shared, join(root, "other-name.json"))
    seed(root, "shared.json.corvus-backup")
    expect(findConfigBackups([shared])[0]).toMatchObject({ referent: shared, config: { kind: "file", nlink: 2 }, identical: true })
    expect(findConfigBackups([join(root, "missing/deeper/config.json"), join(root, "physical/config.json")])).toEqual([])
  })

  test("finds nothing in files named like a former update record or a former temporary", () => {
    const root = fixture()
    const path = seed(root, "opencode.json")
    for (const name of [".corvus-ai-commit.json", ".corvus-ai-commit.json.01234567-89ab-4cde-8fab-0123456789ab.tmp",
      ".opencode.json.corvus-01234567-89ab-4cde-8fab-0123456789ab.tmp", "opencode.json.bak", ".opencode.json.corvus-backup", "opencode.json.corvus-backup.tmp"]) seed(root, name)
    expect(findConfigBackups([path, join(root, "opencode.jsonc")])).toEqual([])
  })
})

describe("config writes", () => {
  test("the default facade passes through synchronous filesystem operations", () => {
    for (const method of Object.keys(fsFacade) as (keyof Facade)[]) expect(fsFacade[method]).toBe(nodeFs[method])
  })

  test("rewrites exact binary bytes in the same file and leaves no backup behind", () => {
    const root = fixture()
    const path = seed(root, "config.json", original, 0o640)
    const before = snapshot(root)
    const result = commit([{ path, expected: original, next }])
    expect(result).toEqual(done([path]))
    expect(snapshot(root)).toEqual(replaced(before, ["config.json"]))
  })

  test("empty batches and unchanged bytes do not mutate the filesystem", () => {
    const root = fixture()
    const path = seed(root, "config.json")
    const before = snapshot(root)
    const { fs, calls } = wrapped()
    for (const requests of [[], [{ path, expected: original, next: original }]]) {
      const result = commit(requests, { fs })
      expect(result.committed).toBe(true)
      expect(result.changed).toBe(false)
      expect(result.written).toEqual([])
    }
    expect(mutations(calls)).toBe(0)
    expect(snapshot(root)).toEqual(before)
  })

  test("one document is backed up, written from the start, cut, flushed and read back before its backup is removed", () => {
    const root = fixture()
    const path = seed(root, "config.json")
    const { fs, trace } = wrapped()
    expect(commit([{ path, expected: original, next }], { fs })).toEqual(done([path]))
    expect(trace.map(call => [call.method, relative(root, call.path)])).toEqual([
      ["openSync", "config.json.corvus-backup"], ["writeSync", "config.json.corvus-backup"], ["fsyncSync", "config.json.corvus-backup"], ["closeSync", "config.json.corvus-backup"],
      ["openSync", "config.json"], ["writeSync", "config.json"], ["ftruncateSync", "config.json"], ["fsyncSync", "config.json"], ["closeSync", "config.json"],
      ["unlinkSync", "config.json.corvus-backup"],
    ])
    expect(trace[0]!.args.slice(1)).toEqual(["wx", 0o600])
    expect(trace[4]!.args[1]).toBe("r+")
    expect(trace[5]!.args.slice(2)).toEqual([0, next.length, 0])
    expect(trace[6]!.args[1]).toBe(next.length)
  })

  test("every backup of a batch is complete before the first config byte changes, and no backup goes before the last document is verified", () => {
    const root = fixture()
    const first = seed(root, "first.json", original, 0o640)
    const second = seed(root, "second.json")
    const before = snapshot(root)
    const io = watched([first, second].map(path => ({ path, from: original, to: next })))
    expect(commit([{ path: first, expected: original, next }, { path: second, expected: original, next }], { fs: io.fs })).toEqual(done([first, second]))
    expect(io.problems).toEqual([])
    const order = io.trace.filter(call => ["openSync", "unlinkSync"].includes(call.method)).map(call => `${call.method} ${relative(root, call.path)}`)
    expect(order).toEqual(["openSync first.json.corvus-backup", "openSync second.json.corvus-backup", "openSync first.json", "openSync second.json",
      "unlinkSync first.json.corvus-backup", "unlinkSync second.json.corvus-backup"])
    expect(snapshot(root)).toEqual(replaced(before, ["first.json", "second.json"]))
  })

  for (const [name, bytes] of sizes) {
    test(`a failure at any filesystem call of a write ${name} the old content leaves the same file with its bytes and mode, or a saved config with its backup named`, () => {
      const reference = fixture()
      const control = wrapped()
      commit([{ path: seed(reference, "config.json", original, 0o640), expected: original, next: bytes }], { fs: control.fs })
      expect(control.trace.length).toBe(10)
      const outcomes: string[] = []
      for (let point = 1; point <= control.trace.length; point++) {
        const root = fixture()
        const path = seed(root, "config.json", original, 0o640)
        const before = snapshot(root)
        const io = watched([{ path, from: original, to: bytes }])
        const failing = new Proxy(io.fs, { get(target, method: keyof Facade) {
          return (...args: unknown[]) => {
            if (mutators.has(method) && io.trace.length + 1 === point) { io.trace.push({ method, args, path: "", at: 0, index: point }); throw injected() }
            return Reflect.apply(target[method] as (...args: unknown[]) => unknown, target, args)
          }
        } })
        const result = commit([{ path, expected: original, next: bytes }], { fs: failing })
        expect(io.problems).toEqual([])
        expect(JSON.stringify(result).includes("private-original")).toBe(false)
        if (point < control.trace.length) {
          expectRestored(root, before, result, point <= 4 ? "backup" : "write")
          expect(result.restoreFailures).toEqual([])
          outcomes.push(result.restored.length ? "restored" : "untouched")
        } else {
          expect(result).toEqual({ ...done([path]), backups: [backupOf(path)], cleanupFailures: [{ step: "unlink", path: backupOf(path), code: "EIO" }] })
          expect(snapshot(root)).toEqual([...replaced(before, ["config.json"], bytes), { path: "config.json.corvus-backup", kind: "file", mode: 0o600, ino: expect.any(Number), bytes: original.toString("hex") }])
          outcomes.push("saved")
        }
      }
      expect(outcomes).toEqual(["untouched", "untouched", "untouched", "untouched", "untouched", "untouched", "restored", "restored", "restored", "saved"])
    })

    test(`short writes finish a write ${name} the old content, and a write that makes no progress restores it`, () => {
      const root = fixture()
      const path = seed(root, "config.json")
      const before = snapshot(root)
      const slow = watched([{ path, from: original, to: bytes }])
      const fs = new Proxy(slow.fs, { get: (target, method: keyof Facade) => method !== "writeSync" ? target[method]
        : (fd: number, buffer: Buffer, offset: number, length: number, position: number) => target.writeSync(fd, buffer, offset, Math.min(length, 5), position) })
      expect(commit([{ path, expected: original, next: bytes }], { fs }).committed).toBe(true)
      expect(slow.problems).toEqual([])
      expect(slow.calls.get("writeSync")).toBe(Math.ceil(original.length / 5) + Math.ceil(bytes.length / 5))
      expect(snapshot(root)).toEqual(replaced(before, ["config.json"], bytes))
      for (const stall of [1, 2]) {
        const stuck = watched([{ path, from: bytes, to: original }])
        let writes = 0
        const zero = new Proxy(stuck.fs, { get: (target, method: keyof Facade) => method !== "writeSync" ? target[method]
          : (fd: number, buffer: Buffer, offset: number, length: number, position: number) => stuck.trace.some(call => call.method === "openSync" && call.args[1] === "r+") && ++writes >= stall && writes <= 2
            ? 0 : target.writeSync(fd, buffer, offset, Math.min(length, 5), position) })
        const result = commit([{ path, expected: bytes, next: original }], { fs: zero })
        expectRestored(root, replaced(before, ["config.json"], bytes), result, "write")
        expect(result.restored).toEqual(stall === 1 ? [] : [path])
        expect(stuck.problems).toEqual([])
      }
    })
  }

  test("a write that cannot be undone keeps the backup and names both files", () => {
    const root = fixture()
    const first = seed(root, "first.json")
    const second = seed(root, "second.json")
    const before = snapshot(root)
    const { fs } = wrapped(call => {
      if (call.method === "openSync" && call.path === second && call.args[1] === "r+") throw injected("EACCES")
      if (call.method === "writeSync" && call.path === first && call.at > 3) throw injected()
    })
    const result = commit([{ path: first, expected: original, next }, { path: second, expected: original, next }], { fs })
    expect(result).toEqual({ committed: false, changed: true, written: [first, second], restored: [], remaining: [first], backups: [backupOf(first)],
      failure: { step: "write", path: second, code: "EACCES" }, restoreFailures: [{ step: "restore", path: first, code: "EIO" }], cleanupFailures: [] })
    expect(snapshot(root)).toEqual([...replaced(before, ["first.json"]), { path: "first.json.corvus-backup", kind: "file", mode: 0o600, ino: expect.any(Number), bytes: original.toString("hex") }]
      .sort((left, right) => left.path < right.path ? -1 : 1))
    expect(JSON.stringify(result).includes("private-original")).toBe(false)
  })

  test("a backup is created exclusively, owner-only whatever the umask, beside the physical file of a linked document", () => {
    const root = fixture()
    nodeFs.mkdirSync(join(root, "physical"))
    const path = seed(root, join("physical", "config.json"))
    const alias = join(root, "alias.json")
    nodeFs.symlinkSync(join("physical", "config.json"), alias)
    const before = snapshot(root)
    const modes: number[] = []
    const { fs, calls } = wrapped(call => {
      if (call.method === "openSync" && call.args[1] === "r+") modes.push(nodeFs.lstatSync(backupOf(path)).mode & 0o7777)
    })
    const previous = process.umask(0o022)
    let result: Result
    try { result = commit([{ path: alias, expected: original, next }], { fs }) } finally { process.umask(previous) }
    expect(result).toEqual(done([path]))
    expect(modes).toEqual([0o600])
    expect(calls.get("openSync")).toBe(2)
    expect(snapshot(root)).toEqual(replaced(before, [join("physical", "config.json")]))
  })

  test.each(["file", "link to a file", "dangling link", "directory"])("a %s already at the backup name refuses the whole batch before anything changes and is never opened or followed", kind => {
    const root = fixture()
    const first = seed(root, "first.json")
    const second = seed(root, "second.json")
    const outside = seed(root, "outside", Buffer.from("user file"))
    const backup = backupOf(second)
    if (kind === "file") seed(root, "second.json.corvus-backup", Buffer.from("earlier"))
    if (kind === "link to a file") nodeFs.symlinkSync("outside", backup)
    if (kind === "dangling link") nodeFs.symlinkSync("missing", backup)
    if (kind === "directory") nodeFs.mkdirSync(backup)
    const before = snapshot(root)
    const { fs, calls } = wrapped(call => { if (call.path === backup && call.method !== "lstatSync") throw new Error("touched") })
    const result = commit([{ path: first, expected: original, next }, { path: second, expected: original, next }], { fs })
    expectRestored(root, before, { ...result, backups: [] }, "backup")
    expect(result.failure).toEqual({ step: "backup", path: second, code: "EEXIST" })
    expect(mutations(calls)).toBe(0)
    expect(nodeFs.readFileSync(outside, "utf8")).toBe("user file")
  })

  test("a backup name that appears after the checks is not overwritten, and a directory that cannot hold a backup refuses before any config byte changes", () => {
    for (const cause of ["appears", "denied"]) {
      const root = fixture()
      const first = seed(root, "first.json")
      const second = seed(root, "second.json")
      const before = snapshot(root)
      const { fs, calls } = wrapped(call => {
        if (call.method !== "openSync" || call.path !== backupOf(second)) return
        if (cause === "denied") throw injected("EACCES")
        nodeFs.writeFileSync(backupOf(second), "another writer")
      })
      const result = commit([{ path: first, expected: original, next }, { path: second, expected: original, next }], { fs })
      expect(result.failure).toEqual({ step: "backup", path: second, code: cause === "denied" ? "EACCES" : "EEXIST" })
      expect(result).toMatchObject({ committed: false, changed: false, written: [], restored: [], remaining: [], backups: [] })
      expect(calls.get("ftruncateSync") ?? 0).toBe(0)
      expect(snapshot(root)).toEqual(cause === "denied" ? before
        : [...before, { path: "second.json.corvus-backup", kind: "file", mode: expect.any(Number), ino: expect.any(Number), bytes: Buffer.from("another writer").toString("hex") }].sort((left, right) => left.path < right.path ? -1 : 1))
    }
  })

  test("a backup that reads back differently stops the commit before any config byte changes, and the file this call created is removed", () => {
    const root = fixture()
    const path = seed(root, "config.json")
    const before = snapshot(root)
    const { fs, calls } = wrapped(call => { if (call.method === "closeSync") nodeFs.writeFileSync(backupOf(path), "short") })
    const result = commit([{ path, expected: original, next }], { fs })
    expectRestored(root, before, result, "backup")
    expect(result.failure).toEqual({ step: "backup", path, code: "EIO" })
    expect(result).toMatchObject({ written: [], restored: [], cleanupFailures: [] })
    expect(calls.get("openSync")).toBe(1)
  })

  test("a file that takes the place of this call's backup is not removed and is named", () => {
    const root = fixture()
    const path = seed(root, "config.json")
    const { fs } = wrapped(call => {
      if (call.method !== "ftruncateSync") return
      nodeFs.renameSync(backupOf(path), join(root, "moved"))
      nodeFs.writeFileSync(backupOf(path), "another writer")
    })
    const result = commit([{ path, expected: original, next }], { fs })
    expect(result).toEqual({ ...done([path]), backups: [backupOf(path)], cleanupFailures: [{ step: "unlink", path: backupOf(path), code: "ESTALE" }] })
    expect(nodeFs.readFileSync(backupOf(path), "utf8")).toBe("another writer")
    expect(nodeFs.readFileSync(join(root, "moved")).equals(original)).toBe(true)
    expect(nodeFs.readFileSync(path).equals(next)).toBe(true)
  })

  for (const physical of ["opencode.json", "opencode.jsonc"]) {
    test(`aliased names keep their link and write ${physical} only once`, () => {
      const root = fixture()
      const path = seed(root, physical)
      const alias = join(root, physical === "opencode.json" ? "opencode.jsonc" : "opencode.json")
      nodeFs.symlinkSync(physical, alias)
      const before = snapshot(root)
      const { fs, calls } = wrapped()
      const result = commit([{ path: alias, expected: original, next }, { path, expected: original, next }], { fs })
      expect(result).toEqual(done([path]))
      expect(calls.get("openSync")).toBe(2)
      expect(calls.get("ftruncateSync")).toBe(1)
      expect(snapshot(root)).toEqual(replaced(before, [physical]))
      expect(resolveReferent(alias)).toMatchObject({ referent: path, kind: "regular", mode: 0o600 })
    })
  }

  test("an aliased document is restored only once", () => {
    const root = fixture()
    const first = seed(root, "first.json")
    const second = seed(root, "second.json")
    const alias = join(root, "alias.json")
    nodeFs.symlinkSync("first.json", alias)
    const before = snapshot(root)
    const { fs, calls } = faults([{ method: "ftruncateSync", at: 2 }])
    const result = commit([{ path: alias, expected: original, next }, { path: first, expected: original, next }, { path: second, expected: original, next }], { fs })
    expectRestored(root, before, result, "write")
    expect(result.written).toEqual([first, second])
    expect(result.restored).toEqual([second, first])
    expect(calls.get("ftruncateSync")).toBe(4)
  })

  test("conflicting aliases are refused before any filesystem mutation", () => {
    for (const mismatch of ["expected", "next"]) {
      const root = fixture()
      const first = seed(root, "first.json")
      const path = seed(root, "config.json")
      const alias = join(root, "alias.json")
      nodeFs.symlinkSync("config.json", alias)
      const before = snapshot(root)
      const { fs, calls } = wrapped()
      const conflict = { path: alias, expected: mismatch === "expected" ? next : original, next: mismatch === "next" ? original : next }
      const result = commit([{ path: first, expected: original, next }, { path, expected: original, next }, conflict], { fs })
      expectRestored(root, before, result, "aliases")
      expect(result.failure?.code).toBe("EALIAS")
      expect(mutations(calls)).toBe(0)
    }
  })

  for (const kind of ["hardlink", "dangling", "non-regular", "unresolvable", "dangling-parent", "non-directory-parent"]) {
    test(`${kind} aliases are refused before any other document changes`, () => {
      const root = fixture()
      const first = seed(root, "first.json")
      const target = join(root, "target.json")
      let path = join(root, "alias.json")
      if (kind === "hardlink") { seed(root, "target.json"); nodeFs.linkSync(target, path) }
      if (kind === "dangling") nodeFs.symlinkSync("missing.json", path)
      if (kind === "non-regular") { nodeFs.mkdirSync(target); nodeFs.symlinkSync("target.json", path) }
      if (kind === "unresolvable") nodeFs.symlinkSync("alias.json", path)
      if (kind === "dangling-parent") { nodeFs.symlinkSync("missing", path); path = join(path, "config.json") }
      if (kind === "non-directory-parent") { seed(root, "alias.json"); path = join(path, "config.json") }
      const before = snapshot(root)
      const { fs, calls } = wrapped()
      const refused = kind === "dangling-parent" ? "dangling" : kind === "non-directory-parent" ? "non-regular" : kind
      expect(resolveReferent(path).refused).toBe(refused)
      const result = commit([{ path: first, expected: original, next }, { path, expected: original, next }], { fs })
      expectRestored(root, before, result, "resolve")
      expect(result.failure?.refused).toBe(refused)
      expect(mutations(calls)).toBe(0)
    })
  }

  test("socket referents are refused without reading or replacing them", async () => {
    const root = fixture()
    const path = join(root, "socket")
    const alias = join(root, "alias")
    const server = createServer()
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(path, resolve) })
    try {
      nodeFs.symlinkSync("socket", alias)
      const before = snapshot(root)
      for (const target of [path, alias]) {
        const { fs, calls } = wrapped()
        expect(resolveReferent(target, fs).refused).toBe("non-regular")
        const result = commit([{ path: target, expected: original, next }], { fs })
        expectRestored(root, before, result, "resolve")
        expect(result.failure?.refused).toBe("non-regular")
        expect(calls.get("readFileSync") ?? 0).toBe(0)
        expect(mutations(calls)).toBe(0)
        if (target === path) expect(calls.get("realpathSync") ?? 0).toBe(0)
      }
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  })

  test("known special leaves are refused from metadata before canonicalization", () => {
    for (const kind of ["fifo", "character-device", "directory", "socket"]) {
      const root = fixture()
      const path = seed(root, "special")
      const before = snapshot(root)
      const { fs: base, calls } = wrapped(({ method }) => {
        if (method === "realpathSync") throw Object.assign(new Error("private-original"), { code: "EOPNOTSUPP" })
      })
      const fs = new Proxy(base, { get(target, method: keyof Facade) {
        if (method !== "lstatSync") return target[method]
        return (...args: unknown[]) => {
          const stat = Reflect.apply(target[method], target, args)
          return new Proxy(stat, { get(value, key) {
            if (key === "isFile" || key === "isSymbolicLink") return () => false
            if (key === "isDirectory") return () => kind === "directory"
            return Reflect.get(value, key)
          } })
        }
      } })
      const result = commit([{ path, expected: original, next }], { fs })
      expectRestored(root, before, result, "resolve")
      expect(result.failure?.refused).toBe("non-regular")
      expect(calls.get("realpathSync") ?? 0).toBe(0)
      expect(calls.get("readFileSync") ?? 0).toBe(0)
      expect(mutations(calls)).toBe(0)
    }
  })

  test("failed symlink canonicalization uses target metadata only to refine refusals", () => {
    for (const kind of ["fifo", "character-device", "directory", "socket", "hardlink", "regular"]) {
      const root = fixture()
      const first = seed(root, "first.json")
      seed(root, "target")
      const alias = join(root, "alias")
      nodeFs.symlinkSync("target", alias)
      const before = snapshot(root)
      const { fs: base, calls } = wrapped(({ method, args }) => {
        if (method === "realpathSync" && args[0] === alias) throw Object.assign(new Error("private-original"), { code: "EOPNOTSUPP" })
      })
      const fs = new Proxy(base, { get(target, method: keyof Facade) {
        if (method !== "statSync") return target[method]
        return (...args: unknown[]) => {
          const stat = Reflect.apply(target[method], target, args)
          return new Proxy(stat, { get(value, key) {
            if (key === "isFile") return () => kind === "regular" || kind === "hardlink"
            if (key === "isDirectory") return () => kind === "directory"
            if (key === "nlink" && kind === "hardlink") return 2
            return Reflect.get(value, key)
          } })
        }
      } })
      const result = commit([{ path: first, expected: original, next }, { path: alias, expected: original, next }], { fs })
      expectRestored(root, before, result, "resolve")
      expect(result.failure?.refused).toBe(kind === "regular" ? "unresolvable" : kind === "hardlink" ? "hardlink" : "non-regular")
      expect(calls.get("statSync")).toBe(1)
      expect(calls.get("readFileSync") ?? 0).toBe(0)
      expect(mutations(calls)).toBe(0)
    }
  })

  test("failed parent-link canonicalization distinguishes non-directories without permitting creation", () => {
    for (const kind of ["fifo", "character-device", "socket", "regular", "directory"]) {
      const root = fixture()
      nodeFs.mkdirSync(join(root, "physical"))
      const alias = join(root, "alias")
      nodeFs.symlinkSync("physical", alias)
      const path = join(alias, "config.json")
      const before = snapshot(root)
      const { fs: base, calls } = wrapped(({ method, args }) => {
        if (method === "realpathSync" && args[0] === alias) throw Object.assign(new Error("private-original"), { code: "EOPNOTSUPP" })
      })
      const fs = new Proxy(base, { get(target, method: keyof Facade) {
        if (method !== "statSync") return target[method]
        return (...args: unknown[]) => {
          const stat = Reflect.apply(target[method], target, args)
          return new Proxy(stat, { get(value, key) {
            if (key === "isDirectory") return () => kind === "directory"
            return Reflect.get(value, key)
          } })
        }
      } })
      const result = commit([{ path, expected: null, next }], { fs })
      expectRestored(root, before, result, "resolve")
      expect(result.failure?.refused).toBe(kind === "directory" ? "unresolvable" : "non-regular")
      expect(calls.get("statSync")).toBe(1)
      expect(calls.get("readFileSync") ?? 0).toBe(0)
      expect(mutations(calls)).toBe(0)
    }
  })

  test("target metadata errors preserve dangling, invalid-parent and unresolved refusals", () => {
    for (const code of ["ENOENT", "ENOTDIR", "ELOOP", "EACCES"]) {
      const root = fixture()
      seed(root, "target")
      const path = join(root, "alias")
      nodeFs.symlinkSync("target", path)
      const before = snapshot(root)
      const { fs, calls } = wrapped(({ method }) => {
        if (method === "realpathSync") throw Object.assign(new Error("private-original"), { code: "EOPNOTSUPP" })
        if (method === "statSync") throw Object.assign(new Error("private-original"), { code })
      })
      const result = commit([{ path, expected: original, next }], { fs })
      expectRestored(root, before, result, "resolve")
      expect(result.failure?.refused).toBe(code === "ENOENT" ? "dangling" : code === "ENOTDIR" ? "non-regular" : "unresolvable")
      expect(calls.get("readFileSync") ?? 0).toBe(0)
      expect(mutations(calls)).toBe(0)
    }
  })

  test("all expected bytes and absent expectations are checked before any write", () => {
    for (const shape of ["different-bytes", "expected-absent", "expected-present"]) {
      const root = fixture()
      const first = seed(root, "first.json")
      const path = shape === "expected-present" ? join(root, "config.json") : seed(root, "config.json")
      const before = snapshot(root)
      const { fs, calls } = wrapped()
      const expected = shape === "expected-absent" ? null : next
      const result = commit([{ path: first, expected: original, next }, { path, expected, next }], { fs })
      expectRestored(root, before, result, "check")
      expect(result.failure?.code).toBe("ESTALE")
      expect(mutations(calls)).toBe(0)
    }
  })

  test("resolution and snapshot read errors refuse the entire batch before writes", () => {
    for (const method of ["lstatSync", "realpathSync", "readFileSync"] as const) {
      const root = fixture()
      const path = seed(root, "config.json")
      const before = snapshot(root)
      const { fs, calls } = faults([{ method, at: 1 }])
      const result = commit([{ path, expected: original, next }], { fs })
      expectRestored(root, before, result, method === "readFileSync" ? "read" : "resolve")
      expect(result.failure?.code).toBe("EIO")
      expect(mutations(calls)).toBe(0)
    }
  })

  test("malformed requests are refused before writes and never surface their values", () => {
    const root = fixture()
    const path = seed(root, "config.json")
    const before = snapshot(root)
    const { fs, calls } = wrapped()
    const result = commit([{ path, expected: original, next: "private-original" } as unknown as Request], { fs })
    expectRestored(root, before, result, "validate")
    expect(result.failure?.code).toBe("EINVAL")
    expect(mutations(calls)).toBe(0)
  })

  test("changed bytes, mode or file discovered just before the write are not overwritten", () => {
    for (const change of ["bytes", "mode", "inode"]) {
      const root = fixture()
      const path = seed(root, "config.json")
      const before = snapshot(root)
      const { fs } = wrapped(call => {
        if (call.method !== "closeSync" || call.at !== 1) return
        if (change === "bytes") nodeFs.writeFileSync(path, next)
        if (change === "mode") nodeFs.chmodSync(path, 0o640)
        if (change === "inode") { const other = seed(root, "other.json"); nodeFs.renameSync(other, path) }
      })
      const result = commit([{ path, expected: original, next }], { fs })
      expect(result).toMatchObject({ committed: false, changed: false, written: [], restored: [], remaining: [], backups: [], failure: { step: "check", code: "ESTALE" } })
      const expected = change === "bytes" ? replaced(before, ["config.json"]) : change === "mode" ? before.map(entry => ({ ...entry, mode: 0o640 })) : before.map(entry => ({ ...entry, ino: expect.any(Number) }))
      expect(snapshot(root)).toEqual(expected)
    }
  })

  test("bytes another writer adds between the last check and the write are kept, with the backup removed", () => {
    const root = fixture()
    const path = seed(root, "config.json")
    const { fs } = wrapped(call => { if (call.method === "openSync" && call.args[1] === "r+") nodeFs.appendFileSync(path, "// mine") })
    const result = commit([{ path, expected: original, next }], { fs })
    expect(result).toMatchObject({ committed: false, changed: false, written: [], restored: [], remaining: [], backups: [], failure: { step: "write", path, code: "ESTALE" } })
    expect(nodeFs.readFileSync(path).equals(Buffer.concat([original, Buffer.from("// mine")]))).toBe(true)
    expect(nodeFs.readdirSync(root)).toEqual(["config.json"])
  })

  test("a document that reads back differently after its write is not saved: another writer's bytes stay, and the backup is kept and named", () => {
    const root = fixture()
    const path = seed(root, "config.json")
    const { fs } = wrapped(call => { if (call.method === "closeSync" && call.at === 2) nodeFs.writeFileSync(path, "another writer") })
    const result = commit([{ path, expected: original, next }], { fs })
    expect(result).toEqual({ committed: false, changed: true, written: [path], restored: [], remaining: [path], backups: [backupOf(path)],
      failure: { step: "write", path, code: "EIO" }, restoreFailures: [{ step: "restore", path, code: "ESTALE" }], cleanupFailures: [] })
    expect(nodeFs.readFileSync(path, "utf8")).toBe("another writer")
    expect(nodeFs.readFileSync(backupOf(path)).equals(original)).toBe(true)
  })

  test("a retargeted alias is not followed during the write", () => {
    const root = fixture()
    const path = seed(root, "config.json")
    seed(root, "other.json")
    const alias = join(root, "alias.json")
    nodeFs.symlinkSync("config.json", alias)
    const before = snapshot(root)
    const { fs } = wrapped(call => {
      if (call.method === "closeSync" && call.at === 1) { nodeFs.unlinkSync(alias); nodeFs.symlinkSync("other.json", alias) }
    })
    const result = commit([{ path: alias, expected: original, next }], { fs })
    expect(result.committed).toBe(false)
    expect(result.failure?.step).toBe("check")
    expect(snapshot(root)).toEqual(before.map(entry => entry.path === "alias.json" ? { ...entry, target: "other.json" } : entry))
    expect(nodeFs.readFileSync(path).equals(original)).toBe(true)
  })

  test.each([[0o022, 0o644, 0o755], [0o077, 0o600, 0o700], [0o027, 0o640, 0o750]])("a new document and its missing parent directories get the modes umask %o gives", (umask, fileMode, directoryMode) => {
    const root = fixture()
    const path = join(root, "nested", "deeper", "config.json")
    expect(resolveReferent(path)).toEqual({ path, referent: path, kind: "absent" })
    const { fs, trace } = wrapped()
    const previous = process.umask(umask)
    let result: Result
    try { result = commit([{ path, expected: null, next }], { fs }) } finally { process.umask(previous) }
    expect(result).toEqual(done([path]))
    expect(snapshot(root)).toEqual([
      { path: "nested", kind: "directory", mode: directoryMode }, { path: join("nested", "deeper"), kind: "directory", mode: directoryMode },
      { path: join("nested", "deeper", "config.json"), kind: "file", mode: fileMode, ino: expect.any(Number), bytes: next.toString("hex") },
    ])
    expect(trace.map(call => call.method)).toEqual(["mkdirSync", "mkdirSync", "openSync", "writeSync", "fsyncSync", "closeSync"])
    expect(trace[2]!.args.slice(1)).toEqual(["wx", undefined])
  })

  test("absent documents reached through a directory alias are created only once", () => {
    const root = fixture()
    nodeFs.mkdirSync(join(root, "physical"))
    nodeFs.symlinkSync("physical", join(root, "alias"))
    const path = join(root, "physical", "nested", "config.json")
    const alias = join(root, "alias", "nested", "config.json")
    const before = snapshot(root)
    const { fs, calls } = wrapped()
    const result = commit([{ path: alias, expected: null, next }, { path, expected: null, next }], { fs })
    expect(result).toEqual(done([path]))
    expect(calls.get("openSync")).toBe(1)
    expect(snapshot(root).filter(entry => before.some(previous => previous.path === entry.path))).toEqual(before)
    expect(snapshot(root).filter(entry => !before.some(previous => previous.path === entry.path)).map(entry => [entry.path, entry.kind, entry.bytes])).toEqual([
      [join("physical", "nested"), "directory", undefined],
      [join("physical", "nested", "config.json"), "file", next.toString("hex")],
    ])
  })

  test("a failure at any filesystem call of a first creation removes the file and only the directories this call created", () => {
    for (let point = 1; point <= 6; point++) {
      const root = fixture()
      nodeFs.mkdirSync(join(root, "existing"))
      const path = join(root, "existing", "nested", "deeper", "config.json")
      const before = snapshot(root)
      const io = wrapped(call => { if (mutators.has(call.method) && call.index === point) throw injected() })
      const result = commit([{ path, expected: null, next }], { fs: io.fs })
      expectRestored(root, before, result, point <= 2 ? "mkdir" : "create")
      expect(result.restoreFailures).toEqual([])
      expect(result.cleanupFailures).toEqual([])
      expect(result.written).toEqual(point <= 3 ? [] : [path])
    }
  })

  test("a later failure removes a newly created document with its parents and restores nothing else", () => {
    const root = fixture()
    const second = seed(root, "second.json")
    const path = join(root, "nested", "deeper", "config.json")
    const before = snapshot(root)
    const { fs } = faults([{ method: "ftruncateSync", at: 1 }])
    const result = commit([{ path, expected: null, next }, { path: second, expected: original, next }], { fs })
    expectRestored(root, before, result, "write")
    expect(result.written).toEqual([path, second])
    expect(result.restored).toEqual([second])
  })

  test("exclusive creation leaves a newly appeared document intact and restores earlier writes", () => {
    const root = fixture()
    const first = seed(root, "first.json")
    const path = join(root, "new.json")
    const before = snapshot(root)
    const { fs } = wrapped(call => { if (call.method === "openSync" && call.path === path) seed(root, "new.json", original, 0o640) })
    const result = commit([{ path: first, expected: original, next }, { path, expected: null, next }], { fs })
    expect(result).toMatchObject({ committed: false, failure: { step: "create", path, code: "EEXIST" }, written: [first], restored: [first], remaining: [], backups: [], restoreFailures: [] })
    expect(snapshot(root)).toEqual([...before, { path: "new.json", kind: "file", mode: 0o640, ino: expect.any(Number), bytes: original.toString("hex") }])
  })

  test.each(["rewrote", "swapped for another file"])("a created document that another writer %s is kept when the commit is undone", change => {
    const root = fixture()
    const second = seed(root, "second.json")
    const path = join(root, "nested", "config.json")
    const { fs } = wrapped(call => {
      if (call.method !== "ftruncateSync" || call.at !== 1) return
      if (change === "rewrote") nodeFs.writeFileSync(path, "user content")
      else { nodeFs.writeFileSync(`${path}.fresh`, next); nodeFs.renameSync(`${path}.fresh`, path) }
      throw injected()
    })
    const result = commit([{ path, expected: null, next }, { path: second, expected: original, next }], { fs })
    expect(result).toMatchObject({ committed: false, changed: true, restored: [second], remaining: [path, dirname(path)], backups: [],
      restoreFailures: [{ step: "unlink", path, code: "ESTALE" }], cleanupFailures: [{ step: "rmdir", path: dirname(path), code: "ENOTEMPTY" }] })
    expect(nodeFs.readFileSync(path, "utf8")).toBe(change === "rewrote" ? "user content" : next.toString("utf8"))
    expect(nodeFs.readFileSync(second).equals(original)).toBe(true)
  })

  test("undoing a commit never removes a document or a directory that existed before it", () => {
    const root = fixture()
    nodeFs.mkdirSync(join(root, "existing"))
    const first = seed(root, "existing/first.json")
    const earlier = seed(root, "existing/first.json.bak", Buffer.from("earlier run"))
    const path = join(root, "existing", "new.json")
    const before = snapshot(root)
    const io = wrapped(call => { if (call.method === "fsyncSync" && call.path === path) throw injected() })
    const result = commit([{ path: first, expected: original, next }, { path, expected: null, next }], { fs: io.fs })
    expectRestored(root, before, result, "create")
    expect(io.trace.filter(call => ["unlinkSync", "rmdirSync"].includes(call.method)).map(call => call.path).sort()).toEqual([path, backupOf(first)].sort())
    expect(nodeFs.readFileSync(earlier, "utf8")).toBe("earlier run")
  })

  test("a directory that cannot be removed while a creation is undone is named, not retried", () => {
    const root = fixture()
    const path = join(root, "nested", "config.json")
    const { fs, calls } = faults([{ method: "writeSync", at: 1 }, { method: "rmdirSync", at: 1 }])
    const result = commit([{ path, expected: null, next }], { fs })
    expect(result).toMatchObject({ committed: false, changed: true, remaining: [dirname(path)], cleanupFailures: [{ step: "rmdir", path: dirname(path), code: "EIO" }] })
    expect(calls.get("rmdirSync")).toBe(1)
    expect(nodeFs.readdirSync(dirname(path))).toEqual([])
  })
})

const FORMER_RECORD = ".corvus-ai-commit.json"
const FORMER_NAMES = [`${FORMER_RECORD}.01234567-89ab-4cde-8fab-0123456789ab.tmp`, ".opencode.json.corvus-01234567-89ab-4cde-8fab-0123456789ab.tmp", ".opencode.jsonc.corvus-01234567-89ab-4cde-8fab-0123456789ab.tmp"]

function pairFixture(missingSecond = false) {
  const root = fixture()
  const first = seed(root, "opencode.json", original, 0o640)
  const second = missingSecond ? join(root, "opencode.jsonc") : seed(root, "opencode.jsonc")
  const requests = [{ path: first, expected: original, next }, { path: second, expected: missingSecond ? null : original, next }]
  return { root, first, second, requests }
}

function stoppedAt(cut: number, after: boolean) {
  let index = 0
  let stopped = false
  const descriptors = new Set<number>()
  const fs = new Proxy(fsFacade, { get(target, method: keyof Facade) {
    return (...args: unknown[]) => {
      const stop = () => { stopped = true; throw Object.assign(new Error("interrupted"), { code: "EINTERRUPTED" }) }
      if (stopped) stop()
      const hit = mutators.has(method) && ++index === cut
      if (hit && !after) stop()
      const value = Reflect.apply(target[method], target, args)
      if (method === "openSync") descriptors.add(value)
      if (method === "closeSync") descriptors.delete(Number(args[0]))
      if (hit && after) stop()
      return value
    }
  } })
  return { fs, close: () => { for (const fd of descriptors) nodeFs.closeSync(fd) } }
}

describe("two-document commits", () => {
  test("files named like a former update record or a former temporary are never touched", () => {
    for (const kind of ["file", "link", "directory"]) {
      const fx = pairFixture()
      const planted = [FORMER_RECORD, ...FORMER_NAMES].map(name => join(fx.root, name))
      if (kind === "file") seed(fx.root, FORMER_RECORD, Buffer.from("user notes"))
      if (kind === "link") nodeFs.symlinkSync("opencode.json", planted[0]!)
      if (kind === "directory") nodeFs.mkdirSync(planted[0]!)
      for (const name of FORMER_NAMES) seed(fx.root, name, Buffer.from("user draft"))
      const before = snapshot(fx.root)
      const { fs } = wrapped(call => { for (const path of planted) expect(call.args.includes(path)).toBe(false) })
      expect(commit(fx.requests, { fs })).toEqual(done([fx.first, fx.second]))
      expect(snapshot(fx.root)).toEqual(replaced(before, ["opencode.json", "opencode.jsonc"]))
    }
  })

  test("a document linked to a file carrying the former record name is written through its link", () => {
    const root = fixture()
    const referent = seed(root, FORMER_RECORD)
    const first = join(root, "opencode.json")
    nodeFs.symlinkSync(FORMER_RECORD, first)
    const second = seed(root, "opencode.jsonc")
    const before = snapshot(root)
    expect(commit([{ path: first, expected: original, next }, { path: second, expected: original, next }])).toEqual(done([referent, second]))
    expect(snapshot(root)).toEqual(replaced(before, [FORMER_RECORD, "opencode.jsonc"]))
  })

  test("a failure on the second document restores the first in the same file, at every filesystem call up to the last verified write", () => {
    for (const missing of [false, true]) {
      const control = pairFixture(missing)
      const reference = wrapped()
      expect(commit(control.requests, { fs: reference.fs })).toEqual(done([control.first, control.second]))
      const committedAt = reference.trace.findIndex(call => call.method === "unlinkSync")
      expect(reference.trace.length).toBe(missing ? 14 : 20)
      for (let point = 1; point <= reference.trace.length; point++) {
        const fx = pairFixture(missing)
        const before = snapshot(fx.root)
        const io = watched([{ path: fx.first, from: original, to: next }, { path: fx.second, from: missing ? null : original, to: next }])
        const fs = new Proxy(io.fs, { get: (target, method: keyof Facade) => (...args: unknown[]) => {
          if (mutators.has(method) && io.trace.length + 1 === point) { io.trace.push({ method, args, path: "", at: 0, index: point }); throw injected() }
          return Reflect.apply(target[method] as (...args: unknown[]) => unknown, target, args)
        } })
        const result = commit(fx.requests, { fs })
        expect(io.problems).toEqual([])
        if (point <= committedAt) {
          expect(result).toMatchObject({ committed: false, changed: false, remaining: [], backups: [], restoreFailures: [], cleanupFailures: [] })
          expect(snapshot(fx.root)).toEqual(before)
        } else {
          const left = reference.trace[point - 1]!.path
          expect(result).toEqual({ ...done([fx.first, fx.second]), backups: [join(fx.root, relative(control.root, left))], cleanupFailures: [expect.objectContaining({ step: "unlink", code: "EIO" })] })
          expect(snapshot(fx.root).filter(entry => !entry.path.endsWith(".corvus-backup"))).toEqual(replaced(missing ? [...before, { path: "opencode.jsonc", kind: "file", mode: expect.any(Number), ino: expect.any(Number) }] : before, ["opencode.json", "opencode.jsonc"]))
        }
      }
    }
  })

  test("a simulated stop at any filesystem call leaves each document in a state the write produces, with a complete backup whenever a byte changed, and a later commit refuses while a backup remains", () => {
    for (const missing of [false, true]) {
      const control = pairFixture(missing)
      const reference = wrapped()
      expect(commit(control.requests, { fs: reference.fs }).committed).toBe(true)
      const found = new Set<string>()
      for (const after of [false, true]) {
        for (let cut = 1; cut <= reference.trace.length; cut++) {
          const fx = pairFixture(missing)
          const interrupted = stoppedAt(cut, after)
          try { commit(fx.requests, { fs: interrupted.fs }) }
          finally { interrupted.close() }
          for (const path of missing ? [fx.first] : [fx.first, fx.second]) {
            const bytes = nodeFs.readFileSync(path)
            expect(states(original, next).has(bytes.toString("hex"))).toBe(true)
            if (!bytes.equals(original) && !bytes.equals(next)) expect(nodeFs.readFileSync(backupOf(path)).equals(original)).toBe(true)
          }
          if (missing && nodeFs.existsSync(fx.second)) expect(next.subarray(0, nodeFs.statSync(fx.second).size).equals(nodeFs.readFileSync(fx.second))).toBe(true)
          const backups = findConfigBackups([fx.first, fx.second])
          for (const entry of backups) expect(original.subarray(0, entry.backup.size).equals(nodeFs.readFileSync(entry.backup.path))).toBe(true)
          found.add(backups.map(entry => relative(fx.root, entry.backup.path)).join("+") || "none")
          if (!backups.length) continue
          const before = snapshot(fx.root)
          const rerun = commit([fx.first, fx.second].map(path => ({ path, expected: nodeFs.existsSync(path) ? nodeFs.readFileSync(path) : null, next: Buffer.from("later") })))
          expect(rerun).toMatchObject({ committed: false, changed: false, failure: { step: "backup", code: "EEXIST" } })
          expect(snapshot(fx.root)).toEqual(before)
        }
      }
      expect([...found].sort()).toEqual(missing ? ["none", "opencode.json.corvus-backup"] : ["none", "opencode.json.corvus-backup", "opencode.json.corvus-backup+opencode.jsonc.corvus-backup", "opencode.jsonc.corvus-backup"])
    }
  })
})

describe("a config that is no longer what was inspected", () => {
  const inspectedRequest = (path: string, to: Buffer | null = next): Request => {
    const inspected = resolveReferent(path)
    return { path, inspected, expected: inspected.kind === "absent" ? null : nodeFs.readFileSync(path), next: to }
  }
  const refusedUntouched = (root: string, requests: Request[], failure: Failure) => {
    const before = snapshot(root)
    const { fs, calls } = wrapped()
    const result = commitReplacements(requests, { fs })
    expectRestored(root, before, result, failure.step)
    expect(result.failure).toEqual(failure)
    expect(result.written).toEqual([])
    expect(mutations(calls)).toBe(0)
  }

  test.each<[string, (path: string, root: string) => void]>([
    ["whose bytes changed", path => nodeFs.appendFileSync(path, "\n")],
    ["replaced by another file holding the same bytes", (path, root) => nodeFs.renameSync(seed(root, "fresh.json"), path)],
    ["given another mode", path => nodeFs.chmodSync(path, 0o640)],
    ["deleted", path => nodeFs.rmSync(path)],
    ["replaced by a link to another file holding the same bytes", (path, root) => { nodeFs.rmSync(path); nodeFs.symlinkSync(seed(root, "elsewhere.json"), path) }],
  ])("a config %s after it was inspected is refused before any backup is made, and neither it nor the other document is written", (_name, change) => {
    const root = fixture()
    const first = seed(root, "first.json")
    const path = seed(root, "config.json")
    const requests = [inspectedRequest(first), inspectedRequest(path)]
    change(path, root)
    refusedUntouched(root, requests, { step: "check", path, code: "ESTALE" })
  })

  test.each(["another file holding the same bytes", "the same file under a new name"])("a config link retargeted to %s is refused, and no file is written", kind => {
    const root = fixture()
    const one = seed(root, "one.json")
    const alias = join(root, "alias.json")
    nodeFs.symlinkSync("one.json", alias)
    const requests = [inspectedRequest(alias)]
    if (kind.startsWith("another")) seed(root, "two.json")
    else nodeFs.renameSync(one, join(root, "two.json"))
    nodeFs.rmSync(alias)
    nodeFs.symlinkSync("two.json", alias)
    refusedUntouched(root, requests, { step: "check", path: alias, code: "ESTALE" })
  })

  test.each<[string, (alias: string, root: string) => void]>([
    ["retargeted to another file", (alias, root) => { seed(root, "elsewhere.json"); nodeFs.symlinkSync("elsewhere.json", alias) }],
    ["replaced by a regular file holding the same bytes", alias => nodeFs.writeFileSync(alias, original, { mode: 0o600 })],
    ["removed", () => {}],
  ])("a second name inspected as a link to the same document and then %s is refused by that name before any backup is made, and nothing is written", (_name, change) => {
    const root = fixture()
    const path = seed(root, "config.json")
    const alias = join(root, "alias.json")
    nodeFs.symlinkSync("config.json", alias)
    const requests = [inspectedRequest(path), inspectedRequest(alias)]
    nodeFs.rmSync(alias)
    change(alias, root)
    refusedUntouched(root, requests, { step: "check", path: alias, code: "ESTALE" })
  })

  test("a second name retargeted between the first check and the write is refused by that name, with the document untouched and its backup removed", () => {
    const root = fixture()
    const path = seed(root, "config.json")
    const alias = join(root, "alias.json")
    nodeFs.symlinkSync("config.json", alias)
    seed(root, "elsewhere.json")
    const requests = [inspectedRequest(path), inspectedRequest(alias)]
    const before = snapshot(root)
    const { fs } = wrapped(call => {
      if (call.method === "openSync" && call.at === 1) { nodeFs.rmSync(alias); nodeFs.symlinkSync("elsewhere.json", alias) }
    })
    const result = commitReplacements(requests, { fs })
    expect(result.failure).toEqual({ step: "check", path: alias, code: "ESTALE" })
    expect([result.committed, result.written, result.backups]).toEqual([false, [], []])
    expect(snapshot(root)).toEqual(before.map(entry => entry.path === "alias.json" ? { ...entry, target: "elsewhere.json" } : entry))
  })

  test("a file that appeared where inspection saw none is not overwritten, whether or not the batch meant to create it", () => {
    for (const to of [next, null]) {
      const root = fixture()
      const first = seed(root, "first.json")
      const path = join(root, "config.json")
      const requests = [inspectedRequest(first), inspectedRequest(path, to)]
      seed(root, "config.json", next)
      refusedUntouched(root, requests, { step: "check", path, code: "ESTALE" })
    }
  })

  test("a document the batch leaves as it is must still be what was inspected, and one that is stays untouched", () => {
    const root = fixture()
    const first = seed(root, "first.json")
    const kept = seed(root, "kept.json")
    const absent = join(root, "missing", "absent.json")
    const requests = [inspectedRequest(first), inspectedRequest(kept, original), inspectedRequest(absent, null)]
    const before = snapshot(root)
    expect(commitReplacements(requests)).toEqual(done([first]))
    expect(snapshot(root)).toEqual(replaced(before, ["first.json"]))
    nodeFs.writeFileSync(first, original)
    nodeFs.appendFileSync(kept, "\n")
    refusedUntouched(root, requests, { step: "check", path: kept, code: "ESTALE" })
  })

  test("a config that gained a second hard link after it was inspected is refused as hard-linked", () => {
    const root = fixture()
    const path = seed(root, "config.json")
    const requests = [inspectedRequest(path)]
    nodeFs.linkSync(path, join(root, "other-name.json"))
    refusedUntouched(root, requests, { step: "resolve", path, code: "EMLINK", refused: "hardlink" })
  })

  test("a request without what inspection saw is refused before anything is read", () => {
    const root = fixture()
    const path = seed(root, "config.json")
    const { fs, calls } = wrapped()
    expect(commitReplacements([{ path, expected: original, next }], { fs }).failure).toEqual({ step: "validate", path, code: "EINVAL" })
    expect(calls.size).toBe(0)
  })

  test.each(["swapped for another file holding the same bytes", "given another mode"])("a config %s between the last check and the write is left alone, and the backup is removed", change => {
    const root = fixture()
    const path = seed(root, "config.json")
    const { fs } = wrapped(call => {
      if (call.method !== "openSync" || call.args[1] !== "r+") return
      if (change.startsWith("swapped")) nodeFs.renameSync(seed(root, "fresh.json"), path)
      else nodeFs.chmodSync(path, 0o640)
    })
    const result = commit([{ path, expected: original, next }], { fs })
    expect(result).toMatchObject({ committed: false, changed: false, written: [], restored: [], remaining: [], backups: [], failure: { step: "write", path, code: "ESTALE" } })
    expect(nodeFs.readFileSync(path).equals(original)).toBe(true)
    expect(nodeFs.readdirSync(root)).toEqual(["config.json"])
  })

  test("a half-written config that another writer then cut short is not written over; its backup stays and is named", () => {
    const root = fixture()
    const path = seed(root, "config.json")
    const { fs } = wrapped(call => {
      if (call.method !== "ftruncateSync") return
      nodeFs.truncateSync(path, 3)
      throw injected()
    })
    const result = commit([{ path, expected: original, next }], { fs })
    expect(result).toEqual({ committed: false, changed: true, written: [path], restored: [], remaining: [path], backups: [backupOf(path)],
      failure: { step: "write", path, code: "EIO" }, restoreFailures: [{ step: "restore", path, code: "ESTALE" }], cleanupFailures: [] })
    expect(nodeFs.readFileSync(path).equals(next.subarray(0, 3))).toBe(true)
    expect(nodeFs.readFileSync(backupOf(path)).equals(original)).toBe(true)
  })
})

describe("directories made for a new config", () => {
  test("a directory whose identity cannot be read right after it is made is named as left behind, with the directory above it", () => {
    const root = fixture()
    const path = join(root, "nested", "deeper", "config.json")
    const [nested, deeper] = [join(root, "nested"), join(root, "nested", "deeper")]
    let made = false
    const { fs, calls } = wrapped(call => {
      if (call.method === "mkdirSync" && call.path === deeper) made = true
      else if (call.method === "lstatSync" && call.path === deeper && made) { made = false; throw injected() }
    })
    const result = commit([{ path, expected: null, next }], { fs })
    expect(result).toEqual({ committed: false, changed: true, written: [], restored: [], remaining: [deeper, nested], backups: [],
      failure: { step: "mkdir", path: deeper, code: "EIO" }, restoreFailures: [],
      cleanupFailures: [{ step: "rmdir", path: deeper, code: "EIO" }, { step: "rmdir", path: nested, code: "ENOTEMPTY" }] })
    expect(snapshot(root).map(entry => [entry.path, entry.kind])).toEqual([["nested", "directory"], [join("nested", "deeper"), "directory"]])
    expect(calls.get("openSync") ?? 0).toBe(0)
  })

  test.each(["swapped for another directory", "given a file by another writer"])("a directory this call made that was %s is kept and named when the commit is undone", change => {
    const root = fixture()
    const nested = join(root, "nested")
    const path = join(nested, "config.json")
    const { fs } = wrapped(call => {
      if (call.method !== "fsyncSync" || call.path !== path) return
      if (change.startsWith("swapped")) { nodeFs.renameSync(nested, join(root, "moved")); nodeFs.mkdirSync(nested) }
      else nodeFs.writeFileSync(join(nested, "notes.txt"), "user notes")
      throw injected()
    })
    const result = commit([{ path, expected: null, next }], { fs })
    expect(result).toMatchObject({ committed: false, changed: true, remaining: [nested], restoreFailures: [],
      cleanupFailures: [{ step: "rmdir", path: nested, code: change.startsWith("swapped") ? "ESTALE" : "ENOTEMPTY" }] })
    expect(nodeFs.readdirSync(nested)).toEqual(change.startsWith("swapped") ? [] : ["notes.txt"])
  })
})

describe("a backup name that a config itself uses", () => {
  test("names the config whose own file, or a link it resolves through, sits at the backup name, and not one a link merely points at", () => {
    for (const kind of ["file", "link on the way", "link to the config"]) {
      const root = fixture()
      const path = seed(root, "opencode.json")
      const other = join(root, "opencode.jsonc")
      const backup = backupOf(path)
      if (kind === "file") { seed(root, "opencode.json.corvus-backup", next); nodeFs.symlinkSync("opencode.json.corvus-backup", other) }
      if (kind === "link on the way") { seed(root, "shared.jsonc", next); nodeFs.symlinkSync("shared.jsonc", backup); nodeFs.symlinkSync("opencode.json.corvus-backup", other) }
      if (kind === "link to the config") { seed(root, "opencode.jsonc", next); nodeFs.symlinkSync("opencode.jsonc", backup) }
      const before = snapshot(root)
      const [found] = findConfigBackups([path, other])
      expect(found).toMatchObject({ path, referent: path, backup: { path: backup, kind: kind === "file" ? "file" : "link" } })
      expect(found!.usedBy).toBe(kind === "link to the config" ? undefined : other)
      expect(snapshot(root)).toEqual(before)
    }
  })
})

const MUTATING = "unlink|rm|rmdir|rename|write\\w*|append\\w*|truncate|ftruncate|copyFile|cp|link|symlink|l?chmod|fchmod|[fl]?chown|[fl]?utimes|mkdir|mkdtemp|open|createWriteStream"
const FS_MODULE = `['"](?:node:)?fs(?:/promises)?['"]`
const FACADE_ONLY = /^import \* as fs from 'node:fs';\n\nexport const fsFacade = \{\n(?:  (\w+): fs\.\1,\n)+\};\n$/

function mutatingUses(text: string): string[] {
  const found: string[] = []
  const mutating = new RegExp(`^(?:${MUTATING})(?:Sync)?$`)
  for (const banned of ["fs/promises", ".promises", "child_process"]) if (text.includes(banned)) found.push(banned)
  const objects = new Set(["fs", "fsFacade"])
  for (const match of text.matchAll(new RegExp(`import\\s+(?:\\*\\s*as\\s+)?(\\w+)\\s*(?:,\\s*\\{[^}]*\\}\\s*)?from\\s*${FS_MODULE}|(\\w+)\\s*=\\s*(?:await\\s+)?(?:require|import)\\s*\\(\\s*${FS_MODULE}`, "g"))) objects.add(match[1] ?? match[2]!)
  const object = `(?:${[...objects].join("|")})`
  const origin = `(?:from\\s*${FS_MODULE}|=\\s*(?:await\\s+)?(?:require|import)\\s*\\(\\s*${FS_MODULE}\\s*\\)|=\\s*(?:[\\w$]+\\.)*${object}\\b)`
  for (const match of text.matchAll(new RegExp(`\\{([^{}]*)\\}\\s*${origin}`, "g"))) {
    for (const name of match[1]!.split(",").map(part => part.trim().split(/\s|:/)[0]!)) if (mutating.test(name)) found.push(`{ ${name} }`)
  }
  if (new RegExp(`(?:const|let|var)\\s+\\w+\\s*=\\s*${object}\\s*(?:[;,\\n]|$)`).test(text)) found.push("another name for the filesystem object")
  for (const match of text.matchAll(new RegExp(`\\b(${object})\\s*\\??\\.\\s*(\\w+)|\\b(${object})\\s*\\[|(?<![\\w$.])(\\w+Sync)\\b|\\.\\s*(\\w+Sync)\\b`, "g"))) {
    const [whole, owner, member, computed, bare, other] = match
    if (computed) { found.push(`${computed}[...]`); continue }
    const name = member ?? bare ?? other!
    if (!mutating.test(name)) continue
    if (/^open(?:Sync)?$/.test(name) && /^\s*\(\s*[^,()]+(?:,\s*(['"])r\1\s*)?\)/.test(text.slice(match.index! + whole.length))) continue
    found.push(owner ? `${owner}.${name}` : bare ? name : `.${name}`)
  }
  return found
}

function scan(root: string): string[] {
  const found: string[] = []
  const visit = (directory: string) => {
    for (const entry of nodeFs.readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) visit(path)
      if (!entry.isFile() || !/\.(?:mjs|js|cjs)$/.test(entry.name)) continue
      const text = nodeFs.readFileSync(path, "utf8")
      const name = relative(root, path)
      const uses = name === "fs-facade.mjs" ? (FACADE_ONLY.test(text) ? [] : ["more than the definition of the filesystem object"]) : mutatingUses(text)
      found.push(...uses.map(use => `${name}: ${use}`))
    }
  }
  visit(root)
  return found.sort()
}

describe("the one writer of config files", () => {
  const sources = Object.fromEntries(nodeFs.readdirSync(BIN).filter(name => name.endsWith(".mjs")).map(name => [name, nodeFs.readFileSync(join(BIN, name), "utf8")]))
  const users = (pattern: RegExp) => Object.keys(sources).filter(name => pattern.test(sources[name]!)).sort()

  test("exports one function that changes files, beside two that only read", () => {
    expect(Object.keys(commitModule).sort()).toEqual(["commitReplacements", "findConfigBackups", "resolveReferent"])
  })

  test("no file under the installer's folder but the config writer calls, imports or renames anything that changes the filesystem or starts a process", () => {
    expect(scan(BIN)).toEqual(["ftruncateSync", "mkdirSync", "openSync", "rmdirSync", "unlinkSync", "writeSync"].map(name => `config-commit.mjs: fs.${name}`))
    expect(users(/\bcommitReplacements\b/)).toEqual(["cli.mjs", "config-commit.mjs"])
    expect(sources["cli.mjs"]!.match(/commitReplacements\(/g)).toHaveLength(1)
  })

  test.each<[string, string, string, string[]]>([
    ["a named import called directly", "named.mjs", "import { unlink } from 'node:fs';\nunlink(path, () => {});\n", ["{ unlink }"]],
    ["an awaited function of the promise module", "promise.mjs", "import { rm } from 'node:fs/promises';\nawait rm(path);\n", ["fs/promises", "{ rm }"]],
    ["a call in a nested folder through a namespace import", "sub/deeper/x.mjs", "import * as disk from 'node:fs';\ndisk.renameSync(from, to);\n", ["disk.renameSync"]],
    ["a destructured require in a .js file", "legacy.js", "const { rmSync: remove, readFileSync } = require('fs');\nremove(path);\n", ["rmSync", "{ rmSync }"]],
    ["a .cjs file that starts a process", "run.cjs", "const { spawnSync } = require('node:child_process');\nspawnSync('rm', [path]);\n", ["child_process"]],
    ["a call through the filesystem object", "facade.mjs", "import { fsFacade } from './fs-facade.mjs';\nfsFacade.unlinkSync(path);\n", ["fsFacade.unlinkSync"]],
    ["a callback call through a default import", "callback.mjs", "import nodeFs, { readFileSync } from 'node:fs';\nnodeFs.writeFile(path, text, done);\n", ["nodeFs.writeFile"]],
    ["the promise object of the module", "object.mjs", "import fs from 'node:fs';\nawait fs.promises.rm(path);\n", [".promises"]],
    ["an open that can write", "open.mjs", "fs.openSync(path, 'r');\nfs.open(path);\nfs.openSync(path, 'r+');\nfs.openSync(path, flags);\n", ["fs.openSync", "fs.openSync"]],
    ["a mutator on another object, a computed member and a second name", "indirect.mjs", "context.fs.rename(a, b);\nio.unlinkSync(path);\nfs['unlink'](path);\nconst disk = fs;\nmkdirSync(path);\n",
      [".unlinkSync", "another name for the filesystem object", "fs.rename", "fs[...]", "mkdirSync"]],
    ["anything added to the file that defines the filesystem object", "fs-facade.mjs", `${sources["fs-facade.mjs"]}fsFacade.unlinkSync(path);\n`, ["more than the definition of the filesystem object"]],
  ])("the scan reports %s", (_name, file, text, expected) => {
    const root = fixture()
    nodeFs.mkdirSync(dirname(join(root, file)), { recursive: true })
    nodeFs.writeFileSync(join(root, file), text)
    expect(scan(root)).toEqual(expected.map(use => `${file}: ${use}`))
  })

  test("the scan passes reads, writes to a stream and words that only look like calls", () => {
    const root = fixture()
    nodeFs.writeFileSync(join(root, "reads.mjs"), "import fs from 'node:fs';\nimport { readFileSync, lstatSync } from 'node:fs';\nfs.readdirSync(path);\nprocess.stdout.write(text);\n" +
      "const steps = { unlink: 'removing it', mkdir: 'creating its directory', link: 'a symbolic link' };\nconst { fs: files = fsFacade } = options;\nfiles.readFileSync(path);\n")
    nodeFs.writeFileSync(join(root, "fs-facade.mjs"), sources["fs-facade.mjs"]!)
    nodeFs.writeFileSync(join(root, "notes.txt"), "fs.unlinkSync(path)")
    expect(scan(root)).toEqual([])
  })

  test("the filesystem object holds exactly the calls the installer makes, and those that change files are the ones the failure and kill sweeps count", () => {
    const called = [...sources["config-commit.mjs"]!.matchAll(/\bfs\.(\w+)\(/g), ...sources["cli.mjs"]!.matchAll(/\bfsFacade\.(\w+)\(/g)].map(match => match[1]!)
    const reads = ["fstatSync", "lstatSync", "readFileSync", "readlinkSync", "realpathSync", "statSync"]
    expect(Object.keys(fsFacade).sort()).toEqual([...new Set(called)].sort())
    expect(Object.keys(fsFacade).sort()).toEqual([...reads, ...MUTATING_CALLS].sort())
    expect([...mutators].sort()).toEqual(["closeSync", "fsyncSync", "ftruncateSync", "mkdirSync", "openSync", "rmdirSync", "unlinkSync", "writeSync"])
  })

  test("the writer makes no temporary file, never links, renames, copies or sets a mode, and cuts a file only to the length of its new bytes", () => {
    expect(sources["config-commit.mjs"]).not.toMatch(/\.tmp\b|randomUUID|temporar|\blinkSync|symlink|rename|copyFile|chmod|writeFileSync/)
    expect(sources["config-commit.mjs"]!.match(/ftruncateSync\([^)]*\)/g)).toEqual(["ftruncateSync(fd, to.length)"])
    expect(sources["config-commit.mjs"]!.match(/openSync\([^)]*\)/g)).toEqual(["openSync(path, flags, mode)"])
    expect(sources["config-commit.mjs"]!.match(/withFile\([^)]*, '[^']*'/g)).toEqual(["withFile(made.path, 'wx'", "withFile(target, 'r+'"])
  })
})
