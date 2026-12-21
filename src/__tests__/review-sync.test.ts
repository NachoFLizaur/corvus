import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { files, local } from "../review-pr"
import { createSyncExecutor, pull, push, resolve, type PushInput, type SyncExec, type SyncExecResult, type SyncPr } from "../review-sync"
import { REVIEW_LOCATION_ARGS } from "../review-state-root"

const PR: SyncPr = { owner: "example", name: "project", number: 42, isCrossRepository: false }
const ROOT = ".corvus/tasks/feature/reviews/pr42"
const BRANCH = "feature"
const STATE_BYTES = "Review state\n"
const REFUSAL = { synced: false, reason: "isolated-sync-unavailable", git_calls: 0 }
type Fixture = {
  workspace: string; head: string; calls: string[][]; exec: SyncExec
  git(cwd: string, ...args: string[]): string
  runGit(cwd: string, args: string[]): SyncExecResult
  write(cwd: string, path: string, bytes: string): void
}

function assertAllowed(argv: string[]): void {
  expect(argv[0]).toBe("git")
  const args = argv.slice(1)
  if (args[0] === "rev-parse") expect(args).toEqual(REVIEW_LOCATION_ARGS)
  else if (args.length === 1) expect(args).toEqual(["remote"])
  else {
    expect(args.slice(0, 4)).toEqual(["remote", "get-url", "--push", "--all"])
    expect(args).toHaveLength(5)
    expect(args[4]).toMatch(/^(origin|github)$/)
  }
}

