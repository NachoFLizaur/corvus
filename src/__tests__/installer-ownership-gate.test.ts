import { afterEach, describe, expect, test } from "bun:test"
import * as nodeFs from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const BIN = resolve(import.meta.dir, "../../bin")
const load = async <T>(name: string): Promise<T> => (await import(pathToFileURL(join(BIN, name)).href)) as T
type Facade = Pick<typeof nodeFs, "lstatSync" | "statSync" | "fstatSync" | "readlinkSync" | "realpathSync" |
  "readFileSync" | "readdirSync" | "openSync" | "writeSync" | "fsyncSync" | "closeSync" | "renameSync" |
  "unlinkSync" | "mkdirSync" | "rmdirSync" | "ftruncateSync">
type Method = keyof Facade
interface Entry { path: string; type: string; ino: number; size?: number; mtimeMs?: number }
interface Identity { type: string; dev: number; ino: number; size: number; mtimeMs: number; target?: string; files?: Entry[] }
interface Proof { kind: string; identity?: Partial<Identity>; verify?: (path: string) => unknown; bytes?: Buffer }
interface Doubt { code: string; source?: string; entry?: unknown; reason?: string }
interface Refusal {
  ok: false; code: string; path: string; member?: string; relation?: string; protected?: string
  source?: string; entry?: string; cause?: string; kind?: string; changed?: string; doubts?: Doubt[]
}
type Outcome = { ok: true; unchanged?: boolean } | Refusal
interface Gate {
  doubts: readonly Doubt[]
  covers(path: string): Refusal | null
  remove(path: string, proof?: Proof): Outcome
  move(from: string, to: string, proof?: Proof): Outcome
  overwrite(path: string, bytes: Buffer, proof?: Proof): Outcome
}
interface Inputs {
  configDir?: string
  documents?: { path: string; global?: boolean; referent?: string; chain?: string[] }[]
  plugins?: { spec: unknown; from?: string }[]
  uninspected?: { source: string; reason?: string }[]
  locations?: string[]
  plan?: { links?: string[]; directories?: string[] }
  home?: string
  env?: Record<string, string | undefined>
  fs?: Facade
}
interface GateModule {
  capture(path: string, options?: { fs?: Facade; files?: boolean }): Identity
  createOwnershipGate(inputs?: Inputs): Gate
}
const { fsFacade } = await load<{ fsFacade: Facade }>("fs-facade.mjs")
const gateModule = await load<GateModule>("ownership-gate.mjs")
const { capture, createOwnershipGate } = gateModule
const mutators = new Set<Method>(["openSync", "writeSync", "ftruncateSync", "renameSync", "unlinkSync", "mkdirSync", "rmdirSync"])
const codes = ["absent", "doubt", "no-proof", "not-empty", "not-listed", "occupied", "protected", "stale", "unresolved", "unverified", "wrong-kind"]
const roots: string[] = []
const yes = () => true
const fault = (code: string) => Object.assign(new Error("injected"), { code })

afterEach(() => { for (const root of roots.splice(0)) nodeFs.rmSync(root, { recursive: true, force: true }) })

function put(path: string, text = "packaged") {
  nodeFs.mkdirSync(dirname(path), { recursive: true })
  nodeFs.writeFileSync(path, text)
  return path
}

function sandbox() {
  const root = nodeFs.realpathSync(nodeFs.mkdtempSync(join(tmpdir(), "gate-")))
  roots.push(root)
  const cfg = join(root, "cfg")
  const config = put(join(cfg, "opencode.json"), '{"plugins":["corvus-ai@0.1.0"]}')
  return { root, cfg, config, locations: ["agent", "agents", "command", "commands", "skill", "skills"].map(name => join(cfg, name)) }
}
type Box = ReturnType<typeof sandbox>

function recorder(before: (method: Method, args: unknown[]) => void = () => {}) {
  const calls: [Method, ...unknown[]][] = []
  const fs = new Proxy(fsFacade, {
    get(target, method: Method) {
      return (...args: unknown[]) => {
        calls.push([method, ...args])
        before(method, args)
        return Reflect.apply(target[method], target, args)
      }
    },
  })
  return { fs, calls, mutations: () => calls.filter(([method]) => mutators.has(method)).map(([method, path]) => [method, path]) }
}

function build(box: Box, inputs: Inputs = {}, before?: (method: Method, args: unknown[]) => void) {
  const io = recorder(before)
  const gate = createOwnershipGate({ configDir: box.cfg, documents: [{ path: box.config, global: true }], locations: box.locations,
    home: join(box.root, "home"), fs: io.fs, ...inputs })
  return { gate, ...io }
}
type Run = ReturnType<typeof build>

function snapshot(root: string) {
  const entries: string[][] = []
  const visit = (directory: string) => {
    for (const name of nodeFs.readdirSync(directory).sort()) {
      const path = join(directory, name)
      const stat = nodeFs.lstatSync(path)
      if (stat.isSymbolicLink()) entries.push([relative(root, path), "link", nodeFs.readlinkSync(path)])
      else if (stat.isDirectory()) { entries.push([relative(root, path), "dir"]); visit(path) }
      else entries.push([relative(root, path), "file", nodeFs.readFileSync(path, "hex")])
    }
  }
  visit(root)
  return entries
}

function refused(outcome: Outcome, code: string, io: Run): Refusal {
  expect(outcome).toMatchObject({ ok: false, code })
  expect(io.mutations()).toEqual([])
  return outcome as Refusal
}

function swap(path: string, make: (fresh: string) => void) {
  const fresh = `${path}.fresh`
  make(fresh)
  nodeFs.renameSync(path, `${path}.old`)
  nodeFs.renameSync(fresh, path)
}

const own = (path: string): Proof => ({ kind: "own", identity: capture(path) })
const corpus = (path: string, verify: Proof["verify"] = yes): Proof => ({ kind: "corpus", identity: capture(path, { files: true }), verify })
const link = (path: string, verify: Proof["verify"] = yes): Proof => ({ kind: "link", identity: capture(path), verify })
const consent = (path: string): Proof => ({ kind: "consent", identity: capture(path, { files: true }) })
const inspected = (path: string): Proof => ({ kind: "document", identity: capture(nodeFs.realpathSync(path)), bytes: nodeFs.readFileSync(path) })
const location = (path: string): Proof => ({ kind: "location", identity: capture(path) })
const rollback = (path: string): Proof => ({ kind: "rollback", identity: capture(path),
  ...(nodeFs.lstatSync(path).isFile() ? { bytes: nodeFs.readFileSync(path) } : {}) })
const attempt = (gate: Gate, path: string) => gate.remove(path, nodeFs.lstatSync(path).isSymbolicLink() ? link(path) : corpus(path))

function tree(box: Box) {
  const skill = join(box.cfg, "skills/deep")
  for (const name of ["SKILL.md", "nested/data", "nested/inner/x"]) put(join(skill, name))
  return skill
}

