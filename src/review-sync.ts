import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from "node:path"
import { transportProfile } from "./review-evidence-acquire"
import { readPublishedAncestor, RECORD_LIMITS } from "./review-generation-store"
import { createGitRunner, GitFailure, type GitExec } from "./review-git"
import { localReviewNamespace, resolveReviewDirectory } from "./review-persist"
import { readPublicationReceipts, type ReceiptIdentity, type ReceiptOptions } from "./review-receipts"
import { canonicalJsonBytes, renameFlushed, writeFlushed } from "./review-state-io"
import { reviewStateDirectory } from "./review-state-root"
import { classifyReviewPath, generationDirectoryName, generationTemporaryName, GENERATION_MANIFEST_FILE, GENERATION_MEMBER_NAMES, roundEntryName } from "./review-storage-class"

export type SyncExecResult = { code: number; stdout: string; stderr: string }
export type SyncExec = (argv: string[], options: { cwd: string }) => Promise<SyncExecResult>
export type SyncOptions = { cwd?: string; exec?: SyncExec; timeoutMs?: number; gitExec?: GitExec; wait?: () => Promise<void>; receipts?: ReceiptOptions }
export type SyncPr = { owner: string; name: string; number: number; isCrossRepository: boolean }
  | { name: string; number: null; branch: string }
export type ResolveInput = { cwd?: string; pr: SyncPr; changed_files: string[] }
export type PullInput = { cwd?: string; root: string; pr: SyncPr }
export type PushInput = PullInput
export type SyncResult = { synced: boolean; state_commit?: string; reason?: string; imported?: string[]; git_calls: number }
export type ResolveResult = { ok: true; root: string; state_directory: string; task: string | null; legacy_root?: string; git_calls: number }
  | { ok: false; reason: string; git_calls: number }
type Op = "resolve" | "pull" | "push"
const KEYS = {
  resolve: ["cwd", "pr", "changed_files"], pull: ["cwd", "root", "pr"], push: ["cwd", "root", "pr"],
} satisfies Record<Op, string[]>
const COMPONENT = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/
const ROOT = /^\.corvus\/(?:tasks\/[A-Za-z0-9._-]+\/)?reviews\/(?:pr[1-9][0-9]*|local-[A-Za-z0-9._-]+)$/
const PUSH_ATTEMPTS = 10
// GitHub can answer a fetch from a copy that is a moment behind, so these texts count as "moved" even when the fetched tip looks the same.
const MOVED = /stale info|fetch first|non-fast-forward|cannot lock ref|incorrect old value|reference already exists/i
const DENIED = /returned error: 40[13]|denied|permission|authentication|could not read username/i
const AUTHOR = { GIT_AUTHOR_NAME: "Corvus Review", GIT_AUTHOR_EMAIL: "corvus-review@noreply.invalid",
  GIT_COMMITTER_NAME: "Corvus Review", GIT_COMMITTER_EMAIL: "corvus-review@noreply.invalid" }
class SyncError extends Error {}
const fail = (reason: string): never => { throw new SyncError(reason) }
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.exec(value)?.[0] === value
const missing = (error: unknown): boolean => error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT"

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.getOwnPropertySymbols(value).length) return fail("invalid-arguments")
  return Object.fromEntries(Object.getOwnPropertyNames(value).map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!
    if (!("value" in descriptor)) return fail("invalid-arguments")
    return [key, descriptor.value]
  }))
}
function identity(value: unknown): SyncPr {
  const pr = object(value)
  if (!matches(pr.name, /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/)) return fail("invalid-pr")
  if (pr.number === null) {
    if (Object.keys(pr).some(key => !["name", "number", "branch"].includes(key)) || typeof pr.branch !== "string" || !pr.branch.length || /[\0\r\n]/.test(pr.branch)) return fail("invalid-pr")
    return { name: pr.name, number: null, branch: pr.branch }
  }
  if (Object.keys(pr).some(key => !["owner", "name", "number", "isCrossRepository"].includes(key))
    || !matches(pr.owner, /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/)
    || typeof pr.number !== "number" || !Number.isSafeInteger(pr.number) || pr.number <= 0 || typeof pr.isCrossRepository !== "boolean") return fail("invalid-pr")
  return { owner: pr.owner, name: pr.name, number: pr.number, isCrossRepository: pr.isCrossRepository }
}
const suffix = (pr: SyncPr): string => pr.number === null ? `local-${pr.branch.replace(/[^A-Za-z0-9._-]/g, "-")}` : `pr${pr.number}`

