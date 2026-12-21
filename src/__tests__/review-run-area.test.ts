import { describe, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { sealEvidenceIdentity } from "../review-evidence-identity"
import { createGitRunner, mergeBaseOutcome } from "../review-git"
import {
  cacheRoot, captureDirectory, createRunArea, deriveRunArea, findIdentityRecord, initEvidenceStore,
  listRepositoryStores, listRepositoryWorkspaces, locateCapture, newCaptureId, openEvidenceStore, openRunArea,
  pruneStaleRunAreas, readWorkspace, registerWorkspace, releaseRunArea, repositoryKey, RUN_AREA_SCAN_LIMIT,
  snapshotDirectory, unregisterWorkspace, withEphemeralRunArea, WORKSPACE_SCAN_LIMIT, writeIdentityRecord, type WorkspaceRegistration,
} from "../review-run-area"
import {
  createFixtureRepository, createRecordingGit, diffFingerprints, fingerprintRepository,
  hostileEnvironment, installHostileConfig, readMarkers, withTemporaryDirectory,
} from "./fixtures/review-repo-preservation"

const identity = () => sealEvidenceIdentity({
  schema: "evidence/1", mode: "pr", owner: "owner", name: "repository", pr: 1,
  observed_head: "a".repeat(40), code_head: "a".repeat(40), requested_base: "b".repeat(40),
  merge_base: "b".repeat(40), merge_base_source: "local", local_snapshot: null,
  patch: { unavailable: "capture-failed" },
})

describe("private run areas", () => {
  test("starts with a process-owned cache home before test files load", () => {
    const cache = process.env.CORVUS_TEST_CACHE_HOME
    expect(cache).toBeDefined()
    expect(process.env.XDG_CACHE_HOME).toBe(cache)
    expect(cache?.startsWith(join(fs.realpathSync(tmpdir()), "corvus-test-cache-"))).toBe(true)
    expect(fs.lstatSync(cache!).mode & 0o777).toBe(0o700)
  })

  test("uses the absolute cache setting and otherwise the home cache", () => {
    withTemporaryDirectory(directory => {
      expect(cacheRoot({ XDG_CACHE_HOME: join(directory, "cache"), HOME: directory })).toBe(join(directory, "cache", "corvus", "review"))
      expect(cacheRoot({ XDG_CACHE_HOME: "relative", HOME: directory })).toBe(join(directory, ".cache", "corvus", "review"))
    })
  })

  test("derives separate deterministic run paths from the canonical repository directory", () => {
    withTemporaryDirectory(directory => {
      const state = join(directory, "repository"), alias = join(directory, "alias"), env = { XDG_CACHE_HOME: join(directory, "cache") }
      fs.mkdirSync(state)
      fs.symlinkSync(state, alias)
      const first = deriveRunArea(state, "first", env), second = deriveRunArea(state, "second", env)
      expect(deriveRunArea(state, "first", env)).toEqual(first)
      expect(repositoryKey(alias)).toBe(repositoryKey(state))
      expect(deriveRunArea(alias, "first", env)).toEqual(first)
      expect(second.root).not.toBe(first.root)
      expect(fs.existsSync(first.root)).toBe(false)
      expect(first.root).toBe(join(env.XDG_CACHE_HOME, "corvus", "review", first.repoKey, first.runKey))
    })
  })

  test("creates every directory privately and records no raw run id or repository path", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "private-run", { env })
      let path = area.root
      while (path !== directory) {
        expect(fs.lstatSync(path).mode & 0o777).toBe(0o700)
        path = dirname(path)
      }
      const ownerPath = join(area.root, "owner.json"), owner = JSON.parse(fs.readFileSync(ownerPath, "utf8"))
      expect(Object.keys(owner).sort()).toEqual(["created", "repoKey", "runKey"])
      expect(fs.readFileSync(ownerPath, "utf8")).not.toContain("private-run")
      expect(fs.readFileSync(ownerPath, "utf8")).not.toContain(directory)
      expect(fs.lstatSync(ownerPath).mode & 0o777).toBe(0o600)
      expect(openRunArea(directory, "private-run", env)).toEqual({ ok: true, area })
      expect(createRunArea(directory, "private-run", { env })).toEqual(area)
    })
  })

  test("accepts a symlinked cache base but refuses a symlinked run directory", () => {
    withTemporaryDirectory(directory => {
      const target = join(directory, "target"), cache = join(directory, "cache")
      fs.mkdirSync(target, { mode: 0o700 })
      fs.writeFileSync(join(target, "foreign"), "preserve")
      fs.symlinkSync(target, cache)
      const env = { XDG_CACHE_HOME: cache }
      const area = createRunArea(directory, "run", { env })
      expect(area).toEqual(deriveRunArea(directory, "run", env))
      expect(area.root).toBe(join(target, "corvus", "review", area.repoKey, area.runKey))
      expect(openRunArea(directory, "run", env)).toEqual({ ok: true, area })
      fs.rmSync(area.root, { recursive: true })
      fs.symlinkSync(target, area.root)
      expect(releaseRunArea(directory, "run", env)).toEqual({ ok: false, reason: "not-owned" })
      expect(fs.readFileSync(join(target, "foreign"), "utf8")).toBe("preserve")
      expect(fs.lstatSync(area.root).isSymbolicLink()).toBe(true)
    })
  })

  test("refuses a symlink at the first tool-owned level without touching its target", () => {
    withTemporaryDirectory(directory => {
      const cache = join(directory, "cache"), target = join(directory, "foreign")
      fs.mkdirSync(cache)
      fs.mkdirSync(target)
      fs.writeFileSync(join(target, "preserve"), "foreign")
      fs.symlinkSync(target, join(cache, "corvus"))
      const env = { XDG_CACHE_HOME: cache }
      expect(() => createRunArea(directory, "run", { env })).toThrow("not-owned")
      expect(openRunArea(directory, "run", env)).toEqual({ ok: false, reason: "not-owned" })
      expect(releaseRunArea(directory, "run", env)).toEqual({ ok: false, reason: "not-owned" })
      expect(listRepositoryStores(directory, env)).toEqual([])
      expect(listRepositoryWorkspaces(directory, env)).toEqual([])
      expect(fs.readdirSync(target)).toEqual(["preserve"])
      expect(fs.readFileSync(join(target, "preserve"), "utf8")).toBe("foreign")
    })
  })

  test("canonicalizes cache aliases consistently across derivation, records, stores and cleanup", async () => {
    await withTemporaryDirectory(async directory => {
      const stateAlias = join(directory, "state-alias")
      fs.symlinkSync(directory, stateAlias)
      expect(repositoryKey(stateAlias)).toBe(repositoryKey(directory))
      for (const kind of ["ancestor", "leaf", "home"]) {
        const target = join(directory, `${kind}-target`), alias = join(directory, `${kind}-alias`)
        fs.mkdirSync(target)
        fs.chmodSync(target, 0o777)
        let env: NodeJS.ProcessEnv
        if (kind === "home") {
          fs.mkdirSync(alias)
          fs.symlinkSync(target, join(alias, ".cache"))
          env = { ...process.env, XDG_CACHE_HOME: undefined, HOME: alias }
        } else {
          fs.symlinkSync(target, alias)
          env = { ...process.env, XDG_CACHE_HOME: kind === "ancestor" ? join(alias, "missing", "cache") : alias }
        }
        const before = deriveRunArea(stateAlias, "run", env), rootBefore = cacheRoot(env)
        const area = createRunArea(stateAlias, "run", { env })
        expect(area).toEqual(before)
        expect(deriveRunArea(directory, "run", env)).toEqual(before)
        expect(cacheRoot(env)).toBe(rootBefore)
        let owned = area.root
        for (let i = 0; i < 4; i++) {
          expect(fs.lstatSync(owned).mode & 0o777).toBe(0o700)
          expect(fs.realpathSync(owned)).toBe(owned)
          owned = dirname(owned)
        }
        expect(fs.lstatSync(target).mode & 0o777).toBe(0o777)
        expect(openRunArea(stateAlias, "run", env)).toEqual({ ok: true, area })
        const runner = createGitRunner({ env }), store = await openEvidenceStore(area, runner, { commonDir: null })
        expect(await openEvidenceStore(area, runner, { commonDir: null })).toEqual(store)
        const evidence = identity(), capture = newCaptureId(area)
        writeIdentityRecord(area, evidence)
        expect(findIdentityRecord(stateAlias, evidence.evidence_id, env)).toEqual({ ok: true, identity: evidence })
        expect(locateCapture(stateAlias, capture, env)).toMatchObject({ ok: true, directory: captureDirectory(area, capture) })
        registerWorkspace(area, { id: "in-place", kind: "in-place", path: directory, head: "a".repeat(40), created: new Date().toISOString() })
        expect(listRepositoryWorkspaces(stateAlias, env)).toHaveLength(1)
        expect(listRepositoryStores(stateAlias, env)).toEqual([store.gitDir])
        expect(pruneStaleRunAreas(stateAlias, { env, maxAgeMs: 0 })).toEqual({ pruned: [], kept: [area.root] })
        unregisterWorkspace(area, "in-place")
        expect(releaseRunArea(stateAlias, "run", env)).toEqual({ state: "released" })
      }
    })
  })

  test("refuses writable-by-others and foreign-owned levels", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env })
      fs.chmodSync(dirname(area.root), 0o777)
      expect(openRunArea(directory, "run", env)).toEqual({ ok: false, reason: "not-owned" })
      expect(releaseRunArea(directory, "run", env)).toEqual({ ok: false, reason: "not-owned" })
      fs.chmodSync(dirname(area.root), 0o700)
      if (typeof process.getuid === "function") {
        const uid = process.getuid(), foreign = spyOn(process, "getuid").mockReturnValue(uid + 1)
        try {
          expect(openRunArea(directory, "run", env)).toEqual({ ok: false, reason: "not-owned" })
          expect(() => createRunArea(directory, "run", { env })).toThrow("not-owned")
        } finally { foreign.mockRestore() }
      }
      expect(fs.existsSync(area.root)).toBe(true)
    })
  })

  test("binds release to the derived directory and marker and treats absence idempotently", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env })
      const markerPath = join(area.root, "owner.json"), original = fs.readFileSync(markerPath)
      fs.writeFileSync(markerPath, JSON.stringify({ ...JSON.parse(original.toString()), runKey: "f".repeat(64) }))
      expect(releaseRunArea(directory, "run", env)).toEqual({ ok: false, reason: "not-owned" })
      expect(fs.existsSync(markerPath)).toBe(true)
      fs.writeFileSync(markerPath, original)
      expect(releaseRunArea(directory, "run", env)).toEqual({ state: "released" })
      expect(releaseRunArea(directory, "run", env)).toEqual({ state: "absent" })
      const foreign = deriveRunArea(directory, "foreign", env)
      fs.mkdirSync(foreign.root, { recursive: true, mode: 0o700 })
      fs.writeFileSync(join(foreign.root, "keep"), "foreign")
      expect(releaseRunArea(directory, "foreign", env)).toEqual({ ok: false, reason: "not-owned" })
      expect(fs.readFileSync(join(foreign.root, "keep"), "utf8")).toBe("foreign")
    })
  })

  test("removes only an empty repository parent and retains the cache base", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }
      const first = createRunArea(directory, "first", { env }), second = createRunArea(directory, "second", { env })
      const parent = dirname(first.root)
      expect(releaseRunArea(directory, "first", env)).toEqual({ state: "released" })
      expect(fs.readdirSync(parent)).toEqual([second.runKey])
      expect(openRunArea(directory, "second", env)).toEqual({ ok: true, area: second })
      expect(releaseRunArea(directory, "second", env)).toEqual({ state: "released" })
      expect(fs.existsSync(parent)).toBe(false)
      expect(fs.readdirSync(cacheRoot(env))).toEqual([])
      expect(fs.lstatSync(dirname(cacheRoot(env))).isDirectory()).toBe(true)
    })
  })

  test.each(["verification", "creation"])("rechecks the parent after repeated concurrent removal before %s", stage => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = deriveRunArea(directory, "run", env)
      const mkdir = fs.mkdirSync
      const parent = dirname(area.root), target = stage === "verification" ? parent : area.root
      let attempts = 0
      const creation = spyOn(fs, "mkdirSync").mockImplementation(((path, options) => {
        if (path === target && attempts++ < 3) {
          if (stage === "verification") {
            const result = mkdir(path, options)
            fs.rmdirSync(parent)
            return result
          }
          fs.rmdirSync(parent)
        }
        return mkdir(path, options)
      }) as typeof fs.mkdirSync)
      try {
        expect(createRunArea(directory, "run", { env })).toEqual(area)
        expect(attempts).toBe(4)
        expect(openRunArea(directory, "run", env)).toEqual({ ok: true, area })
      } finally { creation.mockRestore() }
      expect(releaseRunArea(directory, "run", env)).toEqual({ state: "released" })
      expect(fs.existsSync(dirname(area.root))).toBe(false)
    })
  })

  test.each(["ENOENT", "EINVAL"])("recovers from repeated %s while creating a run in a removed parent", code => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = deriveRunArea(directory, "run", env), mkdir = fs.mkdirSync
      let attempts = 0
      const creation = spyOn(fs, "mkdirSync").mockImplementation(((path, options) => {
        if (path === area.root && attempts++ < 16) {
          fs.rmdirSync(dirname(area.root))
          throw Object.assign(new Error(code), { code })
        }
        return mkdir(path, options)
      }) as typeof fs.mkdirSync)
      try {
        expect(createRunArea(directory, "run", { env })).toEqual(area)
        expect(attempts).toBe(17)
        expect(openRunArea(directory, "run", env)).toEqual({ ok: true, area })
      } finally { creation.mockRestore() }
      expect(releaseRunArea(directory, "run", env)).toEqual({ state: "released" })
      expect(fs.existsSync(dirname(area.root))).toBe(false)
    })
  })

  test.each(["ENOENT", "EINVAL"])("fails closed after bounded %s retries when the parent keeps disappearing", code => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = deriveRunArea(directory, "run", env), mkdir = fs.mkdirSync
      let attempts = 0
      const creation = spyOn(fs, "mkdirSync").mockImplementation(((path, options) => {
        if (path === area.root) {
          attempts++
          fs.rmdirSync(dirname(area.root))
          throw Object.assign(new Error(code), { code })
        }
        return mkdir(path, options)
      }) as typeof fs.mkdirSync)
      try {
        expect(() => createRunArea(directory, "run", { env })).toThrow("not-owned")
        expect(attempts).toBe(32)
        expect(openRunArea(directory, "run", env)).toEqual({ ok: false, reason: "absent" })
      } finally { creation.mockRestore() }
    })
  })

  test.each(["EACCES", "EPERM", "ENOTDIR", "ELOOP"])("does not retry a non-race %s creation error", code => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = deriveRunArea(directory, "run", env), mkdir = fs.mkdirSync
      let attempts = 0
      const creation = spyOn(fs, "mkdirSync").mockImplementation(((path, options) => {
        if (path === area.root) { attempts++; throw Object.assign(new Error(code), { code }) }
        return mkdir(path, options)
      }) as typeof fs.mkdirSync)
      try {
        expect(() => createRunArea(directory, "run", { env })).toThrow(code)
        expect(attempts).toBe(1)
        expect(fs.existsSync(area.root)).toBe(false)
      } finally { creation.mockRestore() }
    })
  })

  test.each(["symlinked", "foreign-owned"])("refuses a %s parent appearing during a creation retry", kind => {
    if (kind === "foreign-owned" && typeof process.getuid !== "function") return
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = deriveRunArea(directory, "run", env), mkdir = fs.mkdirSync
      const parent = dirname(area.root), target = join(directory, "foreign")
      fs.mkdirSync(target, { mode: 0o700 }); fs.writeFileSync(join(target, "keep"), "foreign")
      let attempts = 0, restoreOwner = () => {}
      const creation = spyOn(fs, "mkdirSync").mockImplementation(((path, options) => {
        if (path === area.root) {
          attempts++
          fs.rmdirSync(parent)
          if (kind === "symlinked") fs.symlinkSync(target, parent)
          else {
            mkdir(parent, { mode: 0o700 })
            const uid = process.getuid!(), owner = spyOn(process, "getuid").mockReturnValue(uid + 1)
            restoreOwner = () => owner.mockRestore()
          }
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
        }
        return mkdir(path, options)
      }) as typeof fs.mkdirSync)
      try {
        expect(() => createRunArea(directory, "run", { env })).toThrow("not-owned")
        expect(attempts).toBe(1)
        expect(fs.existsSync(area.root)).toBe(false)
        expect(fs.readFileSync(join(target, "keep"), "utf8")).toBe("foreign")
      } finally { creation.mockRestore(); restoreOwner() }
    })
  })

  test("refuses a redirected repository parent during release and pruning", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env })
      const parent = dirname(area.root), target = join(directory, "foreign")
      fs.renameSync(parent, target)
      fs.symlinkSync(target, parent)
      expect(releaseRunArea(directory, "run", env)).toEqual({ ok: false, reason: "not-owned" })
      expect(() => pruneStaleRunAreas(directory, { env, maxAgeMs: 0 })).toThrow("not-owned")
      expect(fs.lstatSync(parent).isSymbolicLink()).toBe(true)
      expect(fs.existsSync(join(target, area.runKey, "owner.json"))).toBe(true)
    })
  })

  test("prunes empty repository parents without removing a parent containing a live run", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, now = () => new Date("2026-01-01T00:00:00Z")
      const old = () => new Date("2001-01-01T00:00:00Z")
      const stale = createRunArea(directory, "stale", { env, now: old }), live = createRunArea(directory, "live", { env, now })
      const parent = dirname(stale.root)
      expect(pruneStaleRunAreas(directory, { env, now, maxAgeMs: 0 })).toEqual({ pruned: [stale.root], kept: [live.root] })
      expect(fs.readdirSync(parent)).toEqual([live.runKey])
      expect(pruneStaleRunAreas(directory, { env, now: () => new Date("2026-01-02T00:00:00Z"), maxAgeMs: 0 })).toEqual({ pruned: [live.root], kept: [] })
      expect(fs.existsSync(parent)).toBe(false)
      fs.mkdirSync(parent, { mode: 0o700 })
      expect(pruneStaleRunAreas(directory, { env, now, maxAgeMs: 0 })).toEqual({ pruned: [], kept: [] })
      expect(fs.existsSync(parent)).toBe(false)
      expect(fs.readdirSync(cacheRoot(env))).toEqual([])
    })
  })

  test("tolerates concurrent parent removal while opening the pruning scan", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env })
      const parent = dirname(area.root), open = fs.opendirSync
      fs.rmSync(area.root, { recursive: true })
      const scan = spyOn(fs, "opendirSync").mockImplementation(((path, options) => {
        if (path === parent) fs.rmdirSync(parent)
        return open(path, options)
      }) as typeof fs.opendirSync)
      try {
        expect(pruneStaleRunAreas(directory, { env, maxAgeMs: 0 })).toEqual({ pruned: [], kept: [] })
        expect(fs.existsSync(parent)).toBe(false)
      } finally { scan.mockRestore() }
    })
  })

  test("refuses symlinked owner markers", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env })
      const marker = join(area.root, "owner.json"), target = join(directory, "owner")
      fs.renameSync(marker, target)
      fs.symlinkSync(target, marker)
      expect(releaseRunArea(directory, "run", env)).toEqual({ ok: false, reason: "not-owned" })
      expect(fs.existsSync(target)).toBe(true)
    })
  })

  test("prunes only stale marker-owned areas without live workspace registrations", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, old = () => new Date("2001-01-01T00:00:00Z")
      const stale = createRunArea(directory, "stale", { env, now: old }), registered = createRunArea(directory, "registered", { env, now: old })
      const current = createRunArea(directory, "current", { env }), foreign = deriveRunArea(directory, "foreign", env)
      fs.mkdirSync(join(registered.root, "workspaces"), { mode: 0o700 })
      fs.writeFileSync(join(registered.root, "workspaces", "registration.json"), "{}", { mode: 0o600 })
      fs.mkdirSync(foreign.root, { mode: 0o700 })
      fs.writeFileSync(join(foreign.root, "keep"), "preserve")
      const result = pruneStaleRunAreas(directory, { env, maxAgeMs: 60_000 })
      expect(result.pruned).toEqual([stale.root])
      expect(result.kept.sort()).toEqual([registered.root, current.root, foreign.root].sort())
      expect(fs.existsSync(stale.root)).toBe(false)
      expect(fs.existsSync(join(foreign.root, "keep"))).toBe(true)
    })
  })

  test("removes ephemeral areas after both successful and throwing callbacks", async () => {
    await withTemporaryDirectory(async directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }
      let successful = "", failed = ""
      expect(await withEphemeralRunArea(directory, async area => { successful = area.root; return "value" }, env)).toBe("value")
      expect(fs.existsSync(successful)).toBe(false)
      expect(fs.existsSync(dirname(successful))).toBe(false)
      await expect(withEphemeralRunArea(directory, async area => { failed = area.root; throw new Error("callback failure") }, env)).rejects.toThrow("callback failure")
      expect(fs.existsSync(failed)).toBe(false)
      expect(fs.existsSync(dirname(failed))).toBe(false)
      expect(successful).not.toBe(failed)
    })
  })

  test("preserves the callback error and attaches a cleanup refusal", async () => {
    await withTemporaryDirectory(async directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, callbackError = new Error("callback failure")
      let areaRoot = ""
      await expect(withEphemeralRunArea(directory, async area => {
        areaRoot = area.root
        fs.writeFileSync(join(area.root, "owner.json"), "{}")
        throw callbackError
      }, env)).rejects.toBe(callbackError)
      expect(callbackError).toMatchObject({ cleanupFailure: { ok: false, reason: "not-owned" } })
      expect(fs.existsSync(areaRoot)).toBe(true)
    })
  })

  test("discloses cleanup refusal without replacing a frozen or primitive callback error", async () => {
    await withTemporaryDirectory(async directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, frozen = Object.freeze(new Error("frozen callback failure"))
      const warning = spyOn(console, "warn").mockImplementation(() => {})
      try {
        for (const error of [frozen, "callback failure", undefined]) {
          let caught = false
          try {
            await withEphemeralRunArea(directory, async area => {
              fs.writeFileSync(join(area.root, "owner.json"), "{}")
              throw error
            }, env)
          } catch (actual) { caught = true; expect(actual).toBe(error) }
          expect(caught).toBe(true)
        }
        expect(warning).toHaveBeenCalledTimes(3)
        expect(warning).toHaveBeenCalledWith("Ephemeral review cleanup failed (not-owned)")
      } finally { warning.mockRestore() }
    })
  })

  test("still rejects cleanup failure after a successful callback", async () => {
    await withTemporaryDirectory(async directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }
      await expect(withEphemeralRunArea(directory, async area => {
        fs.writeFileSync(join(area.root, "owner.json"), "{}")
        return "value"
      }, env)).rejects.toMatchObject({ reason: "not-owned", cleanupFailure: { ok: false, reason: "not-owned" } })
    })
  })

  test("prunes nothing when the repository scan exceeds its bound", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, old = () => new Date("2001-01-01T00:00:00Z")
      const areas = Array.from({ length: RUN_AREA_SCAN_LIMIT + 1 }, (_, i) => createRunArea(directory, `run-${i}`, { env, now: old }))
      expect(pruneStaleRunAreas(directory, { env, maxAgeMs: 0 })).toEqual({ pruned: [], kept: [], reason: "scan-limit" })
      expect(areas.every(area => fs.existsSync(area.root))).toBe(true)
    })
  })
})