describe("proof of an object this run created or moved", () => {
  test("removes a file this run created while it is still the same object", () => {
    const box = sandbox()
    const backup = put(join(box.cfg, ".opencode.json.backup"), "copy")
    const io = build(box)
    expect(io.gate.remove(backup, own(backup))).toEqual({ ok: true })
    expect(io.mutations()).toEqual([["unlinkSync", backup]])
    expect(nodeFs.existsSync(backup)).toBe(false)
  })

  test("moves a set-aside item back to its original path only while that path is free", () => {
    const box = sandbox()
    const item = put(join(box.cfg, "agent/a.md"))
    const staged = join(box.cfg, ".set-aside/a.md")
    nodeFs.mkdirSync(dirname(staged))
    const io = build(box)
    expect(io.gate.move(item, staged, corpus(item))).toEqual({ ok: true })
    put(item, "written meanwhile")
    io.calls.length = 0
    refused(io.gate.move(staged, item, own(staged)), "occupied", io)
    nodeFs.rmSync(item)
    expect(io.gate.move(staged, item, own(staged))).toEqual({ ok: true })
    expect(nodeFs.readFileSync(item, "utf8")).toBe("packaged")
  })

  test("moves a set-aside file back although it was edited there, and not when another file took its place", () => {
    const box = sandbox()
    const item = put(join(box.cfg, "agent/a.md"), "my own version")
    const staged = join(box.cfg, ".set-aside/a.md")
    nodeFs.mkdirSync(dirname(staged))
    const io = build(box)
    const proof = consent(item)
    expect(io.gate.move(item, staged, proof)).toEqual({ ok: true })
    nodeFs.appendFileSync(staged, " and more")
    expect(io.gate.move(staged, item, { kind: "own", identity: proof.identity })).toEqual({ ok: true })
    expect(nodeFs.readFileSync(item, "utf8")).toBe("my own version and more")
    expect(io.gate.move(item, staged, consent(item))).toEqual({ ok: true })
    swap(staged, fresh => put(fresh, "another file"))
    io.calls.length = 0
    expect(refused(io.gate.move(staged, item, { kind: "own", identity: proof.identity }), "stale", io).changed).toBe("identity")
  })

  test.each(["swapped for another file", "rewritten"])("keeps a created file that was %s after the proof", change => {
    const box = sandbox()
    const backup = put(join(box.cfg, ".opencode.json.backup"), "copy")
    const io = build(box)
    const proof = own(backup)
    if (change === "rewritten") nodeFs.appendFileSync(backup, "more")
    else swap(backup, fresh => put(fresh, "copy"))
    refused(io.gate.remove(backup, proof), "stale", io)
    expect(nodeFs.existsSync(backup)).toBe(true)
  })

  test("removes a directory this run created only while it is empty", () => {
    const box = sandbox()
    const folder = join(box.cfg, ".set-aside")
    nodeFs.mkdirSync(folder)
    const io = build(box)
    const proof = own(folder)
    put(join(folder, "left.md"))
    refused(io.gate.remove(folder, proof), "not-empty", io)
    nodeFs.rmSync(join(folder, "left.md"))
    expect(io.gate.remove(folder, proof)).toEqual({ ok: true })
    expect(io.mutations()).toEqual([["rmdirSync", folder]])
  })
})

describe("proof by packaged bytes", () => {
  test("removes a file once the verifier confirms its bytes at the call", () => {
    const box = sandbox()
    const item = put(join(box.cfg, "agent/a.md"))
    const io = build(box)
    const seen: string[] = []
    expect(io.gate.remove(item, corpus(item, path => { seen.push(path); return true }))).toEqual({ ok: true })
    expect(seen).toEqual([item])
    expect(nodeFs.existsSync(item)).toBe(false)
  })

  test("removes a verified directory entry by entry in name order, each directory after what it holds", () => {
    const box = sandbox()
    const skill = tree(box)
    put(join(skill, "nested/zz"))
    put(join(skill, "zz"))
    const io = build(box)
    expect(io.gate.remove(skill, corpus(skill))).toEqual({ ok: true })
    expect(io.mutations()).toEqual([
      ["unlinkSync", join(skill, "SKILL.md")], ["unlinkSync", join(skill, "nested/data")], ["unlinkSync", join(skill, "nested/inner/x")],
      ["rmdirSync", join(skill, "nested/inner")], ["unlinkSync", join(skill, "nested/zz")], ["rmdirSync", join(skill, "nested")],
      ["unlinkSync", join(skill, "zz")], ["rmdirSync", skill],
    ])
  })

  const verifiers: [string, () => unknown][] = [["answers no", () => false], ["answers something other than yes", () => "yes"],
    ["fails", () => { throw fault("EACCES") }]]
  test.each(verifiers)("keeps an item when the verifier %s", (_name, verify) => {
    const box = sandbox()
    const item = put(join(box.cfg, "agent/a.md"))
    const io = build(box)
    refused(io.gate.remove(item, corpus(item, verify)), "unverified", io)
    refused(io.gate.move(item, join(box.cfg, "a.md"), corpus(item, verify)), "unverified", io)
  })

  test("keeps a file and a directory that changed since they were scanned", () => {
    const box = sandbox()
    const item = put(join(box.cfg, "agent/a.md"))
    const skill = tree(box)
    const io = build(box)
    const proofs = [corpus(item), corpus(skill)]
    nodeFs.appendFileSync(item, "edit")
    nodeFs.appendFileSync(join(skill, "nested/data"), "edit")
    expect(refused(io.gate.remove(item, proofs[0]), "stale", io).changed).toBe("identity")
    expect(refused(io.gate.remove(skill, proofs[1]), "stale", io).changed).toBe("files")
    expect(refused(io.gate.move(skill, join(box.cfg, "moved"), proofs[1]), "stale", io).changed).toBe("files")
  })

  test("keeps a directory that gains a file while it is being verified", () => {
    const box = sandbox()
    const skill = tree(box)
    const io = build(box)
    expect(refused(io.gate.remove(skill, corpus(skill, path => { put(join(path, "late.md")); return true })), "stale", io).changed).toBe("files")
    expect(nodeFs.existsSync(join(skill, "late.md"))).toBe(true)
  })
})

describe("proof of a verified link", () => {
  function linked(box: Box) {
    const target = put(join(box.root, "elsewhere/agent/a.md"))
    const item = join(box.cfg, "agent/a.md")
    nodeFs.mkdirSync(dirname(item))
    nodeFs.symlinkSync(target, item)
    return { item, target }
  }

  test("removes the link and leaves its target", () => {
    const box = sandbox()
    const { item, target } = linked(box)
    const io = build(box)
    expect(io.gate.remove(item, link(item))).toEqual({ ok: true })
    expect(io.mutations()).toEqual([["unlinkSync", item]])
    expect(nodeFs.readFileSync(target, "utf8")).toBe("packaged")
  })

  test.each(["retargeted", "replaced by a file"])("keeps a link that was %s after the proof", change => {
    const box = sandbox()
    const { item } = linked(box)
    const io = build(box)
    const proof = link(item)
    swap(item, fresh => change === "retargeted" ? nodeFs.symlinkSync(join(box.root, "other"), fresh) : put(fresh))
    refused(io.gate.remove(item, proof), "stale", io)
  })

  test("keeps a link whose target is no longer verified", () => {
    const box = sandbox()
    const { item } = linked(box)
    const io = build(box)
    refused(io.gate.remove(item, link(item, () => false)), "unverified", io)
  })
})

describe("proof by separate confirmation", () => {
  test("removes a confirmed directory that holds exactly the files that were shown", () => {
    const box = sandbox()
    const skill = tree(box)
    const io = build(box)
    const proof = consent(skill)
    expect(proof.identity?.files?.map(file => file.path)).toEqual(["SKILL.md", "nested", "nested/data", "nested/inner", "nested/inner/x"])
    expect(io.gate.remove(skill, proof)).toEqual({ ok: true })
    expect(nodeFs.existsSync(skill)).toBe(false)
  })

  test.each([
    ["gained a file", (skill: string) => { put(join(skill, "nested/new.md")) }],
    ["lost a file", (skill: string) => nodeFs.rmSync(join(skill, "nested/data"))],
    ["had a file edited", (skill: string) => nodeFs.appendFileSync(join(skill, "SKILL.md"), "edit")],
    ["had a file swapped for another", (skill: string) => swap(join(skill, "SKILL.md"), fresh => put(fresh))],
  ] as const)("keeps a confirmed directory that %s after it was shown", (_name, change) => {
    const box = sandbox()
    const skill = tree(box)
    const io = build(box)
    const proof = consent(skill)
    change(skill)
    refused(io.gate.remove(skill, proof), "stale", io)
    refused(io.gate.move(skill, join(box.cfg, "moved"), proof), "stale", io)
  })

  test("keeps a confirmed file edited after it was shown", () => {
    const box = sandbox()
    const item = put(join(box.cfg, "agent/a.md"), "my own version")
    const io = build(box)
    const proof = consent(item)
    nodeFs.appendFileSync(item, " and more")
    refused(io.gate.remove(item, proof), "stale", io)
  })
})

