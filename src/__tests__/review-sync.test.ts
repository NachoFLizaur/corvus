import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { files, local } from "../review-pr"
import { createSyncExecutor, pull, push, resolve, type SyncExec, type SyncExecResult, type SyncPr } from "../review-sync"
import { RECEIPT_DIRECTORY_ENV } from "../review-receipts"
import { REVIEW_LOCATION_ARGS } from "../review-state-root"
import { withLocalEnvironment } from "./fixtures/review-local-states"
import { localGitHub, sealRound, SYNC_REF, SYNC_ROOT } from "./fixtures/review-sync-remote"

const PR: SyncPr = { owner: "example", name: "project", number: 42, isCrossRepository: false }
const ROOT = ".corvus/tasks/feature/reviews/pr42"
const BRANCH = "feature"
const STATE_BYTES = "Review state\n"
type Fixture = {
  workspace: string; origin: string; calls: string[][]; exec: SyncExec
  git(cwd: string, ...args: string[]): string
  runGit(cwd: string, args: string[]): SyncExecResult
  write(cwd: string, path: string, bytes: string): void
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
    expect(argv).toEqual(["git", ...REVIEW_LOCATION_ARGS])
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
    await run({ workspace, origin, calls, exec, git, runGit, write })
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

describe("review sync layout", () => {
  test.each([
    { names: [".corvus/tasks/feature/PLAN.md", ".corvus/tasks/feature/DISCOVERY.md"], root: ROOT, task: "feature" },
    { names: ["product.txt"], root: ".corvus/reviews/pr42", task: null },
    { names: [".corvus/tasks/feature/PLAN.md", ".corvus/tasks/other/PLAN.md"], root: ".corvus/reviews/pr42", task: null },
  ])("resolves the changed-task inventory $names", row => withRepo(async f => {
    expect(await resolve({ cwd: f.workspace, pr: PR, changed_files: [...row.names] }, { exec: f.exec }))
      .toEqual({ ok: true, root: row.root, state_directory: f.workspace, task: row.task, git_calls: 1 })
    expect(fs.existsSync(join(f.workspace, ".corvus"))).toBe(false)
  }))

  test("resolves LOCAL branch slugs under both layouts and detects legacy state without writing", () => withRepo(async f => {
    const pr = { name: "project", number: null, branch: "feat/x y@z" } as const
    const legacy_root = ".corvus/reviews/local__project__feat-x-y-z"
    f.write(f.workspace, `${legacy_root}/input.md`, STATE_BYTES)
    for (const task of [null, "feature"]) {
      const root = `.corvus/${task ? `tasks/${task}/` : ""}reviews/local-feat-x-y-z`
      expect(await resolve({ cwd: f.workspace, pr, changed_files: task ? [`.corvus/tasks/${task}/PLAN.md`] : [] }, { exec: f.exec }))
        .toEqual({ ok: true, root, state_directory: f.workspace, task, legacy_root, git_calls: 1 })
      expect(fs.existsSync(join(f.workspace, root))).toBe(false)
    }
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

describe("review sync transport", () => {
  test.each(["creating", "updating"])("a competing writer while %s the ref loses nothing, also with the same round number", action => withRepo(async f => {
    const machines = ["first", "second"].map(name => {
      const cwd = join(dirname(f.workspace), name), receipts = { env: { [RECEIPT_DIRECTORY_ENV]: `${cwd}-receipts` } }
      return { cwd, receipts, generations: [sealRound(cwd, receipts)] }
    })
    const [ours, theirs] = machines, other = localGitHub(f.origin)
    const save = ({ cwd, receipts }: typeof ours, options = other.options) => push({ cwd, root: SYNC_ROOT, pr: PR }, { receipts, ...options })
    if (action === "updating") {
      expect(await save(theirs)).toMatchObject({ synced: true })
      theirs.generations.push(sealRound(theirs.cwd, theirs.receipts, 2))
    }
    const { calls, options } = localGitHub(f.origin, () => calls.includes("wait") || save(theirs))
    expect(await save(ours, options)).toMatchObject({ synced: true })
    expect(calls).toEqual(["fetch", "push", "wait", "fetch", "push"])
    const files = machines.flatMap(({ cwd, generations }) => generations.flatMap(path => fs.readdirSync(join(cwd, SYNC_ROOT, path)).map(name => ({ cwd, path: `${path}/${name}` }))))
    expect(f.git(f.origin, "ls-tree", "-r", "--name-only", SYNC_REF).split("\n")).toEqual(files.map(file => file.path).sort())
    for (const { cwd, path } of files) expect(f.runGit(f.origin, ["show", `${SYNC_REF}:${path}`]).stdout).toBe(fs.readFileSync(join(cwd, SYNC_ROOT, path), "utf8"))
  }), 30_000)

  test("a competitor on every attempt ends in ref-keeps-moving after ten", () => withRepo(async f => {
    const receipts = { env: { [RECEIPT_DIRECTORY_ENV]: join(dirname(f.workspace), "receipts") } }, tree = f.git(f.origin, "hash-object", "-w", "-t", "tree", "/dev/null")
    sealRound(f.workspace, receipts)
    let moves = 0
    const move = () => f.git(f.origin, "-c", "user.name=Other", "-c", "user.email=other@example.invalid", "commit-tree", tree, "-m", `Move ${++moves}`)
    const { calls, options } = localGitHub(f.origin, () => f.git(f.origin, "update-ref", SYNC_REF, move()))
    expect(await push({ cwd: f.workspace, root: SYNC_ROOT, pr: PR }, { receipts, ...options })).toMatchObject({ synced: false, reason: "ref-keeps-moving" })
    expect(calls).toEqual([...Array(10).fill(["fetch", "push", "wait"]).flat(), "fetch"])
    expect(f.git(f.origin, "log", "-1", "--format=%s", SYNC_REF)).toBe("Move 10")
  }), 30_000)

  test("LOCAL runs no Git, another repository sends nothing and a rejecting hook stops after one push", () => withRepo(async f => {
    const input = { cwd: f.workspace, root: SYNC_ROOT, pr: PR }, { calls, options } = localGitHub(f.origin)
    const opts = { ...options, exec: f.exec, receipts: { env: { [RECEIPT_DIRECTORY_ENV]: join(dirname(f.workspace), "receipts") } } }
    sealRound(f.workspace, opts.receipts)
    f.write(f.origin, "hooks/pre-receive", "#!/bin/sh\nexit 1\n"); fs.chmodSync(join(f.origin, "hooks/pre-receive"), 0o755)
    for (const run of [pull, push]) expect(await run({ ...input, root: ".corvus/reviews/local-feature", pr: { name: "project", number: null, branch: BRANCH } }, opts))
      .toEqual({ synced: false, reason: "local-review-not-synced", git_calls: 0 })
    expect(f.calls).toEqual([])
    expect(await push({ ...input, pr: { ...PR, name: "other" } }, opts)).toEqual({ synced: true, reason: "unchanged", git_calls: 1 })
    expect(calls).toEqual([])
    expect(await push(input, opts)).toMatchObject({ synced: false, reason: "push-refused" })
    expect(calls).toEqual(["fetch", "push", "wait", "fetch"])
  }))

  test("argument errors never spawn Git", () => withRepo(async f => {
    const execute = createSyncExecutor({ cwd: f.workspace, exec: f.exec })
    for (const [args, reason] of [
      [{ force: true }, "invalid-arguments"], [{ cwd: "relative" }, "invalid-cwd"],
      [{ root: ".corvus/reviews/example__project__pr42" }, "invalid-root"], [{ root: ".corvus/tasks/../reviews/pr42" }, "invalid-root"],
      [{ root: join(f.workspace, ROOT) }, "invalid-root"], [{ pr: { ...PR, number: 0 } }, "invalid-pr"],
    ] as const) for (const op of ["pull", "push"]) expect(JSON.parse(await execute({ op, root: ROOT, pr: PR, ...args }))).toEqual({ synced: false, reason, git_calls: 0 })
    const accessor = { op: "pull", get root() { throw new Error("Accessor evaluated") } }
    for (const input of [null, accessor]) expect(JSON.parse(await execute(input))).toEqual({ synced: false, reason: "invalid-arguments", git_calls: 0 })
    expect(f.calls).toEqual([])
  }))
})
