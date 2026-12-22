import { afterEach, describe, expect, test } from "bun:test"
import * as nodeFs from "node:fs"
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

  for (const [name, bytes] of sizes) {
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

function pairFixture(missingSecond = false, bytes: Buffer = next) {
  const root = fixture()
  const first = seed(root, "opencode.json", original, 0o640)
  const second = missingSecond ? join(root, "opencode.jsonc") : seed(root, "opencode.jsonc")
  const requests = [{ path: first, expected: original, next: bytes }, { path: second, expected: missingSecond ? null : original, next: bytes }]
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
  test.each(sizes)("with new content %s the old, a failure at any filesystem call up to the last verified write leaves both documents as they were, in the same files", (_name, bytes) => {
    for (const missing of [false, true]) {
      const control = pairFixture(missing, bytes)
      const reference = wrapped()
      expect(commit(control.requests, { fs: reference.fs })).toEqual(done([control.first, control.second]))
      const committedAt = reference.trace.findIndex(call => call.method === "unlinkSync")
      expect(reference.trace.length).toBe(missing ? 14 : 20)
      for (let point = 1; point <= reference.trace.length; point++) {
        const fx = pairFixture(missing, bytes)
        const before = snapshot(fx.root)
        const io = watched([{ path: fx.first, from: original, to: bytes }, { path: fx.second, from: missing ? null : original, to: bytes }])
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
          expect(snapshot(fx.root).filter(entry => !entry.path.endsWith(".corvus-backup"))).toEqual(replaced(missing ? [...before, { path: "opencode.jsonc", kind: "file", mode: expect.any(Number), ino: expect.any(Number) }] : before, ["opencode.json", "opencode.jsonc"], bytes))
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

  test("a config that gained a second hard link after it was inspected is refused as hard-linked", () => {
    const root = fixture()
    const path = seed(root, "config.json")
    const requests = [inspectedRequest(path)]
    nodeFs.linkSync(path, join(root, "other-name.json"))
    refusedUntouched(root, requests, { step: "resolve", path, code: "EMLINK", refused: "hardlink" })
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

describe("the filesystem object the installer writes through", () => {
  test("the filesystem object holds exactly the calls the installer makes, and those that change files are the ones the failure and kill sweeps count", () => {
    const source = (name: string) => nodeFs.readFileSync(join(BIN, name), "utf8")
    const called = [...source("config-commit.mjs").matchAll(/\bfs\.(\w+)\(/g), ...source("cli.mjs").matchAll(/\bfsFacade\.(\w+)\(/g)].map(match => match[1]!)
    const reads = ["fstatSync", "lstatSync", "readFileSync", "readlinkSync", "realpathSync", "statSync"]
    expect(Object.keys(fsFacade).sort()).toEqual([...new Set(called)].sort())
    expect(Object.keys(fsFacade).sort()).toEqual([...reads, ...MUTATING_CALLS].sort())
    expect([...mutators].sort()).toEqual(["closeSync", "fsyncSync", "ftruncateSync", "mkdirSync", "openSync", "rmdirSync", "unlinkSync", "writeSync"])
  })
})
