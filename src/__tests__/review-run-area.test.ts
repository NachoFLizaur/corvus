import { describe, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { sealEvidenceIdentity } from "../review-evidence-identity"
import { createGitRunner, mergeBaseOutcome } from "../review-git"
import {
  cacheRoot, captureDirectory, createRunArea, deriveRunArea, findIdentityRecord, initEvidenceStore,
  listRepositoryWorkspaces, locateCapture, newCaptureId, openEvidenceStore, openRunArea,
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
const registration = (id: string, path: string, kind: WorkspaceRegistration["kind"] = "snapshot"): WorkspaceRegistration => ({
  id, kind, path, head: "a".repeat(40), created: "2001-01-01T00:00:00.000Z",
})
const old = () => new Date("2001-01-01T00:00:00Z")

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

  test("creates every directory privately and records no raw run id or repository path", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "private-run", { env })
      let path = area.root
      while (path !== directory) {
        expect(fs.lstatSync(path).mode & 0o777).toBe(0o700)
        path = dirname(path)
      }
      const ownerPath = join(area.root, "owner.json"), owner = fs.readFileSync(ownerPath, "utf8")
      expect(owner).not.toContain("private-run")
      expect(owner).not.toContain(directory)
      expect(fs.lstatSync(ownerPath).mode & 0o777).toBe(0o600)
      expect(openRunArea(directory, "private-run", env)).toEqual({ ok: true, area })
      expect(createRunArea(directory, "private-run", { env })).toEqual(area)
    })
  })

  test("resolves repository and cache aliases to one owned area", () => {
    withTemporaryDirectory(directory => {
      const alias = join(directory, "alias"), target = join(directory, "target"), cache = join(directory, "cache")
      fs.symlinkSync(directory, alias)
      fs.mkdirSync(target)
      fs.symlinkSync(target, cache)
      const env = { XDG_CACHE_HOME: join(cache, "missing") }
      const before = deriveRunArea(alias, "run", env), area = createRunArea(alias, "run", { env })
      expect(repositoryKey(alias)).toBe(repositoryKey(directory))
      expect(area).toEqual(before)
      expect(area.root).toBe(join(target, "missing", "corvus", "review", area.repoKey, area.runKey))
      expect(openRunArea(directory, "run", env)).toEqual({ ok: true, area })
      expect(releaseRunArea(directory, "run", env)).toEqual({ state: "released" })
    })
  })

  test.each(["cache", "repository", "run", "marker"])("refuses a symlink at the %s level without touching its target", level => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env })
      const paths: Record<string, string> = {
        cache: join(env.XDG_CACHE_HOME, "corvus"), repository: dirname(area.root), run: area.root, marker: join(area.root, "owner.json"),
      }
      const target = join(directory, "foreign")
      fs.renameSync(paths[level], target)
      fs.symlinkSync(target, paths[level])
      const before = fs.statSync(target)
      expect(() => createRunArea(directory, "run", { env })).toThrow("not-owned")
      expect(openRunArea(directory, "run", env)).toEqual({ ok: false, reason: "not-owned" })
      expect(releaseRunArea(directory, "run", env)).toEqual({ ok: false, reason: "not-owned" })
      expect(listRepositoryWorkspaces(directory, env)).toEqual([])
      expect(fs.lstatSync(paths[level]).isSymbolicLink()).toBe(true)
      expect(fs.statSync(target).mtimeMs).toBe(before.mtimeMs)
      expect(fs.existsSync(join(paths.run, "owner.json"))).toBe(true)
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

  test("binds release to the owner marker and treats absence idempotently", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env })
      const markerPath = join(area.root, "owner.json"), original = fs.readFileSync(markerPath)
      fs.writeFileSync(markerPath, JSON.stringify({ ...JSON.parse(original.toString()), runKey: "f".repeat(64) }))
      expect(releaseRunArea(directory, "run", env)).toEqual({ ok: false, reason: "not-owned" })
      expect(fs.existsSync(markerPath)).toBe(true)
      fs.writeFileSync(markerPath, original)
      expect(releaseRunArea(directory, "run", env)).toEqual({ state: "released" })
      expect(releaseRunArea(directory, "run", env)).toEqual({ state: "absent" })
    })
  })

  test("release and pruning remove a repository parent only once it is empty", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }
      const first = createRunArea(directory, "first", { env }), second = createRunArea(directory, "second", { env, now: old })
      const parent = dirname(first.root)
      expect(releaseRunArea(directory, "first", env)).toEqual({ state: "released" })
      expect(fs.readdirSync(parent)).toEqual([second.runKey])
      expect(pruneStaleRunAreas(directory, { env, maxAgeMs: 0 })).toEqual({ pruned: [second.root], kept: [] })
      expect(fs.existsSync(parent)).toBe(false)
      expect(fs.readdirSync(cacheRoot(env))).toEqual([])
    })
  })

  test.each(["disappears once", "keeps disappearing", "becomes a symlink"])("rechecks a repository parent that %s during creation", change => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = deriveRunArea(directory, "run", env)
      const parent = dirname(area.root), target = join(directory, "foreign"), mkdir = fs.mkdirSync
      fs.mkdirSync(target, { mode: 0o700 })
      let attempts = 0
      const creation = spyOn(fs, "mkdirSync").mockImplementation(((path, options) => {
        if (path === area.root && (attempts++ === 0 || change === "keeps disappearing")) {
          fs.rmdirSync(parent)
          if (change === "becomes a symlink") fs.symlinkSync(target, parent)
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
        }
        return mkdir(path, options)
      }) as typeof fs.mkdirSync)
      try {
        if (change === "disappears once") expect(createRunArea(directory, "run", { env })).toEqual(area)
        else expect(() => createRunArea(directory, "run", { env })).toThrow("not-owned")
      } finally { creation.mockRestore() }
      expect(fs.readdirSync(target)).toEqual([])
      expect(openRunArea(directory, "run", env).ok).toBe(change === "disappears once")
    })
  })

  test("prunes only stale marker-owned areas without live workspace registrations", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }
      const stale = createRunArea(directory, "stale", { env, now: old }), registered = createRunArea(directory, "registered", { env, now: old })
      const current = createRunArea(directory, "current", { env }), foreign = deriveRunArea(directory, "foreign", env)
      registerWorkspace(registered, registration("snapshot", snapshotDirectory(registered, "snapshot")))
      fs.mkdirSync(foreign.root, { mode: 0o700 })
      fs.writeFileSync(join(foreign.root, "keep"), "preserve")
      const result = pruneStaleRunAreas(directory, { env, maxAgeMs: 60_000 })
      expect(result.pruned).toEqual([stale.root])
      expect(result.kept.sort()).toEqual([registered.root, current.root, foreign.root].sort())
      expect(fs.existsSync(stale.root)).toBe(false)
      expect(releaseRunArea(directory, "foreign", env)).toEqual({ ok: false, reason: "not-owned" })
      expect(fs.readFileSync(join(foreign.root, "keep"), "utf8")).toBe("preserve")
    })
  })

  test("exceeding the repository scan bound grants no workspace authority and stops no pruning", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }
      const areas = Array.from({ length: RUN_AREA_SCAN_LIMIT }, (_, i) => createRunArea(directory, `run-${i}`, { env, now: old }))
      registerWorkspace(areas[0], registration("in-place", directory, "in-place"))
      expect(listRepositoryWorkspaces(directory, env)).toHaveLength(1)
      createRunArea(directory, "one-more", { env, now: old })
      expect(listRepositoryWorkspaces(directory, env)).toEqual([])
      registerWorkspace(areas[1], registration("snapshot", snapshotDirectory(areas[1], "snapshot")))
      fs.mkdirSync(join(areas[1].root, "reports"))
      expect(pruneStaleRunAreas(directory, { env, maxAgeMs: 0 })).toMatchObject({ kept: [areas[1].root] })
      expect([...areas.map(area => fs.existsSync(area.root)), fs.existsSync(join(areas[1].root, "reports"))].filter(Boolean)).toHaveLength(1)
    })
  })

  test("removes ephemeral areas after both successful and throwing callbacks", async () => {
    await withTemporaryDirectory(async directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }
      let successful = "", failed = ""
      expect(await withEphemeralRunArea(directory, async area => { successful = area.root; return "value" }, env)).toBe("value")
      expect(fs.existsSync(successful)).toBe(false)
      await expect(withEphemeralRunArea(directory, async area => { failed = area.root; throw new Error("callback failure") }, env)).rejects.toThrow("callback failure")
      expect(fs.existsSync(failed)).toBe(false)
    })
  })

  test("a refused cleanup is reported without replacing a callback error", async () => {
    await withTemporaryDirectory(async directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, callbackError = new Error("callback failure")
      const run = (error?: Error) => withEphemeralRunArea(directory, async area => {
        fs.writeFileSync(join(area.root, "owner.json"), "{}")
        if (error) throw error
      }, env)
      await expect(run(callbackError)).rejects.toBe(callbackError)
      expect(callbackError).toMatchObject({ cleanupFailure: { ok: false, reason: "not-owned" } })
      await expect(run()).rejects.toMatchObject({ reason: "not-owned", cleanupFailure: { ok: false, reason: "not-owned" } })
    })
  })
})

