import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { captureLocalSnapshot, localLiveProfile, localSnapshotCommit, LOCAL_FILE_MAX_BYTES, LOCAL_READ_CHUNK_BYTES, LOCAL_DISCLOSURE_MAX_PATHS, type LocalCaptureResult } from "../review-local-snapshot"
import { createGitRunner } from "../review-git"
import { initEvidenceStore, withEphemeralRunArea } from "../review-run-area"
import { commitFiles, createRecordingGit, diffFingerprints, fingerprintRepository, hostileEnvironment, makeStatDirty, readMarkers } from "./fixtures/review-repo-preservation"
import { COMMITTED_REVIEW_PATHS, LOCAL_STATES, createLocalState, populateIgnoredTree, simulateConcurrentChanges, withLocalEnvironment, type LocalStateFixture } from "./fixtures/review-local-states"
import { createBoundaryHistory } from "./fixtures/review-shallow-history"

async function capture(fixture: LocalStateFixture, inspect?: (result: Extract<LocalCaptureResult, { ok: true }>) => Promise<void>) {
  return withEphemeralRunArea(fixture.repo.root, async area => {
    const result = await captureLocalSnapshot({ repoRoot: fixture.repo.root, area, runner: createGitRunner() })
    if (result.ok) await inspect?.(result)
    return result
  })
}