describe("proof of an inspected global config document", () => {
  test("writes the document in place behind its link and keeps the same file", () => {
    const box = sandbox()
    const referent = put(join(box.root, "dotfiles/opencode.json"), '{"plugins":["corvus-ai@0.1.0"],"theme":"dark"}')
    nodeFs.rmSync(box.config)
    nodeFs.symlinkSync("../dotfiles/opencode.json", box.config)
    const io = build(box)
    const before = nodeFs.lstatSync(referent)
    expect(io.gate.overwrite(box.config, Buffer.from("{}"), inspected(box.config))).toEqual({ ok: true })
    expect(nodeFs.readFileSync(referent, "utf8")).toBe("{}")
    expect(nodeFs.lstatSync(referent).ino).toBe(before.ino)
    expect(nodeFs.readlinkSync(box.config)).toBe("../dotfiles/opencode.json")
    expect(io.mutations().map(([method]) => method)).toEqual(["openSync", "writeSync", "ftruncateSync"])
  })

  test.each([["shorter than", "{}"], ["as long as", '{"plugins":["corvus-ai@0.2.0"]}'], ["longer than", '{"plugins":["corvus-ai@0.2.0"],"theme":"dark"}']])(
    "writes new content %s the old from the start, a few bytes at a time, and cuts the length only afterwards", (_name, text) => {
      const box = sandbox()
      const original = nodeFs.readFileSync(box.config, "latin1")
      const seen: string[] = []
      const io = build(box, {}, (method, args) => {
        if (method === "writeSync") args[3] = Math.min(args[3] as number, 3)
        if (["writeSync", "ftruncateSync", "fsyncSync"].includes(method)) seen.push(nodeFs.readFileSync(box.config, "latin1"))
      })
      expect(io.gate.overwrite(box.config, Buffer.from(text), inspected(box.config))).toEqual({ ok: true })
      expect(nodeFs.readFileSync(box.config, "latin1")).toBe(text)
      const allowed = [text, ...Array.from({ length: text.length + 1 }, (_, written) => text.slice(0, written) + original.slice(written))]
      expect(seen.filter(state => !allowed.includes(state))).toEqual([])
      expect(seen.length).toBe(Math.ceil(text.length / 3) + 2)
      expect(seen[0]).toBe(original)
      expect(seen.at(-1)).toBe(text)
      expect(seen.at(-2)).toBe(text + original.slice(text.length))
    })

  test("fails a write that makes no progress and leaves a state it can restore from", () => {
    const box = sandbox()
    const original = nodeFs.readFileSync(box.config)
    const next = Buffer.from('{"theme":"dark"}')
    let calls = 0
    const stuck = { ...fsFacade, writeSync: ((fd: number) => calls++ ? 0 : fsFacade.writeSync(fd, next, 0, 4, 0)) as Facade["writeSync"] }
    const gate = createOwnershipGate({ configDir: box.cfg, documents: [{ path: box.config, global: true }], fs: stuck })
    const proof = inspected(box.config)
    expect(() => gate.overwrite(box.config, next, proof)).toThrow("write made no progress")
    expect(nodeFs.readFileSync(box.config, "latin1")).toBe(next.subarray(0, 4).toString("latin1") + original.subarray(4).toString("latin1"))
    stuck.writeSync = fsFacade.writeSync
    expect(gate.overwrite(box.config, original, { kind: "document", identity: proof.identity, bytes: next })).toEqual({ ok: true })
    expect(nodeFs.readFileSync(box.config).equals(original)).toBe(true)
  })

  test.each(["edited", "swapped for another file with the same bytes"])("keeps a document that was %s since it was inspected", change => {
    const box = sandbox()
    const io = build(box)
    const proof = inspected(box.config)
    if (change === "edited") nodeFs.appendFileSync(box.config, "\n")
    else swap(box.config, fresh => put(fresh, proof.bytes!.toString()))
    refused(io.gate.overwrite(box.config, Buffer.from("{}"), proof), "stale", io)
  })

  test("keeps a document that another writer changes just before the write", () => {
    const box = sandbox()
    const io = build(box, {}, method => { if (method === "openSync") nodeFs.appendFileSync(box.config, "\n// mine") })
    expect(io.gate.overwrite(box.config, Buffer.from("{}"), inspected(box.config))).toMatchObject({ ok: false, code: "stale" })
    expect(io.mutations().map(([method]) => method)).toEqual(["openSync"])
    expect(nodeFs.readFileSync(box.config, "utf8").endsWith("// mine")).toBe(true)
  })

  test("writes nothing that is not an inspected global document", () => {
    const box = sandbox()
    const project = put(join(box.root, "proj/opencode.json"), "{}")
    const other = put(join(box.cfg, "notes.json"), "{}")
    const io = build(box, { documents: [{ path: box.config, global: true }, { path: project, global: false }] })
    refused(io.gate.overwrite(project, Buffer.from("[]"), inspected(project)), "not-listed", io)
    refused(io.gate.overwrite(other, Buffer.from("[]"), inspected(other)), "not-listed", io)
    refused(io.gate.overwrite(join(box.cfg, "opencode.jsonc"), Buffer.from("[]"), inspected(box.config)), "absent", io)
    expect(() => io.gate.overwrite(box.config, "{}" as unknown as Buffer, inspected(box.config))).toThrow(TypeError)
    expect(io.mutations()).toEqual([])
  })

  test("leaves a document alone when it already holds the bytes to write", () => {
    const box = sandbox()
    const io = build(box)
    const proof = inspected(box.config)
    expect(io.gate.overwrite(box.config, Buffer.from(proof.bytes!), proof)).toEqual({ ok: true, unchanged: true })
    expect(io.mutations()).toEqual([])
  })

  test.each([
    ["after its first bytes", '{"theme":"dark"}', "writeSync"],
    ["before the length is cut", '{"theme":"dark"}', "ftruncateSync"],
    ["past the end of the old content", '{"theme":"dark","plugins":["corvus-ai@0.2.0"],"more":1}', "writeSync"],
  ])("restores a document after its own write was interrupted %s and accepts mixed bytes from no other", (_name, text, method) => {
    const box = sandbox()
    const original = nodeFs.readFileSync(box.config)
    const next = Buffer.from(text)
    const point = method === "ftruncateSync" || next.length < original.length ? 1 : 2
    let count = 0
    const io = build(box, {}, (called, args) => {
      if (called === "writeSync" && method === "writeSync" && count < 2) args[3] = count ? 4 : original.length + 2
      if (called !== method || ++count !== point) return
      if (method === "writeSync") nodeFs.writeSync(args[0] as number, next, args[2] as number, 5, args[4] as number)
      throw fault("EIO")
    })
    const proof = inspected(box.config)
    expect(() => io.gate.overwrite(box.config, next, proof)).toThrow("injected")
    const mixed = nodeFs.readFileSync(box.config)
    expect(mixed.equals(original) || mixed.equals(next)).toBe(false)
    const written: Proof = { kind: "document", identity: proof.identity, bytes: next }
    const fresh = build(box)
    refused(fresh.gate.overwrite(box.config, original, written), "stale", fresh)
    nodeFs.writeFileSync(box.config, "other")
    io.calls.length = 0
    refused(io.gate.overwrite(box.config, original, written), "stale", io)
    nodeFs.writeFileSync(box.config, mixed.subarray(0, 3))
    refused(io.gate.overwrite(box.config, original, written), "stale", io)
    nodeFs.writeFileSync(box.config, mixed)
    expect(io.gate.overwrite(box.config, original, written)).toEqual({ ok: true })
    expect(nodeFs.readFileSync(box.config).equals(original)).toBe(true)
    nodeFs.writeFileSync(box.config, mixed)
    io.calls.length = 0
    refused(io.gate.overwrite(box.config, original, written), "stale", io)
  })
})

