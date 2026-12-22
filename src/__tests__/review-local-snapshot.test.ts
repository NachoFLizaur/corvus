import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { captureLocalSnapshot, localSnapshotCommit, LOCAL_FILE_MAX_BYTES, LOCAL_DISCLOSURE_MAX_PATHS, type LocalCaptureResult } from "../review-local-snapshot"
import { createGitRunner, type GitRunner } from "../review-git"
import { initEvidenceStore, withEphemeralRunArea } from "../review-run-area"
import { commitFiles, createLinkedWorktree, createRecordingGit, diffFingerprints, fingerprintRepository, makeStatDirty, readMarkers, type FixtureRepository } from "./fixtures/review-repo-preservation"
import { COMMITTED_REVIEW_PATHS, LOCAL_STATES, createLocalState, simulateConcurrentChanges, withLocalEnvironment, type LocalState, type LocalStateFixture } from "./fixtures/review-local-states"

type Snapshot = Extract<LocalCaptureResult, { ok: true }>

async function capture(repo: FixtureRepository, inspect?: (snapshot: Snapshot) => Promise<void>, options: { base?: string; runner?: GitRunner } = {}) {
  return withEphemeralRunArea(repo.root, async area => {
    const before = fingerprintRepository(repo.root)
    const result = await captureLocalSnapshot({ repoRoot: repo.root, area, runner: createGitRunner(), ...options })
    expect(diffFingerprints(before, fingerprintRepository(repo.root))).toEqual([])
    expect(fs.readdirSync(area.root).filter(name => name.startsWith("local-"))).toEqual([])
    if (result.ok) await inspect?.(result)
    return result
  })
}

async function captured(repo: FixtureRepository, options?: { base?: string }): Promise<Snapshot> {
  const result = await capture(repo, undefined, options)
  if (!result.ok) throw new Error(result.detail ?? result.reason)
  return result
}

async function withState(state: LocalState, fn: (fixture: LocalStateFixture) => Promise<void>) {
  const fixture = createLocalState(state)
  try { await withLocalEnvironment(fixture.env, () => fn(fixture)) } finally { fixture.cleanup() }
}

const blob = async (snapshot: Snapshot, tree: string, path: string) => {
  const result = await createGitRunner().run(snapshot.store.read, ["cat-file", "blob", `${tree}:${path}`])
  return result.code === 0 ? result.stdout.toString() : null
}

/** Expected bytes per path in each frozen view (null when absent), plus one exact disk tree entry where the mode or object matters. */
type Expected = { dirty: boolean; disclosed?: string; disk?: Record<string, string | null>; staged?: Record<string, string | null>; entry?: (repo: FixtureRepository) => string }
const oid = (repo: FixtureRepository, ...args: string[]) => repo.git([...args]).toString().trim()
const EXPECTED: Record<Exclude<LocalState, "concurrent" | "unmerged">, Expected> = {
  clean: { dirty: false, disk: { "file.txt": "A\n" } },
  "staged-original-disk": { dirty: true, disk: { "file.txt": "A\n" }, staged: { "file.txt": "B\n" } },
  unstaged: { dirty: true, disk: { "file.txt": "B\n" }, staged: { "file.txt": "A\n" } },
  "staged-and-disk": { dirty: true, disk: { "file.txt": "B\n" }, staged: { "file.txt": "B\n" } },
  untracked: { dirty: true, disk: { "new.txt": "untracked\n" }, staged: { "new.txt": null } },
  ignored: { dirty: false },
  "global-ignore": { dirty: false },
  deleted: { dirty: true, disk: { "file.txt": null } },
  executable: { dirty: true, entry: repo => `100755 blob ${oid(repo, "rev-parse", "HEAD:file.txt")}\tfile.txt` },
  symlink: { dirty: true, entry: repo => `120000 blob ${repo.git(["hash-object", "--stdin"], { input: join(dirname(repo.root), "outside-target") }).toString().trim()}\tfile.txt` },
  fifo: { dirty: true, disclosed: "special-file" },
  nested: { dirty: true, disclosed: "nested-repository-or-submodule", disk: { "nested/content.txt": null } },
  submodule: { dirty: true, disclosed: "nested-repository-or-submodule", entry: repo => `160000 commit ${oid(repo, "-C", "sub", "rev-parse", "HEAD")}\tsub` },
  "intent-to-add": { dirty: true, disclosed: "intent-to-add", disk: { "intent.txt": "intent\n" }, staged: { "intent.txt": null } },
  "assume-unchanged": { dirty: true, disclosed: "assume-unchanged", disk: { "file.txt": "B\n" } },
  "crlf-attributes": { dirty: false },
  "crlf-config": { dirty: false },
  filter: { dirty: true, disclosed: "filter-unverified", disk: { "file.txt": "A\n" } },
  hostile: { dirty: true, disclosed: "filter-unverified", disk: { "file.txt": "A\n" } },
  split: { dirty: true, disk: { "file.txt": "B\n" }, staged: { "file.txt": "A\n" } },
  sparse: { dirty: true, disclosed: "skip-worktree-present-on-disk", disk: { "outside/b.txt": "present modified sparse bytes\n", "outside/new.txt": "sparse untracked bytes\n" } },
  "sparse-index": { dirty: true, disclosed: "skip-worktree-present-on-disk", disk: { "outside/b.txt": "present modified sparse bytes\n", "outside/new.txt": "sparse untracked bytes\n" } },
  "review-state": { dirty: false },
  "planning-record": { dirty: true, disk: { ".corvus/tasks/feature/requirements.md": "planning record\n" } },
  "committed-review-state": { dirty: false },
}