describe("run-scoped evidence records", () => {
  test("resolves stored identities and rejects tampered or redirected records", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env }), evidence = identity()
      const find = () => findIdentityRecord(directory, evidence.evidence_id, env)
      expect(find()).toEqual({ ok: false, reason: "unknown" })
      expect(() => writeIdentityRecord(area, { ...evidence, name: "changed" })).toThrow("Invalid evidence identity")
      writeIdentityRecord(area, evidence)
      writeIdentityRecord(area, evidence)
      expect(find()).toEqual({ ok: true, identity: evidence })
      const path = join(area.root, "identities", `${evidence.evidence_id}.json`), target = join(directory, "identity.json")
      expect(fs.statSync(path).mode & 0o777).toBe(0o600)
      fs.renameSync(path, target)
      fs.symlinkSync(target, path)
      expect(find()).toEqual({ ok: false, reason: "invalid" })
      fs.rmSync(path)
      fs.writeFileSync(path, JSON.stringify({ ...evidence, name: "changed" }))
      expect(find()).toEqual({ ok: false, reason: "invalid" })
      releaseRunArea(directory, "run", env)
      expect(find()).toEqual({ ok: false, reason: "unknown" })
    })
  })

  test("locates capture handles within their own repository and distinguishes release", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env })
      const id = newCaptureId(area), capture = captureDirectory(area, id), other = join(directory, "other")
      expect(locateCapture(directory, id, env)).toMatchObject({ ok: true, directory: capture, area: { root: area.root } })
      expect(locateCapture(directory, "malformed", env)).toEqual({ ok: false, reason: "unknown" })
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
        const runner = createGitRunner({ env, exec: async () => { throw new Error("Unexpected Git process") } })
        await expect(initEvidenceStore(area, runner, { commonDir: join(repo.root, ".git") })).rejects.toThrow("not-owned")
        expect(diffFingerprints(before, fingerprintRepository(repo.root))).toEqual([])
      })
    } finally { repo.cleanup() }
  })

  test("reads borrowed objects and writes only private objects under hostile configuration", async () => {
    const repo = createFixtureRepository()
    try {
      const head = repo.git(["rev-parse", "HEAD"]).toString().trim(), blob = repo.git(["rev-parse", "HEAD:file.txt"]).toString().trim()
      installHostileConfig(repo)
      await withTemporaryDirectory(async directory => {
        const recording = createRecordingGit(join(directory, "bin"))
        const env = { ...hostileEnvironment(repo), PATH: recording.env.PATH, XDG_CACHE_HOME: join(directory, "cache"), PRESERVATION_SENTINEL: "present" }
        const before = fingerprintRepository(repo.root), area = createRunArea(repo.root, "run", { env }), runner = createGitRunner({ env })
        const store = await initEvidenceStore(area, runner, { commonDir: join(repo.root, ".git") })
        for (const path of [store.gitDir, join(store.gitDir, "objects"), store.write.objectDirectory!]) expect(fs.lstatSync(path).mode & 0o777).toBe(0o700)
        expect((await runner.read(store.read, ["cat-file", "blob", blob])).toString()).toBe("initial\n")
        const written = (await runner.read(store.write, ["hash-object", "--no-filters", "-w", "--stdin"], { input: Buffer.from("private content\n") })).toString().trim()
        expect((await runner.read(store.read, ["cat-file", "blob", written])).toString()).toBe("private content\n")
        expect(await mergeBaseOutcome(runner, store.read, head, head)).toEqual({ ok: true, merge_base: head })
        expect((await runner.run(store.write, ["cat-file", "-e", head])).code).not.toBe(0)
        expect(readMarkers(repo)).toEqual([])
        expect(diffFingerprints(before, fingerprintRepository(repo.root), { objectMtimes: "strict" })).toEqual([])
        const calls = recording.readGitCalls()
        expect(calls.length).toBeGreaterThan(0)
        expect(calls.every(call => call.envNames.includes("PRESERVATION_SENTINEL") && !call.envNames.includes("GIT_CONFIG_COUNT") && !call.envNames.includes("GIT_DIFF_OPTS"))).toBe(true)
      })
    } finally { repo.cleanup() }
  })

  test("concurrent and later opens reuse one initialized store and its objects", async () => {
    await withTemporaryDirectory(async directory => {
      const recording = createRecordingGit(join(directory, "bin")), env = { ...recording.env, XDG_CACHE_HOME: join(directory, "cache") }
      const area = createRunArea(directory, "run", { env }), runner = createGitRunner({ env })
      const open = () => openEvidenceStore(area, runner, { commonDir: null })
      const [first, concurrent] = await Promise.all([open(), open()])
      const oid = (await runner.read(first.write, ["hash-object", "-w", "--stdin"], { input: Buffer.from("captured") })).toString().trim()
      const later = await open()
      expect(concurrent).toEqual(first)
      expect(later).toEqual(first)
      expect((await runner.read(later.read, ["cat-file", "blob", oid])).toString()).toBe("captured")
      expect(recording.readGitCalls().filter(call => call.argv.includes("init"))).toHaveLength(1)
    })
  })

  test("refuses reuse with a different borrowed source or an altered configuration", async () => {
    const first = createFixtureRepository(), second = createFixtureRepository()
    try {
      await withTemporaryDirectory(async directory => {
        const env = { ...process.env, XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(first.root, "run", { env })
        const runner = createGitRunner({ env }), source = { commonDir: join(first.root, ".git") }
        const store = await openEvidenceStore(area, runner, source)
        for (const commonDir of [join(second.root, ".git"), null]) await expect(openEvidenceStore(area, runner, { commonDir })).rejects.toThrow("not-owned")
        expect(await openEvidenceStore(area, runner, source)).toEqual(store)
        const path = join(store.gitDir, "config")
        fs.writeFileSync(path, fs.readFileSync(path, "utf8").replace(/bare\s*=\s*true/, "bare = false"))
        await expect(openEvidenceStore(area, runner, source)).rejects.toThrow("not-owned")
      })
    } finally { second.cleanup(); first.cleanup() }
  })
})

