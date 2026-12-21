import { describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { createSyncExecutor, resolve } from "../review-sync"
import { REVIEW_LOCATION_ARGS } from "../review-state-root"
import { createFixtureRepository, createLinkedWorktree, createRecordingGit, diffFingerprints, fingerprintRepository, installHostileConfig, readMarkers } from "./fixtures/review-repo-preservation"

const pr = { owner: "example", name: "project", number: 42, isCrossRepository: false }
const refusal = { synced: false, reason: "isolated-sync-unavailable", git_calls: 0 }

function recordingEnvironment(recording: ReturnType<typeof createRecordingGit>, hostile: ReturnType<typeof installHostileConfig>) {
  const values = { PATH: recording.env.PATH, GIT_CONFIG_GLOBAL: hostile.globalConfig, GIT_CONFIG_SYSTEM: hostile.systemConfig }
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]))
  for (const [key, value] of Object.entries(values)) process.env[key] = value
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

describe("sync checkout preservation", () => {
  test.each(["main", "linked", "detached", "dirty", "foreign"])("opted-in sync refuses without Git or mutations for a %s checkout", async shape => {
    const main = createFixtureRepository(), others: ReturnType<typeof createFixtureRepository>[] = []
    let restore = () => {}, recording: ReturnType<typeof createRecordingGit> | undefined
    try {
      const head = main.git(["rev-parse", "HEAD"]).toString().trim()
      let target = main
      if (shape === "linked") target = createLinkedWorktree(main, { branch: "feature" })
      if (shape === "foreign") target = createFixtureRepository()
      if (target !== main) others.push(target)
      if (shape === "detached") main.git(["checkout", "--detach", head])
      if (shape === "dirty") {
        writeFileSync(join(main.root, "file.txt"), "staged content\n")
        main.git(["add", "--", "file.txt"])
        writeFileSync(join(main.root, "file.txt"), "unstaged content\n")
        writeFileSync(join(main.root, "untracked.txt"), "untracked content\n")
      }
      const repositories = [main, ...others]
      const hostile = repositories.map(repo => installHostileConfig(repo))
      recording = createRecordingGit(join(main.root, "..", "recording-git"))
      restore = recordingEnvironment(recording, hostile[0])
      const before = repositories.map(repo => fingerprintRepository(repo.root))
      const sync = createSyncExecutor({ cwd: main.root })
      const config = { state_sync: true }
      if (config.state_sync) {
        for (const caller of ["corvus-review", "corvus-review-auto", "corvus-review-light", undefined]) {
          expect(JSON.parse(await sync({ op: "pull", cwd: target.root, branch: "feature" }, caller))).toEqual(refusal)
          expect(JSON.parse(await sync({ op: "push", cwd: target.root, branch: "feature", root: ".corvus/reviews/pr42", head_sha: head, pr }, caller))).toEqual(refusal)
        }
      }
      expect(recording.readGitCalls()).toEqual([])
      for (const [index, repo] of repositories.entries()) {
        expect(diffFingerprints(before[index], fingerprintRepository(repo.root))).toEqual([])
        expect(readMarkers(repo)).toEqual([])
      }
    } finally {
      restore()
      recording?.cleanup()
      for (const repo of others.reverse()) repo.cleanup()
      main.cleanup()
    }
  })

  test("namespace resolution retains read-only Git calls and preserves hostile repositories", async () => {
    const main = createFixtureRepository()
    let linked: ReturnType<typeof createLinkedWorktree> | undefined
    let restore = () => {}, recording: ReturnType<typeof createRecordingGit> | undefined
    try {
      main.git(["remote", "add", "origin", "https://github.com/example/project.git"])
      linked = createLinkedWorktree(main, { branch: "feature" })
      const hostile = installHostileConfig(main)
      installHostileConfig(linked)
      recording = createRecordingGit(join(main.root, "..", "recording-git"))
      restore = recordingEnvironment(recording, hostile)
      const repositories = [main, linked], before = repositories.map(repo => fingerprintRepository(repo.root))
      for (const repo of repositories) {
        expect(await resolve({ cwd: repo.root, pr, changed_files: [] }))
          .toMatchObject({ ok: true, root: ".corvus/reviews/pr42", state_directory: main.root, remote: "origin", git_calls: 3 })
      }
      const light = createSyncExecutor({ cwd: linked.root })
      expect(JSON.parse(await light({ op: "resolve", pr, changed_files: [] }, "corvus-review-light")))
        .toMatchObject({ ok: true, root: ".corvus/reviews/pr42", state_directory: linked.root, git_calls: 2 })
      const calls = recording.readGitCalls()
      expect(calls).toHaveLength(8)
      for (const { argv, cwd } of calls) {
        expect([main.root, linked.root]).toContain(cwd)
        expect([REVIEW_LOCATION_ARGS, ["remote"], ["remote", "get-url", "--push", "--all", "origin"]]).toContainEqual(argv)
      }
      for (const [index, repo] of repositories.entries()) {
        expect(diffFingerprints(before[index], fingerprintRepository(repo.root))).toEqual([])
        expect(readMarkers(repo)).toEqual([])
      }
    } finally {
      restore()
      recording?.cleanup()
      linked?.cleanup()
      main.cleanup()
    }
  })
})