describe("proof of a planned location directory", () => {
  function planned(box: Box, inputs: Inputs = {}) {
    const directory = join(box.cfg, "agent")
    nodeFs.mkdirSync(directory)
    nodeFs.mkdirSync(join(box.cfg, "commands"))
    return { directory, io: build(box, { plan: { directories: [directory] }, ...inputs }) }
  }

  test("removes an empty directory the plan names while it is still the directory the preview saw", () => {
    const box = sandbox()
    const { directory, io } = planned(box)
    expect(io.gate.remove(directory, location(directory))).toEqual({ ok: true })
    expect(io.mutations()).toEqual([["rmdirSync", directory]])
  })

  test("keeps a directory the plan does not name", () => {
    const box = sandbox()
    const { io } = planned(box)
    refused(io.gate.remove(join(box.cfg, "commands"), location(join(box.cfg, "commands"))), "not-listed", io)
  })

  test.each([
    ["was replaced by another directory", "stale", (directory: string) => swap(directory, fresh => nodeFs.mkdirSync(fresh))],
    ["was replaced by a link to a directory", "stale", (directory: string) => swap(directory, fresh => nodeFs.symlinkSync("commands", fresh))],
    ["is not empty", "not-empty", (directory: string) => { put(join(directory, "mine.md")) }],
  ] as const)("keeps a planned directory that %s", (_name, code, change) => {
    const box = sandbox()
    const { directory, io } = planned(box)
    const proof = location(directory)
    change(directory)
    refused(io.gate.remove(directory, proof), code, io)
  })

  test("keeps a planned directory that a configured plugin names or that is in doubt", () => {
    const box = sandbox()
    const named = planned(box, { plugins: [{ spec: "./agent/", from: box.config }] })
    expect(refused(named.io.gate.remove(named.directory, location(named.directory)), "protected", named.io))
      .toMatchObject({ member: "plugin", relation: "equal", entry: "./agent/", source: box.config })
    const doubtful = build(box, { plan: { directories: [named.directory] }, uninspected: [{ source: "OPENCODE_CONFIG" }] })
    refused(doubtful.gate.remove(named.directory, location(named.directory)), "doubt", doubtful)
  })
})

describe("proof of this run's own first creation", () => {
  function firstRun(box: Box) {
    const home = join(box.root, "fresh")
    nodeFs.mkdirSync(home)
    const directory = join(home, ".config/opencode")
    const config = join(directory, "opencode.json")
    const io = build(box, { configDir: directory, documents: [{ path: config, global: true }, { path: `${config}c`, global: true }] })
    nodeFs.mkdirSync(dirname(directory))
    nodeFs.mkdirSync(directory)
    put(config, '{"plugins":["corvus-ai@0.2.0"]}')
    return { home, directory, config, io }
  }

  test("removes the config this run created and then the empty directories it created", () => {
    const box = sandbox()
    const { directory, config, io } = firstRun(box)
    expect(io.gate.remove(config, rollback(config))).toEqual({ ok: true })
    expect(io.gate.remove(directory, rollback(directory))).toEqual({ ok: true })
    expect(io.gate.remove(dirname(directory), rollback(dirname(directory)))).toEqual({ ok: true })
    expect(io.mutations()).toEqual([["unlinkSync", config], ["rmdirSync", directory], ["rmdirSync", dirname(directory)]])
  })

  test("keeps a config and a directory that existed before the run", () => {
    const box = sandbox()
    const { home, io } = firstRun(box)
    const unrelated = join(home, "other")
    nodeFs.mkdirSync(unrelated)
    refused(io.gate.remove(box.config, rollback(box.config)), "not-listed", io)
    refused(io.gate.remove(home, rollback(home)), "not-listed", io)
    refused(io.gate.remove(unrelated, rollback(unrelated)), "not-listed", io)
    const existing = build(box)
    refused(existing.gate.remove(box.config, rollback(box.config)), "not-listed", existing)
    expect(refused(existing.gate.remove(box.config, own(box.config)), "protected", existing)).toMatchObject({ member: "document", relation: "equal" })
  })

  test.each(["rewrote without changing its size or time", "swapped for another file"])("keeps a created config that another writer %s", change => {
    const box = sandbox()
    const { config, io } = firstRun(box)
    const whole = new Date(1_700_000_000_000)
    nodeFs.utimesSync(config, whole, whole)
    const proof = rollback(config)
    if (change.startsWith("rewrote")) {
      nodeFs.writeFileSync(config, proof.bytes!.toString().replace("0.2.0", "9.9.9"))
      nodeFs.utimesSync(config, whole, whole)
      expect(capture(config)).toEqual(proof.identity as Identity)
    } else swap(config, fresh => put(fresh, proof.bytes!.toString()))
    refused(io.gate.remove(config, proof), "stale", io)
    expect(nodeFs.existsSync(config)).toBe(true)
  })

  test("keeps a created file that is not a global config document", () => {
    const box = sandbox()
    const project = join(box.root, "proj/opencode.json")
    const io = build(box, { documents: [{ path: box.config, global: true }, { path: project, global: false }] })
    put(project, "{}")
    refused(io.gate.remove(project, rollback(project)), "not-listed", io)
    refused(io.gate.remove(dirname(project), rollback(dirname(project))), "not-listed", io)
  })

  test("keeps a created directory that is no longer empty", () => {
    const box = sandbox()
    const { directory, io } = firstRun(box)
    refused(io.gate.remove(directory, rollback(directory)), "not-empty", io)
  })
})

describe("operations without a usable proof", () => {
  test("refuses every operation when the proof is missing, unknown or incomplete", () => {
    const box = sandbox()
    const item = put(join(box.cfg, "agent/a.md"))
    const skill = tree(box)
    const io = build(box)
    const file = capture(item)
    const incomplete: (Proof | undefined)[] = [
      undefined, {} as Proof, { kind: "own" }, { kind: "trusted", identity: file }, { kind: "own", identity: { type: "file" } },
      { kind: "corpus", identity: file }, { kind: "link", identity: file, verify: yes }, { kind: "consent", identity: capture(skill) },
      { kind: "document", identity: file }, { kind: "location", identity: file }, { kind: "rollback", identity: file },
    ]
    for (const proof of incomplete) {
      refused(io.gate.remove(item, proof), "no-proof", io)
      refused(io.gate.move(item, join(box.cfg, "a.md"), proof), "no-proof", io)
      refused(io.gate.overwrite(box.config, Buffer.from("{}"), proof), "no-proof", io)
    }
    expect(nodeFs.readFileSync(item, "utf8")).toBe("packaged")
  })

  test("refuses a proof kind the operation does not admit", () => {
    const box = sandbox()
    const item = put(join(box.cfg, "agent/a.md"))
    const empty = join(box.cfg, "skill")
    nodeFs.mkdirSync(empty)
    const io = build(box, { plan: { directories: [empty] } })
    const free = join(box.cfg, "moved")
    expect(refused(io.gate.remove(box.config, inspected(box.config)), "wrong-kind", io).kind).toBe("document")
    refused(io.gate.move(box.config, free, inspected(box.config)), "wrong-kind", io)
    refused(io.gate.move(empty, free, location(empty)), "wrong-kind", io)
    refused(io.gate.move(item, free, { kind: "rollback", identity: capture(item), bytes: Buffer.from("packaged") }), "wrong-kind", io)
    for (const proof of [own(item), corpus(item), consent(item), location(empty), rollback(item)]) {
      refused(io.gate.overwrite(box.config, Buffer.from("{}"), proof), "wrong-kind", io)
    }
  })

  test("reports a path that is not there as absent", () => {
    const box = sandbox()
    const item = put(join(box.cfg, "agent/a.md"))
    const io = build(box)
    const proof = corpus(item)
    nodeFs.rmSync(item)
    refused(io.gate.remove(item, proof), "absent", io)
    refused(io.gate.move(item, join(box.cfg, "a.md"), proof), "absent", io)
  })
})

