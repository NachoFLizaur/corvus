import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import * as nodeFs from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const BIN = resolve(import.meta.dir, "../../bin")
const load = async <T>(name: string): Promise<T> => (await import(pathToFileURL(join(BIN, name)).href)) as T
type Facade = Pick<typeof nodeFs, "lstatSync" | "statSync" | "fstatSync" | "readlinkSync" | "realpathSync" |
  "readFileSync" | "readdirSync" | "openSync" | "writeSync" | "fsyncSync" | "fchmodSync" | "closeSync" | "renameSync" |
  "linkSync" | "unlinkSync" | "mkdirSync" | "rmdirSync">
interface Failure { step: string; path: string; code: string; refused?: string }
interface Result {
  committed: boolean
  changed: boolean
  written: string[]
  remaining: string[]
  failure?: Failure
  restoreFailures: Failure[]
  cleanupFailures: Failure[]
  record?: { path: string; present: boolean; created: boolean }
}
interface Inspection {
  present: boolean
  valid?: boolean
  state?: string
  documents?: { path: string; state: string }[]
  reason?: string
}
interface Request { path: string; expected: Buffer | null; next: Buffer }
interface Referent { path: string; referent?: string; kind?: "regular" | "absent"; mode?: number; refused?: string; code?: string }
interface CommitModule {
  COMMIT_RECORD_NAME: string
  inspectCommitRecord(path: string, options: { configPaths: string[]; fs?: Facade }): Inspection
  clearCommitRecord(path: string, options?: { fs?: Facade }): { cleared: boolean; removed: string[]; remaining: string[]; failures: Failure[] }
  listConfigTemporaries(paths: string[], fs?: Facade): { files: string[]; failures: Failure[] }
  resolveReferent(path: string, fs?: Facade): Referent
  commitReplacements(requests: Request[], options?: { fs?: Facade; record?: string }): Result
}
const { fsFacade } = await load<{ fsFacade: Facade }>("fs-facade.mjs")
const { COMMIT_RECORD_NAME, inspectCommitRecord, clearCommitRecord, resolveReferent, commitReplacements, listConfigTemporaries } = await load<CommitModule>("config-commit.mjs")
const roots: string[] = []
const original = Buffer.from("private-original\0\xff", "binary")
const next = Buffer.from("replacement\0\xfe", "binary")
const mutators = new Set<keyof Facade>(["openSync", "writeSync", "fchmodSync", "fsyncSync", "renameSync", "linkSync", "unlinkSync", "mkdirSync", "rmdirSync"])

afterEach(() => {
  for (const root of roots.splice(0)) nodeFs.rmSync(root, { recursive: true, force: true })
})