describe("run-scoped evidence records", () => {
  test("stores validated identities atomically and resolves them synchronously", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env }), evidence = identity()
      writeIdentityRecord(area, evidence)
      writeIdentityRecord(area, evidence)
      expect(findIdentityRecord(directory, evidence.evidence_id, env)).toEqual({ ok: true, identity: evidence })
      const path = join(area.root, "identities", `${evidence.evidence_id}.json`)
      expect(fs.statSync(path).mode & 0o777).toBe(0o600)
      expect(fs.readdirSync(dirname(path))).toEqual([`${evidence.evidence_id}.json`])
      expect(findIdentityRecord(directory, "f".repeat(64), env)).toEqual({ ok: false, reason: "unknown" })
      expect(findIdentityRecord(directory, "invalid", env)).toEqual({ ok: false, reason: "invalid" })
      releaseRunArea(directory, "run", env)
      expect(findIdentityRecord(directory, evidence.evidence_id, env)).toEqual({ ok: false, reason: "unknown" })
    })
  })

  test("rejects tampered identities, filename mismatches and redirected files", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env }), evidence = identity()
      expect(() => writeIdentityRecord(area, { ...evidence, name: "changed" })).toThrow("Invalid evidence identity")
      writeIdentityRecord(area, evidence)
      const path = join(area.root, "identities", `${evidence.evidence_id}.json`)
      fs.writeFileSync(path, JSON.stringify({ ...evidence, name: "changed" }))
      expect(findIdentityRecord(directory, evidence.evidence_id, env)).toEqual({ ok: false, reason: "invalid" })
      fs.writeFileSync(path, JSON.stringify(evidence))
      fs.renameSync(path, join(dirname(path), `${"f".repeat(64)}.json`))
      expect(findIdentityRecord(directory, "f".repeat(64), env)).toEqual({ ok: false, reason: "invalid" })
      const target = join(directory, "identity.json")
      fs.writeFileSync(target, JSON.stringify(evidence), { mode: 0o600 })
      fs.symlinkSync(target, path)
      expect(findIdentityRecord(directory, evidence.evidence_id, env)).toEqual({ ok: false, reason: "invalid" })
    })
  })

  test("locates capture handles within their own repository and distinguishes release", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env })
      const id = newCaptureId(area), capture = captureDirectory(area, id)
      expect(fs.statSync(capture).mode & 0o777).toBe(0o700)
      expect(locateCapture(directory, id, env)).toMatchObject({ ok: true, directory: capture, area: { root: area.root, repoKey: area.repoKey, runKey: area.runKey } })
      expect(locateCapture(directory, "malformed", env)).toEqual({ ok: false, reason: "unknown" })
      const other = join(directory, "other")
      fs.mkdirSync(other)
      expect(locateCapture(other, id, env)).toEqual({ ok: false, reason: "unknown" })
      releaseRunArea(directory, "run", env)
      expect(locateCapture(directory, id, env)).toEqual({ ok: false, reason: "released" })
    })
  })
})

