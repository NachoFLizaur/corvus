import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { createSyncExecutor, resolve } from "../review-sync"
import { RECEIPT_DIRECTORY_ENV, type ReceiptOptions } from "../review-receipts"
import { REVIEW_LOCATION_ARGS } from "../review-state-root"
import { withLocalEnvironment } from "./fixtures/review-local-states"
import { createBareRemote, createFixtureRepository, createLinkedWorktree, createRecordingGit, diffFingerprints, fingerprintRepository, installHostileConfig, readMarkers, type FixtureRepository } from "./fixtures/review-repo-preservation"
import { localGitHub, sealRound, SYNC_REF, SYNC_ROOT } from "./fixtures/review-sync-remote"

const pr = { owner: "example", name: "project", number: 42, isCrossRepository: false }

async function preserving(linkedState: boolean, run: (context: { main: FixtureRepository; linked: FixtureRepository; recording: ReturnType<typeof createRecordingGit>; remote: FixtureRepository; receipts: ReceiptOptions; generation: string }) => Promise<void>) {
  const main = createFixtureRepository(), receipts = { env: { [RECEIPT_DIRECTORY_ENV]: join(main.root, "..", "receipts") } }
  let linked: FixtureRepository | undefined, remote: FixtureRepository | undefined, recording: ReturnType<typeof createRecordingGit> | undefined
  try {
    main.git(["remote", "add", "origin", "https://github.com/example/project.git"])
    linked = createLinkedWorktree(main, { branch: "feature" })
    remote = createBareRemote(main)
    const generation = sealRound(main.root, receipts), target = linkedState ? linked : main
    writeFileSync(join(target.root, "file.txt"), "staged content\n")
    target.git(["add", "--", "file.txt"])
    writeFileSync(join(target.root, "file.txt"), "unstaged content\n")
    writeFileSync(join(target.root, "untracked.txt"), "untracked content\n")
    const repositories = [main, linked], [hostile] = repositories.map(repo => installHostileConfig(repo))
    recording = createRecordingGit(join(main.root, "..", "recording-git"))
    const before = repositories.map(repo => fingerprintRepository(repo.root)), context = { main, linked, recording, remote, receipts, generation }
    await withLocalEnvironment({ ...process.env, PATH: recording.env.PATH, GIT_CONFIG_GLOBAL: hostile.globalConfig, GIT_CONFIG_SYSTEM: hostile.systemConfig }, () => run(context))
    for (const [index, repo] of repositories.entries()) {
      expect(diffFingerprints(before[index], fingerprintRepository(repo.root))).toEqual([])
      expect(readMarkers(repo)).toEqual([])
    }
  } finally {
    recording?.cleanup()
    linked?.cleanup()
    remote?.cleanup()
    main.cleanup()
  }
}

test.each([{ shape: "main", isLinked: false }, { shape: "linked", isLinked: true }])("push from a dirty $shape checkout saves only round files to the hidden ref", ({ isLinked }) => preserving(isLinked, async ({ main, linked, remote, receipts, generation }) => {
  const git = (...args: string[]) => remote.git(args).toString().trim(), branches = git("for-each-ref"), { calls, options } = localGitHub(remote.root)
  const sync = createSyncExecutor({ cwd: (isLinked ? linked : main).root, receipts, ...options })
  const save = async () => JSON.parse(await sync({ op: "push", root: SYNC_ROOT, pr }, "corvus-review"))
  const first = await save(), saved = { synced: true, state_commit: git("rev-parse", SYNC_REF), git_calls: expect.any(Number) }
  expect(first).toEqual(saved)
  expect(git("ls-tree", "-r", "--name-only", SYNC_REF).split("\n")).toEqual(["candidate", "controls", "evidence", "manifest", "verdict"].map(name => `${generation}/${name}.json`))
  expect(git("log", "--format=%an <%ae>", SYNC_REF)).toBe("Corvus Review <corvus-review@noreply.invalid>")
  expect(await save()).toEqual({ ...saved, reason: "unchanged" })
  expect(calls).toEqual(["fetch", "push", "fetch"])
  expect(git("for-each-ref")).toBe(`${saved.state_commit} commit\t${SYNC_REF}\n${branches}`)
}), 30_000)

test("namespace resolution uses only read-only Git and preserves hostile repositories", () => preserving(true, async ({ main, linked, recording }) => {
  for (const repo of [main, linked]) {
    expect(await resolve({ cwd: repo.root, pr, changed_files: [] })).toMatchObject({ ok: true, root: ".corvus/reviews/pr42", state_directory: main.root })
  }
  const light = createSyncExecutor({ cwd: linked.root })
  expect(JSON.parse(await light({ op: "resolve", pr, changed_files: [] }, "corvus-review-light"))).toMatchObject({ ok: true, state_directory: linked.root })
  for (const { argv } of recording.readGitCalls()) expect(argv).toEqual(REVIEW_LOCATION_ARGS)
}))