function execute(argv: string[], cwd: string, opts: SyncOptions): Promise<SyncExecResult> {
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn> | undefined
    const timer = setTimeout(() => { child?.kill("SIGKILL"); reject(new SyncError("timeout")) }, opts.timeoutMs ?? 60_000)
    const done = (result: SyncExecResult) => { clearTimeout(timer); resolve(result) }
    const error = () => { clearTimeout(timer); reject(new SyncError("exec-failed")) }
    try {
      if (opts.exec) { opts.exec(argv, { cwd }).then(done, error); return }
      child = spawn("git", argv.slice(1), { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] })
      let stdout = "", stderr = ""
      child.stdout!.setEncoding("utf8").on("data", chunk => { stdout += chunk })
      child.stderr!.setEncoding("utf8").on("data", chunk => { stderr += chunk })
      child.once("error", error)
      child.once("close", code => code === null ? error() : done({ code, stdout, stderr }))
    } catch { error() }
  })
}
type Context = { cwd: string; calls: number; run(args: string[]): Promise<SyncExecResult> }
function context(cwd: string, opts: SyncOptions): Context {
  const ctx: Context = { cwd, calls: 0, async run(args) {
    ctx.calls++
    const result = await execute(["git", ...args], cwd, opts)
    if (!result || !Number.isInteger(result.code) || typeof result.stdout !== "string" || typeof result.stderr !== "string") return fail("invalid-exec-result")
    return result
  } }
  return ctx
}

function rootPath(cwd: string, root: string): string {
  if (!matches(root, ROOT) || root.split("/").some(part => part === "." || part === "..")) return fail("invalid-root")
  let path = cwd
  for (const part of root.split("/")) {
    path = resolvePath(path, part)
    try { if (fs.lstatSync(path).isSymbolicLink() || !fs.statSync(path).isDirectory()) return fail("invalid-root") }
    catch (error) { if (!missing(error)) throw error }
  }
  return path
}
async function resolveRoot(args: Record<string, unknown>, ctx: Context, light: boolean): Promise<Omit<Extract<ResolveResult, { ok: true }>, "git_calls">> {
  const pr = identity(args.pr)
  if (!Array.isArray(args.changed_files) || !args.changed_files.every(name => typeof name === "string" && !/[\0\r\n\\]/.test(name) && !name.split("/").includes(".."))) return fail("invalid-changed-files")
  const tasks = new Set<string>()
  for (const name of args.changed_files) {
    const match = /^\.corvus\/tasks\/([^/]+)\//.exec(name)
    if (match) { if (!matches(match[1], COMPONENT)) return fail("invalid-task"); tasks.add(match[1]) }
  }
  const task = tasks.size === 1 ? [...tasks][0] : null
  const root = `.corvus/${task === null ? "" : `tasks/${task}/`}reviews/${suffix(pr)}`
  const state_directory = light ? fs.realpathSync(ctx.cwd) : await reviewStateDirectory(ctx.cwd, args => ctx.run(args))
  if (!state_directory) return fail("git-read-failed")
  rootPath(state_directory, root)
  const legacy = `.corvus/reviews/${pr.number === null ? localReviewNamespace(pr.name, pr.branch) : `${pr.owner}__${pr.name}__pr${pr.number}`}`
  let legacy_root: string | undefined
  try {
    const path = resolvePath(state_directory, legacy)
    if (fs.lstatSync(path).isDirectory() && fs.realpathSync(path) === path) legacy_root = legacy
  } catch (error) { if (!missing(error)) throw error }
  return { ok: true, root, state_directory, task, ...(legacy_root ? { legacy_root } : {}) }
}

type RemotePr = Extract<SyncPr, { owner: string }>
/** Only a receipt of this machine for exactly this PR exports a round; one that no longer verifies is left out. */
function publishedFiles(root: string, pr: RemotePr, reviewStateRoot: string, receipts?: ReceiptOptions): [path: string, bytes: Buffer][] {
  const identity: ReceiptIdentity = { mode: "pr", owner: pr.owner, name: pr.name, pr: pr.number, namespace: root.slice(".corvus/".length) }
  const store = readPublicationReceipts(identity, receipts)
  if (!store.ok) return fail(store.reason)
  return store.receipts.flatMap(({ state, code_head, round, allocation_id, generation_id }) => {
    const saved = state === "published" && readPublishedAncestor({ reviewRoot: root, identity, codeHead: code_head, round, generationId: generation_id }, { reviewStateRoot, receipts })
    if (!saved || !saved.ok) return []
    const path = `${code_head}/${roundEntryName(round, allocation_id)}/${generationDirectoryName(generation_id)}`
    // The reader accepts canonical manifests only, so writing the parsed one again gives the same bytes.
    return Object.entries({ ...saved.members, [GENERATION_MANIFEST_FILE]: canonicalJsonBytes(saved.manifest, false) })
      .map(([name, bytes]): [string, Buffer] => [`${path}/${name}`, Buffer.from(bytes)])
  })
}