interface Layout { inputs?: Inputs; member?: string; equal: string[]; contains: string[]; inside: string[]; beside: string[] }
const protectedMembers: [string, (box: Box) => Layout][] = [
  ["a config document behind a link", box => {
    const referent = put(join(box.root, "dotfiles/opencode.json"), "{}")
    nodeFs.rmSync(box.config)
    nodeFs.symlinkSync("../dotfiles/opencode.json", box.config)
    return { member: "document", equal: [box.config, referent], contains: [box.cfg, dirname(referent)], inside: [],
      beside: [put(join(box.root, "dotfiles/notes.md")), put(join(box.cfg, "notes.md"))] }
  }],
  ["a configured local plugin directory", box => {
    const plug = join(box.root, "outer/plug")
    return { inputs: { plugins: [{ spec: plug, from: box.config }] }, member: "plugin", equal: [plug], contains: [dirname(plug)],
      inside: [put(join(plug, "agent/x.md")), join(plug, "agent")], beside: [put(join(box.root, "outer/free.md"))] }
  }],
  ["the target of a selected link", box => {
    const target = join(box.root, "src/agent")
    const selected = join(box.cfg, "agents")
    const inside = put(join(target, "x.md"))
    nodeFs.symlinkSync("../src/agent", selected)
    return { inputs: { plan: { links: [selected] } }, member: "link-target", equal: [target], contains: [dirname(target)], inside: [inside],
      beside: [put(join(box.root, "src/other.md")), selected] }
  }],
  ["a Corvus package root used as the config directory", box => {
    const checkout = join(box.root, "checkout")
    put(join(checkout, "package.json"), JSON.stringify({ name: "corvus-ai" }))
    return { inputs: { configDir: checkout, documents: [] }, member: "package-root", equal: [checkout], contains: [box.root],
      inside: [put(join(checkout, "agent/x.md")), put(join(checkout, "opencode.json"), "{}")], beside: [put(join(box.root, "elsewhere/x.md"))] }
  }],
  ["a manual-install location while a source was not inspected", box => {
    const manual = join(box.root, "manual/agent")
    return { inputs: { uninspected: [{ source: "OPENCODE_CONFIG" }], locations: [manual] }, equal: [manual], contains: [dirname(manual)],
      inside: [put(join(manual, "x.md"))], beside: [put(join(box.root, "manual/other.md"))] }
  }],
]

describe("physical disjointness from the protected set", () => {
  for (const [name, arrange] of protectedMembers) {
    for (const relation of ["equal", "contains", "inside"] as const) {
      const words = { equal: "that is", contains: "that contains", inside: "inside" }[relation]
      test(`keeps a path ${words} ${name}`, () => {
        const box = sandbox()
        const layout = arrange(box)
        const io = build(box, layout.inputs)
        const before = snapshot(box.root)
        const expected = layout.member ? { code: "protected", member: layout.member, relation }
          : { code: "doubt", doubts: [{ code: "uninspected", source: "OPENCODE_CONFIG" }] }
        for (const path of layout[relation]) {
          expect(io.gate.covers(path)).toMatchObject(expected)
          expect(refused(attempt(io.gate, path), expected.code, io)).toMatchObject(expected)
          expect(refused(io.gate.move(path, join(box.root, "moved"), consent(path)), expected.code, io)).toMatchObject(expected)
        }
        expect(snapshot(box.root)).toEqual(before)
      })
    }
    test(`removes a path beside ${name}`, () => {
      const box = sandbox()
      const layout = arrange(box)
      const io = build(box, layout.inputs)
      for (const path of layout.beside) {
        expect(io.gate.covers(path)).toBeNull()
        expect(attempt(io.gate, path)).toEqual({ ok: true })
        expect(nodeFs.existsSync(path)).toBe(false)
      }
    })
  }

  test("keeps an item that lies inside a Corvus package root the config directory is not in, and still names that root for deletion", () => {
    const box = sandbox()
    const cached = join(box.root, "cache/opencode/node_modules/corvus-ai")
    const inside = put(join(cached, "agent/x.md"))
    put(join(cached, "package.json"), '{ "name": "corvus-ai", }')
    const io = build(box)
    expect(io.gate.covers(cached)).toBeNull()
    expect(refused(attempt(io.gate, inside), "protected", io)).toMatchObject({ member: "package-root", relation: "inside", protected: cached })
  })

  test("treats a package manifest it cannot read as a Corvus package root", () => {
    const box = sandbox()
    const item = put(join(box.root, "work/agent/x.md"))
    const io = build(box, {}, (method, args) => {
      if (method === "readFileSync" && args[0] === join(box.root, "work/package.json")) throw fault("EACCES")
    })
    expect(refused(attempt(io.gate, item), "protected", io)).toMatchObject({ member: "package-root", relation: "inside", protected: join(box.root, "work") })
  })

  test("names a configured plugin before a Corvus root, and a Corvus root before a selected link's target, when several cover one path", () => {
    const box = sandbox()
    put(join(box.cfg, "package.json"), '{"name":"corvus-ai"}')
    const item = put(join(box.cfg, "agent/x.md"))
    nodeFs.symlinkSync("agent", join(box.cfg, "agents"))
    const links = { plan: { links: [join(box.cfg, "agents")] } }
    expect(build(box, { ...links, plugins: [{ spec: "./", from: box.config }] }).gate.covers(item)).toMatchObject({ member: "plugin", relation: "inside" })
    expect(build(box, links).gate.covers(item)).toMatchObject({ member: "package-root", relation: "inside", protected: box.cfg })
    expect(build(box, { ...links, configDir: join(box.root, "elsewhere") }).gate.covers(item)).toMatchObject({ member: "link-target", relation: "inside" })
  })

  test("refuses a move whose destination is covered", () => {
    const box = sandbox()
    const plug = join(box.root, "plug")
    nodeFs.mkdirSync(plug)
    const item = put(join(box.cfg, "agent/a.md"))
    const io = build(box, { plugins: [{ spec: plug, from: box.config }] })
    expect(refused(io.gate.move(item, join(plug, "a.md"), corpus(item)), "protected", io)).toMatchObject({ path: join(plug, "a.md"), relation: "inside" })
  })

  test("compares a candidate named through a linked directory by where it physically is", () => {
    const box = sandbox()
    const plug = join(box.root, "dev/plug")
    put(join(plug, "agent/x.md"))
    put(join(box.root, "dev/free.md"))
    nodeFs.symlinkSync("dev", join(box.root, "via"))
    const io = build(box, { plugins: [{ spec: plug, from: box.config }] })
    expect(refused(attempt(io.gate, join(box.root, "via/plug/agent/x.md")), "protected", io)).toMatchObject({ member: "plugin", relation: "inside" })
    expect(attempt(io.gate, join(box.root, "via/free.md"))).toEqual({ ok: true })
  })

  test("does not admit a candidate whose path cannot be resolved", () => {
    const box = sandbox()
    const item = put(join(box.cfg, "agent/a.md"))
    const proof = corpus(item)
    const io = build(box, {}, (method, args) => {
      if (method === "lstatSync" && args[0] === dirname(item)) throw fault("EACCES")
    })
    expect(refused(io.gate.remove(item, proof), "unresolved", io).cause).toBe("EACCES")
    expect(io.gate.covers(item)).toMatchObject({ code: "unresolved", cause: "EACCES" })
    expect(refused(io.gate.remove("agent/a.md", proof), "unresolved", io).cause).toBe("EINVAL")
  })
})

