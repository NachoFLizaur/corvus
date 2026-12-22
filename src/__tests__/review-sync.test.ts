import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { files, local } from "../review-pr"
import { createSyncExecutor, resolve, type PushInput, type SyncExec, type SyncExecResult, type SyncPr } from "../review-sync"
import { REVIEW_LOCATION_ARGS } from "../review-state-root"
import { withLocalEnvironment } from "./fixtures/review-local-states"

const PR: SyncPr = { owner: "example", name: "project", number: 42, isCrossRepository: false }
const ROOT = ".corvus/tasks/feature/reviews/pr42"
const BRANCH = "feature"
const STATE_BYTES = "Review state\n"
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
    for (let round = 1; round <= 2; round++) {
      f.write(f.workspace, reviewRecord, `Review round ${round}\n`)
      f.git(f.workspace, "add", "--", reviewRecord)
      f.git(f.workspace, "commit", "-m", `corvus(review-state): pr42 @ ${codeHead.slice(0, 7)} [skip ci]`)
    }
    const home = dirname(f.workspace)
    const result = await withLocalEnvironment({ ...process.env, HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: join(home, "cache") }, () => local({ cwd: f.workspace }))
    expect(result).toMatchObject({ ok: true, head_sha: f.git(f.workspace, "rev-parse", "HEAD"), code_head: codeHead,
      changed_files: [taskRecord, reviewRecord, "product.txt"], excluded_corvus: 2 })
    if (!result.ok) throw new Error("Expected local changes")
    expect(result.diff).toContain("Feature product")
    expect(result.diff).not.toContain(".corvus/")
  }))
})

describe("review sync refusal", () => {
  test("argument errors precede refusal without spawning Git", () => withRepo(async f => {
    const execute = createSyncExecutor({ cwd: f.workspace, exec: f.exec })
    const rows: { args: Record<string, unknown>; reason: string }[] = [
      { args: { force: true }, reason: "invalid-arguments" }, { args: { cwd: "relative" }, reason: "invalid-cwd" },
      { args: { remote: "--force" }, reason: "invalid-ref" }, { args: { branch: "-option" }, reason: "invalid-ref" },
      ...["feature/.hidden", "a..b", "a.lock", "a@{b", "a:b"].map(branch => ({ args: { branch }, reason: "invalid-branch" })),
    ]
    for (const { args, reason } of rows) for (const op of ["pull", "push"]) {
      const valid = op === "push" ? pushInput(f) : { branch: BRANCH }
      expect(JSON.parse(await execute({ ...valid, op, ...args }))).toEqual({ synced: false, reason, git_calls: 0 })
    }
    for (const [args, reason] of [
      [{ root: ".corvus/reviews/example__project__pr42" }, "invalid-root"], [{ root: ".corvus/tasks/../reviews/pr42" }, "invalid-root"],
      [{ root: join(f.workspace, ROOT) }, "invalid-root"], [{ head_sha: "invalid" }, "invalid-arguments"], [{ pr: { ...PR, number: 0 } }, "invalid-pr"],
    ] as const) expect(JSON.parse(await execute({ op: "push", ...pushInput(f), ...args }))).toEqual({ synced: false, reason, git_calls: 0 })
    const accessor = { op: "pull", get branch() { throw new Error("Accessor evaluated") } }
    for (const input of [null, accessor]) expect(JSON.parse(await execute(input))).toEqual({ synced: false, reason: "invalid-arguments", git_calls: 0 })
    expect(f.calls).toEqual([])
  }))
})
