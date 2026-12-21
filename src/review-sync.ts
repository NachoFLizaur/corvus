import { spawn } from "node:child_process"
import * as fs from "node:fs"
import { isAbsolute, resolve as resolvePath } from "node:path"
import { localReviewNamespace } from "./review-persist"
import { reviewStateDirectory } from "./review-state-root"

export type SyncExecResult = { code: number; stdout: string; stderr: string }
export type SyncExec = (argv: string[], options: { cwd: string }) => Promise<SyncExecResult>
export type SyncOptions = { cwd?: string; exec?: SyncExec; timeoutMs?: number }
export type SyncPr = { owner: string; name: string; number: number; isCrossRepository: boolean }
  | { name: string; number: null; branch: string }
export type ResolveInput = { cwd?: string; pr: SyncPr; changed_files: string[] }
export type PullInput = { cwd?: string; branch: string; remote?: string }
export type PushInput = PullInput & { root: string; head_sha: string; pr: SyncPr }
export type SyncResult = { synced: boolean; state_commit?: string; reason?: string; git_calls: number }
export type ResolveResult = { ok: true; root: string; state_directory: string; task: string | null; remote: string; legacy_root?: string; git_calls: number }
  | { ok: false; reason: string; git_calls: number }
type Op = "resolve" | "pull" | "push"
const KEYS = {
  resolve: ["cwd", "pr", "changed_files"], pull: ["cwd", "branch", "remote"],
  push: ["cwd", "root", "head_sha", "pr", "branch", "remote"],
} satisfies Record<Op, string[]>
const SHA = /^[a-f0-9]{40}$/
const COMPONENT = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/
const ROOT = /^\.corvus\/(?:tasks\/[A-Za-z0-9._-]+\/)?reviews\/(?:pr[1-9][0-9]*|local-[A-Za-z0-9._-]+)$/
const BRANCH = /^(?![/.])(?!.*(?:\.\.|@\{|\/\/|\/\.|\.lock(?:\/|$)))(?!.*[/.]$).+$/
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
type Context = { cwd: string; calls: number; run(args: string[]): Promise<SyncExecResult>; read(args: string[]): Promise<string> }
function context(cwd: string, opts: SyncOptions): Context {
  const ctx: Context = { cwd, calls: 0, async run(args) {
    ctx.calls++
    const result = await execute(["git", ...args], cwd, opts)
    if (!result || !Number.isInteger(result.code) || typeof result.stdout !== "string" || typeof result.stderr !== "string") return fail("invalid-exec-result")
    return result
  }, async read(args) {
    const result = await ctx.run(args)
    if (result.code !== 0) return fail("git-read-failed")
    return result.stdout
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
async function chooseRemote(pr: SyncPr, ctx: Context): Promise<string> {
  if (pr.number === null) return "origin"
  const remotes = (await ctx.read(["remote"])).split(/\r?\n/).filter(Boolean)
  for (const remote of remotes) {
    if (!matches(remote, /^(?!-)[A-Za-z0-9._-]+$/)) continue
    const urls = await ctx.run(["remote", "get-url", "--push", "--all", remote])
    if (urls.code !== 0) continue
    if (urls.stdout.split(/\r?\n/).some(url => {
      const match = /^(?:git@github\.com:|ssh:\/\/git@github\.com(?::[0-9]+)?\/|https:\/\/github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url)
      return match?.[0] === url && `${match[1]}/${match[2]}`.toLowerCase() === `${pr.owner}/${pr.name}`.toLowerCase()
    })) return remote
  }
  return "origin"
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
  return { ok: true, root, state_directory, task, remote: await chooseRemote(pr, ctx), ...(legacy_root ? { legacy_root } : {}) }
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
    const remote = args.remote ?? "origin", branch = args.branch
    if (!matches(remote, /^(?!-)[A-Za-z0-9._-]+$/) || typeof branch !== "string" || branch.startsWith("-") || /[\u0000-\u0020\u007f]/.test(branch)) return fail("invalid-ref")
    if (!matches(branch, BRANCH) || /[~^:?*[\]\\]/.test(branch)) return fail("invalid-branch")
    if (op === "push") {
      const pr = identity(args.pr)
      if (typeof args.root !== "string" || !matches(args.head_sha, SHA)) return fail("invalid-arguments")
      if (!matches(args.root, ROOT) || args.root.split("/").some(part => part === "." || part === "..") || !args.root.endsWith(`/reviews/${suffix(pr)}`)) return fail("invalid-root")
    }
    return { synced: false, reason: "isolated-sync-unavailable", git_calls: 0 }
  } catch (error) {
    return { ...(op === "resolve" ? { ok: false as const } : { synced: false }), reason: error instanceof SyncError ? error.message : "sync-failed", git_calls: ctx?.calls ?? 0 }
  }
}
export const resolve = (input: ResolveInput, opts: SyncOptions = {}) => perform("resolve", input, opts) as Promise<ResolveResult>
export const pull = (input: PullInput, opts: SyncOptions = {}) => perform("pull", input, opts) as Promise<SyncResult>
export const push = (input: PushInput, opts: SyncOptions = {}) => perform("push", input, opts) as Promise<SyncResult>

/** Pull/push validate closed arguments before refusing without Git or writes; no caller or checkout shape disables refusal. */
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
