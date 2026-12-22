import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { reviewStateDirectory, reviewStorageDirectory } from "../review-state-root"
import { cacheRoot } from "../review-run-area"
import { createSyncExecutor, pull, push, resolve } from "../review-sync"
import { registerTools } from "../v2/register-tools"
import { createFakeContext } from "./fake-context"

const pr = { owner: "example", name: "project", number: 42, isCrossRepository: false }
const root = ".corvus/reviews/pr42"
function fixture() {
  const parent = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "corvus-state-root-")))
  const main = join(parent, "main"), linked = join(parent, "disposable")
  fs.mkdirSync(main)
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd })
    if (result.status !== 0) throw new Error(result.stderr.toString())
    return result.stdout.toString().trim()
  }
  git(main, "init", "--initial-branch=main")
  git(main, "config", "user.name", "Fixture"); git(main, "config", "user.email", "fixture@example.invalid")
  fs.writeFileSync(join(main, "file"), "Main bytes\n")
  git(main, "add", "file"); git(main, "commit", "-m", "Initial product")
  git(main, "worktree", "add", "-b", "review-temp", linked)
  const head = git(main, "rev-parse", "HEAD")
  return { parent, main, linked, head, git, dispose: () => fs.rmSync(parent, { recursive: true, force: true }) }
}