describe("frozen local snapshots", () => {
  test.each(LOCAL_STATES)("preserves repository bytes and timestamps for %s", async state => {
    const fixture = createLocalState(state), shim = createRecordingGit(join(dirname(fixture.repo.root), "shim"))
    try {
      await withLocalEnvironment({ ...fixture.env, PATH: shim.env.PATH }, async () => {
        const before = fingerprintRepository(fixture.repo.root)
        const restore = fixture.concurrentPath ? simulateConcurrentChanges(fixture.concurrentPath) : () => {}
        let result: LocalCaptureResult
        try { result = await capture(fixture) } finally { restore() }
        expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
        expect(readMarkers(fixture.repo)).toEqual([])
        if (state === "unmerged") expect(result).toEqual({ ok: false, reason: "unmerged-index", paths: ["file.txt"] })
        else if (state === "concurrent") expect(result).toEqual({ ok: false, reason: "local-state-unsupported", detail: "concurrent-modification", paths: ["file.txt"] })
        else expect(result.ok).toBe(true)
        for (const call of shim.readGitCalls()) {
          expect(call.env.GIT_INDEX_FILE).not.toBe(join(fixture.repo.root, ".git", "index"))
          expect(call.argv).not.toContain("index.sparse=false")
          expect(call.argv).not.toContain("status")
          expect<string | undefined>(call.env.XDG_CACHE_HOME).toBe(fixture.env.XDG_CACHE_HOME)
        }
      })
    } finally { shim.cleanup(); fixture.cleanup() }
  }, 15_000)

  test("clean trees match HEAD and review-state-only edits do not affect identity or dirtiness", async () => {
    const fixture = createLocalState("clean")
    try { await withLocalEnvironment(fixture.env, async () => {
      const before = await capture(fixture)
      fs.mkdirSync(join(fixture.repo.root, ".corvus", "tasks", "feature", "reviews", "local-feature"), { recursive: true })
      fs.writeFileSync(join(fixture.repo.root, ".corvus", "tasks", "feature", "reviews", "local-feature", "review.json"), "state\n")
      const after = await capture(fixture)
      expect(before.ok && after.ok).toBe(true)
      if (!before.ok || !after.ok) throw new Error("Expected snapshots")
      expect(before.index_tree).toBe(before.head_tree); expect(before.worktree_tree).toBe(before.head_tree)
      expect(before.base_tree).toBe(before.head_tree)
      expect(after.snapshot.id).toBe(before.snapshot.id); expect(after.dirty).toBe(false)
      commitFiles(fixture.repo, { ".corvus/reviews/local-feature/tracked.json": "state\n" }, "corvus(review-state): saved review")
      const tracked = await capture(fixture)
      expect(tracked.ok && tracked.dirty).toBe(false)
      fs.writeFileSync(join(fixture.repo.root, ".corvus", "tasks", "feature", "requirements.md"), "requirements\n")
      const planning = await capture(fixture)
      expect(planning.ok && planning.dirty).toBe(true)
    }) } finally { fixture.cleanup() }
  }, 15_000)

  test("staged and disk content yield three distinct same-HEAD identities stable under mtime changes", async () => {
    const ids: string[] = [], heads: string[] = []
    for (const state of ["staged-original-disk", "unstaged", "staged-and-disk"] as const) {
      const fixture = createLocalState(state)
      try { await withLocalEnvironment(fixture.env, async () => {
        const before = await capture(fixture); makeStatDirty(join(fixture.repo.root, "file.txt")); const after = await capture(fixture)
        expect(before.ok && after.ok).toBe(true)
        if (!before.ok || !after.ok) throw new Error("Expected snapshots")
        expect(before.snapshot.id).toBe(after.snapshot.id)
        expect(before.views_differ).toBe(state !== "staged-and-disk")
        expect(before.dirty).toBe(true); ids.push(before.snapshot.id); heads.push(before.observed_head)
      }) } finally { fixture.cleanup() }
    }
    expect(new Set(ids).size).toBe(3); expect(new Set(heads).size).toBe(1)
  }, 15_000)

  test.each(["sparse", "sparse-index", "split"] as const)("captures present disk content and eligible untracked files with %s", async state => {
    const fixture = createLocalState(state)
    try { await withLocalEnvironment(fixture.env, async () => {
      const before = fingerprintRepository(fixture.repo.root)
      const result = await capture(fixture, async snapshot => {
        const runner = createGitRunner()
        if (state === "split") expect((await runner.read(snapshot.store.read, ["cat-file", "blob", `${snapshot.worktree_tree}:file.txt`])).toString()).toBe("B\n")
        else {
          expect((await runner.read(snapshot.store.read, ["cat-file", "blob", `${snapshot.worktree_tree}:outside/b.txt`])).toString()).toBe("present modified sparse bytes\n")
          expect((await runner.read(snapshot.store.read, ["cat-file", "blob", `${snapshot.worktree_tree}:outside/new.txt`])).toString()).toBe("sparse untracked bytes\n")
          expect(snapshot.disclosures).toContainEqual({ kind: "skip-worktree-present-on-disk", paths: ["outside/b.txt"] })
        }
      })
      expect(result.ok).toBe(true); expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
    }) } finally { fixture.cleanup() }
  })

  test.each(["crlf-attributes", "crlf-config", "ignored", "global-ignore"] as const)("does not mark a clean %s checkout dirty", async state => {
    const fixture = createLocalState(state)
    try { await withLocalEnvironment(fixture.env, async () => { const result = await capture(fixture); expect(result.ok && result.dirty).toBe(false); expect(result.ok && result.untracked).toBe(0) }) }
    finally { fixture.cleanup() }
  })

  test.each([
    ["fifo", "special-file"], ["nested", "nested-repository-or-submodule"], ["submodule", "nested-repository-or-submodule"],
    ["intent-to-add", "intent-to-add"], ["filter", "filter-unverified"], ["assume-unchanged", "assume-unchanged"],
  ] as const)("discloses %s content limitations", async (state, kind) => {
    const fixture = createLocalState(state)
    try { await withLocalEnvironment(fixture.env, async () => { const result = await capture(fixture); expect(result.ok).toBe(true); if (result.ok) expect(result.disclosures.some(item => item.kind === kind)).toBe(true) }) }
    finally { fixture.cleanup() }
  })

  test("symlink entries contain link text and never the outside target bytes", async () => {
    const fixture = createLocalState("symlink")
    try { await withLocalEnvironment(fixture.env, async () => {
      await capture(fixture, async snapshot => {
        for (const path of ["file.txt", "new-link"]) {
          const bytes = await createGitRunner().read(snapshot.store.read, ["cat-file", "blob", `${snapshot.worktree_tree}:${path}`])
          expect(bytes.equals(fs.readlinkSync(join(fixture.repo.root, path), { encoding: "buffer" }))).toBe(true)
          expect(bytes.toString()).not.toContain("never read")
        }
      })
    }) } finally { fixture.cleanup() }
  })

  test("unmerged indexes are refused before any Git process is dispatched", async () => {
    const fixture = createLocalState("unmerged")
    try { await withLocalEnvironment(fixture.env, async () => {
      const result = await withEphemeralRunArea(fixture.repo.root, area => captureLocalSnapshot({ repoRoot: fixture.repo.root, area, runner: createGitRunner({ exec: async () => { throw new Error("Unexpected Git process") } }) }))
      expect(result).toEqual({ ok: false, reason: "unmerged-index", paths: ["file.txt"] })
    }) } finally { fixture.cleanup() }
  })

  test.each(["deleted", "executable", "intent-to-add", "assume-unchanged"] as const)("represents the %s disk state rather than trusting index stat flags", async state => {
    const fixture = createLocalState(state)
    try { await withLocalEnvironment(fixture.env, async () => {
      await capture(fixture, async snapshot => {
        const runner = createGitRunner(), entries = (await runner.read(snapshot.store.read, ["ls-tree", "-r", snapshot.worktree_tree])).toString()
        expect(snapshot.dirty).toBe(true)
        if (state === "deleted") expect(entries).not.toContain("file.txt")
        if (state === "executable") expect(entries).toContain("100755 blob")
        if (state === "intent-to-add") {
          expect(snapshot.index_tree).toBe(snapshot.head_tree)
          expect((await runner.read(snapshot.store.read, ["cat-file", "blob", `${snapshot.worktree_tree}:intent.txt`])).toString()).toBe("intent\n")
        }
        if (state === "assume-unchanged") expect((await runner.read(snapshot.store.read, ["cat-file", "blob", `${snapshot.worktree_tree}:file.txt`])).toString()).toBe("B\n")
      })
    }) } finally { fixture.cleanup() }
  })

  test("filtered tracked paths keep the index version while filtered untracked paths are captured raw", async () => {
    const fixture = createLocalState("filter")
    try { await withLocalEnvironment(fixture.env, async () => {
      fs.writeFileSync(join(fixture.repo.root, "filtered-new.txt"), "raw\r\n")
      await capture(fixture, async snapshot => {
        const runner = createGitRunner()
        expect((await runner.read(snapshot.store.read, ["cat-file", "blob", `${snapshot.worktree_tree}:file.txt`])).toString()).toBe("A\n")
        expect((await runner.read(snapshot.store.read, ["cat-file", "blob", `${snapshot.worktree_tree}:filtered-new.txt`])).toString()).toBe("raw\r\n")
      })
      expect(readMarkers(fixture.repo)).toEqual([])
    }) } finally { fixture.cleanup() }
  })

  test("uses the default global ignore and effective global text conversion settings", async () => {
    const fixture = createLocalState("global-ignore")
    try { await withLocalEnvironment(fixture.env, async () => {
      fs.unlinkSync(join(fixture.repo.root, "global-ignored.txt"))
      fs.writeFileSync(join(fixture.env.HOME!, ".gitconfig"), "[core]\n autocrlf = true\n eol = crlf\n")
      fs.writeFileSync(join(fixture.repo.root, "default-ignored.txt"), "not evidence\n")
      fs.writeFileSync(join(fixture.repo.root, "file.txt"), "A\r\n")
      const snapshot = await capture(fixture)
      expect(snapshot.ok && snapshot.dirty).toBe(false); expect(snapshot.ok && snapshot.untracked).toBe(0)
    }) } finally { fixture.cleanup() }
  })

  test("case and normalization mismatches are disclosed instead of guessing an index-path match", async () => {
    const fixture = createLocalState("clean")
    try { await withLocalEnvironment(fixture.env, async () => {
      fs.renameSync(join(fixture.repo.root, "file.txt"), join(fixture.repo.root, "FILE.txt"))
      const before = fingerprintRepository(fixture.repo.root), snapshot = await capture(fixture)
      expect(snapshot.ok).toBe(true)
      if (snapshot.ok) expect(snapshot.disclosures).toContainEqual({ kind: "case-or-normalization-mismatch", paths: ["file.txt"] })
      expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
    }) } finally { fixture.cleanup() }
  })

  test("submodules record their readable HEAD as a gitlink without including nested dirty files", async () => {
    const fixture = createLocalState("submodule")
    try { await withLocalEnvironment(fixture.env, async () => {
      const head = fixture.repo.git(["-C", "sub", "rev-parse", "HEAD"]).toString().trim()
      await capture(fixture, async snapshot => {
        const tree = (await createGitRunner().read(snapshot.store.read, ["ls-tree", "-r", snapshot.worktree_tree])).toString()
        expect(tree).toContain(`160000 commit ${head}\tsub`); expect(tree).not.toContain("sub/file.txt")
      })
    }) } finally { fixture.cleanup() }
  })

  test("merge-base ambiguity is an explicit patch gap without discarding the frozen views", async () => {
    const fixture = createLocalState("clean")
    try { await withLocalEnvironment(fixture.env, async () => {
      const runner = createGitRunner(), original = runner.run
      runner.run = async (profile, args, io) => args[0] === "merge-base"
        ? { code: 0, stdout: Buffer.from(`${"a".repeat(40)}\n${"b".repeat(40)}\n`), stderr: "", argv: args }
        : original(profile, args, io)
      const result = await withEphemeralRunArea(fixture.repo.root, area => captureLocalSnapshot({ repoRoot: fixture.repo.root, area, runner }))
      expect(result).toMatchObject({ ok: true, merge_base: null, merge_base_source: null, base_tree: null, patch_unavailable: "multiple-merge-bases", dirty: false })
    }) } finally { fixture.cleanup() }
  })

  test.each(["clean", "sparse-index"] as const)("requires supported Git options and fsmonitor disabling before capturing a %s index", async state => {
    for (const { version, supported } of [
      { version: "2.29.0", supported: false }, { version: "2.31.0", supported: false },
      { version: "2.32.0", supported: false }, { version: "2.34.1", supported: false },
      { version: "2.34.999", supported: false }, { version: "2.35.0", supported: false },
      { version: "2.35.1", supported: false }, { version: "2.36.0", supported: true },
      { version: "2.36.1", supported: true }, { version: "3.0.0", supported: true },
    ]) {
      const fixture = createLocalState(state)
      try { await withLocalEnvironment(fixture.env, async () => {
        const before = fingerprintRepository(fixture.repo.root), calls: string[][] = []
        const runner = createGitRunner({ exec: async (argv, options) => {
          calls.push(argv)
          if (argv.at(-1) === "--version") return { code: 0, stdout: Buffer.from(`git version ${version}\n`), stderr: "" }
          if (!supported) throw new Error("Unsupported Git must stop before capture")
          const result = spawnSync("git", argv, { cwd: options.cwd, env: options.env, input: options.inputFile ? fs.readFileSync(options.inputFile) : options.input, timeout: options.timeoutMs, maxBuffer: options.maxBytes })
          if (result.error) throw result.error
          return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr.toString("utf8") }
        } })
        const result = await withEphemeralRunArea(fixture.repo.root, area => captureLocalSnapshot({ repoRoot: fixture.repo.root, area, runner }))
        if (supported) {
          expect(result.ok).toBe(true)
          expect(calls.some(args => args.includes("ls-files") && args.includes("--sparse"))).toBe(true)
        } else {
          expect(result).toEqual({ ok: false, reason: "git-unsupported" }); expect(calls).toHaveLength(1)
        }
        expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
        expect(readMarkers(fixture.repo)).toEqual([])
      }) } finally { fixture.cleanup() }
    }
  }, 15_000)

  test("linked sparse checkouts use their own sparse patterns and preserve both repositories", async () => {
    const fixture = createLocalState("clean")
    const { createLinkedWorktree } = await import("./fixtures/review-repo-preservation")
    let linked: ReturnType<typeof createLinkedWorktree> | undefined
    try { await withLocalEnvironment(fixture.env, async () => {
      fixture.repo.git(["sparse-checkout", "init", "--cone", "--sparse-index"])
      fixture.repo.git(["sparse-checkout", "set", "outside"])
      linked = createLinkedWorktree(fixture.repo)
      linked.git(["sparse-checkout", "init", "--cone", "--sparse-index"]); linked.git(["sparse-checkout", "set", "inside"])
      fs.mkdirSync(join(linked.root, "outside"), { recursive: true })
      fs.writeFileSync(join(linked.root, "outside", "b.txt"), "present linked bytes\n")
      fs.writeFileSync(join(linked.root, "outside", "new.txt"), "untracked linked bytes\n")
      const mainBefore = fingerprintRepository(fixture.repo.root), linkedBefore = fingerprintRepository(linked.root)
      await withEphemeralRunArea(fixture.repo.root, async area => {
        const runner = createGitRunner(), snapshot = await captureLocalSnapshot({ repoRoot: linked!.root, area, runner })
        expect(snapshot.ok).toBe(true)
        if (!snapshot.ok) throw new Error("Expected a snapshot")
        expect((await runner.read(snapshot.store.read, ["cat-file", "blob", `${snapshot.worktree_tree}:outside/b.txt`])).toString()).toBe("present linked bytes\n")
        expect((await runner.read(snapshot.store.read, ["cat-file", "blob", `${snapshot.worktree_tree}:outside/new.txt`])).toString()).toBe("untracked linked bytes\n")
      })
      expect(diffFingerprints(mainBefore, fingerprintRepository(fixture.repo.root))).toEqual([])
      expect(diffFingerprints(linkedBefore, fingerprintRepository(linked.root))).toEqual([])
    }) } finally { linked?.cleanup(); fixture.cleanup() }
  })

  test.each(["clean", "split", "sparse-index", "filter"] as const)("reuses a supplied store for sequential and concurrent %s captures without leftover scratch", async state => {
    const fixture = createLocalState(state), shim = createRecordingGit(join(dirname(fixture.repo.root), "shim"))
    try { await withLocalEnvironment({ ...fixture.env, PATH: shim.env.PATH }, async () => {
      const before = fingerprintRepository(fixture.repo.root)
      await withEphemeralRunArea(fixture.repo.root, async area => {
        const runner = createGitRunner(), store = await initEvidenceStore(area, runner, { commonDir: join(fixture.repo.root, ".git") })
        const entries = fs.readdirSync(area.root).sort(), callCount = shim.readGitCalls().length
        const take = () => captureLocalSnapshot({ repoRoot: fixture.repo.root, area, runner, store })
        const sequential = [await take(), await take()], concurrent = await Promise.all([take(), take()])
        const results = [...sequential, ...concurrent]
        expect(results.every(result => result.ok)).toBe(true)
        const snapshots = results.map(result => { if (!result.ok) throw new Error("Expected a snapshot"); expect(result.store).toBe(store); return result.snapshot })
        for (const snapshot of snapshots) expect(snapshot).toEqual(snapshots[0])
        expect(fs.readdirSync(area.root).sort()).toEqual(entries)
        expect(fs.readdirSync(store.gitDir).filter(name => name.startsWith("index.") || name.startsWith("sharedindex."))).toEqual([])
        expect(shim.readGitCalls().slice(callCount).some(call => call.argv.includes("init") && call.argv.includes(store.gitDir))).toBe(false)
      })
      expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
      expect(readMarkers(fixture.repo)).toEqual([])
    }) } finally { shim.cleanup(); fixture.cleanup() }
  }, 15_000)

  test("a store returned by an initial capture can be supplied to a later capture", async () => {
    const fixture = createLocalState("unstaged")
    try { await withLocalEnvironment(fixture.env, async () => {
      await withEphemeralRunArea(fixture.repo.root, async area => {
        const runner = createGitRunner(), first = await captureLocalSnapshot({ repoRoot: fixture.repo.root, area, runner })
        if (!first.ok) throw new Error("Expected a snapshot")
        const second = await captureLocalSnapshot({ repoRoot: fixture.repo.root, area, runner, store: first.store })
        expect(second.ok).toBe(true)
        if (second.ok) expect(second.snapshot).toEqual(first.snapshot)
        expect(fs.readdirSync(area.root).filter(name => name.startsWith("local-"))).toEqual([])
      })
    }) } finally { fixture.cleanup() }
  })

  test("scratch directories are removed after a frozen-read failure", async () => {
    const fixture = createLocalState("concurrent")
    try { await withLocalEnvironment(fixture.env, async () => {
      const before = fingerprintRepository(fixture.repo.root)
      await withEphemeralRunArea(fixture.repo.root, async area => {
        const runner = createGitRunner(), store = await initEvidenceStore(area, runner, { commonDir: join(fixture.repo.root, ".git") })
        const entries = fs.readdirSync(area.root).sort(), restore = simulateConcurrentChanges(fixture.concurrentPath!)
        try {
          expect(await captureLocalSnapshot({ repoRoot: fixture.repo.root, area, runner, store })).toEqual({ ok: false, reason: "local-state-unsupported", detail: "concurrent-modification", paths: ["file.txt"] })
        } finally { restore() }
        expect(fs.readdirSync(area.root).sort()).toEqual(entries)
      })
      expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
    }) } finally { fixture.cleanup() }
  })

  test("scratch directories are removed when setup fails immediately after creation", async () => {
    const fixture = createLocalState("clean")
    try { await withLocalEnvironment(fixture.env, async () => {
      await withEphemeralRunArea(fixture.repo.root, async area => {
        const entries = fs.readdirSync(area.root).sort(), mutable = require("node:fs") as typeof fs, chmod = mutable.chmodSync
        mutable.chmodSync = ((path, mode) => {
          if (String(path).startsWith(join(area.root, "local-"))) throw new Error("Scratch setup failed")
          return chmod(path, mode)
        }) as typeof fs.chmodSync
        try {
          const runner = createGitRunner({ exec: async () => { throw new Error("Unexpected Git process") } })
          expect(await captureLocalSnapshot({ repoRoot: fixture.repo.root, area, runner })).toEqual({ ok: false, reason: "local-state-unsupported", detail: "capture-failed" })
        } finally { mutable.chmodSync = chmod }
        expect(fs.readdirSync(area.root).sort()).toEqual(entries)
      })
    }) } finally { fixture.cleanup() }
  })

  test("an explicit base does not require origin HEAD, main or master", async () => {
    const fixture = createLocalState("clean")
    try { await withLocalEnvironment(fixture.env, async () => {
      const head = fixture.repo.git(["rev-parse", "HEAD"]).toString().trim()
      fixture.repo.git(["branch", "-m", "feature"])
      const before = fingerprintRepository(fixture.repo.root), calls: string[][] = []
      const runner = createGitRunner({ exec: async (argv, options) => {
        calls.push(argv)
        const result = spawnSync("git", argv, { cwd: options.cwd, env: options.env, input: options.inputFile ? fs.readFileSync(options.inputFile) : options.input, timeout: options.timeoutMs, maxBuffer: options.maxBytes })
        if (result.error) throw result.error
        return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr.toString("utf8") }
      } })
      const result = await withEphemeralRunArea(fixture.repo.root, area => captureLocalSnapshot({ repoRoot: fixture.repo.root, base: "HEAD", area, runner }))
      expect(result).toMatchObject({ ok: true, requested_base: head, default_branch: "HEAD", dirty: false })
      expect(calls.some(args => args.includes("show-ref") || args.includes("refs/remotes/origin/HEAD") && args.includes("symbolic-ref"))).toBe(false)
      expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
    }) } finally { fixture.cleanup() }
  })

  test.each(["main", "master", "origin"] as const)("an explicit base preserves the existing %s default-branch display", async kind => {
    const fixture = createLocalState("clean")
    try { await withLocalEnvironment(fixture.env, async () => {
      if (kind === "master") fixture.repo.git(["branch", "-m", "master"])
      if (kind === "origin") {
        fixture.repo.git(["update-ref", "refs/remotes/origin/trunk", "HEAD"])
        fixture.repo.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"])
      }
      const result = await withEphemeralRunArea(fixture.repo.root, area => captureLocalSnapshot({ repoRoot: fixture.repo.root, base: "HEAD", area, runner: createGitRunner() }))
      expect(result).toMatchObject({ ok: true, default_branch: kind === "origin" ? "trunk" : kind })
    }) } finally { fixture.cleanup() }
  })

  test("snapshot commits are deterministic across calls and areas without copying or timestamp-refreshing the source parent", async () => {
    const fixture = createLocalState("unstaged")
    try { await withLocalEnvironment(fixture.env, async () => {
      const before = fingerprintRepository(fixture.repo.root), commits: string[] = []
      for (let i = 0; i < 2; i++) await withEphemeralRunArea(fixture.repo.root, async area => {
        const runner = createGitRunner(), snapshot = await captureLocalSnapshot({ repoRoot: fixture.repo.root, area, runner })
        if (!snapshot.ok) throw new Error("Expected a snapshot")
        const input = { runner, store: snapshot.store, head: snapshot.observed_head, worktree_tree: snapshot.worktree_tree }
        const commit = await localSnapshotCommit(input)
        expect(await localSnapshotCommit(input)).toBe(commit)
        const content = (await runner.read(snapshot.store.read, ["cat-file", "commit", commit])).toString("utf8")
        expect(content).toBe(`tree ${snapshot.worktree_tree}\nparent ${snapshot.observed_head}\nauthor Corvus <snapshot@corvus.invalid> 946684800 +0000\ncommitter Corvus <snapshot@corvus.invalid> 946684800 +0000\n\nCorvus local snapshot\n`)
        const parentPath = join(snapshot.store.write.objectDirectory!, snapshot.observed_head.slice(0, 2), snapshot.observed_head.slice(2))
        expect(fs.existsSync(parentPath)).toBe(false)
        expect(await localSnapshotCommit({ ...input, worktree_tree: snapshot.head_tree })).not.toBe(commit)
        commits.push(commit)
      })
      expect(commits[0]).toBe(commits[1])
      expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
    }) } finally { fixture.cleanup() }
  })

  test("committed review records are excluded consistently from the base, index, disk and HEAD trees", async () => {
    const fixture = createLocalState("committed-review-state")
    try { await withLocalEnvironment(fixture.env, async () => {
      const before = fingerprintRepository(fixture.repo.root)
      await capture(fixture, async snapshot => {
        expect(snapshot.base_tree).not.toBeNull()
        expect<string | null>(snapshot.index_tree).toBe(snapshot.base_tree); expect<string | null>(snapshot.worktree_tree).toBe(snapshot.base_tree); expect<string | null>(snapshot.head_tree).toBe(snapshot.base_tree)
        expect(snapshot.dirty).toBe(false); expect(snapshot.ahead).toBe(1); expect(snapshot.untracked).toBe(0)
        const runner = createGitRunner(), names = (await runner.read(snapshot.store.read, ["diff", "--name-only", "-z", snapshot.base_tree!, snapshot.worktree_tree, "--"])).toString()
        expect(names).toBe("")
        const basePaths = (await runner.read(snapshot.store.read, ["ls-tree", "-r", "--name-only", snapshot.base_tree!])).toString()
        for (const path of COMMITTED_REVIEW_PATHS) expect(basePaths).not.toContain(path)
      })
      expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
      fs.writeFileSync(join(fixture.repo.root, "file.txt"), "B\n")
      const modified = fingerprintRepository(fixture.repo.root)
      await capture(fixture, async snapshot => {
        const names = await createGitRunner().read(snapshot.store.read, ["diff", "--name-only", "-z", snapshot.base_tree!, snapshot.worktree_tree, "--"])
        expect(names.toString()).toBe("file.txt\0")
      })
      expect(diffFingerprints(modified, fingerprintRepository(fixture.repo.root))).toEqual([])
    }) } finally { fixture.cleanup() }
  })

  test.each(["clean", "split", "sparse", "sparse-index"] as const)("selects a preservation-safe listing mode for a hostile %s index", async state => {
    const fixture = createLocalState(state)
    try { await withLocalEnvironment({ ...hostileEnvironment(fixture.repo), HOME: fixture.env.HOME, XDG_CONFIG_HOME: fixture.env.XDG_CONFIG_HOME, XDG_CACHE_HOME: fixture.env.XDG_CACHE_HOME }, async () => {
      const before = fingerprintRepository(fixture.repo.root), workTrees: string[] = []
      const runner = createGitRunner({ exec: async (argv, options) => {
        if (argv.includes("ls-files") && argv.includes("-o")) workTrees.push(options.env.GIT_WORK_TREE!)
        const result = spawnSync("git", argv, { cwd: options.cwd, env: options.env, input: options.inputFile ? fs.readFileSync(options.inputFile) : options.input, timeout: options.timeoutMs, maxBuffer: options.maxBytes })
        if (result.error) throw result.error
        return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr.toString("utf8") }
      } })
      expect((await withEphemeralRunArea(fixture.repo.root, area => captureLocalSnapshot({ repoRoot: fixture.repo.root, area, runner }))).ok).toBe(true)
      expect(workTrees).toHaveLength(1)
      if (state === "sparse-index") expect(workTrees[0]).not.toBe(fixture.repo.root)
      else expect(workTrees[0]).toBe(fixture.repo.root)
      expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
      expect(readMarkers(fixture.repo)).toEqual([])
    }) } finally { fixture.cleanup() }
  })

  test.each(["clean", "sparse-index"] as const)("does not create placeholders for wholly ignored directories with a %s index", async state => {
    const fixture = createLocalState(state)
    try { await withLocalEnvironment(fixture.env, async () => {
      if (state === "clean") populateIgnoredTree(fixture.repo, 2000, 20)
      else {
        fs.writeFileSync(join(fixture.repo.root, ".gitignore"), "ignored/\n")
        fs.mkdirSync(join(fixture.repo.root, "ignored"))
        for (let i = 0; i < 2000; i++) fs.writeFileSync(join(fixture.repo.root, "ignored", `${i}.txt`), "ignored\n")
      }
      const before = fingerprintRepository(fixture.repo.root), mutable = require("node:fs") as typeof fs, write = mutable.writeFileSync, paths: string[] = []
      mutable.writeFileSync = ((path, data, options) => {
        if (String(path).includes("/disk/")) paths.push(String(path))
        return write(path, data, options)
      }) as typeof fs.writeFileSync
      let result: LocalCaptureResult
      try { result = await capture(fixture) } finally { mutable.writeFileSync = write }
      expect(result.ok).toBe(true); expect(paths.length).toBeLessThan(20)
      expect(paths.some(path => path.includes("/disk/ignored/"))).toBe(false)
      expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
    }) } finally { fixture.cleanup() }
  })

  test("an expired enumeration deadline returns a failure rather than a partial snapshot", async () => {
    const fixture = createLocalState("sparse-index")
    try { await withLocalEnvironment(fixture.env, async () => {
      const runner = createGitRunner(); runner.remainingMs = () => 0
      const result = await withEphemeralRunArea(fixture.repo.root, area => captureLocalSnapshot({ repoRoot: fixture.repo.root, area, runner }))
      expect(result).toEqual({ ok: false, reason: "local-state-unsupported", detail: "listing-deadline" })
    }) } finally { fixture.cleanup() }
  })

  test("directory listings are reused only within one capture and case checks remain fresh across captures", async () => {
    const fixture = createLocalState("clean")
    try { await withLocalEnvironment(fixture.env, async () => {
      commitFiles(fixture.repo, Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`bulk/file-${String(i).padStart(4, "0")}.txt`, "contents\n"])))
      const directory = join(fixture.repo.root, "bulk"), mutable = require("node:fs") as typeof fs, read = mutable.readdirSync
      const before = fingerprintRepository(fixture.repo.root)
      let listings = 0
      mutable.readdirSync = ((...args: Parameters<typeof fs.readdirSync>) => {
        if (String(args[0]) === directory) listings++
        return Reflect.apply(read, fs, args)
      }) as typeof fs.readdirSync
      try {
        const first = await capture(fixture)
        expect(first).toMatchObject({ ok: true, dirty: false })
        expect(listings).toBe(1)
        expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
        fs.renameSync(join(directory, "file-0000.txt"), join(directory, "FILE-0000.txt"))
        listings = 0
        const second = await capture(fixture)
        expect(second).toMatchObject({ ok: true, dirty: true })
        if (!second.ok) throw new Error("Expected snapshot")
        expect(second.disclosures).toContainEqual({ kind: "case-or-normalization-mismatch", paths: ["bulk/file-0000.txt"] })
        expect(listings).toBe(1)
      } finally { mutable.readdirSync = read }
    }) } finally { fixture.cleanup() }
  }, 15_000)

  test("directory changes invalidate a capture-local listing rather than publishing stale names", async () => {
    const fixture = createLocalState("clean")
    try { await withLocalEnvironment(fixture.env, async () => {
      commitFiles(fixture.repo, { "bulk/a.txt": "A\n", "bulk/b.txt": "B\n" })
      const mutable = require("node:fs") as typeof fs, open = mutable.openSync
      let changed = false
      mutable.openSync = ((...args: Parameters<typeof fs.openSync>) => {
        const fd = open(...args)
        if (!changed && String(args[0]) === join(fixture.repo.root, "bulk/a.txt")) {
          changed = true; fs.writeFileSync(join(fixture.repo.root, "bulk/new.txt"), "concurrent\n")
        }
        return fd
      }) as typeof fs.openSync
      try { expect(await capture(fixture)).toMatchObject({ ok: false, reason: "local-state-unsupported", detail: "concurrent-modification", paths: ["bulk"] }) }
      finally { mutable.openSync = open }
    }) } finally { fixture.cleanup() }
  })

  test.each(["file", "dangling", "directory", "loop"] as const)("global ignore symlinks preserve the %s target outcome", async kind => {
    const fixture = createLocalState("clean")
    try { await withLocalEnvironment(fixture.env, async () => {
      const link = join(fixture.env.HOME!, "ignore-link"), target = join(fixture.env.HOME!, "ignore-target")
      if (kind === "file") fs.writeFileSync(target, "ignored.txt\n")
      if (kind === "directory") fs.mkdirSync(target)
      if (kind === "loop") fs.symlinkSync(link, target)
      fs.symlinkSync(target, link)
      fs.writeFileSync(join(fixture.env.HOME!, ".gitconfig"), `[core]\n excludesFile = ${JSON.stringify(link)}\n`)
      fs.writeFileSync(join(fixture.repo.root, "ignored.txt"), "not reviewed\n")
      const before = fingerprintRepository(fixture.repo.root), result = await capture(fixture)
      if (kind === "file") expect(result).toMatchObject({ ok: true, dirty: false, untracked: 0, disclosures: [] })
      else expect(result).toMatchObject({ ok: false, reason: "local-state-unsupported", detail: "unsupported-administration-file" })
      await withEphemeralRunArea(fixture.repo.root, async area => {
        const runner = createGitRunner(), head = fixture.repo.git(["rev-parse", "HEAD"]).toString().trim()
        const profile = localLiveProfile({ repoRoot: fixture.repo.root, head, area, runner })
        if (kind === "file") {
          const live = await profile
          expect((await runner.read(live.profile, ["ls-files", "-o", "--exclude-standard", "-z"])).toString()).toBe("")
        } else await expect(profile).rejects.toMatchObject({ reason: "local-state-unsupported", detail: "unsupported-administration-file" })
      })
      expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
    }) } finally { fixture.cleanup() }
  })

  test.each(["ignored", "visible", "tracked", "attributes"] as const)("special-file disclosure respects %s eligibility", async kind => {
    const fixture = createLocalState("clean")
    try { await withLocalEnvironment(fixture.env, async () => {
      const path = kind === "tracked" ? "file.txt" : kind === "attributes" ? ".gitattributes" : "pipe"
      commitFiles(fixture.repo, { ".gitignore": kind === "visible" ? "other\n" : `${path}\n` })
      if (kind === "tracked") fs.unlinkSync(join(fixture.repo.root, path))
      expect(spawnSync("mkfifo", [join(fixture.repo.root, path)]).status).toBe(0)
      const before = fingerprintRepository(fixture.repo.root), result = await capture(fixture)
      expect(result).toMatchObject({ ok: true, dirty: kind !== "ignored" })
      if (!result.ok) throw new Error("Expected snapshot")
      if (kind === "ignored") expect(result.disclosures).toEqual([])
      else expect(result.disclosures).toContainEqual({ kind: "special-file", paths: [path] })
      expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
    }) } finally { fixture.cleanup() }
  })

  test("symbolic global ignore targets are size-checked before opening", async () => {
    const fixture = createLocalState("clean")
    try { await withLocalEnvironment(fixture.env, async () => {
      const target = join(fixture.env.HOME!, "ignore-target"), link = join(fixture.env.HOME!, "ignore-link")
      fs.writeFileSync(target, "ignored.txt\n"); fs.truncateSync(target, LOCAL_FILE_MAX_BYTES + 1)
      fs.symlinkSync(target, link)
      fs.writeFileSync(join(fixture.env.HOME!, ".gitconfig"), `[core]\n excludesFile = ${JSON.stringify(link)}\n`)
      const mutable = require("node:fs") as typeof fs, open = mutable.openSync
      let opens = 0
      mutable.openSync = ((...args: Parameters<typeof fs.openSync>) => {
        if (String(args[0]) === target) opens++
        return open(...args)
      }) as typeof fs.openSync
      try {
        expect(await capture(fixture)).toMatchObject({ ok: false, reason: "local-state-unsupported", detail: "file-too-large" })
        expect(opens).toBe(0)
      } finally { mutable.openSync = open }
    }) } finally { fixture.cleanup() }
  })

  test.each(["filter", "fifo", "nested", "submodule"] as const)("unverified %s content makes the snapshot dirty even when an index entry is retained", async state => {
    const fixture = createLocalState(state)
    try { await withLocalEnvironment(fixture.env, async () => {
      if (state === "filter") {
        fs.writeFileSync(join(fixture.repo.root, ".gitattributes"), "file.txt filter=preservation\n")
        fixture.repo.git(["-c", "filter.preservation.required=false", "-c", "filter.preservation.process=", "-c", "filter.preservation.clean=", "add", ".gitattributes"])
        fixture.repo.git(["commit", "-m", "Track attributes"])
      }
      const result = await capture(fixture)
      expect(result).toMatchObject({ ok: true, dirty: true })
      if (!result.ok) throw new Error("Expected snapshot")
      expect(result.disclosures.some(item => item.paths?.length)).toBe(true)
      expect(readMarkers(fixture.repo)).toEqual([])
    }) } finally { fixture.cleanup() }
  })

  test.each(["intent-to-add", "assume-unchanged", "sparse"] as const)("verified %s flags are informational rather than unverified disk content", async state => {
    const fixture = createLocalState(state)
    try { await withLocalEnvironment(fixture.env, async () => {
      if (state === "intent-to-add") fs.unlinkSync(join(fixture.repo.root, "intent.txt"))
      else if (state === "assume-unchanged") fs.writeFileSync(join(fixture.repo.root, "file.txt"), "A\n")
      else {
        fs.writeFileSync(join(fixture.repo.root, "outside/b.txt"), "outside\n")
        fs.unlinkSync(join(fixture.repo.root, "outside/new.txt"))
      }
      const result = await capture(fixture)
      expect(result).toMatchObject({ ok: true, dirty: false })
      expect(result.ok && result.disclosures.length).toBeGreaterThan(0)
    }) } finally { fixture.cleanup() }
  })

  test("symlinked parents are disclosed without following their files or mislabelling them as case mismatches", async () => {
    const fixture = createLocalState("clean")
    try { await withLocalEnvironment(fixture.env, async () => {
      const moved = join(dirname(fixture.repo.root), "moved-inside")
      fs.renameSync(join(fixture.repo.root, "inside"), moved)
      fs.symlinkSync(moved, join(fixture.repo.root, "inside"))
      const before = fingerprintRepository(fixture.repo.root), result = await capture(fixture)
      expect(result).toMatchObject({ ok: true, dirty: true })
      if (!result.ok) throw new Error("Expected snapshot")
      expect(result.disclosures).toContainEqual({ kind: "symlinked-parent", paths: ["inside/a.txt"] })
      expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
    }) } finally { fixture.cleanup() }
  })

  test("disclosure paths are capped and the omitted count remains visible", async () => {
    const fixture = createLocalState("clean")
    try { await withLocalEnvironment(fixture.env, async () => {
      const count = LOCAL_DISCLOSURE_MAX_PATHS + 5
      commitFiles(fixture.repo, Object.fromEntries(Array.from({ length: count }, (_, i) => [`filtered-${i}`, "original\n"])))
      commitFiles(fixture.repo, { ".gitattributes": "filtered-* filter=unavailable\n" })
      const result = await capture(fixture)
      if (!result.ok) throw new Error("Expected snapshot")
      expect(result.dirty).toBe(true)
      const item = result.disclosures.find(item => item.kind === "filter-unverified")!
      expect(item.paths).toHaveLength(LOCAL_DISCLOSURE_MAX_PATHS)
      expect(item.paths_truncated).toBe(5)
    }) } finally { fixture.cleanup() }
  })

  test.each(["unchanged", "changed", "untracked"] as const)("streams an oversized %s file with bounded read buffers and explicit unavailable disk paths", async state => {
    const fixture = createLocalState("clean")
    try { await withLocalEnvironment(fixture.env, async () => {
      const name = "large.dat", path = join(fixture.repo.root, name), fd = fs.openSync(path, "w")
      fs.ftruncateSync(fd, LOCAL_FILE_MAX_BYTES + 1); fs.closeSync(fd)
      if (state !== "untracked") { fixture.repo.git(["add", name]); fixture.repo.git(["commit", "-m", "Add large file"]) }
      if (state === "changed") { const fd = fs.openSync(path, "r+"); fs.writeSync(fd, Buffer.from("changed"), 0, 7, 0); fs.closeSync(fd) }
      const before = fingerprintRepository(fixture.repo.root), mutable = require("node:fs") as typeof fs, read = mutable.readSync
      let maxReadBuffer = 0, readBytes = 0
      mutable.readSync = ((fd, buffer, ...args) => {
        const stat = fs.fstatSync(fd)
        const length = Reflect.apply(read, fs, [fd, buffer, ...args])
        if (stat.size === LOCAL_FILE_MAX_BYTES + 1) { maxReadBuffer = Math.max(maxReadBuffer, buffer.byteLength); readBytes += length }
        return length
      }) as typeof fs.readSync
      let result: LocalCaptureResult
      try { result = await capture(fixture) } finally { mutable.readSync = read }
      expect(result).toMatchObject({ ok: true, dirty: state !== "unchanged" })
      if (!result.ok) throw new Error("Expected snapshot")
      expect(readBytes).toBe(LOCAL_FILE_MAX_BYTES + 1)
      expect(maxReadBuffer).toBeLessThanOrEqual(LOCAL_READ_CHUNK_BYTES)
      const disclosure = result.disclosures.find(item => item.kind === "file-too-large")
      if (state === "unchanged") { expect(disclosure).toBeUndefined(); expect(result.worktree_tree).toBe(result.index_tree) }
      else expect(disclosure).toEqual({ kind: "file-too-large", paths: [name] })
      expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
    }) } finally { fixture.cleanup() }
  }, 15_000)

  test("a deadline expiring between file chunks aborts without publishing a partial tree", async () => {
    const fixture = createLocalState("clean")
    try { await withLocalEnvironment(fixture.env, async () => {
      const fd = fs.openSync(join(fixture.repo.root, "large.dat"), "w")
      fs.ftruncateSync(fd, LOCAL_READ_CHUNK_BYTES * 3); fs.closeSync(fd)
      const runner = createGitRunner(), remaining = runner.remainingMs, mutable = require("node:fs") as typeof fs, read = mutable.readSync
      let expired = false, bytes = 0
      runner.remainingMs = () => expired ? 0 : remaining()
      mutable.readSync = ((fd, buffer, ...args) => {
        const length = Reflect.apply(read, fs, [fd, buffer, ...args])
        if (fs.fstatSync(fd).size === LOCAL_READ_CHUNK_BYTES * 3) { bytes += length; expired = true }
        return length
      }) as typeof fs.readSync
      try {
        const result = await withEphemeralRunArea(fixture.repo.root, area => captureLocalSnapshot({ repoRoot: fixture.repo.root, area, runner }))
        expect(result).toEqual({ ok: false, reason: "local-state-unsupported", detail: "listing-deadline" })
        expect(bytes).toBe(LOCAL_READ_CHUNK_BYTES)
      } finally { mutable.readSync = read }
    }) } finally { fixture.cleanup() }
  })

  test.each(["false", "no", "off", "0", "FALSE", "true", "yes", "on", "1", ""])("interprets core.filemode=%s using Git boolean semantics", async value => {
    const fixture = createLocalState("clean")
    try { await withLocalEnvironment(fixture.env, async () => {
      fixture.repo.git(["config", "core.filemode", value]); fs.chmodSync(join(fixture.repo.root, "file.txt"), 0o755)
      const result = await capture(fixture)
      expect(result).toMatchObject({ ok: true, dirty: !["false", "no", "off", "0", "FALSE", ""].includes(value) })
    }) } finally { fixture.cleanup() }
  })

  test("shallow boundaries that create extra merge bases report unverifiable history", async () => {
    const fixture = createBoundaryHistory()
    try {
      const before = fingerprintRepository(fixture.repo.root)
      const result = await withEphemeralRunArea(fixture.repo.root, area => captureLocalSnapshot({ repoRoot: fixture.repo.root, base: fixture.base, area, runner: createGitRunner() }))
      expect(result).toMatchObject({ ok: true, patch_unavailable: "history-shallow", merge_base: null })
      expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
    } finally { fixture.cleanup() }
  })
})