const spellings: [string, (box: Box, plug: string) => Inputs][] = [
  ["an absolute path", (box, plug) => ({ plugins: [{ spec: plug, from: box.config }] })],
  ["a trailing slash", (box, plug) => ({ plugins: [{ spec: `${plug}/`, from: box.config }] })],
  ["a /./ segment", box => ({ plugins: [{ spec: `${box.root}/./dev/plug`, from: box.config }] })],
  ["a doubled slash", box => ({ plugins: [{ spec: `${box.root}//dev/plug`, from: box.config }] })],
  ["a .. segment", box => ({ plugins: [{ spec: `${box.root}/cfg/../dev/plug`, from: box.config }] })],
  ["a home-relative path", box => ({ plugins: [{ spec: "~/dev/plug", from: box.config }], home: box.root })],
  ["a file URL", (box, plug) => ({ plugins: [{ spec: pathToFileURL(plug).href, from: box.config }] })],
  ["a file URL with a trailing slash", (box, plug) => ({ plugins: [{ spec: `${pathToFileURL(plug).href}/`, from: box.config }] })],
  ["a file: path relative to its config file", box => ({ plugins: [{ spec: "file:../dev/plug", from: box.config }] })],
  ["a path relative to its config file", box => ({ plugins: [{ spec: "../dev/plug/", from: box.config }] })],
  ["a path relative to a project config file", box => ({ plugins: [{ spec: "../../dev/plug", from: join(box.root, "proj/.opencode/opencode.json") }] })],
  ["a path through a linked directory", box => {
    nodeFs.symlinkSync("dev", join(box.root, "alias"))
    return { plugins: [{ spec: join(box.root, "alias/plug"), from: box.config }] }
  }],
]
const doubtful: [string, unknown, string, Inputs?][] = [
  ["an environment token that is not set", "{env:CORVUS_GATE_UNSET}/plug", "token"],
  ["a file token", "{file:./where}/plug", "token"],
  ["another user's home", "~someone/plug", "unresolvable"],
  ["a file URL that names a host", "file://remote.example/plug", "unresolvable"],
  ["a home-relative path while the home is unknown", "~/plug", "unresolvable", { home: undefined }],
  ["a drive-letter path", "C:\\plug", "unresolvable"],
  ["a value that is not text", 42, "unresolvable"],
]
const caseBlind = (() => {
  const probe = nodeFs.mkdtempSync(join(tmpdir(), "gate-case-"))
  try { return nodeFs.existsSync(join(dirname(probe), basename(probe).toUpperCase())) } finally { nodeFs.rmSync(probe, { recursive: true }) }
})()

describe("local plugin entries as written", () => {
  test.each(spellings)("protects the directory named with %s", (_name, arrange) => {
    const box = sandbox()
    const plug = join(box.root, "dev/plug")
    const inside = put(join(plug, "agent/x.md"))
    const io = build(box, arrange(box, plug))
    expect(io.gate.doubts).toEqual([])
    expect(io.gate.covers(plug)).toMatchObject({ code: "protected", member: "plugin", relation: "equal" })
    expect(io.gate.covers(dirname(plug))).toMatchObject({ code: "protected", member: "plugin", relation: "contains" })
    expect(io.gate.covers(join(box.root, "dev/other"))).toBeNull()
    expect(refused(attempt(io.gate, inside), "protected", io)).toMatchObject({ member: "plugin", relation: "inside" })
  })

  test("protects the link a plugin path passes through as well as the directory behind it", () => {
    const box = sandbox()
    put(join(box.root, "dev/plug/agent/x.md"))
    const alias = join(box.root, "alias")
    nodeFs.symlinkSync("dev", alias)
    const io = build(box, { plugins: [{ spec: join(alias, "plug"), from: box.config }] })
    expect(refused(io.gate.remove(alias, link(alias)), "protected", io)).toMatchObject({ member: "plugin", relation: "equal" })
  })

  test("protects both readings of a .. segment that follows a link", () => {
    const box = sandbox()
    nodeFs.mkdirSync(join(box.root, "dev/plug"), { recursive: true })
    nodeFs.symlinkSync("dev/plug", join(box.root, "alias"))
    const io = build(box, { plugins: [{ spec: `${box.root}/alias/../x`, from: box.config }] })
    expect(io.gate.covers(join(box.root, "dev/x"))).toMatchObject({ code: "protected", relation: "equal" })
    expect(io.gate.covers(join(box.root, "x"))).toMatchObject({ code: "protected", relation: "equal" })
  })

  test("protects a directory that does not exist yet, placed by its nearest existing ancestor", () => {
    const box = sandbox()
    nodeFs.mkdirSync(join(box.root, "real"))
    nodeFs.symlinkSync("real", join(box.root, "alias"))
    const io = build(box, { plugins: [{ spec: join(box.root, "alias/new/plug"), from: box.config }] })
    expect(io.gate.doubts).toEqual([])
    expect(io.gate.covers(join(box.root, "real/new/plug/agent/x.md"))).toMatchObject({ code: "protected", relation: "inside" })
    expect(io.gate.covers(join(box.root, "real/new"))).toMatchObject({ code: "protected", relation: "contains" })
    expect(io.gate.covers(join(box.root, "real/other"))).toBeNull()
  })

  test.each(["{env:PLUGROOT}/plug", "/{env:PLUGTAIL}/plug", "file://{env:PLUGROOT}/plug/"])(
    "protects the directory named by %p and also treats the run as in doubt when the environment token is set", spec => {
      const box = sandbox()
      const inside = put(join(box.root, "dev/plug/agent/x.md"))
      const item = put(join(box.cfg, "agent/a.md"))
      const env = { PLUGROOT: join(box.root, "dev"), PLUGTAIL: join(box.root, "dev").slice(1) }
      const io = build(box, { plugins: [{ spec, from: box.config }], env })
      expect(io.gate.doubts).toEqual([{ code: "token", source: box.config, entry: spec }])
      expect(refused(attempt(io.gate, inside), "protected", io)).toMatchObject({ member: "plugin", relation: "inside", entry: spec })
      refused(attempt(io.gate, item), "doubt", io)
    })

  test.each(doubtful)("keeps the manual-install locations and names the entry for %s", (_name, spec, code, inputs = {}) => {
    const box = sandbox()
    const item = put(join(box.cfg, "agent/a.md"))
    const io = build(box, { plugins: [{ spec, from: box.config }], ...inputs })
    const doubts = [{ code, source: box.config, entry: spec }]
    expect(io.gate.doubts).toEqual(doubts)
    expect(refused(attempt(io.gate, item), "doubt", io).doubts).toEqual(doubts)
    expect(io.gate.covers(join(box.cfg, "skills"))).toMatchObject({ code: "doubt" })
    expect(io.gate.covers(join(box.cfg, "notes.md"))).toBeNull()
    expect(io.gate.overwrite(box.config, Buffer.from("{}"), inspected(box.config))).toEqual({ ok: true })
  })

  test("keeps a linked location, and the items reached through it, while the run is in doubt", () => {
    const box = sandbox()
    const item = put(join(box.root, "shared/skill/mine/SKILL.md"))
    const linked = join(box.cfg, "skill")
    nodeFs.symlinkSync("../shared/skill", linked)
    const io = build(box, { uninspected: [{ source: "OPENCODE_CONFIG" }] })
    refused(attempt(io.gate, join(linked, "mine")), "doubt", io)
    refused(attempt(io.gate, linked), "doubt", io)
    expect(nodeFs.existsSync(item)).toBe(true)
  })

  test("keeps the manual-install locations for a relative entry whose config file is unknown", () => {
    const box = sandbox()
    const io = build(box, { plugins: [{ spec: "./plug" }] })
    expect(io.gate.doubts).toEqual([{ code: "unresolvable", source: undefined, entry: "./plug" }])
    expect(io.gate.covers(join(box.cfg, "agent/a.md"))).toMatchObject({ code: "doubt" })
  })

  test("keeps the manual-install locations and the named path when the path cannot be read through", () => {
    const box = sandbox()
    const plug = join(box.root, "locked/plug")
    nodeFs.mkdirSync(dirname(plug))
    const io = build(box, { plugins: [{ spec: plug, from: box.config }] }, (method, args) => {
      if (method === "lstatSync" && args[0] === plug) throw fault("EACCES")
    })
    expect(io.gate.doubts).toEqual([{ code: "unresolvable", source: box.config, entry: plug }])
    expect(io.gate.covers(dirname(plug))).toMatchObject({ code: "protected", member: "plugin", relation: "contains", protected: plug })
    expect(io.gate.covers(plug)).toMatchObject({ code: "unresolved", cause: "EACCES" })
    expect(io.gate.covers(join(box.cfg, "agent/a.md"))).toMatchObject({ code: "doubt" })
  })

  test.each(["corvus-ai", "corvus-ai@0.12.0", "@scope/plugin@1.0.0", "github:user/repo", "user/repo", "https://example.com/plugin.tgz", ""])(
    "does not treat the package spec %p as a local path", spec => {
      const box = sandbox()
      const item = put(join(box.cfg, "agent/a.md"))
      const io = build(box, { plugins: [{ spec, from: box.config }] })
      expect(io.gate.doubts).toEqual([])
      expect(attempt(io.gate, item)).toEqual({ ok: true })
    })

  test.skipIf(!caseBlind)("protects a directory named in another letter case on a filesystem that ignores case", () => {
    const box = sandbox()
    const inside = put(join(box.root, "dev/plug/agent/x.md"))
    const io = build(box, { plugins: [{ spec: join(box.root, "DEV/Plug"), from: box.config }] })
    expect(refused(attempt(io.gate, inside), "protected", io)).toMatchObject({ member: "plugin", relation: "inside" })
    expect(io.gate.covers(join(box.root, "dev"))).toMatchObject({ code: "protected", relation: "contains" })
  })
})

