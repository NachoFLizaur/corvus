import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { sealEvidenceIdentity } from "../review-evidence-identity"
import { GitFailure } from "../review-git"
import { createPrExecutor } from "../review-pr"
import { createRunArea, openRunArea, readWorkspace, releaseRunArea, snapshotDirectory, writeIdentityRecord } from "../review-run-area"
import { createWorktreeExecutor, lightReviewRoots, type WorktreeExec, type WorktreeOptions } from "../review-worktree"
import { createEvidenceTrees } from "./fixtures/review-evidence-trees"
import { definedEnvironment } from "./fixtures/review-git-environment"
import { createLocalState, withLocalEnvironment, type LocalState } from "./fixtures/review-local-states"
import { createAcquisitionHarness, createPrRemoteFixture, FETCH_URL } from "./fixtures/review-pr-remotes"
import { commitFiles, createLinkedWorktree, createRecordingGit, diffFingerprints, fingerprintRepository, readMarkers, withTemporaryDirectory, type FixtureRepository } from "./fixtures/review-repo-preservation"

const caller = "corvus-review"
const realExec: WorktreeExec = async (argv, options) => {
  const result = spawnSync("git", argv.slice(1), { cwd: options.cwd, env: options.env, input: options.input, timeout: options.timeoutMs, maxBuffer: options.maxBytes })
  if (result.error) throw result.error
  return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr.toString() }
}
const toolFor = (repo: FixtureRepository, extra: WorktreeOptions = {}) => {
  const executor = createWorktreeExecutor({ cwd: repo.root, stateDirectory: repo.root, ...extra })
  return async (input: unknown, agent = caller) => JSON.parse(await executor(input, agent))
}
async function capture(repo: FixtureRepository, runId: string, mode: "pr" | "local" = "pr") {
  const head = repo.git(["rev-parse", "HEAD"]).toString().trim()
  const executor = createPrExecutor({ cwd: repo.root, stateDirectory: repo.root, exec: async () => { throw new Error("Unexpected API call") } })
  const result = JSON.parse(await executor(mode === "local" ? { op: "capture", runId, mode, name: "project", base: head }
    : { op: "capture", runId, owner: "example", name: "project", pr: 1, head_sha: head, base_sha: head }))
  expect(result.ok).toBe(true)
  return result
}
async function preserved(repo: FixtureRepository, operation: () => Promise<void>) {
  const before = fingerprintRepository(repo.root)
  await operation()
  expect(diffFingerprints(before, fingerprintRepository(repo.root))).toEqual([])
  expect(readMarkers(repo)).toEqual([])
}
async function withState(state: LocalState, fn: (repo: FixtureRepository) => Promise<void>) {
  const fixture = createLocalState(state)
  try {
    fixture.repo.git(["remote", "add", "origin", FETCH_URL])
    await withLocalEnvironment(fixture.env, () => fn(fixture.repo))
  } finally { fixture.cleanup() }
}

