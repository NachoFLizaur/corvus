import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { commitFiles, createFixtureRepository, createLinkedWorktree, createRecordingGit, diffFingerprints, fingerprintRepository, installHostileConfig, makeStatDirty, readMarkers, withTemporaryDirectory } from "./fixtures/review-repo-preservation"

describe("repository preservation fixtures", () => {
  test("fingerprints detect index, ref, working-file and hostile-program changes", () => {
    const repo = createFixtureRepository()
    try {
      const initial = repo.git(["rev-parse", "HEAD"]).toString().trim()
      commitFiles(repo, { "file.txt": "next\n" })
      const hostile = installHostileConfig(repo)
      const changes: [string, () => void][] = [
        ["index.mtime_ns:", () => makeStatDirty(join(repo.root, ".git/index"))],
        ["refs.refs/heads/main:", () => { repo.git(["update-ref", "refs/heads/main", initial]) }],
        ["workingTree.file.txt.sha256:", () => writeFileSync(join(repo.root, "file.txt"), "disk\n")],
        ["workingTree.hostile-markers.log", () => { spawnSync(hostile.programs.clean, { input: "", env: repo.env }) }],
      ]
      for (const [expected, change] of changes) {
        const before = fingerprintRepository(repo.root)
        expect(diffFingerprints(before, fingerprintRepository(repo.root))).toEqual([])
        change()
        expect(diffFingerprints(before, fingerprintRepository(repo.root)).some(line => line.startsWith(expected))).toBe(true)
      }
      expect(readMarkers(repo)).toEqual(["clean"])
    } finally { repo.cleanup() }
  })

  test("linked worktrees use their own HEAD and index with common refs and objects", () => {
    const source = createFixtureRepository(), linked = createLinkedWorktree(source, { branch: "linked" })
    try {
      const main = fingerprintRepository(source.root), before = fingerprintRepository(linked.root)
      expect(before.branch).toBe("linked")
      expect(before.head).not.toBe(main.head)
      expect(before.refs).toEqual(main.refs)
      expect(before.objects).toEqual(main.objects)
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
      makeStatDirty(join(repo.root, ".git", shared))
      expect(diffFingerprints(before, fingerprintRepository(repo.root))[0]).toStartWith(`sharedIndexes.${shared}.mtime_ns:`)
    } finally { repo.cleanup() }
  })

  test("the PATH shim records calls without secret environment values", () => withTemporaryDirectory(directory => {
    const recorder = createRecordingGit(join(directory, "bin"))
    const env = { ...process.env, PATH: recorder.env.PATH, XDG_CACHE_HOME: directory, FIXTURE_SECRET: "private-value", GIT_CONFIG_VALUE_99: "private-config-value" }
    expect(spawnSync("git", ["--version"], { cwd: directory, env }).status).toBe(0)
    const calls = recorder.readGitCalls()
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ argv: ["--version"], cwd: directory, env: { XDG_CACHE_HOME: directory } })
    expect(calls[0].envNames).toContain("FIXTURE_SECRET")
    expect(readFileSync(recorder.logPath, "utf8")).not.toContain("private-value")
    expect(readFileSync(recorder.logPath, "utf8")).not.toContain("private-config-value")
  }))
})
