import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { createSyncExecutor, resolve } from "../review-sync"
import { REVIEW_LOCATION_ARGS } from "../review-state-root"
import { withLocalEnvironment } from "./fixtures/review-local-states"
import { createFixtureRepository, createLinkedWorktree, createRecordingGit, diffFingerprints, fingerprintRepository, installHostileConfig, readMarkers, type FixtureRepository } from "./fixtures/review-repo-preservation"

const pr = { owner: "example", name: "project", number: 42, isCrossRepository: false }
const refusal = { synced: false, reason: "isolated-sync-unavailable", git_calls: 0 }

async function preserving(linkedState: boolean, run: (context: { main: FixtureRepository; linked: FixtureRepository; recording: ReturnType<typeof createRecordingGit> }) => Promise<void>) {
  const main = createFixtureRepository()
  let linked: FixtureRepository | undefined, recording: ReturnType<typeof createRecordingGit> | undefined
  try {
    main.git(["remote", "add", "origin", "https://github.com/example/project.git"])
    linked = createLinkedWorktree(main, { branch: "feature" })
    const target = linkedState ? linked : main
    writeFileSync(join(target.root, "file.txt"), "staged content\n")
    target.git(["add", "--", "file.txt"])
    writeFileSync(join(target.root, "file.txt"), "unstaged content\n")
    writeFileSync(join(target.root, "untracked.txt"), "untracked content\n")
    const repositories = [main, linked], [hostile] = repositories.map(repo => installHostileConfig(repo))
    recording = createRecordingGit(join(main.root, "..", "recording-git"))
    const before = repositories.map(repo => fingerprintRepository(repo.root)), context = { main, linked, recording }
    await withLocalEnvironment({ ...process.env, PATH: recording.env.PATH, GIT_CONFIG_GLOBAL: hostile.globalConfig, GIT_CONFIG_SYSTEM: hostile.systemConfig }, () => run(context))
    for (const [index, repo] of repositories.entries()) {
      expect(diffFingerprints(before[index], fingerprintRepository(repo.root))).toEqual([])
      expect(readMarkers(repo)).toEqual([])
    }
  } finally {
    recording?.cleanup()
    linked?.cleanup()
    main.cleanup()
  }
}

test.each([{ shape: "main", isLinked: false }, { shape: "linked", isLinked: true }])("pull and push refuse without Git or mutations in a dirty $shape checkout", ({ isLinked }) => preserving(isLinked, async ({ main, linked, recording }) => {
  const sync = createSyncExecutor({ cwd: (isLinked ? linked : main).root })
  for (const caller of ["corvus-review", undefined]) {
    expect(JSON.parse(await sync({ op: "pull", branch: "feature" }, caller))).toEqual(refusal)
    expect(JSON.parse(await sync({ op: "push", branch: "feature", root: ".corvus/reviews/pr42", head_sha: "a".repeat(40), pr }, caller))).toEqual(refusal)
  }
  expect(recording.readGitCalls()).toEqual([])
}))

test("namespace resolution uses only read-only Git and preserves hostile repositories", () => preserving(true, async ({ main, linked, recording }) => {
  for (const repo of [main, linked]) {
    expect(await resolve({ cwd: repo.root, pr, changed_files: [] })).toMatchObject({ ok: true, root: ".corvus/reviews/pr42", state_directory: main.root, remote: "origin" })
  }
  const light = createSyncExecutor({ cwd: linked.root })
  expect(JSON.parse(await light({ op: "resolve", pr, changed_files: [] }, "corvus-review-light"))).toMatchObject({ ok: true, state_directory: linked.root })
  for (const { argv } of recording.readGitCalls()) expect([REVIEW_LOCATION_ARGS, ["remote"], ["remote", "get-url", "--push", "--all", "origin"]]).toContainEqual(argv)
}))