/** All Git work happens in a private bare repository, so the user's repository is never touched. One runner gives the operation one deadline. */
async function transfer(op: "pull" | "push", root: string, pr: RemotePr, ctx: Context, opts: SyncOptions): Promise<Omit<SyncResult, "git_calls">> {
  const runner = createGitRunner({ timeoutMs: opts.timeoutMs, exec: opts.gitExec })
  const stateDirectory = await reviewStateDirectory(ctx.cwd, args => ctx.run(args))
  if (!stateDirectory) return fail("git-read-failed")
  rootPath(stateDirectory, root)
  const files = op === "push" ? publishedFiles(root, pr, join(stateDirectory, ".corvus"), opts.receipts) : []
  if (op === "push" && !files.length) return { synced: true, reason: "unchanged" }
  const url = `https://github.com/${pr.owner}/${pr.name}.git`, ref = `refs/corvus/pr${pr.number}`, fetched = "refs/corvus-sync/tip"
  const directory = fs.mkdtempSync(join(tmpdir(), "corvus-review-sync-"))
  const profile = transportProfile({ cwd: directory, gitDir: directory, env: AUTHOR }, url)
  const run = (args: string[]) => { ctx.calls++; return runner.run(profile, args) }
  const read = (args: string[], input?: Buffer) => { ctx.calls++; return runner.read(profile, args, { input }) }
  const id = async (args: string[], input?: Buffer) => (await read(args, input)).toString("utf8").trim()
  /** Null only for Git's own missing-ref answer; every other failure stops here. */
  const fetchTip = async (): Promise<string | null> => {
    const result = await run(["fetch", "--quiet", "--no-tags", "--refmap=", "--no-write-fetch-head", "--no-auto-maintenance", "--depth=1", url, `+${ref}:${fetched}`])
    if (result.code === 0) return id(["rev-parse", "--verify", `${fetched}^{commit}`])
    return result.stderr.split("\n").includes(`fatal: couldn't find remote ref ${ref}`) ? null : fail("fetch-failed")
  }
  const list = async (tree: string) => {
    const rows = (await read(["ls-tree", "-r", "-z", "-l", tree])).toString("utf8").split("\0").filter(Boolean).map(row => {
      const [mode, , oid, bytes] = row.split(/[ \t]+/, 4)
      return { mode, oid, bytes: Number(bytes) || 0, path: row.slice(row.indexOf("\t") + 1) }
    })
    if (rows.length > RECORD_LIMITS.entries || rows.some(row => row.bytes > RECORD_LIMITS.fileBytes)
      || rows.reduce((sum, row) => sum + row.bytes, 0) > RECORD_LIMITS.totalBytes) return fail("state-over-limit")
    return rows
  }
  try {
    await read(["init", "--quiet", "--bare", "--template="])
    if (op === "pull") {
      const tip = await fetchTip(), imported: string[] = []
      const admitted = (tip ? await list(tip) : []).filter(({ mode, path }) => mode === "100644"
        && ["manifest", "generation-member"].includes(classifyReviewPath(`${root.slice(".corvus/".length)}/${path}`).kind))
      // A generation without its manifest is incomplete; installing it would block the complete copy later.
      for (const path of admitted.filter(row => basename(row.path) === GENERATION_MANIFEST_FILE).map(row => dirname(row.path))) {
        // Adding a file to a valid local generation would spoil it, so an existing one stays as it is.
        if (fs.lstatSync(join(stateDirectory, root, path), { throwIfNoEntry: false })) continue
        const parent = resolveReviewDirectory(`${root}/${dirname(path)}`, join(stateDirectory, ".corvus"), fs, true).path
        const target = join(parent, basename(path)), temporary = join(parent, generationTemporaryName(basename(path), randomUUID()))
        const members = admitted.filter(row => dirname(row.path) === path).map(row => ({ name: basename(row.path), oid: row.oid }))
        try {
          fs.mkdirSync(temporary, { mode: 0o700 })
          for (const { name, oid } of members) writeFlushed(join(temporary, name), await read(["cat-file", "blob", oid]), fs)
          renameFlushed(temporary, target, fs)
        } finally { fs.rmSync(temporary, { recursive: true, force: true }) }
        if (members.some(({ name }) => name === GENERATION_MEMBER_NAMES.candidate)) imported.push(join(target, GENERATION_MEMBER_NAMES.candidate))
      }
      return { synced: true, ...(tip ? { state_commit: tip } : {}), imported }
    }
    const entries: string[] = []
    // Unlike --index-info, --cacheinfo refuses a file/directory clash instead of deleting the other entry.
    for (const [path, bytes] of files) entries.push("--cacheinfo", `100644,${await id(["hash-object", "-w", "--stdin"], bytes)},${path}`)
    let failed: { tip: string | null; stderr: string } | undefined
    for (let attempt = 1; ; attempt++) {
      const tip = await fetchTip()
      await read(["read-tree", tip ?? "--empty"])
      for (let at = 0; at < entries.length; at += 1000) await read(["update-index", "--add", ...entries.slice(at, at + 1000)])
      const tree = await id(["write-tree"])
      // After a failed push, an unchanged tree means that our rounds are there: the push had landed.
      if (tip && tree === await id(["rev-parse", `${tip}^{tree}`])) return { synced: true, state_commit: tip, ...(failed ? {} : { reason: "unchanged" }) }
      if (failed && failed.tip === tip && !MOVED.test(failed.stderr)) return fail(DENIED.test(failed.stderr) ? "no-rights" : "push-refused")
      if (attempt > PUSH_ATTEMPTS) return fail("ref-keeps-moving")
      await list(tree)
      const commit = await id(["commit-tree", tree, ...(tip ? ["-p", tip] : []), "-m", `corvus(review-state): save rounds of ${suffix(pr)}`])
      const pushed = await run(["push", `--force-with-lease=${ref}:${tip ?? ""}`, url, `${commit}:${ref}`]).catch(() => fail("outcome-unknown"))
      if (pushed.code === 0) return { synced: true, state_commit: commit }
      failed = { tip, stderr: pushed.stderr.replaceAll(url, "") } // The repository's name must not look like a reason.
      await (opts.wait?.() ?? new Promise<void>(done => setTimeout(done, 100 + Math.random() * 800)))
    }
  } finally { try { fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 }) } catch {} } // Cleanup cannot replace the outcome.
}