describe("isolated evidence stores", () => {
  test("refuses pre-existing store entries before Git can follow redirected object directories", async () => {
    const repo = createFixtureRepository()
    try {
      await withTemporaryDirectory(async directory => {
        const env = { ...process.env, XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env })
        const before = fingerprintRepository(repo.root), gitDir = join(area.root, "store.git")
        fs.mkdirSync(gitDir, { mode: 0o700 })
        fs.symlinkSync(join(repo.root, ".git", "objects"), join(gitDir, "objects"))
        let calls = 0
        const runner = createGitRunner({ env, exec: async () => { calls++; return { code: 0, stdout: Buffer.alloc(0), stderr: "" } } })
        await expect(initEvidenceStore(area, runner, { commonDir: join(repo.root, ".git") })).rejects.toThrow("not-owned")
        expect(calls).toBe(0)
        expect(diffFingerprints(before, fingerprintRepository(repo.root))).toEqual([])
      })
    } finally { repo.cleanup() }
  })

  test("creates a private bare store with no borrowed repository", async () => {
    await withTemporaryDirectory(async directory => {
      const env = { ...process.env, XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env })
      const runner = createGitRunner({ env }), store = await initEvidenceStore(area, runner, { commonDir: null })
      expect((await runner.read(store.read, ["rev-parse", "--is-bare-repository"])).toString().trim()).toBe("true")
      expect(fs.readFileSync(join(store.gitDir, "objects", "info", "alternates"), "utf8")).toBe(`${join(area.root, "objects")}\n`)
      const oid = (await runner.read(store.write, ["hash-object", "-w", "--stdin"], { input: Buffer.from("content") })).toString().trim()
      expect((await runner.read(store.read, ["cat-file", "blob", oid])).toString()).toBe("content")
      expect(fs.existsSync(join(area.root, "objects", "info", "alternates"))).toBe(false)
      function checkModes(path: string) {
        for (const entry of fs.readdirSync(path, { withFileTypes: true })) if (entry.isDirectory()) {
          const child = join(path, entry.name)
          expect(fs.lstatSync(child).mode & 0o777).toBe(0o700)
          checkModes(child)
        }
      }
      checkModes(area.root)
    })
  })

  test("reads borrowed objects and writes only private objects under hostile configuration", async () => {
    const repo = createFixtureRepository()
    try {
      const head = repo.git(["rev-parse", "HEAD"]).toString().trim(), blob = repo.git(["rev-parse", "HEAD:file.txt"]).toString().trim()
      installHostileConfig(repo)
      await withTemporaryDirectory(async directory => {
        const recording = createRecordingGit(join(directory, "bin")), env = { ...hostileEnvironment(repo), PATH: recording.env.PATH, XDG_CACHE_HOME: join(directory, "cache"), PRESERVATION_SENTINEL: "present" }
        const before = fingerprintRepository(repo.root), area = createRunArea(repo.root, "run", { env }), runner = createGitRunner({ env })
        const store = await initEvidenceStore(area, runner, { commonDir: join(repo.root, ".git") })
        expect(fs.readFileSync(join(store.gitDir, "objects", "info", "alternates"), "utf8")).toBe(`${join(repo.root, ".git", "objects")}\n${join(area.root, "objects")}\n`)
        expect((await runner.read(store.read, ["cat-file", "blob", blob])).toString()).toBe("initial\n")
        expect((await runner.read(store.write, ["hash-object", "--no-filters", "-w", "--stdin"], { input: Buffer.from("initial\n") })).toString().trim()).toBe(blob)
        const different = (await runner.read(store.write, ["hash-object", "--no-filters", "-w", "--stdin"], { input: Buffer.from("private content\n") })).toString().trim()
        expect((await runner.read(store.read, ["cat-file", "blob", different])).toString()).toBe("private content\n")
        expect((await runner.run({ cwd: store.gitDir }, [`--git-dir=${store.gitDir}`, "cat-file", "-e", different])).code).toBe(0)
        expect((await runner.run({ cwd: store.gitDir }, [`--git-dir=${store.gitDir}`, "cat-file", "-e", head])).code).toBe(0)
        expect(store.write.alternates).toEqual([])
        expect(fs.existsSync(join(store.write.objectDirectory!, "info", "alternates"))).toBe(false)
        expect(await mergeBaseOutcome(runner, store.read, head, head)).toEqual({ ok: true, merge_base: head })
        expect((await runner.run(store.write, ["cat-file", "-e", head])).code).not.toBe(0)
        expect(readMarkers(repo)).toEqual([])
        expect(diffFingerprints(before, fingerprintRepository(repo.root), { objectMtimes: "strict" })).toEqual([])
        const calls = recording.readGitCalls()
        expect(calls.length).toBeGreaterThan(5)
        expect(calls.every(call => call.envNames.includes("PRESERVATION_SENTINEL") && call.env.XDG_CACHE_HOME === env.XDG_CACHE_HOME && !call.envNames.includes("GIT_CONFIG_COUNT") && !call.envNames.includes("GIT_DIFF_OPTS"))).toBe(true)
        expect(store.read.config).toContainEqual(["core.alternateRefsCommand", "true"])
      })
    } finally { repo.cleanup() }
  })

  test("reuses an existing store without reinitializing its objects", async () => {
    await withTemporaryDirectory(async directory => {
      const recording = createRecordingGit(join(directory, "bin")), env = { ...recording.env, XDG_CACHE_HOME: join(directory, "cache") }
      const area = createRunArea(directory, "run", { env }), runner = createGitRunner({ env })
      const first = await openEvidenceStore(area, runner, { commonDir: null })
      const oid = (await runner.read(first.write, ["hash-object", "-w", "--stdin"], { input: Buffer.from("captured") })).toString().trim()
      const second = await openEvidenceStore(area, runner, { commonDir: null })
      expect(second).toEqual(first)
      expect(await initEvidenceStore(area, runner, { commonDir: null })).toEqual(first)
      expect((await runner.read(second.read, ["cat-file", "blob", oid])).toString()).toBe("captured")
      expect(recording.readGitCalls().filter(call => call.argv.includes("init"))).toHaveLength(1)
    })
  })

  test("serializes concurrent creation and opens to a single initialization", async () => {
    await withTemporaryDirectory(async directory => {
      const recording = createRecordingGit(join(directory, "bin")), env = { ...recording.env, XDG_CACHE_HOME: join(directory, "cache") }
      const area = createRunArea(directory, "run", { env }), runner = createGitRunner({ env })
      const stores = await Promise.all([
        initEvidenceStore(area, runner, { commonDir: null }),
        openEvidenceStore(area, runner, { commonDir: null }),
        openEvidenceStore(area, runner, { commonDir: null }),
      ])
      expect(stores[1]).toEqual(stores[0])
      expect(stores[2]).toEqual(stores[0])
      expect(recording.readGitCalls().filter(call => call.argv.includes("init"))).toHaveLength(1)
    })
  })

  test("rejects a different borrowed source without modifying the existing store", async () => {
    const first = createFixtureRepository(), second = createFixtureRepository()
    try {
      await withTemporaryDirectory(async directory => {
        const env = { ...process.env, XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(first.root, "run", { env })
        const runner = createGitRunner({ env }), source = { commonDir: join(first.root, ".git") }
        const store = await openEvidenceStore(area, runner, source), path = join(store.gitDir, "objects", "info", "alternates"), expected = fs.readFileSync(path)
        await expect(openEvidenceStore(area, runner, { commonDir: join(second.root, ".git") })).rejects.toThrow("not-owned")
        await expect(openEvidenceStore(area, runner, { commonDir: null })).rejects.toThrow("not-owned")
        expect(fs.readFileSync(path)).toEqual(expected)
        expect(await openEvidenceStore(area, runner, source)).toEqual(store)
        fs.writeFileSync(path, `${join(second.root, ".git", "objects")}\n${join(area.root, "objects")}\n`)
        await expect(openEvidenceStore(area, runner, source)).rejects.toThrow("not-owned")
      })
    } finally { second.cleanup(); first.cleanup() }
  })

  test("refuses malformed bare configuration and tool-object alternates on reuse", async () => {
    await withTemporaryDirectory(async directory => {
      const env = { ...process.env, XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env })
      const runner = createGitRunner({ env }), store = await openEvidenceStore(area, runner, { commonDir: null })
      const path = join(store.gitDir, "config"), config = fs.readFileSync(path, "utf8")
      fs.writeFileSync(path, config.replace(/bare\s*=\s*true/, "bare = false"))
      await expect(openEvidenceStore(area, runner, { commonDir: null })).rejects.toThrow("not-owned")
      expect(listRepositoryStores(directory, env)).toEqual([])
      fs.writeFileSync(path, config)
      fs.writeFileSync(join(area.root, "objects", "info", "alternates"), `${store.gitDir}\n`, { mode: 0o600 })
      await expect(openEvidenceStore(area, runner, { commonDir: null })).rejects.toThrow("not-owned")
      expect(listRepositoryStores(directory, env)).toEqual([])
    })
  })

  test("accepts generated filesystem settings and normalized owner-only shared permissions", async () => {
    await withTemporaryDirectory(async directory => {
      const env = { ...process.env, XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env })
      const runner = createGitRunner({ env }), store = await openEvidenceStore(area, runner, { commonDir: null }), path = join(store.gitDir, "config")
      const config = fs.readFileSync(path, "utf8").replace(/^\s*(?:ignorecase|precomposeunicode|symlinks)\s*=.*\n/gm, "")
        .replace("[core]\n", "[core]\n\tignorecase = true\n\tprecomposeunicode = true\n\tsymlinks = false\n")
        .replace(/sharedrepository\s*=\s*[0-9]+/, "sharedrepository = 0600")
      fs.writeFileSync(path, config)
      expect(await openEvidenceStore(area, runner, { commonDir: null })).toEqual(store)
      expect(listRepositoryStores(directory, env)).toEqual([store.gitDir])
    })
  })
})