describe("run-scoped read-only workspaces", () => {
  test("a clean reviewed checkout is reused without changing its repository", async () => {
    await withState("clean", async repo => preserved(repo, async () => {
      const evidence = await capture(repo, "clean"), call = toolFor(repo)
      const input = { op: "acquire", runId: "clean", evidence_id: evidence.evidence_id }
      const first = await call(input)
      expect(first).toMatchObject({ ok: true, kind: "in-place", path: repo.root, head: evidence.evidence.code_head, mode: "auto", drift: null })
      expect(first.notice).toBe("In-place reads see the working directory as it is, including ignored files outside the reviewed commit.")
      expect(await call(input)).toEqual(first)
      expect(lightReviewRoots(repo.root)).toEqual({ repos: [], worktrees: [] })
      expect(await call({ op: "release", runId: "clean" })).toEqual({ ok: true, state: "released", removed: [first.workspace] })
      expect(await call({ op: "release", runId: "clean" })).toEqual({ ok: true, state: "absent", removed: [] })
    }))
  })

  test("a large verified clean file can use in-place reads while snapshot population retains its blob limit", async () => {
    await withState("clean", async repo => {
      const path = join(repo.root, "large.dat"), fd = fs.openSync(path, "w")
      fs.ftruncateSync(fd, 64 * 1024 * 1024 + 1); fs.closeSync(fd)
      repo.git(["add", "large.dat"]); repo.git(["commit", "-m", "Large clean file"])
      const head = repo.git(["rev-parse", "HEAD"]).toString().trim(), call = toolFor(repo)
      await preserved(repo, async () => {
        expect(await call({ op: "acquire", runId: "large-auto", commit: head })).toMatchObject({ ok: true, kind: "in-place", drift: null })
        expect(await call({ op: "acquire", runId: "large-isolated", commit: head, mode: "isolated" })).toMatchObject({ ok: false, reason: "blob-too-large" })
        expect((await call({ op: "release", runId: "large-auto" })).ok).toBe(true)
        expect((await call({ op: "release", runId: "large-isolated" })).ok).toBe(true)
      })
    })
  }, 15_000)

  test("an oversized source index is rejected by the bounded snapshot reader before it can be opened for in-place verification", async () => {
    await withState("clean", async repo => {
      const head = repo.git(["rev-parse", "HEAD"]).toString().trim(), index = join(repo.root, ".git", "index")
      fs.truncateSync(index, 64 * 1024 * 1024 + 1)
      const before = fs.statSync(index, { bigint: true }), mutable = require("node:fs") as typeof fs, open = mutable.openSync
      let opens = 0
      mutable.openSync = ((...args: Parameters<typeof fs.openSync>) => {
        if (String(args[0]) === index) opens++
        return open(...args)
      }) as typeof fs.openSync
      const call = toolFor(repo)
      try {
        expect(await call({ op: "acquire", runId: "large-index", commit: head })).toMatchObject({ ok: true, kind: "snapshot" })
        expect(opens).toBe(0)
        expect((await call({ op: "release", runId: "large-index" })).ok).toBe(true)
      } finally { mutable.openSync = open }
      const after = fs.statSync(index, { bigint: true })
      expect(after.size).toBe(before.size); expect(after.mtimeNs).toBe(before.mtimeNs)
    })
  })

  test("a changed file above the snapshot ceiling cannot establish exact in-place state", async () => {
    await withState("clean", async repo => {
      const head = repo.git(["rev-parse", "HEAD"]).toString().trim()
      fs.truncateSync(join(repo.root, "file.txt"), 64 * 1024 * 1024 + 1)
      const call = toolFor(repo)
      await preserved(repo, async () => {
        expect(await call({ op: "acquire", runId: "large-dirty", commit: head })).toMatchObject({ ok: true, kind: "snapshot" })
        expect((await call({ op: "release", runId: "large-dirty" })).ok).toBe(true)
      })
    })
  })

  test.each(["parent", "outside"] as const)("a %s session acquires and releases store-only evidence without a checkout", async shape => {
    const fixture = createPrRemoteFixture()
    try {
      await withTemporaryDirectory(async directory => {
        const session = shape === "parent" ? dirname(fixture.user.root) : join(directory, "session")
        if (shape === "outside") fs.mkdirSync(session)
        const harness = await createAcquisitionHarness(fixture, join(directory, "transport"), { noLocal: true })
        await withLocalEnvironment(harness.env, async () => preserved(fixture.user, async () => {
          const pr = createPrExecutor({ cwd: session, stateDirectory: session,
            gitExec: (argv, options) => harness.runner.run({ cwd: options.cwd, env: definedEnvironment(options.env) }, argv, { input: options.input, maxBytes: options.maxBytes }),
            exec: async () => { throw new Error("Unexpected API call") } })
          const evidence = JSON.parse(await pr({ op: "capture", runId: "store-only", owner: "example", name: "project", pr: 1, head_sha: fixture.head, base_sha: fixture.base }))
          expect(evidence).toMatchObject({ ok: true, source: "git-objects" })
          expect(fs.readFileSync(join(evidence.store, "objects", "info", "alternates"), "utf8").trimEnd().split("\n")).toHaveLength(1)
          const tool = createWorktreeExecutor({ cwd: session, stateDirectory: session })
          const call = async (input: unknown) => JSON.parse(await tool(input, caller))
          let workspace: string | undefined
          for (const mode of ["auto", "isolated"] as const) {
            const result = await call({ op: "acquire", runId: "store-only", evidence_id: evidence.evidence_id, mode })
            expect(result).toMatchObject({ ok: true, kind: "snapshot", head: fixture.codeHead })
            expect(result).not.toHaveProperty("notice")
            expect(fs.readFileSync(join(result.path, "file.txt"), "utf8")).toBe("changed\n")
            if (workspace) expect(result.workspace).toBe(workspace)
            workspace = result.workspace
            expect(await call({ op: "acquire", runId: "commit-only", commit: fixture.head, mode })).toMatchObject({ ok: true, kind: "none", reason: "repository-unavailable" })
          }
          const unreadable = createWorktreeExecutor({ cwd: session, stateDirectory: session, exec: (argv, options) => argv.includes("cat-file")
            ? Promise.resolve({ code: 1, stdout: Buffer.alloc(0), stderr: "" }) : realExec(argv, options) })
          expect(JSON.parse(await unreadable({ op: "acquire", runId: "store-only", evidence_id: evidence.evidence_id }, caller)))
            .toMatchObject({ ok: true, kind: "none", reason: "objects-unavailable" })
          const boundary = createWorktreeExecutor({ cwd: session, stateDirectory: session, exec: (argv, options) => argv.includes("--git-common-dir")
            ? Promise.resolve({ code: 128, stdout: Buffer.alloc(0), stderr: "fatal: not a git repository (or any parent up to mount point /)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n" }) : realExec(argv, options) })
          expect(JSON.parse(await boundary({ op: "acquire", runId: "store-only", evidence_id: evidence.evidence_id }, caller))).toMatchObject({ ok: true, kind: "snapshot" })
          expect(await call({ op: "release", runId: "store-only" })).toEqual({ ok: true, state: "released", removed: [workspace] })
          expect(await call({ op: "release", runId: "store-only" })).toEqual({ ok: true, state: "absent", removed: [] })
          expect(await call({ op: "release", runId: "commit-only" })).toEqual({ ok: true, state: "released", removed: [] })
        }))
      })
    } finally { fixture.cleanup() }
  }, 15_000)

  test.each(["2.30.0", "2.35.1"])("Git %s uses snapshot-compatible discovery and reads its version once per call", async version => {
    await withState("clean", async repo => preserved(repo, async () => {
      const evidence = await capture(repo, "older-git")
      let versions = 0
      const call = toolFor(repo, { exec: (argv, options) => {
        if (argv.includes("--version")) { versions++; return Promise.resolve({ code: 0, stdout: Buffer.from(`git version ${version}\n`), stderr: "" }) }
        expect(argv).not.toContain("--path-format=absolute")
        if (argv.includes("worktree") && argv.includes("list")) expect(argv).not.toContain("-z")
        expect(argv).not.toContain("ls-files")
        return realExec(argv, options)
      } })
      const result = await call({ op: "acquire", runId: "older-git", evidence_id: evidence.evidence_id })
      expect(result).toMatchObject({ ok: true, kind: "snapshot" })
      expect(result).not.toHaveProperty("notice")
      expect(versions).toBe(1)
      versions = 0
      expect(await call({ op: "release", runId: "older-git" })).toEqual({ ok: true, state: "released", removed: [result.workspace] })
      expect(versions).toBe(1)
    }))
  })

  test("a repository discovery failure is not treated as an absent checkout", async () => {
    await withState("clean", async repo => preserved(repo, async () => {
      const evidence = await capture(repo, "discovery-failure")
      const call = toolFor(repo, { exec: (argv, options) => argv.includes("--git-common-dir")
        ? Promise.resolve({ code: 128, stdout: Buffer.alloc(0), stderr: "fatal: bad config line 1 in file .git/config\n" }) : realExec(argv, options) })
      expect(await call({ op: "acquire", runId: "discovery-failure", evidence_id: evidence.evidence_id })).toEqual({ ok: false, reason: "git-failed" })
      expect((await toolFor(repo)({ op: "release", runId: "discovery-failure" })).ok).toBe(true)
    }))
  })

  test("only in-place results disclose that ignored files remain visible", async () => {
    await withState("clean", async repo => {
      fs.mkdirSync(join(repo.root, ".git", "info"), { recursive: true })
      fs.writeFileSync(join(repo.root, ".git", "info", "exclude"), "ignored.txt\n")
      fs.writeFileSync(join(repo.root, "ignored.txt"), "not reviewed\n")
      await preserved(repo, async () => {
        const evidence = await capture(repo, "ignored-files"), call = toolFor(repo)
        const input = { op: "acquire", runId: "ignored-files", evidence_id: evidence.evidence_id }
        const first = await call(input), repeated = await call(input), snapshot = await call({ ...input, mode: "isolated" })
        expect(first.kind).toBe("in-place")
        expect(first.notice).toBe("In-place reads see the working directory as it is, including ignored files outside the reviewed commit.")
        expect(repeated.notice).toBe(first.notice)
        expect(snapshot.kind).toBe("snapshot")
        expect(snapshot).not.toHaveProperty("notice")
        expect(fs.existsSync(join(snapshot.path, "ignored.txt"))).toBe(false)
        expect((await call({ op: "release", runId: "ignored-files" })).ok).toBe(true)
      })
    })
  })

  test("a verified review-state tip and its code commit both permit in-place reads", async () => {
    const fixture = createPrRemoteFixture("linear", { allObjects: true, stateTip: true })
    try {
      fixture.user.git(["remote", "add", "origin", FETCH_URL])
      fixture.user.git(["checkout", "--detach", fixture.head])
      fs.rmSync(join(fixture.user.root, ".gitattributes"), { force: true })
      await withLocalEnvironment({ ...process.env, HOME: dirname(fixture.user.root), XDG_CACHE_HOME: join(dirname(fixture.user.root), "cache") }, async () => {
        const evidence = await capture(fixture.user, "state-tip"), call = toolFor(fixture.user)
        expect(evidence.evidence.code_head).toBe(fixture.codeHead)
        await preserved(fixture.user, async () => {
          expect(await call({ op: "acquire", runId: "state-tip", evidence_id: evidence.evidence_id })).toMatchObject({ kind: "in-place", drift: null })
        })
        fixture.user.git(["checkout", "--detach", fixture.codeHead])
        await preserved(fixture.user, async () => {
          expect(await call({ op: "acquire", runId: "state-tip", evidence_id: evidence.evidence_id })).toMatchObject({ kind: "in-place", drift: null })
          expect((await call({ op: "release", runId: "state-tip" })).ok).toBe(true)
        })
      })
    } finally { fixture.cleanup() }
  }, 15_000)

  for (const state of ["unstaged", "untracked", "staged-original-disk", "staged-and-disk", "unmerged", "split", "sparse", "sparse-index", "filter", "hostile", "fifo", "nested", "submodule", "intent-to-add", "assume-unchanged"] as const) {
    test(`isolates an unverifiable ${state} checkout and preserves every user byte`, async () => {
      await withState(state, async repo => preserved(repo, async () => {
        const evidence = await capture(repo, "review"), call = toolFor(repo)
        const result = await call({ op: "acquire", runId: "review", evidence_id: evidence.evidence_id })
        expect(result).toMatchObject({ ok: true, kind: "snapshot", drift: null })
        expect(fs.lstatSync(result.path).mode & 0o777).toBe(0o555)
        expect(readWorkspace(createRunArea(repo.root, "review"), result.workspace)).toMatchObject({ ok: true, registration: { path: result.path, kind: "snapshot" } })
        expect(releaseRunArea(repo.root, "review")).toEqual({ ok: false, reason: "workspaces-registered" })
        expect((await call({ op: "release", runId: "review" })).ok).toBe(true)
      }))
    })
  }

  test.each([false, true])("off-head and detached other-commit checkouts isolate (detached: %s)", async detached => {
    await withState("clean", async repo => {
      const evidence = await capture(repo, "off-head"), call = toolFor(repo)
      const other = commitFiles(repo, { "file.txt": "other commit\n" })
      if (detached) repo.git(["checkout", "--detach", other])
      await preserved(repo, async () => {
        const result = await call({ op: "acquire", runId: "off-head", evidence_id: evidence.evidence_id })
        expect(result.kind).toBe("snapshot")
        expect(fs.readFileSync(join(result.path, "file.txt"), "utf8")).toBe("A\n")
        expect((await call({ op: "release", runId: "off-head" })).ok).toBe(true)
      })
    })
  })

  test("linked invocation isolates under the main repository's run namespace", async () => {
    await withState("clean", async repo => {
      const evidence = await capture(repo, "linked"), linked = createLinkedWorktree(repo)
      try {
        const before = fingerprintRepository(linked.root)
        await preserved(repo, async () => {
          const call = toolFor(repo, { cwd: linked.root }), result = await call({ op: "acquire", runId: "linked", evidence_id: evidence.evidence_id })
          expect(result.kind).toBe("snapshot")
          expect((await call({ op: "release", runId: "linked" })).ok).toBe(true)
        })
        expect(diffFingerprints(before, fingerprintRepository(linked.root))).toEqual([])
      } finally { linked.cleanup() }
    })
  })

  test("forced isolation never returns an existing in-place workspace", async () => {
    await withState("clean", async repo => preserved(repo, async () => {
      const evidence = await capture(repo, "forced"), call = toolFor(repo), input = { op: "acquire", runId: "forced", evidence_id: evidence.evidence_id }
      const inPlace = await call(input), snapshot = await call({ ...input, mode: "isolated" })
      expect(inPlace.kind).toBe("in-place")
      expect(snapshot.kind).toBe("snapshot")
      expect(snapshot.workspace).not.toBe(inPlace.workspace)
      expect(await call({ ...input, mode: "isolated" })).toMatchObject({ kind: "snapshot", workspace: snapshot.workspace, path: snapshot.path })
      expect((await call({ op: "release", runId: "forced" })).ok).toBe(true)
    }))
  })

  test.each(["split", "sparse", "sparse-index"] as const)("even a clean %s index requires isolation", async state => {
    await withState(state, async repo => {
      fs.writeFileSync(join(repo.root, "file.txt"), "A\n")
      if (state !== "split") fs.rmSync(join(repo.root, "outside"), { recursive: true })
      await preserved(repo, async () => {
        const evidence = await capture(repo, "clean-index"), call = toolFor(repo)
        expect(await call({ op: "acquire", runId: "clean-index", evidence_id: evidence.evidence_id })).toMatchObject({ kind: "snapshot" })
        expect((await call({ op: "release", runId: "clean-index" })).ok).toBe(true)
      })
    })
  })

  test("local clean identity requires the same snapshot id while dirty captures remain frozen", async () => {
    for (const state of ["clean", "unstaged"] as const) await withState(state, async repo => {
      const evidence = await capture(repo, "local", "local"), call = toolFor(repo)
      if (state === "unstaged") fs.writeFileSync(join(repo.root, "file.txt"), "changed again\n")
      await preserved(repo, async () => {
        const result = await call({ op: "acquire", runId: "local", evidence_id: evidence.evidence_id })
        expect(result.kind).toBe(state === "clean" ? "in-place" : "snapshot")
        expect(fs.readFileSync(join(result.path, "file.txt"), "utf8")).toBe(state === "clean" ? "A\n" : "B\n")
        expect((await call({ op: "release", runId: "local" })).ok).toBe(true)
      })
    })
  }, 15_000)

  test("local snapshot identity changes are not accepted even after the checkout becomes clean", async () => {
    await withState("unstaged", async repo => {
      const evidence = await capture(repo, "local-id", "local"), call = toolFor(repo)
      fs.writeFileSync(join(repo.root, "file.txt"), "A\n")
      await preserved(repo, async () => {
        const result = await call({ op: "acquire", runId: "local-id", evidence_id: evidence.evidence_id })
        expect(result.kind).toBe("snapshot")
        expect(fs.readFileSync(join(result.path, "file.txt"), "utf8")).toBe("B\n")
        expect((await call({ op: "release", runId: "local-id" })).ok).toBe(true)
      })
    })
  })

  test("plain readable commits do not require a capture and unknown commits provide no workspace", async () => {
    await withState("clean", async repo => preserved(repo, async () => {
      const commit = repo.git(["rev-parse", "HEAD"]).toString().trim(), call = toolFor(repo)
      expect(await call({ op: "acquire", runId: "commit", commit })).toMatchObject({ ok: true, kind: "in-place", head: commit })
      expect(await call({ op: "acquire", runId: "unknown", commit: "f".repeat(40) })).toMatchObject({ ok: true, kind: "none", reason: "objects-unavailable" })
      for (const runId of ["commit", "unknown"]) expect((await call({ op: "release", runId })).ok).toBe(true)
    }))
  })

  test("API-bracketed and unreadable captured objects never provide surrounding workspaces", async () => {
    await withState("clean", async repo => preserved(repo, async () => {
      const evidence = await capture(repo, "unavailable"), area = createRunArea(repo.root, "unavailable")
      const { evidence_id: _id, ...fields } = evidence.evidence
      const api = sealEvidenceIdentity({ ...fields, patch: { ...fields.patch, source: "api-bracketed" } })
      writeIdentityRecord(area, api)
      const call = toolFor(repo)
      expect(await call({ op: "acquire", runId: "unavailable", evidence_id: api.evidence_id })).toMatchObject({ ok: true, kind: "none", reason: "api-bracketed" })
      const unreadable = toolFor(repo, { exec: (argv, options) => argv.includes("cat-file") ? Promise.resolve({ code: 1, stdout: Buffer.alloc(0), stderr: "" }) : realExec(argv, options) })
      expect(await unreadable({ op: "acquire", runId: "unavailable", evidence_id: evidence.evidence_id })).toMatchObject({ ok: true, kind: "none", reason: "objects-unavailable" })
      const missingBlob = toolFor(repo, { exec: (argv, options) => argv.includes("--batch-check=%(objectname) %(objecttype)")
        ? Promise.resolve({ code: 0, stdout: Buffer.from(`${"f".repeat(40)} missing\n`), stderr: "" }) : realExec(argv, options) })
      expect(await missingBlob({ op: "acquire", runId: "unavailable", evidence_id: evidence.evidence_id })).toMatchObject({ ok: true, kind: "none", reason: "objects-unavailable" })
      expect((await call({ op: "release", runId: "unavailable" })).ok).toBe(true)
    }))
  })

  test("a readable commit with a missing blob provides no workspace", async () => {
    await withState("clean", async repo => {
      const evidence = await capture(repo, "missing-blob"), oid = repo.git(["rev-parse", "HEAD:file.txt"]).toString().trim()
      fs.rmSync(join(repo.root, ".git", "objects", oid.slice(0, 2), oid.slice(2)))
      await preserved(repo, async () => {
        const call = toolFor(repo)
        expect(await call({ op: "acquire", runId: "missing-blob", evidence_id: evidence.evidence_id })).toMatchObject({ ok: true, kind: "none", reason: "objects-unavailable" })
        expect((await call({ op: "release", runId: "missing-blob" })).ok).toBe(true)
      })
    })
  })

  test("raw population preserves executables, stores symlinks as bytes and skips gitlinks", async () => {
    await withState("clean", async repo => {
      const original = repo.git(["rev-parse", "HEAD"]).toString().trim()
      fs.symlinkSync("file.txt", join(repo.root, "link")); fs.chmodSync(join(repo.root, "file.txt"), 0o755)
      repo.git(["add", "."]); repo.git(["update-index", "--add", "--cacheinfo", `160000,${original},sub`]); repo.git(["commit", "-m", "Typed entries"])
      await preserved(repo, async () => {
        const evidence = await capture(repo, "raw"), call = toolFor(repo), result = await call({ op: "acquire", runId: "raw", evidence_id: evidence.evidence_id, mode: "isolated" })
        expect(result).toMatchObject({ kind: "snapshot", populated_files: 4, skipped: [{ path: "sub", reason: "submodule" }], symlinks_as_files: ["link"] })
        expect(fs.lstatSync(join(result.path, "link")).isFile()).toBe(true)
        expect(fs.readFileSync(join(result.path, "link"), "utf8")).toBe("file.txt")
        expect(fs.existsSync(join(result.path, "sub"))).toBe(false)
        expect(fs.lstatSync(join(result.path, "file.txt")).mode & 0o777).toBe(0o555)
        expect(fs.lstatSync(join(result.path, "inside/a.txt")).mode & 0o777).toBe(0o444)
        expect(fs.lstatSync(join(result.path, "inside")).mode & 0o777).toBe(0o555)
        expect(lightReviewRoots(repo.root).worktrees).toEqual([])
        expect((await call({ op: "release", runId: "raw" })).ok).toBe(true)
      })
    })
  })

  test("literal unsafe names are refused before any worktree is added", async () => {
    const fixture = createEvidenceTrees()
    try {
      await withLocalEnvironment({ ...process.env, HOME: dirname(fixture.repo.root), XDG_CACHE_HOME: join(dirname(fixture.repo.root), "cache") }, async () => preserved(fixture.repo, async () => {
        const call = toolFor(fixture.repo)
        expect(await call({ op: "acquire", runId: "unsafe", commit: fixture.head, mode: "isolated" })).toMatchObject({ ok: false, reason: "unsafe-tree-path" })
        expect((await call({ op: "release", runId: "unsafe" })).ok).toBe(true)
      }))
    } finally { fixture.repo.cleanup() }
  })

  test.each(["blob", "tree", "entries"] as const)("population rejects the %s bound before creation", async bound => {
    await withState("clean", async repo => preserved(repo, async () => {
      const commit = repo.git(["rev-parse", "HEAD"]).toString().trim()
      const size = bound === "blob" ? 64 * 1024 * 1024 : bound === "tree" ? 32 * 1024 * 1024 : 0
      const count = bound === "entries" ? 100_001 : bound === "tree" ? 9 : 1
      let additions = 0
      const call = toolFor(repo, { exec: async (argv, options) => {
        if (argv.includes("ls-tree")) return { code: 0, stdout: Buffer.from(Array.from({ length: count }, (_, i) => `100644 blob ${"a".repeat(40)} ${size}\tfile-${i}\0`).join("")), stderr: "" }
        if (argv.includes("add")) additions++
        return realExec(argv, options)
      } })
      expect(await call({ op: "acquire", runId: "bounds", commit, mode: "isolated" })).toMatchObject({ ok: false, reason: bound === "blob" ? "blob-too-large" : "tree-too-large" })
      expect(additions).toBe(0)
      expect((await call({ op: "release", runId: "bounds" })).ok).toBe(true)
    }))
  })

  test("repeated in-place acquisition reports drift without replacing its registration", async () => {
    await withState("clean", async repo => {
      const evidence = await capture(repo, "drift"), call = toolFor(repo), input = { op: "acquire", runId: "drift", evidence_id: evidence.evidence_id }
      const first = await call(input)
      fs.writeFileSync(join(repo.root, "file.txt"), "drift\n")
      await preserved(repo, async () => expect(await call(input)).toMatchObject({ kind: "in-place", workspace: first.workspace, drift: "tree dirty" }))
      fs.writeFileSync(join(repo.root, "file.txt"), "A\n"); fs.writeFileSync(join(repo.root, "new.txt"), "untracked\n")
      await preserved(repo, async () => expect(await call(input)).toMatchObject({ kind: "in-place", drift: "untracked files" }))
      fs.rmSync(join(repo.root, "new.txt")); commitFiles(repo, { "file.txt": "new commit\n" })
      await preserved(repo, async () => {
        expect(await call(input)).toMatchObject({ kind: "in-place", drift: "HEAD moved" })
        expect((await call({ op: "release", runId: "drift" })).ok).toBe(true)
      })
    })
  }, 15_000)

  test.each(["foreign", "tampered", "path", "head"] as const)("release refuses a %s ownership mismatch before removing any workspace", async mismatch => {
    await withState("clean", async repo => {
      const tree = repo.git(["rev-parse", "HEAD^{tree}"]).toString().trim()
      const alternate = repo.git(["commit-tree", tree, "-p", "HEAD", "-m", "Other head"]).toString().trim()
      await preserved(repo, async () => {
        const evidence = await capture(repo, "owner"), call = toolFor(repo)
        const own = await call({ op: "acquire", runId: "owner", evidence_id: evidence.evidence_id, mode: "isolated" })
        const other = await call({ op: "acquire", runId: "other", commit: evidence.evidence.code_head, mode: "isolated" })
        const area = createRunArea(repo.root, "owner"), receipt = join(area.root, "workspaces", `${own.workspace}.json`), original = fs.readFileSync(receipt)
        let foreign: string | undefined
        if (mismatch === "foreign") { foreign = snapshotDirectory(area, "foreign"); fs.mkdirSync(foreign); fs.writeFileSync(join(foreign, "keep"), "foreign bytes\n") }
        if (mismatch === "tampered") fs.writeFileSync(receipt, "{}")
        if (mismatch === "path") fs.writeFileSync(receipt, JSON.stringify({ ...JSON.parse(original.toString()), path: other.path }))
        const admin = /^gitdir: (.+)\n$/.exec(fs.readFileSync(join(own.path, ".git"), "utf8"))![1]
        const previous = fs.readFileSync(join(admin, "HEAD"))
        if (mismatch === "head") fs.writeFileSync(join(admin, "HEAD"), `${alternate}\n`)
        const before = fingerprintRepository(repo.root)
        expect(await call({ op: "release", runId: "owner" })).toMatchObject({ ok: false, reason: "not-owned" })
        expect(fs.existsSync(own.path)).toBe(true); expect(fs.existsSync(other.path)).toBe(true)
        if (foreign) { expect(fs.readFileSync(join(foreign, "keep"), "utf8")).toBe("foreign bytes\n"); fs.rmSync(foreign, { recursive: true }) }
        fs.writeFileSync(receipt, original); fs.writeFileSync(join(admin, "HEAD"), previous)
        expect(diffFingerprints(before, fingerprintRepository(repo.root))).toEqual([])
        expect((await call({ op: "release", runId: "owner" })).ok).toBe(true)
        expect(fs.existsSync(other.path)).toBe(true)
        expect((await call({ op: "release", runId: "other" })).ok).toBe(true)
        expect(openRunArea(repo.root, "owner")).toEqual({ ok: false, reason: "absent" })
      })
    })
  })

  test("an unregistered directory resembling a snapshot is never removed", async () => {
    await withState("clean", async repo => preserved(repo, async () => {
      const area = createRunArea(repo.root, "foreign-only"), path = snapshotDirectory(area, "looks-owned")
      fs.mkdirSync(path); fs.writeFileSync(join(path, "keep"), "foreign\n")
      expect(await toolFor(repo)({ op: "release", runId: "foreign-only" })).toEqual({ ok: false, reason: "not-owned", path })
      expect(fs.readFileSync(join(path, "keep"), "utf8")).toBe("foreign\n")
      fs.rmSync(path, { recursive: true }); expect((await toolFor(repo)({ op: "release", runId: "foreign-only" })).ok).toBe(true)
    }))
  })

  test("malformed population rolls back only the snapshot this call created", async () => {
    await withState("clean", async repo => preserved(repo, async () => {
      const commit = repo.git(["rev-parse", "HEAD"]).toString().trim()
      const call = toolFor(repo, { exec: (argv, options) => argv.includes("--batch") ? Promise.resolve({ code: 0, stdout: Buffer.from("invalid\n"), stderr: "" }) : realExec(argv, options) })
      const result = await call({ op: "acquire", runId: "rollback", commit, mode: "isolated" })
      expect(result).toMatchObject({ ok: false, reason: "invalid-blob", cleanup: { ok: true, state: "removed" } })
      expect(fs.existsSync(result.path)).toBe(false)
      expect((await call({ op: "release", runId: "rollback" })).ok).toBe(true)
    }))
  })

  test.each(["uncertain", "timeout"] as const)("an in-place check with %s availability falls back to a snapshot", async availability => {
    await withState("clean", async repo => preserved(repo, async () => {
      const evidence = await capture(repo, "uncertain")
      const call = toolFor(repo, { exec: (argv, options) => {
        if (argv.includes("ls-files")) throw availability === "timeout" ? new GitFailure("timeout") : new Error("Unavailable check")
        return realExec(argv, options)
      } })
      expect(await call({ op: "acquire", runId: "uncertain", evidence_id: evidence.evidence_id })).toMatchObject({ kind: "snapshot" })
      expect((await call({ op: "release", runId: "uncertain" })).ok).toBe(true)
    }))
  })

  test("every Git process passes through PATH and inherits non-Git caller environment", async () => {
    await withState("clean", async repo => {
      const recorder = createRecordingGit(join(dirname(repo.root), "recording"))
      try {
        await withLocalEnvironment({ ...process.env, ...recorder.env, CORVUS_WORKSPACE_SENTINEL: "present" }, async () => preserved(repo, async () => {
          const evidence = await capture(repo, "observable"), call = toolFor(repo)
          expect((await call({ op: "acquire", runId: "observable", evidence_id: evidence.evidence_id, mode: "isolated" })).kind).toBe("snapshot")
          expect((await call({ op: "release", runId: "observable" })).ok).toBe(true)
          const calls = recorder.readGitCalls()
          expect(calls.some(call => call.argv.includes("--no-checkout"))).toBe(true)
          expect(calls.every(call => call.envNames.includes("CORVUS_WORKSPACE_SENTINEL"))).toBe(true)
          expect(calls.filter(call => call.argv.includes("--no-checkout")).every(call => call.argv.some(arg => arg.startsWith("--git-dir=")))).toBe(true)
        }))
      } finally { recorder.cleanup() }
    })
  }, 15_000)

  test("closed operation inputs reject accessors and spoofed callers before I/O", async () => {
    let reads = 0, calls = 0
    const executor = createWorktreeExecutor({ exec: async () => { calls++; throw new Error("Unexpected Git call") } })
    const commit = "a".repeat(40)
    const inputs = [{ op: "acquire", runId: "run" }, { op: "acquire", runId: "run", commit, evidence_id: "b".repeat(64) },
      { op: "acquire", runId: "run", commit: "A".repeat(40) }, { op: "acquire", runId: "run", commit, mode: "other" },
      { op: "acquire", runId: "run", commit, owner: "example" }, { op: "release", runId: "run", commit }, { op: "release", runId: " " },
      { op: "acquire", runId: "run", get commit() { reads++; return commit } }]
    for (const input of inputs) expect(JSON.parse(await executor(input, caller))).toEqual({ ok: false, reason: "invalid-arguments" })
    for (const agent of ["pr-context-gatherer", "pr-code-reviewer", "security-reviewer", "pr-light-reviewer", "pr-comment-writer", "unknown", undefined]) {
      expect(JSON.parse(await executor(new Proxy({}, { getOwnPropertyDescriptor() { reads++; throw new Error("Inspected") } }), agent))).toEqual({ ok: false, reason: "caller-not-allowed" })
    }
    expect(reads).toBe(0); expect(calls).toBe(0)
  })
})