describe("frozen local snapshots", () => {
  test.each(LOCAL_STATES)("freezes the %s state without changing repository bytes or timestamps", async state => {
    const fixture = createLocalState(state), shim = createRecordingGit(join(dirname(fixture.repo.root), "shim"))
    try {
      await withLocalEnvironment({ ...fixture.env, PATH: shim.env.PATH }, async () => {
        const restore = fixture.concurrentPath ? simulateConcurrentChanges(fixture.concurrentPath) : () => {}
        let result: LocalCaptureResult
        try {
          result = await capture(fixture.repo, async snapshot => {
            const expected = EXPECTED[state as keyof typeof EXPECTED]
            expect(snapshot.dirty).toBe(expected.dirty)
            if (expected.disclosed) expect(snapshot.disclosures.map(item => item.kind)).toContain(expected.disclosed)
            for (const [path, text] of Object.entries(expected.disk ?? {})) expect(await blob(snapshot, snapshot.worktree_tree, path)).toBe(text)
            for (const [path, text] of Object.entries(expected.staged ?? {})) expect(await blob(snapshot, snapshot.index_tree, path)).toBe(text)
            const entries = await createGitRunner().read(snapshot.store.read, ["ls-tree", "-r", snapshot.worktree_tree])
            if (expected.entry) expect(entries.toString().split("\n")).toContain(expected.entry(fixture.repo))
          })
        } finally { restore() }
        const calls = shim.readGitCalls()
        if (state === "unmerged") {
          expect(result).toEqual({ ok: false, reason: "unmerged-index", paths: ["file.txt"] })
          expect(calls).toEqual([])
        } else if (state === "concurrent") expect(result).toEqual({ ok: false, reason: "local-state-unsupported", detail: "concurrent-modification", paths: ["file.txt"] })
        else expect(result.ok).toBe(true)
        expect(readMarkers(fixture.repo)).toEqual([])
        for (const call of calls) expect(call.env.GIT_INDEX_FILE).not.toBe(join(fixture.repo.root, ".git", "index"))
      })
    } finally { shim.cleanup(); fixture.cleanup() }
  }, 15_000)

  test("review-state-only edits do not affect a clean checkout's identity", () => withState("clean", async ({ repo }) => {
    const before = await captured(repo), review = join(repo.root, ".corvus", "tasks", "feature", "reviews", "local-feature")
    expect([before.index_tree, before.worktree_tree, before.base_tree]).toEqual(Array(3).fill(before.head_tree))
    fs.mkdirSync(review, { recursive: true })
    fs.writeFileSync(join(review, "review.json"), "state\n")
    const after = await captured(repo)
    expect(after.snapshot.id).toBe(before.snapshot.id)
    expect(after.dirty).toBe(false)
  }), 15_000)

  test("staged and disk content yield three distinct same-HEAD identities stable under mtime changes", async () => {
    const ids: string[] = [], heads: string[] = []
    for (const state of ["staged-original-disk", "unstaged", "staged-and-disk"] as const) await withState(state, async ({ repo }) => {
      const before = await captured(repo)
      makeStatDirty(join(repo.root, "file.txt"))
      expect((await captured(repo)).snapshot.id).toBe(before.snapshot.id)
      expect(before.views_differ).toBe(state !== "staged-and-disk")
      ids.push(before.snapshot.id)
      heads.push(before.observed_head)
    })
    expect(new Set(ids).size).toBe(3)
    expect(new Set(heads).size).toBe(1)
  }, 15_000)

  test("filtered untracked paths are captured raw", () => withState("filter", async ({ repo }) => {
    fs.writeFileSync(join(repo.root, "filtered-new.txt"), "raw\r\n")
    const result = await capture(repo, async snapshot => {
      expect(await blob(snapshot, snapshot.worktree_tree, "filtered-new.txt")).toBe("raw\r\n")
    })
    expect(result.ok).toBe(true)
    expect(readMarkers(repo)).toEqual([])
  }))

  test("uses the default global ignore and effective global text conversion settings", () => withState("global-ignore", async ({ repo, env }) => {
    fs.unlinkSync(join(repo.root, "global-ignored.txt"))
    fs.writeFileSync(join(env.HOME!, ".gitconfig"), "[core]\n autocrlf = true\n eol = crlf\n")
    fs.writeFileSync(join(repo.root, "default-ignored.txt"), "not evidence\n")
    fs.writeFileSync(join(repo.root, "file.txt"), "A\r\n")
    expect(await captured(repo)).toMatchObject({ dirty: false, untracked: 0 })
  }))

  test.each([["2.35.1", false], ["2.36.0", true]] as const)("Git %s support is decided before the repository is read", (version, supported) => withState("sparse-index", async ({ repo }) => {
    const runner = createGitRunner(), run = runner.run
    let calls = 0
    runner.run = async (profile, args, io) => {
      calls++
      return args.at(-1) === "--version" ? { code: 0, stdout: Buffer.from(`git version ${version}\n`), stderr: "", argv: args } : run(profile, args, io)
    }
    const result = await capture(repo, undefined, { runner })
    if (supported) expect(result.ok).toBe(true)
    else {
      expect(result).toEqual({ ok: false, reason: "git-unsupported" })
      expect(calls).toBe(1)
    }
  }))

  test("linked sparse checkouts use their own sparse patterns and preserve both repositories", () => withState("clean", async ({ repo }) => {
    repo.git(["sparse-checkout", "init", "--cone", "--sparse-index"])
    repo.git(["sparse-checkout", "set", "outside"])
    const linked = createLinkedWorktree(repo)
    try {
      linked.git(["sparse-checkout", "init", "--cone", "--sparse-index"])
      linked.git(["sparse-checkout", "set", "inside"])
      fs.mkdirSync(join(linked.root, "outside"), { recursive: true })
      fs.writeFileSync(join(linked.root, "outside", "b.txt"), "present linked bytes\n")
      fs.writeFileSync(join(linked.root, "outside", "new.txt"), "untracked linked bytes\n")
      const before = fingerprintRepository(repo.root)
      const result = await capture(linked, async snapshot => {
        expect(await blob(snapshot, snapshot.worktree_tree, "outside/b.txt")).toBe("present linked bytes\n")
        expect(await blob(snapshot, snapshot.worktree_tree, "outside/new.txt")).toBe("untracked linked bytes\n")
      })
      expect(result.ok).toBe(true)
      expect(diffFingerprints(before, fingerprintRepository(repo.root))).toEqual([])
    } finally { linked.cleanup() }
  }))

  test("a supplied store serves repeated and concurrent captures without leftover scratch", () => withState("unstaged", async ({ repo }) => {
    await withEphemeralRunArea(repo.root, async area => {
      const runner = createGitRunner(), store = await initEvidenceStore(area, runner, { commonDir: join(repo.root, ".git") })
      const entries = fs.readdirSync(area.root).sort()
      const take = () => captureLocalSnapshot({ repoRoot: repo.root, area, runner, store })
      const results = [await take(), ...await Promise.all([take(), take()])]
      for (const result of results) {
        if (!result.ok) throw new Error(result.reason)
        expect(result.store).toBe(store)
        expect(result.snapshot).toEqual((results[0] as Snapshot).snapshot)
      }
      expect(fs.readdirSync(area.root).sort()).toEqual(entries)
    })
  }))

  test.each([["feature", "HEAD"], ["main", "main"], ["origin", "trunk"]])("an explicit base needs no default branch and displays it when one exists: %s", (kind, expected) => withState("clean", async ({ repo }) => {
    if (kind === "feature") repo.git(["branch", "-m", "feature"])
    if (kind === "origin") {
      repo.git(["update-ref", "refs/remotes/origin/trunk", "HEAD"])
      repo.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"])
    }
    expect(await captured(repo, { base: "HEAD" })).toMatchObject({ requested_base: oid(repo, "rev-parse", "HEAD"), default_branch: expected, dirty: false })
  }))

  test("snapshot commits are deterministic across areas without copying the source parent", () => withState("unstaged", async ({ repo }) => {
    const commits: string[] = []
    for (let i = 0; i < 2; i++) await capture(repo, async snapshot => {
      const runner = createGitRunner(), input = { runner, store: snapshot.store, head: snapshot.observed_head, worktree_tree: snapshot.worktree_tree }
      const commit = await localSnapshotCommit(input)
      const content = (await runner.read(snapshot.store.read, ["cat-file", "commit", commit])).toString("utf8")
      expect(content).toStartWith(`tree ${snapshot.worktree_tree}\nparent ${snapshot.observed_head}\n`)
      expect(fs.existsSync(join(snapshot.store.write.objectDirectory!, snapshot.observed_head.slice(0, 2), snapshot.observed_head.slice(2)))).toBe(false)
      expect(await localSnapshotCommit({ ...input, worktree_tree: snapshot.head_tree })).not.toBe(commit)
      commits.push(commit)
    })
    expect(commits).toHaveLength(2)
    expect(commits[0]).toBe(commits[1])
  }))

  test("committed review records are excluded consistently from the base, index, disk and HEAD trees", () => withState("committed-review-state", async ({ repo }) => {
    const result = await capture(repo, async snapshot => {
      expect([snapshot.index_tree, snapshot.worktree_tree, snapshot.head_tree]).toEqual(Array(3).fill(snapshot.base_tree))
      expect(snapshot).toMatchObject({ dirty: false, ahead: 1, untracked: 0 })
      for (const path of COMMITTED_REVIEW_PATHS) expect(await blob(snapshot, snapshot.base_tree!, path)).toBeNull()
    })
    expect(result.ok).toBe(true)
    fs.writeFileSync(join(repo.root, "file.txt"), "B\n")
    const modified = await capture(repo, async snapshot => {
      const names = await createGitRunner().read(snapshot.store.read, ["diff", "--name-only", "-z", snapshot.base_tree!, snapshot.worktree_tree, "--"])
      expect(names.toString()).toBe("file.txt\0")
    })
    expect(modified.ok).toBe(true)
  }))

  test("an expired enumeration deadline returns a failure rather than a partial snapshot", () => withState("sparse-index", async ({ repo }) => {
    const runner = createGitRunner()
    runner.remainingMs = () => 0
    expect(await capture(repo, undefined, { runner })).toEqual({ ok: false, reason: "local-state-unsupported", detail: "listing-deadline" })
  }))

  test("a directory changed during capture is refused rather than publishing stale names", () => withState("clean", async ({ repo }) => {
    commitFiles(repo, { "bulk/a.txt": "A\n", "bulk/b.txt": "B\n" })
    const mutable = require("node:fs") as typeof fs, open = mutable.openSync
    let changed = false
    mutable.openSync = ((...args: Parameters<typeof fs.openSync>) => {
      const fd = open(...args)
      if (!changed && String(args[0]) === join(repo.root, "bulk/a.txt")) {
        changed = true
        fs.writeFileSync(join(repo.root, "bulk/new.txt"), "concurrent\n")
      }
      return fd
    }) as typeof fs.openSync
    try {
      const result = await withEphemeralRunArea(repo.root, area => captureLocalSnapshot({ repoRoot: repo.root, area, runner: createGitRunner() }))
      expect(result).toMatchObject({ ok: false, reason: "local-state-unsupported", detail: "concurrent-modification", paths: ["bulk"] })
    } finally { mutable.openSync = open }
  }))

  test.each(["file", "dangling", "directory"] as const)("global ignore symlinks preserve the %s target outcome", kind => withState("clean", async ({ repo, env }) => {
    const link = join(env.HOME!, "ignore-link"), target = join(env.HOME!, "ignore-target")
    if (kind === "file") fs.writeFileSync(target, "ignored.txt\n")
    if (kind === "directory") fs.mkdirSync(target)
    fs.symlinkSync(target, link)
    fs.writeFileSync(join(env.HOME!, ".gitconfig"), `[core]\n excludesFile = ${JSON.stringify(link)}\n`)
    fs.writeFileSync(join(repo.root, "ignored.txt"), "not reviewed\n")
    expect(await capture(repo)).toMatchObject(kind === "file" ? { ok: true, dirty: false, untracked: 0, disclosures: [] }
      : { ok: false, reason: "local-state-unsupported", detail: "unsupported-administration-file" })
  }))

  test("ignored special files are neither disclosed nor dirty", () => withState("clean", async ({ repo }) => {
    commitFiles(repo, { ".gitignore": "pipe\n" })
    expect(spawnSync("mkfifo", [join(repo.root, "pipe")]).status).toBe(0)
    expect(await captured(repo)).toMatchObject({ dirty: false, disclosures: [] })
  }))

  test.each(["intent-to-add", "assume-unchanged", "sparse"] as const)("verified %s flags are informational rather than unverified disk content", state => withState(state, async ({ repo }) => {
    if (state === "intent-to-add") fs.unlinkSync(join(repo.root, "intent.txt"))
    else if (state === "assume-unchanged") fs.writeFileSync(join(repo.root, "file.txt"), "A\n")
    else {
      fs.writeFileSync(join(repo.root, "outside/b.txt"), "outside\n")
      fs.unlinkSync(join(repo.root, "outside/new.txt"))
    }
    const result = await captured(repo)
    expect(result.dirty).toBe(false)
    expect(result.disclosures.length).toBeGreaterThan(0)
  }))

  test("symlinked parents are disclosed without following their files", () => withState("clean", async ({ repo }) => {
    const moved = join(dirname(repo.root), "moved-inside")
    fs.renameSync(join(repo.root, "inside"), moved)
    fs.symlinkSync(moved, join(repo.root, "inside"))
    const result = await captured(repo)
    expect(result.dirty).toBe(true)
    expect(result.disclosures).toContainEqual({ kind: "symlinked-parent", paths: ["inside/a.txt"] })
  }))

  test("disclosure paths are capped and the omitted count remains visible", () => withState("clean", async ({ repo }) => {
    commitFiles(repo, Object.fromEntries(Array.from({ length: LOCAL_DISCLOSURE_MAX_PATHS + 5 }, (_, i) => [`filtered-${i}`, "original\n"])))
    commitFiles(repo, { ".gitattributes": "filtered-* filter=unavailable\n" })
    const item = (await captured(repo)).disclosures.find(item => item.kind === "filter-unverified")!
    expect(item.paths).toHaveLength(LOCAL_DISCLOSURE_MAX_PATHS)
    expect(item.paths_truncated).toBe(5)
  }))

  test("an oversized file is verified when unchanged and disclosed once it differs", () => withState("clean", async ({ repo }) => {
    const path = join(repo.root, "large.dat")
    fs.writeFileSync(path, "")
    fs.truncateSync(path, LOCAL_FILE_MAX_BYTES + 1)
    repo.git(["add", "large.dat"])
    repo.git(["commit", "-m", "Add large file"])
    expect(await captured(repo)).toMatchObject({ dirty: false, disclosures: [] })
    fs.truncateSync(path, LOCAL_FILE_MAX_BYTES + 2)
    expect(await captured(repo)).toMatchObject({ dirty: true, disclosures: [{ kind: "file-too-large", paths: ["large.dat"] }] })
  }), 15_000)

  test.each(["false", "no", "0", "true", "on", ""])("interprets core.filemode=%s using Git boolean semantics", value => withState("clean", async ({ repo }) => {
    repo.git(["config", "core.filemode", value])
    fs.chmodSync(join(repo.root, "file.txt"), 0o755)
    expect((await captured(repo)).dirty).toBe(["true", "on"].includes(value))
  }))
})