async function perform(op: Op, input: unknown, opts: SyncOptions, light = false): Promise<SyncResult | ResolveResult> {
  let ctx: Context | undefined
  try {
    const args = object(input)
    if (Object.keys(args).some(key => !KEYS[op].includes(key))) return fail("invalid-arguments")
    const cwd = args.cwd ?? opts.cwd
    if (typeof cwd !== "string" || !isAbsolute(cwd) || /[\0\r\n]/.test(cwd)) return fail("invalid-cwd")
    if (opts.timeoutMs !== undefined && (!Number.isSafeInteger(opts.timeoutMs) || opts.timeoutMs <= 0 || opts.timeoutMs > 2_147_483_647)) return fail("invalid-timeout")
    if (op === "resolve") {
      ctx = context(resolvePath(cwd), opts)
      return { ...await resolveRoot(args, ctx, light), git_calls: ctx.calls }
    }
    const pr = identity(args.pr)
    if (pr.number === null) return fail("local-review-not-synced")
    if (!matches(args.root, ROOT) || args.root.split("/").some(part => part === "." || part === "..") || !args.root.endsWith(`/reviews/${suffix(pr)}`)) return fail("invalid-root")
    ctx = context(resolvePath(cwd), opts)
    return { ...await transfer(op, args.root, pr, ctx, opts), git_calls: ctx.calls }
  } catch (error) {
    const stopped = error instanceof GitFailure ? { timeout: "timeout", "output-limit": "state-over-limit" }[error.reason] : undefined
    return { ...(op === "resolve" ? { ok: false as const } : { synced: false }), reason: error instanceof SyncError ? error.message : stopped ?? "sync-failed", git_calls: ctx?.calls ?? 0 }
  }
}
export const resolve = (input: ResolveInput, opts: SyncOptions = {}) => perform("resolve", input, opts) as Promise<ResolveResult>
export const pull = (input: PullInput, opts: SyncOptions = {}) => perform("pull", input, opts) as Promise<SyncResult>
export const push = (input: PushInput, opts: SyncOptions = {}) => perform("push", input, opts) as Promise<SyncResult>

/** Closed arguments are validated before any Git call; Git's own error text never reaches a result. */
export function createSyncExecutor(options: SyncOptions = {}): (input: unknown, caller?: string) => Promise<string> {
  const opts = { ...options }
  return async (input, caller) => {
    try {
      const { op, ...args } = object(input)
      if (op !== "resolve" && op !== "pull" && op !== "push") return fail("invalid-op")
      return JSON.stringify(await perform(op, args, opts, caller === "corvus-review-light"))
    } catch { return JSON.stringify({ synced: false, reason: "invalid-arguments", git_calls: 0 }) }
  }
}
