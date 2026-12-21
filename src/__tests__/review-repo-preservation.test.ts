import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { commitFiles, createBareRemote, createBranch, createFixtureRepository, createLinkedWorktree, createRecordingGit, createShallowClone, diffFingerprints, fingerprintRepository, hostileEnvironment, installHostileConfig, makeStatDirty, readMarkers, withTemporaryDirectory } from "./fixtures/review-repo-preservation"

describe("repository preservation fixtures", () => {
  test("repeated fingerprints leave all repository state untouched", () => {
    const repo = createFixtureRepository()
    try {
      const before = fingerprintRepository(repo.root)
      expect(before.branch).toBe("main")
      expect(before.index?.bytes).toBeTruthy()
      expect(diffFingerprints(before, fingerprintRepository(repo.root))).toEqual([])
    } finally { repo.cleanup() }
  })

  test("an index timestamp change is detected without a byte change", () => {
    const repo = createFixtureRepository()
    try {
      const before = fingerprintRepository(repo.root)
      makeStatDirty(join(repo.root, ".git/index"))
      const after = fingerprintRepository(repo.root), differences = diffFingerprints(before, after)
      expect(after.index?.bytes).toBe(before.index?.bytes)
      expect(after.index?.size).toBe(before.index?.size)
      expect(differences).toHaveLength(1)
      expect(differences[0]).toStartWith("index.mtime_ns:")
    } finally { repo.cleanup() }
  })

  test("a marker write is visible in the working-tree fingerprint", () => {
    const repo = createFixtureRepository()
    try {
      const hostile = installHostileConfig(repo), before = fingerprintRepository(repo.root)
      writeFileSync(hostile.markerFile, "executed\n")
      expect(readMarkers(repo)).toEqual(["executed"])
      expect(diffFingerprints(before, fingerprintRepository(repo.root)).some(line => line.startsWith("workingTree.hostile-markers.log"))).toBe(true)
    } finally { repo.cleanup() }
  })

  test("working-file bytes and executable modes are independently detected", () => {
    const repo = createFixtureRepository()
    try {
      const file = join(repo.root, "file.txt"), before = fingerprintRepository(repo.root)
      writeFileSync(file, "changed\n")
      const changed = fingerprintRepository(repo.root)
      expect(diffFingerprints(before, changed).some(line => line.startsWith("workingTree.file.txt.sha256:"))).toBe(true)
      chmodSync(file, (statSync(file).mode & 0o777) ^ 0o100)
      expect(diffFingerprints(changed, fingerprintRepository(repo.root)).some(line => line.startsWith("workingTree.file.txt.mode:"))).toBe(true)
    } finally { repo.cleanup() }
  })

  test("ref updates and packed references are captured", () => {
    const repo = createFixtureRepository()
    try {
      const initial = repo.git(["rev-parse", "HEAD"]).toString().trim()
      commitFiles(repo, { "file.txt": "next\n" })
      createBranch(repo, "topic")
      const before = fingerprintRepository(repo.root)
      repo.git(["update-ref", "refs/heads/topic", initial])
      expect(diffFingerprints(before, fingerprintRepository(repo.root)).some(line => line.startsWith("refs.refs/heads/topic:"))).toBe(true)
      const unpacked = fingerprintRepository(repo.root)
      repo.git(["pack-refs", "--all"])
      expect(diffFingerprints(unpacked, fingerprintRepository(repo.root)).some(line => line.startsWith("packedRefs:"))).toBe(true)
    } finally { repo.cleanup() }
  })

  test("new objects remain visible when object timestamps are ignored", () => {
    const repo = createFixtureRepository()
    try {
      const before = fingerprintRepository(repo.root)
      const oid = repo.git(["hash-object", "-w", "--stdin"], { input: "new object\n" }).toString().trim()
      const differences = diffFingerprints(before, fingerprintRepository(repo.root), { objectMtimes: "ignore" })
      expect(differences.some(line => line.startsWith(`objects.${oid.slice(0, 2)}/${oid.slice(2)}:`))).toBe(true)
    } finally { repo.cleanup() }
  })

  test("strict object timestamp comparison can be disabled without hiding content metadata", () => {
    const repo = createFixtureRepository()
    try {
      const before = fingerprintRepository(repo.root), object = Object.keys(before.objects)[0]
      makeStatDirty(join(repo.root, ".git/objects", object))
      const after = fingerprintRepository(repo.root)
      expect(diffFingerprints(before, after)).toHaveLength(1)
      expect(diffFingerprints(before, after, { objectMtimes: "ignore" })).toEqual([])
      const objectPath = join(repo.root, ".git/objects", object)
      chmodSync(objectPath, statSync(objectPath).mode | 0o200)
      writeFileSync(objectPath, "different size")
      expect(diffFingerprints(after, fingerprintRepository(repo.root), { objectMtimes: "ignore" }).some(line => line.startsWith(`objects.${object}.size:`))).toBe(true)
    } finally { repo.cleanup() }
  })

  test("shallow boundaries, transient heads and repository info are captured", () => {
    const repo = createFixtureRepository()
    try {
      mkdirSync(join(repo.root, ".git/info"), { recursive: true })
      for (const name of ["shallow", "FETCH_HEAD", "ORIG_HEAD", "info/exclude", "info/attributes"]) {
        const before = fingerprintRepository(repo.root)
        writeFileSync(join(repo.root, ".git", name), "changed\n")
        expect(diffFingerprints(before, fingerprintRepository(repo.root))).not.toEqual([])
      }
    } finally { repo.cleanup() }
  })

  test("fingerprinting never invokes hostile repository or environment programs", () => {
    const repo = createFixtureRepository()
    try {
      const hostile = installHostileConfig(repo), originalEnvironment = { ...process.env }
      const env = hostileEnvironment(repo)
      expect(env.GIT_DIR).toBe(hostile.decoyGitDir)
      expect(env.GIT_CONFIG_GLOBAL).toBe(hostile.globalConfig)
      expect(env.GIT_CONFIG_SYSTEM).toBe(hostile.systemConfig)
      expect(env.GIT_CONFIG_NOSYSTEM).toBeUndefined()
      expect(process.env).toEqual(originalEnvironment)
      const before = fingerprintRepository(repo.root)
      expect(diffFingerprints(before, fingerprintRepository(repo.root))).toEqual([])
      expect(readMarkers(repo)).toEqual([])
      commitFiles(repo, { "file.txt": "hardened setup\n" })
      expect(readMarkers(repo)).toEqual([])
    } finally { repo.cleanup() }
  })

  test("hostile executables append identifiable marker lines", () => {
    const repo = createFixtureRepository()
    try {
      const hostile = installHostileConfig(repo)
      for (const [name, path] of Object.entries(hostile.programs)) {
        const result = spawnSync(path, [join(repo.root, "file.txt")], { input: "filter input\n", env: repo.env })
        expect(result.error).toBeUndefined()
        expect(readMarkers(repo).at(-1)).toBe(name)
      }
      expect(readMarkers(repo)).toHaveLength(Object.keys(hostile.programs).length)
    } finally { repo.cleanup() }
  }, 15_000)

  test("linked worktrees use their own HEAD and index with common refs and objects", () => {
    const source = createFixtureRepository(), linked = createLinkedWorktree(source, { branch: "linked" })
    try {
      const main = fingerprintRepository(source.root), before = fingerprintRepository(linked.root)
      expect(before.branch).toBe("linked")
      expect(before.gitFile).not.toBeNull()
      expect(before.head).not.toBe(main.head)
      expect(before.refs).toEqual(main.refs)
      expect(before.config).toBe(main.config)
      expect(before.objects).toEqual(main.objects)
      expect(before.worktrees.length).toBeGreaterThan(0)
      expect(diffFingerprints(before, fingerprintRepository(linked.root))).toEqual([])
      const pointer = readFileSync(join(linked.root, ".git"), "utf8").trim().slice("gitdir: ".length)
      makeStatDirty(join(pointer, "index"))
      expect(diffFingerprints(before, fingerprintRepository(linked.root))[0]).toStartWith("index.mtime_ns:")
      expect(diffFingerprints(main, fingerprintRepository(source.root))).toEqual([])
    } finally { linked.cleanup(); source.cleanup() }
  })

  test("shared indexes are included alongside the primary index", () => {
    const repo = createFixtureRepository()
    try {
      repo.git(["update-index", "--split-index"])
      const shared = readdirSync(join(repo.root, ".git")).find(name => name.startsWith("sharedindex."))!
      const before = fingerprintRepository(repo.root)
      expect(before.sharedIndexes[shared].bytes).toBeTruthy()
      makeStatDirty(join(repo.root, ".git", shared))
      expect(diffFingerprints(before, fingerprintRepository(repo.root))[0]).toStartWith(`sharedIndexes.${shared}.mtime_ns:`)
    } finally { repo.cleanup() }
  })

  test("symlinks are hashed as link text without traversing targets", () => {
    const repo = createFixtureRepository()
    try {
      const target = join(repo.root, "file.txt"), link = join(repo.root, "link")
      symlinkSync(target, link)
      const before = fingerprintRepository(repo.root)
      expect(before.workingTree.link.type).toBe("symlink")
      writeFileSync(target, "different target bytes\n")
      expect(fingerprintRepository(repo.root).workingTree.link).toEqual(before.workingTree.link)
      rmSync(link)
      symlinkSync("missing", link)
      expect(diffFingerprints(before, fingerprintRepository(repo.root)).some(line => line.startsWith("workingTree.link.sha256:"))).toBe(true)
    } finally { repo.cleanup() }
  })

  test("bare remotes and shallow clones stay inside disposable fixtures", () => {
    const source = createFixtureRepository()
    let remote: ReturnType<typeof createBareRemote> | undefined, shallow: ReturnType<typeof createShallowClone> | undefined
    try {
      commitFiles(source, { "file.txt": "second commit\n" })
      remote = createBareRemote(source)
      shallow = createShallowClone(remote)
      expect(fingerprintRepository(remote.root).workingTree).toEqual({})
      expect(fingerprintRepository(shallow.root).shallow).not.toBeNull()
      expect(shallow.git(["rev-list", "--count", "HEAD"]).toString().trim()).toBe("1")
      expect(shallow.git(["rev-parse", "HEAD"])).toEqual(source.git(["rev-parse", "HEAD"]))
    } finally { shallow?.cleanup(); remote?.cleanup(); source.cleanup() }
  })

  test("the PATH shim records calls and control values without secret environment values", () => withTemporaryDirectory(directory => {
    const recorder = createRecordingGit(join(directory, "bin")), repo = createFixtureRepository()
    try {
      const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo.root, env: { ...repo.env, PATH: recorder.env.PATH, XDG_CACHE_HOME: directory, FIXTURE_SECRET: "private-value", GIT_CONFIG_VALUE_99: "private-config-value" } })
      expect(result.status).toBe(0)
      const calls = recorder.readGitCalls()
      expect(calls).toHaveLength(1)
      expect(calls[0].argv).toEqual(["rev-parse", "HEAD"])
      expect(calls[0].cwd).toBe(repo.root)
      expect(calls[0].envNames).toContain("FIXTURE_SECRET")
      expect(calls[0].env.XDG_CACHE_HOME).toBe(directory)
      expect(calls[0].env.GIT_CONFIG_NOSYSTEM).toBe("1")
      expect(readFileSync(recorder.logPath, "utf8")).not.toContain("private-value")
      expect(readFileSync(recorder.logPath, "utf8")).not.toContain("private-config-value")
    } finally { repo.cleanup(); recorder.cleanup() }
  }))

  test("temporary directory cleanup waits for asynchronous callbacks", async () => {
    let directory = ""
    await withTemporaryDirectory(async path => {
      directory = path
      await Promise.resolve()
      expect(existsSync(path)).toBe(true)
    })
    expect(existsSync(directory)).toBe(false)
  })
})