describe("checkouts, plugins and config links around the config directory", () => {
  function checkout(root: string) {
    put(join(root, "package.json"), JSON.stringify({ name: "corvus-ai", version: "0.2.0" }))
    for (const name of ["agent/corvus.md", "command/readme.md", "skill/corvus-extras/SKILL.md"]) put(join(root, name))
    return root
  }

  test("removes a selected link as a link and keeps the directory it points to", () => {
    const box = sandbox()
    const source = checkout(join(box.root, "checkout"))
    const selected = join(box.cfg, "agents")
    nodeFs.symlinkSync("../checkout/agent", selected)
    const io = build(box, { plan: { links: [selected] } })
    const target = join(source, "agent")
    expect(refused(attempt(io.gate, target), "protected", io)).toMatchObject({ member: "link-target", relation: "equal", source: selected })
    expect(refused(attempt(io.gate, join(target, "corvus.md")), "protected", io)).toMatchObject({ member: "link-target", relation: "inside" })
    expect(io.gate.remove(selected, link(selected))).toEqual({ ok: true })
    expect(nodeFs.readFileSync(join(target, "corvus.md"), "utf8")).toBe("packaged")
  })

  test("keeps a link that the config document resolves through", () => {
    const box = sandbox()
    const source = checkout(join(box.root, "checkout"))
    put(join(source, "agent/config.json"), '{"plugins":["corvus-ai@0.2.0"]}')
    const selected = join(box.cfg, "agent")
    nodeFs.symlinkSync("../checkout/agent", selected)
    nodeFs.rmSync(box.config)
    nodeFs.symlinkSync("agent/config.json", box.config)
    const io = build(box, { plan: { links: [selected] } })
    expect(refused(io.gate.remove(selected, link(selected)), "protected", io)).toMatchObject({ member: "document", relation: "equal", source: box.config })
    expect(nodeFs.readFileSync(box.config, "utf8")).toContain("corvus-ai@0.2.0")
  })

  test.each(["with", "without"])("keeps every file of a Corvus checkout used as the config directory, %s a location link", variant => {
    const box = sandbox()
    checkout(box.cfg)
    const selected = join(box.cfg, "agents")
    if (variant === "with") nodeFs.symlinkSync("agent", selected)
    const directories = ["agent", "command", "skill"].map(name => join(box.cfg, name))
    const io = build(box, { plan: { links: variant === "with" ? [selected] : [], directories } })
    const before = snapshot(box.cfg)
    for (const name of ["agent/corvus.md", "command/readme.md", "skill/corvus-extras"]) refused(attempt(io.gate, join(box.cfg, name)), "protected", io)
    for (const directory of directories) refused(io.gate.remove(directory, location(directory)), "protected", io)
    if (variant === "with") refused(io.gate.remove(selected, link(selected)), "protected", io)
    expect(io.gate.covers(join(box.cfg, "skill"))).toMatchObject({ code: "protected" })
    expect(snapshot(box.cfg)).toEqual(before)
    const backup = put(join(box.cfg, ".opencode.json.backup"), "copy")
    expect(io.gate.overwrite(box.config, Buffer.from("{}"), inspected(box.config))).toEqual({ ok: true })
    expect(io.gate.remove(backup, own(backup))).toEqual({ ok: true })
  })

  test("keeps the files of a config directory that is itself a configured local plugin", () => {
    const box = sandbox()
    checkout(box.cfg)
    const io = build(box, { configDir: join(box.root, "elsewhere"), plugins: [{ spec: "./", from: box.config }] })
    for (const name of ["agent/corvus.md", "command/readme.md", "skill/corvus-extras"]) {
      expect(refused(attempt(io.gate, join(box.cfg, name)), "protected", io)).toMatchObject({ member: "plugin", relation: "inside", entry: "./", source: box.config })
    }
  })

  test("keeps a configured plugin directory, the location around it, and nothing else in that location", () => {
    const box = sandbox()
    const plugin = dirname(put(join(box.cfg, "skill/corvus-extras/SKILL.md")))
    const other = dirname(put(join(box.cfg, "skill/other/SKILL.md")))
    const io = build(box, { plugins: [{ spec: "./skill/corvus-extras", from: box.config }], plan: { directories: [dirname(plugin)] } })
    expect(refused(attempt(io.gate, plugin), "protected", io)).toMatchObject({ member: "plugin", relation: "equal" })
    expect(refused(io.gate.remove(dirname(plugin), location(dirname(plugin))), "protected", io)).toMatchObject({ member: "plugin", relation: "contains" })
    expect(attempt(io.gate, other)).toEqual({ ok: true })
  })

  test("covers a package that lies inside a configured local plugin, so no delete command can name it", () => {
    const box = sandbox()
    const plug = join(box.root, "plug")
    const cached = dirname(put(join(plug, ".cache/opencode/node_modules/corvus-ai/package.json"), '{"name":"corvus-ai"}'))
    const io = build(box, { plugins: [{ spec: `${plug}/`, from: box.config }] })
    expect(io.gate.covers(cached)).toMatchObject({ code: "protected", member: "plugin", relation: "inside", protected: plug })
  })

  test.each([
    ["an environment override names a config that was not inspected", { uninspected: [{ source: "OPENCODE_CONFIG" }] }, { code: "uninspected", source: "OPENCODE_CONFIG" }],
    ["a project config could not be read", { uninspected: [{ source: "/work/opencode.json", reason: "unreadable" }] },
      { code: "uninspected", source: "/work/opencode.json", reason: "unreadable" }],
  ] as const)("keeps manual items and names the source when %s, while the config write continues", (_name, inputs, doubt) => {
    const box = sandbox()
    const item = put(join(box.cfg, "agent/a.md"))
    const io = build(box, { uninspected: [...inputs.uninspected] })
    expect(refused(attempt(io.gate, item), "doubt", io).doubts).toEqual([doubt])
    expect(io.gate.overwrite(box.config, Buffer.from("{}"), inspected(box.config))).toEqual({ ok: true })
    expect(nodeFs.readFileSync(item, "utf8")).toBe("packaged")
  })

  test("keeps a set-aside file that was edited between the move and the deletion", () => {
    const box = sandbox()
    const item = put(join(box.cfg, "agent/a.md"))
    const whole = new Date(1_700_000_000_000)
    nodeFs.utimesSync(item, whole, whole)
    const staged = join(box.cfg, ".set-aside/a.md")
    nodeFs.mkdirSync(dirname(staged))
    const io = build(box)
    const proof = corpus(item, path => nodeFs.readFileSync(path, "utf8") === "packaged")
    expect(io.gate.move(item, staged, proof)).toEqual({ ok: true })
    nodeFs.writeFileSync(staged, "PACKAGED")
    nodeFs.utimesSync(staged, whole, whole)
    io.calls.length = 0
    refused(io.gate.remove(staged, proof), "unverified", io)
    nodeFs.appendFileSync(staged, " and more")
    refused(io.gate.remove(staged, proof), "stale", io)
    expect(nodeFs.readFileSync(staged, "utf8")).toBe("PACKAGED and more")
  })
})