describe("durable main-worktree review state", () => {
  test("resolves main, linked and nested cwd; finds main-only legacy history without writes", async () => {
    const f = fixture()
    try {
      const nested = join(f.linked, "nested"), legacy = ".corvus/reviews/example__project__pr42"
      fs.mkdirSync(nested)
      fs.mkdirSync(join(f.main, legacy), { recursive: true })
      fs.writeFileSync(join(f.main, legacy, "history"), "durable\n")
      for (const cwd of [f.main, f.linked, nested]) {
        expect(await reviewStateDirectory(cwd)).toBe(f.main)
        expect(await resolve({ cwd, pr, changed_files: [] })).toMatchObject({ ok: true, root, state_directory: f.main, legacy_root: legacy })
      }
      const local = { name: "project", number: null, branch: "review-temp" } as const
      expect(await resolve({ cwd: f.linked, pr: local, changed_files: [".corvus/tasks/patch/PLAN.md"] }))
        .toMatchObject({ ok: true, root: ".corvus/tasks/patch/reviews/local-review-temp", state_directory: f.main, task: "patch" })
      expect(fs.existsSync(join(f.linked, ".corvus"))).toBe(false)
      expect(fs.existsSync(join(f.main, root))).toBe(false)
      const light = createSyncExecutor({ cwd: f.linked })
      expect(JSON.parse(await light({ op: "resolve", pr, changed_files: [] }, "corvus-review-light")))
        .toMatchObject({ ok: true, root, state_directory: f.linked })
    } finally { f.dispose() }
  })

  test("linked-worktree sync returns the same unavailable note without changing either tree", async () => {
    const f = fixture()
    try {
      const before = [f.main, f.linked].map(cwd => f.git(cwd, "rev-parse", "HEAD"))
      expect(await pull({ cwd: f.linked, branch: "review-temp" })).toEqual({ synced: false, reason: "isolated-sync-unavailable", git_calls: 0 })
      expect(await push({ cwd: f.linked, root, head_sha: f.head, pr, branch: "review-temp" })).toEqual({ synced: false, reason: "isolated-sync-unavailable", git_calls: 0 })
      expect([f.main, f.linked].map(cwd => f.git(cwd, "rev-parse", "HEAD"))).toEqual(before)
      expect(f.git(f.main, "status", "--porcelain")).toBe("")
      expect(f.git(f.linked, "status", "--porcelain")).toBe("")
    } finally { f.dispose() }
  })

  test("nonrepo fallback and unreadable/unsupported Git layouts fail toward the intended root", async () => {
    const f = fixture()
    try {
      expect(await reviewStateDirectory(f.parent)).toBe(f.parent)
      expect(await reviewStateDirectory("relative")).toBe("")
      for (const missing of [undefined, null, "relative", ""]) {
        expect(Reflect.apply(reviewStorageDirectory, undefined, [missing, "", { artifactPath: `${root}/post-request.json` }, "pr-comment-writer"])).toBe("")
      }
      for (const result of [
        { code: 1, stdout: "", stderr: "permission denied" },
        { code: 0, stdout: "not-absolute\n", stderr: "" },
        { code: 0, stdout: `${f.parent}\n${f.linked}\n${f.main}\n`, stderr: "" },
      ]) expect(await reviewStateDirectory(f.linked, async () => result)).toBe("")
      expect(reviewStorageDirectory(f.linked, f.main, {}, "corvus-review")).toBe(f.main)
      expect(reviewStorageDirectory(f.linked, f.main, {}, "corvus-review-light")).toBe(f.linked)
      expect(reviewStorageDirectory(f.linked, f.main, { artifactPath: `${root}/.light/post-request.json` }, "pr-comment-writer")).toBe(f.linked)
      expect(reviewStorageDirectory(f.linked, f.main, { artifactPath: `${root}/post-request.json` }, "pr-comment-writer")).toBe(f.main)
    } finally { f.dispose() }
  })

  test("Git 2.29-compatible location forms preserve roots across supported path shapes", async () => {
    const f = fixture()
    try {
      const nested = join(f.linked, "subdirectory"), spaces = join(f.parent, "path with spaces"), alias = join(f.parent, "alias"), bare = join(f.parent, "bare.git")
      fs.mkdirSync(nested)
      f.git(f.parent, "clone", "--local", f.main, spaces)
      f.git(f.parent, "clone", "--bare", "--local", f.main, bare)
      fs.symlinkSync(f.main, alias)
      for (const cwd of [f.main, f.linked, nested, spaces, alias, bare]) {
        const prior = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir", "--show-toplevel"], { cwd, encoding: "utf8" })
        const expected = prior.status === 0 ? cwd === f.linked || cwd === nested ? f.main : fs.realpathSync(cwd) : ""
        expect(await reviewStateDirectory(cwd, async args => {
          expect(args).toEqual(["rev-parse", "--git-common-dir", "--git-dir", "--show-toplevel"])
          const result = spawnSync("git", args, { cwd, encoding: "utf8" })
          return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
        })).toBe(expected)
      }
    } finally { f.dispose() }
  })

  test("keeps full state after disposable-tree removal, without redirecting LOCAL evidence or light state", async () => {
    const f = fixture()
    const previousCache = process.env.XDG_CACHE_HOME
    process.env.XDG_CACHE_HOME = join(f.parent, "cache")
    let cleanup: (() => void | Promise<void>) | void = undefined
    try {
      const fake = createFakeContext(f.linked)
      cleanup = await registerTools(fake.ctx)
      const call = async (name: string, args: unknown, agent = "corvus-review"): Promise<Record<string, unknown>> => JSON.parse((await fake.tools.get(name)!.execute(args, { agent } as never)).content as string)
      const code = f.head, beforeHead = f.git(f.main, "rev-parse", "HEAD"), beforeIndex = fs.readFileSync(join(f.main, ".git/index"))
      expect(await call("corvus_review_sync", { op: "resolve", pr, changed_files: [] })).toMatchObject({ ok: true, root, state_directory: f.main })
      expect(await call("corvus_review_lock", { op: "acquire", reviewRoot: root, runId: "full" })).toMatchObject({ ok: true, path: join(f.main, root, "lock.yaml") })
      expect(await call("corvus_review_persist", { op: "write_document", reviewRoot: root, headSha: code, sections: [{ heading: "Summary", body: "Durable checkpoint" }] })).toMatchObject({ ok: true, path: join(f.main, root, code, "REVIEW_DOCUMENT.md") })
      const candidate = { commit_id: code, event: "COMMENT", body: "Durable review", comments: [] }
      expect(await call("corvus_review_persist", { op: "write_candidate", reviewRoot: root, candidate })).toMatchObject({ ok: true, path: join(f.main, root, "candidate.json") })
      const frozen = await call("corvus_review_payload", { op: "freeze", candidatePath: `${root}/candidate.json`, artifactPath: `${root}/post-request.json` })
      expect(frozen).toMatchObject({ ok: true, artifactPath: join(f.main, root, "post-request.json") })
      expect(await call("corvus_review_payload", { op: "preview", artifactPath: `${root}/post-request.json`, expectedSha256: frozen.sha256 })).toMatchObject({ ok: true, body: candidate.body })
      expect(await call("corvus_review_post", { artifactPath: `${root}/post-request.json`, expectedSha256: "0".repeat(64), repo: { owner: pr.owner, name: pr.name }, prNumber: 42, headSha: code, event: "COMMENT" }, "pr-comment-writer"))
        .toMatchObject({ outcome: "rejected", reason: "artifact-verify-failed:sha256-mismatch", tool_api_calls: 0 })
      expect(await call("corvus_review_verdict", { op: "compute", reviewRoot: ".corvus/reviews/local-review-temp", name: "project", pr: null, branch: "review-temp", config: {} }))
        .toMatchObject({ ok: true, history_source: "local" })
      const linkedAbsolute = join(f.linked, root)
      expect(await call("corvus_review_persist", { op: "write_input", reviewRoot: linkedAbsolute, input: {} })).toMatchObject({ ok: false, reason: "path-outside-root" })
      expect(await call("corvus_review_lock", { op: "release", reviewRoot: root, runId: "full", mode: "complete" })).toMatchObject({ ok: true })
      const lightRoot = ".corvus/reviews/local-review-temp"
      expect(await call("corvus_review_persist", { op: "write_candidate", reviewRoot: lightRoot, candidate }, "corvus-review-light"))
        .toMatchObject({ ok: true, path: join(f.linked, lightRoot, ".light/candidate.json") })
      expect(fs.existsSync(join(f.main, lightRoot, ".light"))).toBe(false)
      fs.writeFileSync(join(f.linked, "file"), "LOCAL changed bytes\n")
      expect(await call("corvus_review_pr", { op: "local", base: code })).toMatchObject({ ok: true, branch: "review-temp", dirty: true })
      expect(fs.readdirSync(cacheRoot())).toEqual([])
      expect(fs.readFileSync(join(f.main, "file"), "utf8")).toBe("Main bytes\n")
      expect(f.git(f.main, "rev-parse", "HEAD")).toBe(beforeHead)
      expect(fs.readFileSync(join(f.main, ".git/index"))).toEqual(beforeIndex)
      // Remove only this fixture-owned tree. Durable state must outlive it.
      fs.rmSync(f.linked, { recursive: true })
      f.git(f.main, "worktree", "prune")
      expect(await call("corvus_review_persist", { op: "read_document", reviewRoot: root, headSha: code }))
        .toMatchObject({ ok: true, sections: [{ heading: "Summary", body: "Durable checkpoint" }] })
      expect(fs.existsSync(join(f.main, root, "post-request.json"))).toBe(true)
    } finally {
      try { await cleanup?.() } finally {
        if (previousCache === undefined) delete process.env.XDG_CACHE_HOME
        else process.env.XDG_CACHE_HOME = previousCache
        f.dispose()
      }
    }
  })
})