const registration = (id: string, path: string, kind: WorkspaceRegistration["kind"] = "snapshot"): WorkspaceRegistration => ({
  id, kind, path, head: "a".repeat(40), created: "2001-01-01T00:00:00.000Z",
})

describe("workspace registrations", () => {
  test("round-trips private atomic records and unregisters them idempotently", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env })
      const path = snapshotDirectory(area, "snapshot"), value = registration("snapshot", path)
      expect(fs.statSync(dirname(path)).mode & 0o777).toBe(0o700)
      expect(fs.existsSync(path)).toBe(false)
      registerWorkspace(area, value)
      registerWorkspace(area, value)
      expect(readWorkspace(area, value.id)).toEqual({ ok: true, registration: value })
      expect(fs.statSync(join(area.root, "workspaces", `${value.id}.json`)).mode & 0o777).toBe(0o600)
      expect(fs.readdirSync(join(area.root, "workspaces"))).toEqual([`${value.id}.json`])
      expect(unregisterWorkspace(area, value.id)).toEqual({ state: "removed" })
      expect(unregisterWorkspace(area, value.id)).toEqual({ state: "absent" })
      expect(readWorkspace(area, value.id)).toEqual({ ok: false, reason: "absent" })
    })
  })

  test("rejects invalid ids, relative paths, invalid heads and malformed creation times", () => {
    withTemporaryDirectory(directory => {
      const area = createRunArea(directory, "run", { env: { XDG_CACHE_HOME: join(directory, "cache") } })
      for (const id of ["", "..", "../escape", "a/b", "a\\b", "valid\n", "x".repeat(129)]) {
        expect(() => registerWorkspace(area, registration(id, directory))).toThrow("Invalid workspace id")
        expect(() => snapshotDirectory(area, id)).toThrow("Invalid workspace id")
        expect(() => unregisterWorkspace(area, id)).toThrow("Invalid workspace id")
        expect(readWorkspace(area, id)).toEqual({ ok: false, reason: "invalid" })
      }
      expect(() => registerWorkspace(area, registration("valid", "relative"))).toThrow("Invalid workspace registration")
      expect(() => registerWorkspace(area, { ...registration("valid", directory), head: "a".repeat(40) + "\n" })).toThrow("Invalid workspace registration")
      expect(() => registerWorkspace(area, { ...registration("valid", directory), created: "not-a-date" })).toThrow("Invalid workspace registration")
    })
  })

  test("skips tampered and redirected records and refuses to unregister them", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env }), value = registration("snapshot", directory)
      registerWorkspace(area, value)
      const path = join(area.root, "workspaces", "snapshot.json")
      fs.writeFileSync(path, JSON.stringify({ ...value, id: "different" }))
      expect(readWorkspace(area, value.id)).toEqual({ ok: false, reason: "invalid" })
      expect(listRepositoryWorkspaces(directory, env)).toEqual([])
      expect(() => unregisterWorkspace(area, value.id)).toThrow("not-owned")
      expect(releaseRunArea(directory, "run", env)).toEqual({ ok: false, reason: "not-owned" })
      fs.unlinkSync(path)
      const target = join(directory, "foreign.json")
      fs.writeFileSync(target, JSON.stringify(value), { mode: 0o600 })
      fs.symlinkSync(target, path)
      expect(readWorkspace(area, value.id)).toEqual({ ok: false, reason: "invalid" })
      expect(() => unregisterWorkspace(area, value.id)).toThrow("not-owned")
      expect(fs.existsSync(target)).toBe(true)
    })
  })

  test("enumerates validated resources across runs including stores without a workspace", async () => {
    await withTemporaryDirectory(async directory => {
      const env = { ...process.env, XDG_CACHE_HOME: join(directory, "cache") }, runner = createGitRunner({ env })
      const first = createRunArea(directory, "first", { env }), second = createRunArea(directory, "second", { env }), storeOnly = createRunArea(directory, "store-only", { env })
      const firstStore = await openEvidenceStore(first, runner, { commonDir: null }), onlyStore = await openEvidenceStore(storeOnly, runner, { commonDir: null })
      const snapshot = registration("snapshot", snapshotDirectory(first, "snapshot")), inPlace = registration("in-place", directory, "in-place")
      registerWorkspace(first, snapshot)
      registerWorkspace(second, inPlace)
      expect(listRepositoryWorkspaces(directory, env).map(item => ({ id: item.registration.id, run: item.area.runKey, runId: item.area.runId, store: item.storeGitDir })).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
        { id: "in-place", run: second.runKey, runId: "", store: null },
        { id: "snapshot", run: first.runKey, runId: "", store: firstStore.gitDir },
      ])
      expect(listRepositoryStores(directory, env).sort()).toEqual([firstStore.gitDir, onlyStore.gitDir].sort())
      fs.chmodSync(second.root, 0o777)
      expect(listRepositoryWorkspaces(directory, env).map(item => item.registration.id)).toEqual(["snapshot"])
      fs.chmodSync(second.root, 0o700)
      unregisterWorkspace(first, snapshot.id)
      expect(listRepositoryWorkspaces(directory, env).map(item => item.registration.id)).toEqual(["in-place"])
      const other = join(directory, "other")
      fs.mkdirSync(other)
      expect(listRepositoryStores(other, env)).toEqual([])
      expect(listRepositoryWorkspaces(other, env)).toEqual([])
    })
  })

  test("returns no guard authority when the run-area cap is exceeded", async () => {
    await withTemporaryDirectory(async directory => {
      const env = { ...process.env, XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "first", { env })
      await openEvidenceStore(area, createGitRunner({ env }), { commonDir: null })
      registerWorkspace(area, registration("snapshot", snapshotDirectory(area, "snapshot")))
      for (let i = 1; i < RUN_AREA_SCAN_LIMIT; i++) createRunArea(directory, `run-${i}`, { env })
      expect(listRepositoryWorkspaces(directory, env)).toHaveLength(1)
      expect(listRepositoryStores(directory, env)).toHaveLength(1)
      createRunArea(directory, "one-more", { env })
      expect(listRepositoryWorkspaces(directory, env)).toEqual([])
      expect(listRepositoryStores(directory, env)).toEqual([])
    })
  })

  test("applies the registration cap across runs without returning a partial authority list", async () => {
    await withTemporaryDirectory(async directory => {
      const env = { ...process.env, XDG_CACHE_HOME: join(directory, "cache") }, first = createRunArea(directory, "first", { env }), second = createRunArea(directory, "second", { env })
      await openEvidenceStore(first, createGitRunner({ env }), { commonDir: null })
      for (const area of [first, second]) fs.mkdirSync(join(area.root, "workspaces"), { mode: 0o700 })
      for (let i = 0; i < WORKSPACE_SCAN_LIMIT; i++) {
        const area = i % 2 ? first : second, value = registration(`workspace-${i}`, directory, "in-place")
        fs.writeFileSync(join(area.root, "workspaces", `${value.id}.json`), JSON.stringify(value), { mode: 0o600 })
      }
      expect(listRepositoryWorkspaces(directory, env)).toHaveLength(WORKSPACE_SCAN_LIMIT)
      registerWorkspace(first, registration("one-more", directory, "in-place"))
      expect(listRepositoryWorkspaces(directory, env)).toEqual([])
      expect(listRepositoryStores(directory, env)).toEqual([])
    })
  })

  test("retains registered areas during pruning and refuses release until snapshots are unregistered", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env, now: () => new Date("2001-01-01T00:00:00Z") })
      const value = registration("snapshot", snapshotDirectory(area, "snapshot"))
      registerWorkspace(area, value)
      expect(releaseRunArea(directory, "run", env)).toEqual({ ok: false, reason: "workspaces-registered" })
      expect(fs.existsSync(area.root)).toBe(true)
      expect(pruneStaleRunAreas(directory, { env, maxAgeMs: 0 })).toEqual({ pruned: [], kept: [area.root] })
      unregisterWorkspace(area, value.id)
      expect(releaseRunArea(directory, "run", env)).toEqual({ state: "released" })
      expect(releaseRunArea(directory, "run", env)).toEqual({ state: "absent" })
    })
  })

  test("allows release of an area containing only an in-place registration", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env })
      registerWorkspace(area, registration("in-place", directory, "in-place"))
      expect(releaseRunArea(directory, "run", env)).toEqual({ state: "released" })
      expect(fs.existsSync(directory)).toBe(true)
    })
  })
})