describe("workspace registrations", () => {
  test("round-trips private records and unregisters them idempotently", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env })
      const value = registration("snapshot", snapshotDirectory(area, "snapshot"))
      registerWorkspace(area, value)
      registerWorkspace(area, value)
      expect(readWorkspace(area, value.id)).toEqual({ ok: true, registration: value })
      expect(fs.statSync(join(area.root, "workspaces", `${value.id}.json`)).mode & 0o777).toBe(0o600)
      expect(unregisterWorkspace(area, value.id)).toEqual({ state: "removed" })
      expect(unregisterWorkspace(area, value.id)).toEqual({ state: "absent" })
      expect(readWorkspace(area, value.id)).toEqual({ ok: false, reason: "absent" })
    })
  })

  test("rejects unsafe ids and invalid registrations", () => {
    withTemporaryDirectory(directory => {
      const area = createRunArea(directory, "run", { env: { XDG_CACHE_HOME: join(directory, "cache") } })
      for (const id of ["", "..", "../escape", "a/b", "valid\n", "x".repeat(129)]) {
        expect(() => registerWorkspace(area, registration(id, directory))).toThrow("Invalid workspace id")
        expect(() => snapshotDirectory(area, id)).toThrow("Invalid workspace id")
        expect(readWorkspace(area, id)).toEqual({ ok: false, reason: "invalid" })
      }
      for (const change of [{ path: "relative" }, { head: "a".repeat(40) + "\n" }, { created: "not-a-date" }]) {
        expect(() => registerWorkspace(area, { ...registration("valid", directory), ...change })).toThrow("Invalid workspace registration")
      }
    })
  })

  test("a tampered or redirected record blocks release and is never unregistered", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env }), value = registration("snapshot", directory)
      registerWorkspace(area, value)
      const path = join(area.root, "workspaces", "snapshot.json"), target = join(directory, "foreign.json")
      const refused = () => {
        expect(readWorkspace(area, value.id)).toEqual({ ok: false, reason: "invalid" })
        expect(listRepositoryWorkspaces(directory, env)).toEqual([])
        expect(() => unregisterWorkspace(area, value.id)).toThrow("not-owned")
        expect(releaseRunArea(directory, "run", env)).toEqual({ ok: false, reason: "not-owned" })
      }
      fs.renameSync(path, target)
      fs.symlinkSync(target, path)
      refused()
      expect(JSON.parse(fs.readFileSync(target, "utf8"))).toEqual(value)
      fs.unlinkSync(path)
      fs.writeFileSync(path, JSON.stringify({ ...value, id: "different" }))
      refused()
    })
  })

  test("enumerates validated workspaces across runs with their store when one is usable", async () => {
    await withTemporaryDirectory(async directory => {
      const env = { ...process.env, XDG_CACHE_HOME: join(directory, "cache") }, other = join(directory, "other")
      const first = createRunArea(directory, "first", { env }), second = createRunArea(directory, "second", { env })
      const store = await openEvidenceStore(first, createGitRunner({ env }), { commonDir: null })
      registerWorkspace(first, registration("snapshot", snapshotDirectory(first, "snapshot")))
      registerWorkspace(second, registration("in-place", directory, "in-place"))
      const list = () => listRepositoryWorkspaces(directory, env).map(item => [item.registration.id, item.area.runKey, item.storeGitDir]).sort()
      expect(list()).toEqual([["in-place", second.runKey, null], ["snapshot", first.runKey, store.gitDir]])
      fs.chmodSync(second.root, 0o777)
      expect(list()).toEqual([["snapshot", first.runKey, store.gitDir]])
      fs.mkdirSync(other)
      expect(listRepositoryWorkspaces(other, env)).toEqual([])
    })
  })

  test("exceeding the registration bound across runs returns no partial authority", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }
      const areas = ["first", "second"].map(run => createRunArea(directory, run, { env }))
      for (const area of areas) fs.mkdirSync(join(area.root, "workspaces"), { mode: 0o700 })
      for (let i = 0; i < WORKSPACE_SCAN_LIMIT; i++) {
        const value = registration(`workspace-${i}`, directory, "in-place")
        fs.writeFileSync(join(areas[i % 2].root, "workspaces", `${value.id}.json`), JSON.stringify(value), { mode: 0o600 })
      }
      expect(listRepositoryWorkspaces(directory, env)).toHaveLength(WORKSPACE_SCAN_LIMIT)
      registerWorkspace(areas[0], registration("one-more", directory, "in-place"))
      expect(listRepositoryWorkspaces(directory, env)).toEqual([])
    })
  })

  test("only snapshot registrations block release", () => {
    withTemporaryDirectory(directory => {
      const env = { XDG_CACHE_HOME: join(directory, "cache") }, area = createRunArea(directory, "run", { env })
      registerWorkspace(area, registration("in-place", directory, "in-place"))
      registerWorkspace(area, registration("snapshot", snapshotDirectory(area, "snapshot")))
      expect(releaseRunArea(directory, "run", env)).toEqual({ ok: false, reason: "workspaces-registered" })
      expect(fs.existsSync(area.root)).toBe(true)
      unregisterWorkspace(area, "snapshot")
      expect(releaseRunArea(directory, "run", env)).toEqual({ state: "released" })
      expect(fs.existsSync(directory)).toBe(true)
    })
  })
})
