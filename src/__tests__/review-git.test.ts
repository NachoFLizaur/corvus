import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import {
  CANONICAL_DIFF_CONFIG, CANONICAL_DIFF_FLAGS, GIT_FLOOR, GIT_MAX_BYTES, HARDENED_CONFIG,
  GitFailure, checkGitFloor, createGitRunner, gitEnvironment, mergeBaseOutcome, type GitExec,
} from "../review-git"
import {
  commitFiles, createFixtureRepository, createRecordingGit, createShallowClone, withTemporaryDirectory,
} from "./fixtures/review-repo-preservation"
import { createBoundaryHistory } from "./fixtures/review-shallow-history"

const success = (stdout = Buffer.alloc(0)) => ({ code: 0, stdout, stderr: "" })

describe("Git execution controls", () => {
  test("scrubs inherited Git settings without losing caller environment", () => {
    const env = gitEnvironment({ PATH: "caller-path", HOME: "caller-home", XDG_CACHE_HOME: "caller-cache", HARNESS_SENTINEL: "present", GIT_DIR: "hostile", GIT_CONFIG_COUNT: "9", GIT_DIFF_OPTS: "hostile", LC_ALL: "other" })
    expect(env).toMatchObject({ PATH: "caller-path", HOME: "caller-home", XDG_CACHE_HOME: "caller-cache", HARNESS_SENTINEL: "present", LC_ALL: "C" })
    expect(env.GIT_DIR).toBeUndefined()
    expect(env.GIT_CONFIG_COUNT).toBeUndefined()
    expect(env.GIT_DIFF_OPTS).toBeUndefined()
    expect(env).toMatchObject({ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_ATTR_NOSYSTEM: "1" })
  })

  test("places hardened configuration before profile configuration and command arguments", async () => {
    let call: { argv: string[]; options: Parameters<GitExec>[1] } | undefined
    const runner = createGitRunner({ env: { PATH: "caller", SENTINEL: "kept", GIT_DIR: "discarded" }, exec: async (argv, options) => {
      call = { argv, options }
      return success(Buffer.from([0, 255, 10]))
    } })
    const input = Buffer.from("input")
    const result = await runner.run({ cwd: "store", gitDir: "git-dir", workTree: "tree", indexFile: "index", objectDirectory: "objects", alternates: ["other:objects", "more objects"], config: [["diff.renames", "true"]], env: { GIT_AUTHOR_NAME: "Writer", GIT_OPTIONAL_LOCKS: "1", PROFILE_SENTINEL: "added" } }, ["cat-file", "blob", "object"], { input, maxBytes: 50 })
    expect(call!.argv).toEqual(["--no-pager", ...HARDENED_CONFIG.flatMap(([key, value]) => ["-c", `${key}=${value}`]), "-c", "diff.renames=true", "cat-file", "blob", "object"])
    expect(call!.options).toMatchObject({ cwd: "store", input, maxBytes: 50, env: { PATH: "caller", SENTINEL: "kept", GIT_DIR: "git-dir", GIT_WORK_TREE: "tree", GIT_INDEX_FILE: "index", GIT_OBJECT_DIRECTORY: "objects", GIT_ALTERNATE_OBJECT_DIRECTORIES: '"other:objects":"more objects"', GIT_AUTHOR_NAME: "Writer", GIT_OPTIONAL_LOCKS: "0", PROFILE_SENTINEL: "added" } })
    expect(result.stdout).toEqual(Buffer.from([0, 255, 10]))
    expect(result.argv).toEqual(call!.argv)
    expect(HARDENED_CONFIG.map(([key]) => key)).not.toContain("index.sparse")
    expect(HARDENED_CONFIG.map(([key]) => key)).not.toContain("core.splitIndex")
    expect(HARDENED_CONFIG.map(([key]) => key)).not.toContain("core.sparseCheckout")
  })

  test("resolves every Git process through the caller PATH", async () => {
    await withTemporaryDirectory(async directory => {
      const recording = createRecordingGit(join(directory, "bin")), sink = join(directory, "version")
      const runner = createGitRunner({ env: { ...recording.env, XDG_CACHE_HOME: directory, RECORDING_SENTINEL: "present", GIT_EXEC_PATH: "ignored" } })
      await runner.run({ cwd: directory }, ["--version"])
      await runner.read({ cwd: directory }, ["--version"])
      await runner.stream({ cwd: directory }, ["--version"], { path: sink, ceilingBytes: 1024 })
      const fakeGit = join(directory, "absolute-git"), marker = join(directory, "absolute-marker")
      fs.writeFileSync(fakeGit, `#!/bin/sh\nprintf invoked > '${marker}'\n`, { mode: 0o700 })
      expect((await runner.run({ cwd: directory }, [fakeGit])).code).not.toBe(0)
      expect(fs.existsSync(marker)).toBe(false)
      const calls = recording.readGitCalls()
      expect(calls).toHaveLength(4)
      expect(calls.every(call => call.argv[0] === "--no-pager" && call.envNames.includes("RECORDING_SENTINEL") && call.env.XDG_CACHE_HOME === directory && !call.envNames.includes("GIT_EXEC_PATH"))).toBe(true)
      expect(calls.every(call => !call.argv.includes(recording.gitPath))).toBe(true)
    })
  })

  test("uses one deadline rather than granting a new budget to each command", async () => {
    const budgets: number[] = []
    const runner = createGitRunner({ timeoutMs: 1000, exec: async (_, options) => { budgets.push(options.timeoutMs); return success() } })
    await runner.run({ cwd: "." }, ["--version"])
    await new Promise(resolve => setTimeout(resolve, 15))
    await runner.run({ cwd: "." }, ["--version"])
    expect(budgets[1]).toBeLessThan(budgets[0])
    const expired = createGitRunner({ timeoutMs: 1, exec: async () => { throw new Error("must not execute") } })
    await new Promise(resolve => setTimeout(resolve, 10))
    await expect(expired.run({ cwd: "." }, ["--version"])).rejects.toMatchObject({ reason: "timeout" })
    expect(expired.remainingMs()).toBe(0)
  })

  test("kills an overdue process and reports output limits explicitly", async () => {
    await withTemporaryDirectory(async directory => {
      const bin = join(directory, "bin")
      fs.mkdirSync(bin)
      fs.writeFileSync(join(bin, "git"), "#!/bin/sh\nexec sleep 5\n", { mode: 0o700 })
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` }
      await expect(createGitRunner({ env, timeoutMs: 20 }).run({ cwd: directory }, ["--version"])).rejects.toMatchObject({ reason: "timeout" })
      fs.writeFileSync(join(bin, "git"), "#!/bin/sh\nprintf 'too much output'\n", { mode: 0o700 })
      await expect(createGitRunner({ env }).run({ cwd: directory }, ["--version"], { maxBytes: 3 })).rejects.toMatchObject({ reason: "output-limit" })
    })
    const runner = createGitRunner({ exec: async () => success(Buffer.alloc(10)) })
    await expect(runner.run({ cwd: "." }, [], { maxBytes: 9 })).rejects.toMatchObject({ reason: "output-limit" })
  })

  test("bounds stderr independently of binary output", async () => {
    const runner = createGitRunner({ exec: async () => ({ ...success(), stderr: "x".repeat(1024 * 1024 + 1) }) })
    await expect(runner.run({ cwd: "." }, [])).rejects.toMatchObject({ reason: "output-limit" })
  })

  test("returns nonzero results from run and throws structured failures from read", async () => {
    const runner = createGitRunner({ exec: async () => ({ code: 128, stdout: Buffer.alloc(0), stderr: "missing object" }) })
    expect((await runner.run({ cwd: "." }, ["cat-file", "-e", "missing"])).code).toBe(128)
    try { await runner.read({ cwd: "." }, ["cat-file", "-e", "missing"]); throw new Error("Expected failure") }
    catch (error) {
      expect(error).toBeInstanceOf(GitFailure)
      expect(error).toMatchObject({ reason: "git-failed", stderr: "missing object" })
      expect((error as GitFailure).argv).toContain("cat-file")
    }
  })

  test("streams exact binary bytes into a private new file and hashes them", async () => {
    const repo = createFixtureRepository({ files: { "binary.dat": Buffer.from([0, 255, 13, 10, 128]) } })
    try {
      const oid = repo.git(["rev-parse", "HEAD:binary.dat"]).toString().trim()
      await withTemporaryDirectory(async directory => {
        const sink = join(directory, "blob"), runner = createGitRunner()
        const result = await runner.stream({ cwd: repo.root }, ["cat-file", "blob", oid], { path: sink, ceilingBytes: 5 })
        const bytes = Buffer.from([0, 255, 13, 10, 128])
        expect(result).toMatchObject({ code: 0, bytes: 5, exceeded: false, sha256: createHash("sha256").update(bytes).digest("hex") })
        expect(fs.readFileSync(sink)).toEqual(bytes)
        expect(fs.statSync(sink).mode & 0o777).toBe(0o600)
        await expect(runner.stream({ cwd: repo.root }, ["cat-file", "blob", oid], { path: sink, ceilingBytes: 5 })).rejects.toThrow()
        const partial = join(directory, "partial")
        expect((await runner.stream({ cwd: repo.root }, ["cat-file", "blob", oid], { path: partial, ceilingBytes: 4 })).exceeded).toBe(true)
        expect(fs.existsSync(partial)).toBe(false)
      })
    } finally { repo.cleanup() }
  })

  test("removes partial streams from injected execution and on execution errors", async () => {
    await withTemporaryDirectory(async directory => {
      const path = join(directory, "output")
      const runner = createGitRunner({ exec: async () => success(Buffer.from("long output")) })
      expect((await runner.stream({ cwd: directory }, [], { path, ceilingBytes: 2 })).exceeded).toBe(true)
      expect(fs.existsSync(path)).toBe(false)
      const failing = createGitRunner({ exec: async () => { throw new Error("cancelled") } })
      await expect(failing.stream({ cwd: directory }, [], { path, ceilingBytes: 2 })).rejects.toThrow("cancelled")
      expect(fs.existsSync(path)).toBe(false)
    })
  })

  test("clamps buffered and streamed output requests to the hard byte ceiling", async () => {
    await withTemporaryDirectory(async directory => {
      const limits: number[] = [], path = join(directory, "bounded")
      const runner = createGitRunner({ exec: async (_, options) => {
        limits.push(options.maxBytes)
        return success(Buffer.alloc(GIT_MAX_BYTES + 1))
      } })
      expect((await runner.stream({ cwd: directory }, [], { path, ceilingBytes: Number.MAX_SAFE_INTEGER })).exceeded).toBe(true)
      expect(fs.existsSync(path)).toBe(false)
      await expect(runner.read({ cwd: directory }, [], { maxBytes: Number.MAX_SAFE_INTEGER })).rejects.toMatchObject({ reason: "output-limit" })
      expect(limits).toEqual([GIT_MAX_BYTES, GIT_MAX_BYTES])
    })
  })

  test("feeds a frozen file to Git through stdin without a whole-file input buffer", async () => {
    await withTemporaryDirectory(async directory => {
      const path = join(directory, "frozen"), bytes = Buffer.from("frozen\r\nbytes\n")
      fs.writeFileSync(path, bytes)
      const expected = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex")
      expect((await createGitRunner().read({ cwd: directory }, ["hash-object", "--no-filters", "--stdin"], { inputFile: path, maxBytes: 64 })).toString().trim()).toBe(expected)
    })
  })

  test("publishes the fixed canonical diff profile without choosing output format or context", () => {
    expect(CANONICAL_DIFF_CONFIG).toEqual([["core.bigFileThreshold", "512m"], ["diff.suppressBlankEmpty", "false"], ["core.quotePath", "true"]])
    expect(CANONICAL_DIFF_FLAGS).toEqual(["--no-ext-diff", "--no-textconv", "--no-color", "--diff-algorithm=myers", "--indent-heuristic", "--inter-hunk-context=0", "-M50%", "-l2000", "--no-relative", "--src-prefix=a/", "--dst-prefix=b/", "--full-index", "--no-abbrev", "-O/dev/null", "--ignore-submodules=none", "--submodule=short"])
  })
})

describe("Git version compatibility", () => {
  for (const [text, ok, version] of [
    ["git version 2.28.9\n", false, "2.28.9"], ["git version 2.29.0\n", true, "2.29.0"],
    ["git version 2.50.1 (Apple Git-155)\n", true, "2.50.1"], ["git version 3.0.0.windows.1\n", true, "3.0.0"],
    ["unexpected\n", false, undefined],
  ] as const) test(`classifies version output ${text.trim()}`, async () => {
    const runner = createGitRunner({ exec: async () => success(Buffer.from(text)) })
    expect(await checkGitFloor(runner, ".")).toEqual(ok ? { ok: true, version } : { ok: false, reason: "git-unsupported", ...(version ? { version } : {}) })
    expect(GIT_FLOOR).toEqual([2, 29, 0])
  })
})

describe("merge base classification", () => {
  test("requires the sole merge base and does not silently select a criss-cross ancestor", async () => {
    const repo = createFixtureRepository()
    try {
      const root = repo.git(["rev-parse", "HEAD"]).toString().trim(), tree = repo.git(["rev-parse", "HEAD^{tree}"]).toString().trim()
      const commit = (...parents: string[]) => repo.git(["commit-tree", tree, ...parents.flatMap(parent => ["-p", parent])], { input: "history\n" }).toString().trim()
      const a = commit(root), b = commit(root, a), left = commit(a, b), right = commit(b, a)
      const runner = createGitRunner(), profile = { cwd: repo.root }
      expect(await mergeBaseOutcome(runner, profile, root, a)).toEqual({ ok: true, merge_base: root })
      const independent = repo.git(["commit-tree", tree, "-p", root], { input: "other\n" }).toString().trim()
      const crossA = commit(a, independent), crossB = commit(independent, a)
      expect(await mergeBaseOutcome(runner, profile, crossA, crossB)).toEqual({ ok: false, reason: "multiple-merge-bases" })
      expect(await mergeBaseOutcome(runner, profile, left, right)).toEqual({ ok: true, merge_base: b })
    } finally { repo.cleanup() }
  })

  test("distinguishes unrelated histories and missing objects", async () => {
    const repo = createFixtureRepository()
    try {
      const head = repo.git(["rev-parse", "HEAD"]).toString().trim(), tree = repo.git(["rev-parse", "HEAD^{tree}"]).toString().trim()
      const other = repo.git(["commit-tree", tree], { input: "separate root\n" }).toString().trim()
      const runner = createGitRunner(), profile = { cwd: repo.root }
      expect(await mergeBaseOutcome(runner, profile, head, other)).toEqual({ ok: false, reason: "unrelated-histories" })
      expect(await mergeBaseOutcome(runner, profile, head, "f".repeat(40))).toEqual({ ok: false, reason: "objects-unavailable" })
    } finally { repo.cleanup() }
  })

  test("reports a shallow boundary when visible commits have no common ancestor", async () => {
    const source = createFixtureRepository()
    let shallow: ReturnType<typeof createShallowClone> | undefined
    try {
      commitFiles(source, { "file.txt": "next\n" })
      shallow = createShallowClone(source)
      const head = shallow.git(["rev-parse", "HEAD"]).toString().trim(), tree = shallow.git(["rev-parse", "HEAD^{tree}"]).toString().trim()
      const separate = shallow.git(["commit-tree", tree], { input: "separate root\n" }).toString().trim()
      expect(await mergeBaseOutcome(createGitRunner(), { cwd: shallow.root }, head, separate)).toEqual({ ok: false, reason: "history-shallow" })
    } finally { shallow?.cleanup(); source.cleanup() }
  })

  test("a shallow boundary that hides ancestry takes precedence over apparent multiple bases", async () => {
    const fixture = createBoundaryHistory()
    try {
      expect(await mergeBaseOutcome(createGitRunner(), { cwd: fixture.source.root }, fixture.base, fixture.head)).toEqual({ ok: true, merge_base: fixture.b })
      expect(fixture.repo.git(["merge-base", "--all", fixture.base, fixture.head]).toString().trim().split("\n")).toHaveLength(2)
      expect(await mergeBaseOutcome(createGitRunner(), { cwd: fixture.repo.root }, fixture.base, fixture.head)).toEqual({ ok: false, reason: "history-shallow" })
    } finally { fixture.cleanup() }
  })

  test("a single shallow base is accepted only when no visible root remains outside its ancestors", async () => {
    const repo = createFixtureRepository()
    try {
      const root = repo.git(["rev-parse", "HEAD"]).toString().trim(), tree = repo.git(["rev-parse", "HEAD^{tree}"]).toString().trim()
      const commit = (message: string, ...parents: string[]) => repo.git(["commit-tree", tree, ...parents.flatMap(parent => ["-p", parent])], { input: message }).toString().trim()
      const a = commit("common", root), hidden = commit("boundary", root), left = commit("left", a, hidden), right = commit("right", a)
      fs.writeFileSync(join(repo.root, ".git", "shallow"), `${hidden}\n`)
      const runner = createGitRunner(), profile = { cwd: repo.root }
      expect(repo.git(["merge-base", "--all", left, right]).toString().trim()).toBe(a)
      expect(await mergeBaseOutcome(runner, profile, left, right)).toEqual({ ok: false, reason: "history-shallow" })
      expect(await mergeBaseOutcome(runner, profile, a, right)).toEqual({ ok: true, merge_base: a })
    } finally { repo.cleanup() }
  })
})