async function withRepo(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const directory = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "corvus-review-sync-")))
  const workspace = join(directory, "workspace"), origin = join(directory, "origin.git")
  const calls: string[][] = []
  const env = {
    PATH: process.env.PATH, HOME: directory, XDG_CONFIG_HOME: directory, LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(directory, "gitconfig"),
    GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true",
  }
  const runGit = (cwd: string, args: string[]): SyncExecResult => {
    expect(cwd === directory || cwd.startsWith(directory + "/")).toBe(true)
    const result = Bun.spawnSync(["git", ...args], { cwd, env })
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
  }
  const git = (cwd: string, ...args: string[]): string => {
    const result = runGit(cwd, args)
    expect(result.code, `${JSON.stringify(args)}\n${result.stderr}`).toBe(0)
    return result.stdout.trim()
  }
  const write = (cwd: string, path: string, bytes: string) => {
    const target = join(cwd, path)
    fs.mkdirSync(dirname(target), { recursive: true })
    fs.writeFileSync(target, bytes)
  }
  const exec: SyncExec = async (argv, options) => {
    assertAllowed(argv)
    expect(options.cwd).toBe(workspace)
    calls.push([...argv])
    return runGit(options.cwd, argv.slice(1))
  }
  try {
    fs.writeFileSync(env.GIT_CONFIG_GLOBAL, "")
    git(directory, "init", "--bare", "--initial-branch=main", origin)
    git(directory, "clone", origin, workspace)
    git(workspace, "config", "user.name", "Fixture Author")
    git(workspace, "config", "user.email", "fixture@example.invalid")
    git(workspace, "config", "commit.gpgsign", "false")
    write(workspace, "product.txt", "Base product\n")
    git(workspace, "add", "--", "product.txt")
    git(workspace, "commit", "-m", "Initial product")
    git(workspace, "checkout", "-b", BRANCH)
    write(workspace, "product.txt", "Feature product\n")
    git(workspace, "add", "--", "product.txt")
    git(workspace, "commit", "-m", "Product change")
    const head = git(workspace, "rev-parse", "HEAD")
    await run({ workspace, head, calls, exec, git, runGit, write })
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

const pushInput = (f: Fixture): PushInput => ({ cwd: f.workspace, root: ROOT, head_sha: f.head, pr: PR, branch: BRANCH })

describe("review sync layout", () => {
  test.each([
    { names: [".corvus/tasks/feature/PLAN.md", ".corvus/tasks/feature/DISCOVERY.md"], root: ROOT, task: "feature" },
    { names: ["product.txt"], root: ".corvus/reviews/pr42", task: null },
    { names: [".corvus/tasks/feature/PLAN.md", ".corvus/tasks/other/PLAN.md"], root: ".corvus/reviews/pr42", task: null },
  ])("resolves the changed-task inventory $names", row => withRepo(async f => {
    expect(await resolve({ cwd: f.workspace, pr: PR, changed_files: [...row.names] }, { exec: f.exec }))
      .toEqual({ ok: true, root: row.root, state_directory: f.workspace, task: row.task, remote: "origin", git_calls: 3 })
    expect(fs.existsSync(join(f.workspace, ".corvus"))).toBe(false)
  }))

  test("resolves LOCAL branch slugs under both layouts and detects legacy state without writing", () => withRepo(async f => {
    const pr = { name: "project", number: null, branch: "feat/x y@z" } as const
    const legacy_root = ".corvus/reviews/local__project__feat-x-y-z"
    f.write(f.workspace, `${legacy_root}/input.md`, STATE_BYTES)
    for (const task of [null, "feature"]) {
      const root = `.corvus/${task ? `tasks/${task}/` : ""}reviews/local-feat-x-y-z`
      expect(await resolve({ cwd: f.workspace, pr, changed_files: task ? [`.corvus/tasks/${task}/PLAN.md`] : [] }, { exec: f.exec }))
        .toEqual({ ok: true, root, state_directory: f.workspace, task, legacy_root, remote: "origin", git_calls: 1 })
      expect(fs.existsSync(join(f.workspace, root))).toBe(false)
    }
    expect(fs.readFileSync(join(f.workspace, legacy_root, "input.md"), "utf8")).toBe(STATE_BYTES)
  }))

  test("matches GitHub push URLs, not fetch URLs, and keeps PR legacy roots read-only", () => withRepo(async f => {
    f.git(f.workspace, "remote", "add", "github", "https://github.com/example/project.git")
    f.git(f.workspace, "remote", "set-url", "--push", "github", "READ_ONLY_SENTINEL")
    const legacy_root = ".corvus/reviews/example__project__pr42"
    f.write(f.workspace, `${legacy_root}/input.md`, STATE_BYTES)
    const input = { cwd: f.workspace, pr: PR, changed_files: [] }
    expect(await resolve(input, { exec: f.exec })).toMatchObject({ ok: true, remote: "origin", legacy_root })
    for (const url of ["git@github.com:Example/Project.git", "ssh://git@github.com/example/project.git", "https://github.com/example/project"]) {
      f.git(f.workspace, "remote", "set-url", "--push", "github", url)
      expect(await resolve(input, { exec: f.exec })).toMatchObject({ ok: true, remote: "github", legacy_root })
    }
    expect(fs.readdirSync(join(f.workspace, ".corvus/reviews"))).toEqual(["example__project__pr42"])
    expect(fs.readFileSync(join(f.workspace, legacy_root, "input.md"), "utf8")).toBe(STATE_BYTES)
  }))

  test("composes unfiltered names-only PR files into the task-scoped root while review files stay filtered", () => withRepo(async f => {
    const inventory = ["product.txt", ".corvus/tasks/feature/PLAN.md"].map(filename => ({ filename, status: "modified", additions: 1, deletions: 0, patch: "+source" }))
    const exec = async () => ({ code: 0, stdout: JSON.stringify(inventory), stderr: "" })
    const input = { owner: "example", name: "project", pr: 42, paginate: true } as const
    const result = await files({ ...input, include_corvus: true, names_only: true }, { exec })
    expect(result).toMatchObject({ ok: true, files: inventory.map(item => item.filename), excluded_corvus: 0 })
    if (!result.ok) throw new Error("Expected a complete inventory")
    expect(await resolve({ cwd: f.workspace, pr: PR, changed_files: result.files as string[] }, { exec: f.exec }))
      .toMatchObject({ ok: true, root: ROOT, task: "feature" })
    expect(await files(input, { exec })).toMatchObject({ ok: true, excluded_corvus: 1, files: [{ ...inventory[0], has_patch: true }] })
  }))

  test("local inventory retains task and committed review records while namespace commits preserve code identity", () => withRepo(async f => {
    const taskRecord = ".corvus/tasks/feature/PLAN.md", reviewRecord = `${ROOT}/review.md`
    f.write(f.workspace, taskRecord, "Task memory\n")
    f.git(f.workspace, "add", "--", taskRecord)
    f.git(f.workspace, "commit", "-m", "corvus(review-state): update task memory")
    const codeHead = f.git(f.workspace, "rev-parse", "HEAD")
    const calls: string[][] = []
    const { withLocalEnvironment } = await import("./fixtures/review-local-states")
    const readLocal = (base?: string) => withLocalEnvironment({ ...process.env, HOME: dirname(f.workspace), XDG_CONFIG_HOME: dirname(f.workspace), XDG_CACHE_HOME: join(dirname(f.workspace), "cache") }, () => local({ cwd: f.workspace, ...(base ? { base } : {}) }, { exec: async (argv, options) => {
      calls.push(argv)
      expect(argv[0]).toBe("git")
      expect(options?.cwd).toBe(f.workspace)
      return f.runGit(f.workspace, argv.slice(1))
    } }))
    expect(await readLocal()).toMatchObject({ ok: true, head_sha: codeHead, code_head: codeHead })
    for (let round = 1; round <= 2; round++) {
      f.write(f.workspace, reviewRecord, `Review round ${round}\n`)
      f.git(f.workspace, "add", "--", reviewRecord)
      f.git(f.workspace, "commit", "-m", `corvus(review-state): pr42 @ ${codeHead.slice(0, 7)} [skip ci]`)
    }
    const result = await readLocal()
    expect(result).toMatchObject({ ok: true, head_sha: f.git(f.workspace, "rev-parse", "HEAD"), code_head: codeHead,
      changed_files: [taskRecord, reviewRecord, "product.txt"], excluded_corvus: 2 })
    if (!result.ok) throw new Error("Expected local changes")
    expect(result.diff).toContain("Feature product")
    expect(result.diff).not.toContain(".corvus/")
    const reviewOnly = await readLocal(codeHead)
    expect(reviewOnly).toMatchObject({ ok: true, changed_files: [reviewRecord], excluded_corvus: 1, dirty: false, stat: "", diff: "" })
    if (!reviewOnly.ok) throw new Error("Expected a layout inventory")
    expect(await resolve({ cwd: f.workspace, pr: PR, changed_files: reviewOnly.changed_files }, { exec: f.exec })).toMatchObject({ ok: true, root: ROOT, task: "feature" })
    for (const argv of calls) expect(argv.slice(-2)).toEqual(["rev-parse", "--show-toplevel"])
  }))
})

describe("review sync refusal", () => {
  test("pull and push refuse valid inputs before any Git call in a normal repository", () => withRepo(async f => {
    expect(await pull({ cwd: f.workspace, branch: BRANCH }, { exec: f.exec })).toEqual(REFUSAL)
    for (const root of [".corvus/reviews/pr42", ROOT, ".corvus/tasks/.light/reviews/pr42"]) {
      expect(await push({ ...pushInput(f), root }, { exec: f.exec })).toEqual(REFUSAL)
    }
    expect(await push({ ...pushInput(f), pr: { ...PR, isCrossRepository: true } }, { exec: f.exec })).toEqual(REFUSAL)
    expect(await push({ ...pushInput(f), root: ".corvus/reviews/local-feature", pr: { name: "project", number: null, branch: BRANCH } }, { exec: f.exec })).toEqual(REFUSAL)
    expect(f.calls).toEqual([])
  }))

  test("the executor refuses uniformly regardless of caller and accepts a default cwd", () => withRepo(async f => {
    const execute = createSyncExecutor({ cwd: f.workspace, exec: f.exec })
    for (const caller of [undefined, "corvus-review", "corvus-review-auto", "corvus-review-light", "unknown"]) {
      expect(JSON.parse(await execute({ op: "pull", branch: BRANCH, remote: "publish" }, caller))).toEqual(REFUSAL)
      expect(JSON.parse(await execute({ op: "push", ...pushInput(f), remote: "publish" }, caller))).toEqual(REFUSAL)
    }
    expect(f.calls).toEqual([])
  }))

  test("argument errors precede refusal without spawning Git", () => withRepo(async f => {
    const execute = createSyncExecutor({ cwd: f.workspace, exec: f.exec })
    const valid = { branch: BRANCH, remote: "origin" }
    const rows: { args: Record<string, unknown>; reason: string }[] = [
      { args: { force: true }, reason: "invalid-arguments" },
      ...["relative", "", 1, "bad\npath"].map(cwd => ({ args: { cwd }, reason: "invalid-cwd" })),
      ...["--force", "origin/other", "origin\n", ""].map(remote => ({ args: { remote }, reason: "invalid-ref" })),
      ...[undefined, 1, "-option", "two words", "line\n", "tab\t", "nul\0"].map(branch => ({ args: { branch }, reason: "invalid-ref" })),
      ...["", "/feature", "feature/", ".hidden", "feature/.hidden", "a..b", "a//b", "a.lock", "a.lock/b", "a.", "a@{b", "a:b", "a?b", "a*b", "a[b", "a\\b", "a~b", "a^b"].map(branch => ({ args: { branch }, reason: "invalid-branch" })),
    ]
    for (const { args, reason } of rows) {
      for (const op of ["pull", "push"]) {
        expect(JSON.parse(await execute({ ...(op === "push" ? pushInput(f) : valid), op, ...args })))
          .toEqual({ synced: false, reason, git_calls: 0 })
      }
    }
    for (const args of [
      { root: ".corvus/reviews/example__project__pr42" }, { root: ".corvus/reviews/pr43" },
      { root: ".corvus/tasks/../reviews/pr42" }, { root: ".corvus/tasks/./reviews/pr42" }, { root: `${ROOT}/` },
      { root: join(f.workspace, ROOT) },
    ]) expect(JSON.parse(await execute({ op: "push", ...pushInput(f), ...args }))).toEqual({ synced: false, reason: "invalid-root", git_calls: 0 })
    for (const args of [{ root: undefined }, { head_sha: "invalid" }, { head_sha: "A".repeat(40) }]) {
      expect(JSON.parse(await execute({ op: "push", ...pushInput(f), ...args }))).toEqual({ synced: false, reason: "invalid-arguments", git_calls: 0 })
    }
    for (const pr of [{ ...PR, number: 0 }, { ...PR, owner: "-owner" }, { ...PR, name: ".." }, { ...PR, isCrossRepository: "false" }, { ...PR, extra: true }]) {
      expect(JSON.parse(await execute({ op: "push", ...pushInput(f), pr }))).toEqual({ synced: false, reason: "invalid-pr", git_calls: 0 })
    }
    for (const timeoutMs of [0, -1, 1.5, NaN, Infinity, 2_147_483_648]) {
      expect(await pull({ branch: BRANCH }, { cwd: f.workspace, exec: f.exec, timeoutMs })).toEqual({ synced: false, reason: "invalid-timeout", git_calls: 0 })
      expect(await push(pushInput(f), { exec: f.exec, timeoutMs })).toEqual({ synced: false, reason: "invalid-timeout", git_calls: 0 })
    }
    expect(f.calls).toEqual([])
  }))

  test("accessors and non-plain controls are rejected before evaluation", () => withRepo(async f => {
    const execute = createSyncExecutor({ cwd: f.workspace, exec: f.exec })
    const accessor = { op: "pull", get branch() { throw new Error("Accessor evaluated") } }
    for (const input of [null, [], new Date(), accessor, { op: "pull", branch: BRANCH, [Symbol("control")]: true }]) {
      expect(JSON.parse(await execute(input))).toEqual({ synced: false, reason: "invalid-arguments", git_calls: 0 })
    }
    expect(f.calls).toEqual([])
  }))
})