describe("refusals", () => {
  test("every refusal code leaves the tree untouched and calls no mutating filesystem method", () => {
    const box = sandbox()
    const item = put(join(box.cfg, "agent/a.md"))
    const other = put(join(box.cfg, "notes.md"))
    const plugin = put(join(box.root, "plug/index.js"))
    const folder = dirname(put(join(box.cfg, ".set-aside/kept.md")))
    const hidden = put(join(box.root, "hidden/x.md"))
    const proofs = { item: corpus(item), other: corpus(other), plugin: corpus(plugin), folder: own(folder), hidden: corpus(hidden) }
    const io = build(box, { uninspected: [{ source: "OPENCODE_CONFIG_CONTENT" }], plugins: [{ spec: dirname(plugin), from: box.config }] }, (method, args) => {
      if (method === "lstatSync" && args[0] === dirname(hidden)) throw fault("EPERM")
    })
    const before = snapshot(box.root)
    const outcomes = [
      io.gate.remove(other), io.gate.remove(box.config, inspected(box.config)), io.gate.remove(hidden, proofs.hidden),
      io.gate.remove(join(box.cfg, "gone.md"), proofs.other), io.gate.remove(plugin, proofs.plugin), io.gate.remove(item, proofs.item),
      io.gate.remove(other, { ...proofs.other, identity: { ...proofs.other.identity, ino: 1 } }), io.gate.remove(other, corpus(other, () => false)),
      io.gate.remove(other, rollback(other)), io.gate.remove(folder, proofs.folder), io.gate.move(other, box.config, proofs.other),
    ]
    expect(outcomes.map(outcome => (outcome as Refusal).code).sort()).toEqual(codes)
    expect(outcomes.every(outcome => outcome.ok === false && typeof outcome.path === "string")).toBe(true)
    expect(io.mutations()).toEqual([])
    expect(snapshot(box.root)).toEqual(before)
  })

  test("lets a failing filesystem call surface instead of reporting success", () => {
    const box = sandbox()
    const item = put(join(box.cfg, "agent/a.md"))
    const io = build(box, {}, method => { if (method === "unlinkSync") throw fault("EBUSY") })
    expect(() => io.gate.remove(item, corpus(item))).toThrow(expect.objectContaining({ code: "EBUSY" }))
    expect(nodeFs.existsSync(item)).toBe(true)
  })
})

describe("public surface", () => {
  test("exports nothing that deletes, moves or overwrites without a proof", () => {
    const box = sandbox()
    expect(Object.keys(gateModule).sort()).toEqual(["capture", "createOwnershipGate"])
    const gate = createOwnershipGate({ configDir: box.cfg })
    expect(Object.keys(gate).sort()).toEqual(["covers", "doubts", "move", "overwrite", "remove"])
    expect(Object.isFrozen(gate) && Object.isFrozen(gate.doubts)).toBe(true)
    const before = snapshot(box.root)
    expect(capture(box.config)).toMatchObject({ type: "file", size: nodeFs.lstatSync(box.config).size })
    expect(gate.covers(box.config)).toBeNull()
    expect(snapshot(box.root)).toEqual(before)
  })

  test("uses the shared filesystem object as it is at the call, so a replaced member takes effect", () => {
    const box = sandbox()
    const item = put(join(box.cfg, "agent/a.md"))
    const gate = createOwnershipGate({ configDir: box.cfg })
    const shared = fsFacade as { unlinkSync: Facade["unlinkSync"] }
    const original = shared.unlinkSync
    shared.unlinkSync = () => { throw fault("EIO") }
    try {
      expect(() => gate.remove(item, corpus(item))).toThrow(expect.objectContaining({ code: "EIO" }))
    } finally { shared.unlinkSync = original }
    expect(gate.remove(item, corpus(item))).toEqual({ ok: true })
  })

  test("reads the filesystem only through the shared object, prints nothing and knows nothing about the packaged files", () => {
    const text = nodeFs.readFileSync(join(BIN, "ownership-gate.mjs"), "utf8")
    expect(text).not.toMatch(/node:fs|console\.|process\.|manual-install|\bfsFacade\./)
    expect(text.match(/^import .*$/gm)).toHaveLength(3)
  })
})

describe("installer source", () => {
  const gateFile = "ownership-gate.mjs"
  const destructive = ["unlink", "rm", "rmdir", "rename", "truncate", "ftruncate", "writeFile", "appendFile", "copyFile", "cp"]
  const placing = ["link", "symlink", "chmod", "fchmod", "lchmod", "chown", "fchown", "lchown", "utimes", "futimes", "lutimes"]
  const definitions = { unlinkSync: 2, renameSync: 2, rmdirSync: 2, ftruncateSync: 2 }
  const gateCalls = { unlinkSync: 2, rmdirSync: 3, renameSync: 1, ftruncateSync: 1, "openSync without 'wx'": 1 }

  function mentions(text: string) {
    const counts: Record<string, number> = {}
    const add = (name: string) => { counts[name] = (counts[name] ?? 0) + 1 }
    for (const match of text.matchAll(new RegExp(`\\b(?:${[...destructive, ...placing].join("|")})Sync\\b`, "g"))) add(match[0])
    for (const match of text.matchAll(new RegExp(`\\.(?:${destructive.join("|")})\\s*\\(`, "g"))) add(match[0].replace(/\s*\($/, "()"))
    for (const line of text.split("\n")) if (line.includes("openSync(") && !line.includes("'wx'")) add("openSync without 'wx'")
    if (/fs\/promises|\.promises\b/.test(text)) add("promise API")
    return counts
  }

  function excess(allowed: Record<string, Record<string, number>>) {
    const found: string[] = []
    for (const file of nodeFs.readdirSync(BIN).filter(name => name.endsWith(".mjs")).sort()) {
      for (const [name, count] of Object.entries(mentions(nodeFs.readFileSync(join(BIN, file), "utf8")))) {
        const limit = allowed[file]?.[name] ?? 0
        if (count > limit) found.push(`${file}: ${name} appears ${count} times, allowed ${limit}`)
      }
    }
    return found
  }

  test("recognises each way of reaching a deleting, renaming, truncating or overwriting call", () => {
    const sample = [
      "fs.unlinkSync(path)", "const { rmSync } = fs", "ctx.fs.renameSync(a, b)", "await fs.promises.rm(path)", "fs.writeFile (path, text, done)",
      "fs.openSync(path, 'r+')", "fs.openSync(path, 'wx', 0o600)", "stream.write(text)", "type === 'link'", "run('unlink', path, action)",
    ].join("\n")
    expect(mentions(sample)).toEqual({ unlinkSync: 1, rmSync: 1, renameSync: 1, ".rm()": 1, ".writeFile()": 1, "openSync without 'wx'": 1, "promise API": 1 })
  })

  test("the ownership gate holds exactly its known destructive calls", () => {
    expect(mentions(nodeFs.readFileSync(join(BIN, gateFile), "utf8"))).toEqual(gateCalls)
  })

  test("only the ownership gate deletes, renames, truncates or overwrites", () => {
    expect(excess({ "fs-facade.mjs": definitions, [gateFile]: gateCalls })).toEqual([])
  })
})