describe("interrupted config temporaries", () => {
  const uuid = "01234567-89ab-4cde-8fab-0123456789ab"
  test("lists only regular files with the exact commit temporary name beside physical referents", () => {
    const root = fixture()
    nodeFs.mkdirSync(join(root, "physical"))
    const path = seed(root, "physical/config.json")
    const alias = join(root, "alias.json")
    nodeFs.symlinkSync("physical/config.json", alias)
    const wanted = seed(root, `physical/.config.json.corvus-${uuid}.tmp`)
    const names = [
      `.config.json.corvus-${uuid}.tmp.extra`, `.config.json.corvus-${uuid.replace("4cde", "1cde")}.tmp`,
      `.config.json.corvus-${uuid.toUpperCase()}.tmp`, `.other.json.corvus-${uuid}.tmp`,
      `.config.json.corvus-not-a-uuid.tmp`,
    ]
    for (const name of names) seed(root, `physical/${name}`)
    nodeFs.mkdirSync(join(root, `.alias.json.corvus-${uuid}.tmp`))
    const linked = join(root, `physical/.config.json.corvus-${uuid.replace("89ab", "89ac")}.tmp`)
    nodeFs.symlinkSync("config.json", linked)
    nodeFs.mkdirSync(join(root, `physical/.config.json.corvus-${uuid.replace("89ab", "89ad")}.tmp`))
    const before = snapshot(root)
    const { fs, calls } = wrapped()
    expect(listConfigTemporaries([alias, path, alias], fs)).toEqual({ files: [wanted], failures: [] })
    expect(calls.get("readFileSync") ?? 0).toBe(0)
    expect(mutations(calls)).toBe(0)
    expect(snapshot(root)).toEqual(before)
  })

  test("finds an absent config's temporary and ignores missing parent directories", () => {
    const root = fixture()
    const wanted = seed(root, `.new.json.corvus-${uuid}.tmp`)
    const before = snapshot(root)
    expect(listConfigTemporaries([join(root, "new.json"), join(root, "missing/config.json")])).toEqual({ files: [wanted], failures: [] })
    expect(snapshot(root)).toEqual(before)
  })

  test.each(["resolve", "list", "lstat"])("reports a %s inspection failure without altering evidence", step => {
    const root = fixture()
    const path = seed(root, "config.json")
    const temp = seed(root, `.config.json.corvus-${uuid}.tmp`)
    const before = snapshot(root)
    const { fs, calls } = wrapped((method, args) => {
      if ((step === "resolve" && method === "realpathSync") || (step === "list" && method === "readdirSync") ||
          (step === "lstat" && method === "lstatSync" && args[0] === temp)) throw Object.assign(new Error("private-original"), { code: "EACCES" })
    })
    expect(listConfigTemporaries([path], fs)).toEqual({ files: [], failures: [{ step, path: step === "resolve" ? path : step === "list" ? root : temp, code: "EACCES" }] })
    expect(mutations(calls)).toBe(0)
    expect(snapshot(root)).toEqual(before)
  })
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

interface Entry { path: string; kind: string; mode: number; bytes?: string; target?: string }
function snapshot(root: string): Entry[] {
  const entries: Entry[] = []
  const visit = (directory: string) => {
    for (const name of nodeFs.readdirSync(directory).sort()) {
      const path = join(directory, name)
      const stat = nodeFs.lstatSync(path)
      const entry: Entry = { path: relative(root, path), kind: stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "special", mode: stat.mode & 0o7777 }
      if (entry.kind === "symlink") entry.target = nodeFs.readlinkSync(path)
      if (entry.kind === "file") entry.bytes = nodeFs.readFileSync(path).toString("hex")
      entries.push(entry)
      if (entry.kind === "directory") visit(path)
    }
  }
  visit(root)
  return entries
}

function replaced(before: Entry[], names: string[], bytes = next): Entry[] {
  return before.map(entry => names.includes(entry.path) ? { ...entry, bytes: bytes.toString("hex") } : entry)
}

function wrapped(before: (method: keyof Facade, args: unknown[], call: number) => void = () => {}) {
  const calls = new Map<keyof Facade, number>()
  const fs = new Proxy(fsFacade, {
    get(target, property: keyof Facade) {
      return (...args: unknown[]) => {
        const call = (calls.get(property) ?? 0) + 1
        calls.set(property, call)
        before(property, args, call)
        return Reflect.apply(target[property], target, args)
      }
    },
  })
  return { fs, calls }
}

function faults(points: { method: keyof Facade; at: number; code?: string }[]) {
  return wrapped((method, _args, call) => {
    const point = points.find(point => point.method === method && point.at === call)
    if (point) throw Object.assign(new Error("private-original"), { code: point.code ?? "EIO" })
  })
}

function mutations(calls: Map<keyof Facade, number>) {
  return [...calls].filter(([method]) => mutators.has(method)).reduce((total, [, count]) => total + count, 0)
}

function expectRestored(root: string, before: Entry[], result: Result, step: string) {
  expect(result.committed).toBe(false)
  expect(result.changed).toBe(false)
  expect(result.failure?.step).toBe(step)
  expect(result.remaining).toEqual([])
  expect(snapshot(root)).toEqual(before)
  expect(JSON.stringify(result).includes("private-original")).toBe(false)
}

const stages: { method: keyof Facade; step: string }[] = [
  { method: "openSync", step: "temp" },
  { method: "writeSync", step: "write" },
  { method: "fchmodSync", step: "mode" },
  { method: "fsyncSync", step: "sync" },
  { method: "fstatSync", step: "stat" },
  { method: "closeSync", step: "close" },
  { method: "renameSync", step: "rename" },
]

describe("config replacement", () => {
  test("the default facade passes through synchronous filesystem operations", () => {
    for (const method of Object.keys(fsFacade) as (keyof Facade)[]) expect(fsFacade[method]).toBe(nodeFs[method])
  })

  test("replaces exact binary bytes while preserving the original mode", () => {
    const root = fixture()
    const path = seed(root, "config.json")
    const before = snapshot(root)
    const result = commitReplacements([{ path, expected: original, next }])
    expect(result).toEqual({ committed: true, changed: true, written: [path], remaining: [], restoreFailures: [], cleanupFailures: [] })
    expect(snapshot(root)).toEqual(replaced(before, ["config.json"]))
  })

  test("empty batches and unchanged bytes do not mutate the filesystem", () => {
    const root = fixture()
    const path = seed(root, "config.json")
    const before = snapshot(root)
    const { fs, calls } = wrapped()
    for (const requests of [[], [{ path, expected: original, next: original }]]) {
      const result = commitReplacements(requests, { fs })
      expect(result.committed).toBe(true)
      expect(result.changed).toBe(false)
      expect(result.written).toEqual([])
    }
    expect(mutations(calls)).toBe(0)
    expect(snapshot(root)).toEqual(before)
  })

  test("distinct documents commit in request order with no filesystem work after the last rename", () => {
    const root = fixture()
    const first = seed(root, "first.json", original, 0o640)
    const second = seed(root, "second.json")
    const before = snapshot(root)
    let finalPlacement = false
    const { fs } = wrapped((method, _args, call) => {
      expect(finalPlacement).toBe(false)
      if (method === "renameSync" && call === 2) finalPlacement = true
    })
    const result = commitReplacements([{ path: first, expected: original, next }, { path: second, expected: original, next }], { fs })
    expect(result).toEqual({ committed: true, changed: true, written: [first, second], remaining: [], restoreFailures: [], cleanupFailures: [] })
    expect(snapshot(root)).toEqual(replaced(before, ["first.json", "second.json"]))
  })

  for (const { method, step } of stages) {
    test(`a ${step} failure leaves the original bytes and mode`, () => {
      const root = fixture()
      const path = seed(root, "config.json")
      const before = snapshot(root)
      const { fs } = faults([{ method, at: 1 }])
      const result = commitReplacements([{ path, expected: original, next }], { fs })
      expectRestored(root, before, result, step)
      expect(result.failure?.code).toBe("EIO")
      expect(result.restoreFailures).toEqual([])
    })

    test(`a second file's ${step} failure restores earlier replacements`, () => {
      const root = fixture()
      const first = seed(root, "first.json", original, 0o640)
      const second = seed(root, "second.json")
      const before = snapshot(root)
      const { fs } = faults([{ method, at: 2 }])
      const result = commitReplacements([{ path: first, expected: original, next }, { path: second, expected: original, next }], { fs })
      expectRestored(root, before, result, step)
      expect(result.written).toEqual([first])
      expect(result.restoreFailures).toEqual([])
    })

    test(`a transient ${step} failure during restoration is reported and retried`, () => {
      const root = fixture()
      const first = seed(root, "first.json", original, 0o640)
      const second = seed(root, "second.json")
      const before = snapshot(root)
      const { fs } = faults([{ method: "renameSync", at: 2 }, { method, at: 3 }])
      const result = commitReplacements([{ path: first, expected: original, next }, { path: second, expected: original, next }], { fs })
      expectRestored(root, before, result, "rename")
      expect(result.restoreFailures).toEqual([{ step, path: first, code: "EIO" }])
    })
  }

  test("read failures at either unchanged-since-read check restore the batch", () => {
    for (const at of [3, 4]) {
      const root = fixture()
      const first = seed(root, "first.json")
      const second = seed(root, "second.json")
      const before = snapshot(root)
      const { fs } = faults([{ method: "readFileSync", at }])
      const result = commitReplacements([{ path: first, expected: original, next }, { path: second, expected: original, next }], { fs })
      expectRestored(root, before, result, "check")
    }
  })

  test("a failing restoration check is reported before a safe retry", () => {
    const root = fixture()
    const first = seed(root, "first.json")
    const second = seed(root, "second.json")
    const before = snapshot(root)
    const { fs } = faults([{ method: "renameSync", at: 2 }, { method: "readFileSync", at: 5 }])
    const result = commitReplacements([{ path: first, expected: original, next }, { path: second, expected: original, next }], { fs })
    expectRestored(root, before, result, "rename")
    expect(result.restoreFailures).toEqual([{ step: "check", path: first, code: "EIO" }])
  })

  test("persistent restoration failure identifies the still-changed referent without leaking bytes", () => {
    const root = fixture()
    const first = seed(root, "first.json")
    const second = seed(root, "second.json")
    const before = snapshot(root)
    const { fs } = faults([{ method: "renameSync", at: 2 }, { method: "writeSync", at: 3 }, { method: "writeSync", at: 4 }])
    const result = commitReplacements([{ path: first, expected: original, next }, { path: second, expected: original, next }], { fs })
    expect(result.committed).toBe(false)
    expect(result.changed).toBe(true)
    expect(result.remaining).toEqual([first])
    expect(result.restoreFailures).toEqual([{ step: "write", path: first, code: "EIO" }, { step: "write", path: first, code: "EIO" }])
    expect(snapshot(root)).toEqual(replaced(before, ["first.json"]))
    expect(JSON.stringify(result).includes("private-original")).toBe(false)
  })

  test("cross-filesystem rename errors roll back rather than copying or deleting", () => {
    const root = fixture()
    const first = seed(root, "first.json")
    const second = seed(root, "second.json")
    const before = snapshot(root)
    const { fs } = faults([{ method: "renameSync", at: 2, code: "EXDEV" }])
    const result = commitReplacements([{ path: first, expected: original, next }, { path: second, expected: original, next }], { fs })
    expectRestored(root, before, result, "rename")
    expect(result.failure?.code).toBe("EXDEV")
  })

  test("short writes finish the whole buffer and zero-length writes fail safely", () => {
    const root = fixture()
    const path = seed(root, "config.json")
    const before = snapshot(root)
    const { fs } = wrapped((method, args) => { if (method === "writeSync") args[3] = 1 })
    expect(commitReplacements([{ path, expected: original, next }], { fs }).committed).toBe(true)
    expect(snapshot(root)).toEqual(replaced(before, ["config.json"]))
    const zero = new Proxy(fsFacade, { get: (target, property: keyof Facade) => property === "writeSync" ? () => 0 : target[property] })
    const result = commitReplacements([{ path, expected: next, next: original }], { fs: zero })
    expectRestored(root, replaced(before, ["config.json"]), result, "write")
  })

  for (const physical of ["opencode.json", "opencode.jsonc"]) {
    test(`aliased names preserve their link and replace ${physical} only once`, () => {
      const root = fixture()
      const path = seed(root, physical)
      const alias = join(root, physical === "opencode.json" ? "opencode.jsonc" : "opencode.json")
      nodeFs.symlinkSync(physical, alias)
      const before = snapshot(root)
      const { fs, calls } = wrapped()
      const result = commitReplacements([{ path: alias, expected: original, next }, { path, expected: original, next }], { fs })
      expect(result.committed).toBe(true)
      expect(result.written).toEqual([path])
      expect(calls.get("openSync")).toBe(1)
      expect(calls.get("renameSync")).toBe(1)
      expect(snapshot(root)).toEqual(replaced(before, [physical]))
      expect(resolveReferent(alias)).toMatchObject({ referent: path, kind: "regular", mode: 0o600 })
    })
  }

  test("linked documents use exclusive private temporaries beside the referent", () => {
    const root = fixture()
    nodeFs.mkdirSync(join(root, "physical"))
    const path = seed(root, join("physical", "config.json"))
    const alias = join(root, "alias.json")
    nodeFs.symlinkSync(join("physical", "config.json"), alias)
    const before = snapshot(root)
    const { fs, calls } = wrapped((method, args) => {
      if (method !== "openSync") return
      expect(dirname(String(args[0]))).toBe(dirname(path))
      expect(args[1]).toBe("wx")
      expect(args[2]).toBe(0o600)
    })
    const result = commitReplacements([{ path: alias, expected: original, next }], { fs })
    expect(result.committed).toBe(true)
    expect(calls.get("openSync")).toBe(1)
    expect(snapshot(root)).toEqual(replaced(before, [join("physical", "config.json")]))
  })

  test("an aliased document receives only one rollback replacement", () => {
    const root = fixture()
    const first = seed(root, "first.json")
    const second = seed(root, "second.json")
    const alias = join(root, "alias.json")
    nodeFs.symlinkSync("first.json", alias)
    const before = snapshot(root)
    const { fs, calls } = faults([{ method: "renameSync", at: 2 }])
    const result = commitReplacements([{ path: alias, expected: original, next }, { path: first, expected: original, next }, { path: second, expected: original, next }], { fs })
    expectRestored(root, before, result, "rename")
    expect(result.written).toEqual([first])
    expect(calls.get("renameSync")).toBe(3)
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
      const result = commitReplacements([{ path: first, expected: original, next }, { path, expected: original, next }, conflict], { fs })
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
      const result = commitReplacements([{ path: first, expected: original, next }, { path, expected: original, next }], { fs })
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
        const result = commitReplacements([{ path: target, expected: original, next }], { fs })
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
      const { fs: base, calls } = wrapped(method => {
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
      const result = commitReplacements([{ path, expected: original, next }], { fs })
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
      const { fs: base, calls } = wrapped((method, args) => {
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
      const result = commitReplacements([{ path: first, expected: original, next }, { path: alias, expected: original, next }], { fs })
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
      const { fs: base, calls } = wrapped((method, args) => {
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
      const result = commitReplacements([{ path, expected: null, next }], { fs })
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
      const { fs, calls } = wrapped(method => {
        if (method === "realpathSync") throw Object.assign(new Error("private-original"), { code: "EOPNOTSUPP" })
        if (method === "statSync") throw Object.assign(new Error("private-original"), { code })
      })
      const result = commitReplacements([{ path, expected: original, next }], { fs })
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
      const result = commitReplacements([{ path: first, expected: original, next }, { path, expected, next }], { fs })
      expectRestored(root, before, result, "read")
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
      const result = commitReplacements([{ path, expected: original, next }], { fs })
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
    const result = commitReplacements([{ path, expected: original, next: "private-original" } as unknown as Request], { fs })
    expectRestored(root, before, result, "validate")
    expect(result.failure?.code).toBe("EINVAL")
    expect(mutations(calls)).toBe(0)
  })

  test("changed bytes or mode discovered just before placement are not overwritten", () => {
    for (const change of ["bytes", "mode", "inode"]) {
      const root = fixture()
      const path = seed(root, "config.json")
      const before = snapshot(root)
      const { fs } = wrapped((method) => {
        if (method !== "fsyncSync") return
        if (change === "bytes") nodeFs.writeFileSync(path, next)
        if (change === "mode") nodeFs.chmodSync(path, 0o640)
        if (change === "inode") { const other = seed(root, "other.json"); nodeFs.renameSync(other, path) }
      })
      const result = commitReplacements([{ path, expected: original, next }], { fs })
      expect(result.committed).toBe(false)
      expect(result.failure?.step).toBe("check")
      expect(result.failure?.code).toBe("ESTALE")
      const expected = change === "bytes" ? replaced(before, ["config.json"]) : change === "mode" ? before.map(entry => ({ ...entry, mode: 0o640 })) : before
      expect(snapshot(root)).toEqual(expected)
    }
  })

  test("a retargeted alias is not followed during final placement", () => {
    const root = fixture()
    const path = seed(root, "config.json")
    seed(root, "other.json")
    const alias = join(root, "alias.json")
    nodeFs.symlinkSync("config.json", alias)
    const before = snapshot(root)
    const { fs } = wrapped(method => {
      if (method === "fsyncSync") { nodeFs.unlinkSync(alias); nodeFs.symlinkSync("other.json", alias) }
    })
    const result = commitReplacements([{ path: alias, expected: original, next }], { fs })
    expect(result.committed).toBe(false)
    expect(result.failure?.step).toBe("check")
    expect(snapshot(root)).toEqual(before.map(entry => entry.path === "alias.json" ? { ...entry, target: "other.json" } : entry))
    expect(nodeFs.readFileSync(path).equals(original)).toBe(true)
  })

  test("new documents and their missing parent directories are created without leftovers", () => {
    const root = fixture()
    const path = join(root, "nested", "deeper", "config.json")
    expect(resolveReferent(path)).toMatchObject({ referent: path, kind: "absent", mode: 0o644 })
    const result = commitReplacements([{ path, expected: null, next }])
    expect(result.committed).toBe(true)
    expect(result.changed).toBe(true)
    expect(result.written).toEqual([path])
    const entries = snapshot(root)
    expect(entries.map(entry => [entry.path, entry.kind])).toEqual([["nested", "directory"], [join("nested", "deeper"), "directory"], [join("nested", "deeper", "config.json"), "file"]])
    expect(entries[2]?.bytes).toBe(next.toString("hex"))
    expect(entries[2]?.mode).toBe(0o644)
  })

  test("absent documents reached through a directory alias are created only once", () => {
    const root = fixture()
    nodeFs.mkdirSync(join(root, "physical"))
    nodeFs.symlinkSync("physical", join(root, "alias"))
    const path = join(root, "physical", "nested", "config.json")
    const alias = join(root, "alias", "nested", "config.json")
    const before = snapshot(root)
    const { fs, calls } = wrapped()
    const result = commitReplacements([{ path: alias, expected: null, next }, { path, expected: null, next }], { fs })
    expect(result.committed).toBe(true)
    expect(result.written).toEqual([path])
    expect(calls.get("openSync")).toBe(1)
    expect(calls.get("linkSync")).toBe(1)
    expect(snapshot(root).filter(entry => before.some(previous => previous.path === entry.path))).toEqual(before)
    expect(snapshot(root).filter(entry => !before.some(previous => previous.path === entry.path)).map(entry => [entry.path, entry.kind, entry.bytes, entry.kind === "file" ? entry.mode : undefined])).toEqual([
      [join("physical", "nested"), "directory", undefined, undefined],
      [join("physical", "nested", "config.json"), "file", next.toString("hex"), 0o644],
    ])
  })

  for (const { method, step, at } of [
    { method: "mkdirSync", step: "mkdir", at: 1 },
    { method: "mkdirSync", step: "mkdir", at: 2 },
    ...stages.filter(stage => stage.method !== "renameSync").map(stage => ({ ...stage, at: 1 })),
    { method: "linkSync", step: "link", at: 1 },
    { method: "unlinkSync", step: "unlink", at: 1 },
  ] as { method: keyof Facade; step: string; at: number }[]) {
    test(`a new document's ${step} failure removes only directories created by the call (${method}, ${at})`, () => {
      const root = fixture()
      nodeFs.mkdirSync(join(root, "existing"))
      const path = join(root, "existing", "nested", "deeper", "config.json")
      const before = snapshot(root)
      const { fs } = faults([{ method, at }])
      const result = commitReplacements([{ path, expected: null, next }], { fs })
      expectRestored(root, before, result, step)
    })
  }

  test("an absent document's final check failure removes its new parent directories", () => {
    const root = fixture()
    const path = join(root, "nested", "config.json")
    const before = snapshot(root)
    let synced = false
    const { fs } = wrapped((method, args) => {
      if (method === "fsyncSync") synced = true
      if (synced && method === "lstatSync" && args[0] === path) throw Object.assign(new Error("private-original"), { code: "EIO" })
    })
    const result = commitReplacements([{ path, expected: null, next }], { fs })
    expectRestored(root, before, result, "check")
  })

  test("a later failure removes newly created documents and parents", () => {
    const root = fixture()
    const second = seed(root, "second.json")
    const path = join(root, "nested", "deeper", "config.json")
    const before = snapshot(root)
    const { fs } = faults([{ method: "renameSync", at: 1 }])
    const result = commitReplacements([{ path, expected: null, next }, { path: second, expected: original, next }], { fs })
    expectRestored(root, before, result, "rename")
    expect(result.written).toEqual([path])
  })

  test("exclusive creation leaves a newly appeared document intact and rolls back earlier changes", () => {
    const root = fixture()
    const first = seed(root, "first.json")
    const path = join(root, "new.json")
    const before = snapshot(root)
    const { fs } = wrapped(method => { if (method === "linkSync") seed(root, "new.json", original, 0o640) })
    const result = commitReplacements([{ path: first, expected: original, next }, { path, expected: null, next }], { fs })
    expect(result.committed).toBe(false)
    expect(result.failure).toEqual({ step: "link", path, code: "EEXIST" })
    expect(snapshot(root)).toEqual([...before, { path: "new.json", kind: "file", mode: 0o640, bytes: original.toString("hex") }])
    expect(result.restoreFailures).toEqual([])
  })

  test("transient cleanup failures are reported without leaving temporary files or directories", () => {
    for (const method of ["unlinkSync", "rmdirSync"] as const) {
      const root = fixture()
      const path = join(root, "nested", "config.json")
      const before = snapshot(root)
      const { fs } = faults([{ method: "writeSync", at: 1 }, { method, at: 1 }])
      const result = commitReplacements([{ path, expected: null, next }], { fs })
      expectRestored(root, before, result, "write")
      expect(result.cleanupFailures.length).toBe(1)
      expect(result.cleanupFailures[0]?.step).toBe(method === "unlinkSync" ? "unlink" : "rmdir")
    }
  })
})

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
function recordedFixture(missingSecond = false) {
  const root = fixture()
  const first = seed(root, "opencode.json", original, 0o640)
  const second = missingSecond ? join(root, "opencode.jsonc") : seed(root, "opencode.jsonc")
  const record = join(root, COMMIT_RECORD_NAME)
  const requests = [{ path: first, expected: original, next }, { path: second, expected: missingSecond ? null : original, next }]
  return { root, first, second, record, requests, configPaths: [first, second] }
}

function dataFor(requests: Request[], root: string) {
  return { version: 1, documents: requests.map(request => ({
    referent: relative(root, request.path).startsWith("..") ? request.path : relative(root, request.path),
    existed: request.expected !== null, originalSha256: request.expected === null ? null : hash(request.expected), plannedSha256: hash(request.next),
  })) }
}

function interruptedAt(cut: number, after: boolean) {
  let index = 0
  let stopped = false
  const descriptors = new Set<number>()
  const methods = new Set<keyof Facade>([...mutators, "closeSync"])
  const fs = new Proxy(fsFacade, { get(target, method: keyof Facade) {
    return (...args: unknown[]) => {
      const stop = () => { stopped = true; throw Object.assign(new Error("interrupted"), { code: "EINTERRUPTED" }) }
      if (stopped) stop()
      const hit = methods.has(method) && ++index === cut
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

describe("standalone commit records", () => {
  test("records only paths and digests before replacement and removes the record after the last document", () => {
    const fx = recordedFixture()
    const before = snapshot(fx.root)
    const order: string[] = []
    const { fs } = wrapped((method, args) => {
      if (method === "renameSync") {
        const path = String(args[1])
        order.push(path === fx.record ? "record" : relative(fx.root, path))
        if (path !== fx.record) {
          expect(JSON.parse(nodeFs.readFileSync(fx.record, "utf8"))).toEqual(dataFor(fx.requests, fx.root))
          expect(nodeFs.lstatSync(fx.record).mode & 0o7777).toBe(0o600)
          expect(nodeFs.readFileSync(fx.record, "utf8").includes("private-original")).toBe(false)
        }
      }
      if (method === "unlinkSync" && args[0] === fx.record) order.push("remove-record")
    })
    const result = commitReplacements(fx.requests, { fs, record: fx.record })
    expect(result.committed).toBe(true)
    expect(result.record).toEqual({ path: fx.record, present: false, created: true })
    expect(order).toEqual(["record", "opencode.json", "opencode.jsonc", "remove-record"])
    expect(snapshot(fx.root)).toEqual(replaced(before, ["opencode.json", "opencode.jsonc"]))
  })

  test("single documents, aliases, unchanged documents and absent options remain record-free", () => {
    for (const shape of ["single", "alias", "unchanged", "default"]) {
      const fx = recordedFixture()
      let requests = fx.requests
      if (shape === "single") requests = [fx.requests[0]!]
      if (shape === "alias") {
        nodeFs.unlinkSync(fx.second)
        nodeFs.symlinkSync("opencode.json", fx.second)
      }
      if (shape === "unchanged") requests = [fx.requests[0]!, { path: fx.second, expected: original, next: original }]
      const { fs } = wrapped((_method, args) => { expect(args.includes(fx.record)).toBe(false) })
      const result = commitReplacements(requests, { fs, ...(shape === "default" ? {} : { record: fx.record }) })
      expect(result.committed).toBe(true)
      expect(result.record).toBe(undefined)
      expect(nodeFs.existsSync(fx.record)).toBe(false)
      expect(nodeFs.readdirSync(fx.root).filter(name => name.startsWith(COMMIT_RECORD_NAME))).toEqual([])
    }
  })

  for (const { method } of stages) {
    test(`a record ${method} failure refuses the commit without changing either document`, () => {
      const fx = recordedFixture()
      const before = snapshot(fx.root)
      const { fs } = faults([{ method, at: 1 }])
      const result = commitReplacements(fx.requests, { fs, record: fx.record })
      expectRestored(fx.root, before, result, "record")
      expect(result.record).toEqual({ path: fx.record, present: false, created: false })
    })
  }

  test("a pre-existing record refuses a new batch before any mutation", () => {
    for (const kind of ["file", "link", "directory"]) {
      const fx = recordedFixture()
      if (kind === "file") seed(fx.root, COMMIT_RECORD_NAME)
      if (kind === "link") nodeFs.symlinkSync("opencode.json", fx.record)
      if (kind === "directory") nodeFs.mkdirSync(fx.record)
      const before = snapshot(fx.root)
      const { fs, calls } = wrapped()
      const result = commitReplacements(fx.requests, { fs, record: fx.record })
      expectRestored(fx.root, before, result, "record")
      expect(result.failure?.code).toBe("EEXIST")
      expect(result.record).toEqual({ path: fx.record, present: true, created: false })
      expect(mutations(calls)).toBe(0)
    }
  })

  test("a second-document failure restores both documents and removes its record", () => {
    const fx = recordedFixture()
    const before = snapshot(fx.root)
    const { fs } = faults([{ method: "renameSync", at: 3 }])
    const result = commitReplacements(fx.requests, { fs, record: fx.record })
    expectRestored(fx.root, before, result, "rename")
    expect(result.record).toEqual({ path: fx.record, present: false, created: true })
  })

  test("a failed rollback keeps a record describing the mixed documents", () => {
    const fx = recordedFixture()
    const { fs } = faults([{ method: "renameSync", at: 3 }, { method: "writeSync", at: 4 }, { method: "writeSync", at: 5 }])
    const result = commitReplacements(fx.requests, { fs, record: fx.record })
    expect(result.committed).toBe(false)
    expect(result.record).toEqual({ path: fx.record, present: true, created: true })
    expect(result.remaining).toEqual([fx.first, fx.record])
    expect(inspectCommitRecord(fx.record, fx)).toEqual({ present: true, valid: true, state: "mixed", documents: [
      { path: fx.first, state: "planned" }, { path: fx.second, state: "original" },
    ] })
  })

  test("record removal failure leaves a committed batch with a reported record", () => {
    const fx = recordedFixture()
    const { fs } = faults([{ method: "unlinkSync", at: 1 }])
    const result = commitReplacements(fx.requests, { fs, record: fx.record })
    expect(result.committed).toBe(true)
    expect(result.record).toEqual({ path: fx.record, present: true, created: true })
    expect(result.cleanupFailures).toEqual([{ step: "record-remove", path: fx.record, code: "EIO" }])
    expect(inspectCommitRecord(fx.record, fx).state).toBe("completed")
  })

  test("every mutating-call interruption reports the actual document state", () => {
    for (const missing of [false, true]) {
      const control = recordedFixture(missing)
      const trace: { method: keyof Facade; args: unknown[] }[] = []
      const methods = new Set<keyof Facade>([...mutators, "closeSync"])
      const { fs } = wrapped((method, args) => { if (methods.has(method)) trace.push({ method, args: [...args] }) })
      expect(commitReplacements(control.requests, { fs, record: control.record }).committed).toBe(true)
      expect(trace.length).toBe(missing ? 20 : 19)
      const recordIndex = trace.findIndex(call => call.method === "renameSync" && call.args[1] === control.record) + 1
      const firstIndex = trace.findIndex(call => call.method === "renameSync" && call.args[1] === control.first) + 1
      const secondIndex = trace.findIndex(call => ["renameSync", "linkSync"].includes(call.method) && call.args[1] === control.second) + 1
      for (const after of [false, true]) {
        for (let cut = 1; cut <= trace.length; cut++) {
          const fx = recordedFixture(missing)
          const interrupted = interruptedAt(cut, after)
          try { commitReplacements(fx.requests, { fs: interrupted.fs, record: fx.record }) }
          finally { interrupted.close() }
          const forwarded = after ? cut : cut - 1
          const firstPlanned = forwarded >= firstIndex
          const secondPlanned = forwarded >= secondIndex
          expect(nodeFs.readFileSync(fx.first).equals(firstPlanned ? next : original)).toBe(true)
          if (missing && !secondPlanned) expect(nodeFs.existsSync(fx.second)).toBe(false)
          else expect(nodeFs.readFileSync(fx.second).equals(secondPlanned ? next : original)).toBe(true)
          const inspection = inspectCommitRecord(fx.record, fx)
          if (forwarded < recordIndex || forwarded === trace.length) expect(inspection).toEqual({ present: false })
          else {
            expect(inspection).toEqual({ present: true, valid: true,
              state: secondPlanned ? "completed" : firstPlanned ? "mixed" : "not-applied",
              documents: [{ path: fx.first, state: firstPlanned ? "planned" : "original" }, { path: fx.second, state: secondPlanned ? "planned" : "original" }],
            })
          }
        }
      }
    }
  })

  test("abrupt subprocess exits leave inspectable records at each replacement boundary", () => {
    for (const point of ["before-first", "between", "after-last", "record-write"]) {
      const fx = recordedFixture()
      const child = join(fx.root, "interrupt.mjs")
      const moduleUrl = pathToFileURL(join(BIN, "config-commit.mjs")).href
      const facadeUrl = pathToFileURL(join(BIN, "fs-facade.mjs")).href
      nodeFs.writeFileSync(child, `import { commitReplacements } from ${JSON.stringify(moduleUrl)};
import { fsFacade } from ${JSON.stringify(facadeUrl)};
const [first, second, record, point] = process.argv.slice(2);
const original = Buffer.from(${JSON.stringify(original.toString("hex"))}, 'hex');
const next = Buffer.from(${JSON.stringify(next.toString("hex"))}, 'hex');
const fs = new Proxy(fsFacade, { get(target, method) { return (...args) => {
  if (point === 'before-first' && method === 'renameSync' && args[1] === first) process.exit(73);
  if (point === 'between' && method === 'openSync' && String(args[0]).startsWith(second.replace(/[^/]+$/, '') + '.opencode.jsonc.corvus-')) process.exit(73);
  if (point === 'after-last' && method === 'unlinkSync' && args[0] === record) process.exit(73);
  if (point === 'record-write' && method === 'writeSync') { args[3] = 8; Reflect.apply(target[method], target, args); process.exit(73); }
  return Reflect.apply(target[method], target, args);
}; } });
commitReplacements([{ path: first, expected: original, next }, { path: second, expected: original, next }], { fs, record });`)
      const childResult = spawnSync(process.execPath, [child, fx.first, fx.second, fx.record, point], { encoding: "utf8", timeout: 10000 })
      expect(childResult.error).toBe(undefined)
      expect(childResult.status).toBe(73)
      expect(childResult.stdout).toBe("")
      expect(childResult.stderr).toBe("")
      const inspection = inspectCommitRecord(fx.record, fx)
      if (point === "record-write") expect(inspection).toEqual({ present: false })
      else expect(inspection).toEqual({ present: true, valid: true,
        state: point === "before-first" ? "not-applied" : point === "between" ? "mixed" : "completed",
        documents: [{ path: fx.first, state: point === "before-first" ? "original" : "planned" }, { path: fx.second, state: point === "after-last" ? "planned" : "original" }],
      })
      expect(nodeFs.readFileSync(fx.first).equals(["between", "after-last"].includes(point) ? next : original)).toBe(true)
      expect(nodeFs.readFileSync(fx.second).equals(point === "after-last" ? next : original)).toBe(true)
    }
  })

  test("inspection reports later edits and missing documents without altering either", () => {
    for (const change of ["edited", "missing"]) {
      const fx = recordedFixture()
      nodeFs.writeFileSync(fx.record, JSON.stringify(dataFor(fx.requests, fx.root)), { mode: 0o600 })
      if (change === "edited") nodeFs.writeFileSync(fx.first, "unrelated-user-bytes")
      else nodeFs.unlinkSync(fx.first)
      const before = snapshot(fx.root)
      const { fs, calls } = wrapped()
      expect(inspectCommitRecord(fx.record, { ...fx, fs })).toEqual({ present: true, valid: true, state: "changed", documents: [
        { path: fx.first, state: change === "edited" ? "changed" : "missing" }, { path: fx.second, state: "original" },
      ] })
      expect(mutations(calls)).toBe(0)
      expect(snapshot(fx.root)).toEqual(before)
    }
  })

  test("external physical global referents are recorded absolutely and inspected without restoration", () => {
    const root = fixture()
    nodeFs.mkdirSync(join(root, "global"))
    const first = seed(root, "global/opencode.json")
    const external = seed(root, "external.json")
    const alias = join(root, "global/opencode.jsonc")
    nodeFs.symlinkSync("../external.json", alias)
    const record = join(root, "global", COMMIT_RECORD_NAME)
    const { fs } = faults([{ method: "unlinkSync", at: 1 }])
    expect(commitReplacements([{ path: first, expected: original, next }, { path: alias, expected: original, next }], { fs, record }).committed).toBe(true)
    const data = JSON.parse(nodeFs.readFileSync(record, "utf8"))
    expect(data.documents[1].referent).toBe(external)
    const before = snapshot(root)
    expect(inspectCommitRecord(record, { configPaths: [first, alias] }).state).toBe("completed")
    expect(clearCommitRecord(record).cleared).toBe(true)
    expect(snapshot(root)).toEqual(before.filter(entry => entry.path !== join("global", COMMIT_RECORD_NAME)))
  })

  test("unreadable recorded documents report an inspection error rather than a claimed byte change", () => {
    const fx = recordedFixture()
    nodeFs.writeFileSync(fx.record, JSON.stringify(dataFor(fx.requests, fx.root)), { mode: 0o600 })
    const before = snapshot(fx.root)
    const { fs, calls } = wrapped((method, args) => {
      if (method === "readFileSync" && args[0] === fx.first) throw Object.assign(new Error("private-original"), { code: "EACCES" })
    })
    expect(inspectCommitRecord(fx.record, { ...fx, fs })).toEqual({ present: true, valid: false, state: "changed", documents: [], reason: "EACCES" })
    expect(mutations(calls)).toBe(0)
    expect(snapshot(fx.root)).toEqual(before)
  })

  test("forged records cannot read foreign referents or authorize config mutations", () => {
    for (const shape of ["external", "traversal", "agents", "version", "schema", "link", "non-regular"]) {
      const fx = recordedFixture()
      seed(fx.root, "AGENTS.md")
      const outside = seed(fx.root, "outside.json")
      const data = dataFor(fx.requests, fx.root)
      if (shape === "external") data.documents[1]!.referent = outside
      if (shape === "traversal") data.documents[1]!.referent = "nested/../opencode.jsonc"
      if (shape === "agents") data.documents[1]!.referent = "AGENTS.md"
      if (shape === "version") data.version = 99
      if (shape === "schema") data.documents[1]!.plannedSha256 = "private-original"
      if (shape === "non-regular") { nodeFs.unlinkSync(fx.second); nodeFs.mkdirSync(fx.second) }
      if (shape === "link") nodeFs.symlinkSync("opencode.json", fx.record)
      else nodeFs.writeFileSync(fx.record, JSON.stringify(data), { mode: 0o600 })
      const before = snapshot(fx.root)
      const reads: string[] = []
      const { fs, calls } = wrapped((method, args) => { if (method === "readFileSync") reads.push(String(args[0])) })
      const result = inspectCommitRecord(fx.record, { ...fx, fs })
      expect(result.valid).toBe(false)
      expect(result.documents).toEqual([])
      expect(reads).toEqual(shape === "link" ? [] : [fx.record])
      expect(mutations(calls)).toBe(0)
      expect(snapshot(fx.root)).toEqual(before)
      const cleared = clearCommitRecord(fx.record)
      expect(cleared.cleared).toBe(shape !== "link")
      expect(snapshot(fx.root)).toEqual(shape === "link" ? before : before.filter(entry => entry.path !== COMMIT_RECORD_NAME))
    }
  })

  test("record cleanup removes only regular own-name records and their exact temporaries", () => {
    const fx = recordedFixture()
    seed(fx.root, COMMIT_RECORD_NAME)
    const temp = `${COMMIT_RECORD_NAME}.01234567-89ab-4cde-8fab-0123456789ab.tmp`
    seed(fx.root, temp)
    seed(fx.root, `${temp}.extra`)
    seed(fx.root, "AGENTS.md")
    const before = snapshot(fx.root)
    expect(clearCommitRecord(fx.record)).toEqual({ cleared: true, removed: [join(fx.root, temp), fx.record], remaining: [], failures: [] })
    expect(snapshot(fx.root)).toEqual(before.filter(entry => ![temp, COMMIT_RECORD_NAME].includes(entry.path)))
    expect(clearCommitRecord(fx.record)).toEqual({ cleared: true, removed: [], remaining: [], failures: [] })
    expect(inspectCommitRecord(fx.record, fx)).toEqual({ present: false })
  })

  test("record cleanup refuses links, directories, hard links and foreign record names", () => {
    for (const kind of ["link", "directory", "hardlink", "foreign", "temporary-link"]) {
      const fx = recordedFixture()
      let path = fx.record
      if (kind === "link") nodeFs.symlinkSync("opencode.json", path)
      if (kind === "directory") nodeFs.mkdirSync(path)
      if (kind === "hardlink") nodeFs.linkSync(fx.first, path)
      if (kind === "foreign") path = seed(fx.root, "AGENTS.md")
      if (kind === "temporary-link") {
        seed(fx.root, COMMIT_RECORD_NAME)
        nodeFs.symlinkSync("opencode.json", join(fx.root, `${COMMIT_RECORD_NAME}.01234567-89ab-4cde-8fab-0123456789ab.tmp`))
      }
      const before = snapshot(fx.root)
      expect(clearCommitRecord(path).cleared).toBe(false)
      expect(snapshot(fx.root)).toEqual(before)
    }
  })
})
