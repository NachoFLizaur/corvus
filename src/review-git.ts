import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join, resolve } from "node:path"

export type GitProfile = {
  cwd: string; gitDir?: string; workTree?: string; indexFile?: string; objectDirectory?: string
  alternates?: readonly string[]; config?: readonly (readonly [string, string])[]; env?: Readonly<Record<string, string>>
}
export type GitRunResult = { code: number; stdout: Buffer; stderr: string; argv: string[] }
export type GitExec = (argv: string[], o: { cwd: string; env: NodeJS.ProcessEnv; input?: Buffer; inputFile?: string; timeoutMs: number; maxBytes: number }) => Promise<Omit<GitRunResult, "argv">>
export interface GitRunner {
  run(p: GitProfile, args: string[], io?: { input?: Buffer; inputFile?: string; maxBytes?: number }): Promise<GitRunResult>
  read(p: GitProfile, args: string[], io?: { input?: Buffer; inputFile?: string; maxBytes?: number }): Promise<Buffer>
  stream(p: GitProfile, args: string[], sink: { path: string; ceilingBytes: number }): Promise<{ code: number; bytes: number; sha256: string; exceeded: boolean; stderr: string }>
  remainingMs(): number
}

export const HARDENED_CONFIG: readonly (readonly [string, string])[] = [
  ["core.hooksPath", "/dev/null"], ["core.fsmonitor", "false"], ["core.untrackedCache", "false"],
  ["submodule.recurse", "false"], ["core.attributesFile", "/dev/null"], ["maintenance.auto", "false"],
  ["gc.auto", "0"], ["fetch.writeCommitGraph", "false"], ["fetch.recurseSubmodules", "false"],
]
export const CANONICAL_DIFF_CONFIG: readonly (readonly [string, string])[] = [
  ["core.bigFileThreshold", "512m"], ["diff.suppressBlankEmpty", "false"], ["core.quotePath", "true"],
]
export const CANONICAL_DIFF_FLAGS: readonly string[] = [
  "--no-ext-diff", "--no-textconv", "--no-color", "--diff-algorithm=myers", "--indent-heuristic",
  "--inter-hunk-context=0", "-M50%", "-l2000", "--no-relative", "--src-prefix=a/", "--dst-prefix=b/",
  "--full-index", "--no-abbrev", "-O/dev/null", "--ignore-submodules=none", "--submodule=short",
]
export const GIT_FLOOR: readonly [number, number, number] = [2, 29, 0]

const CONTROLS = {
  GIT_CONFIG_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1",
  GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_ATTR_NOSYSTEM: "1", LC_ALL: "C",
}
export const GIT_MAX_BYTES = 64 * 1024 * 1024
const MAX_STDERR = 1024 * 1024

export class GitFailure extends Error {
  constructor(readonly reason: string, readonly argv: string[] = [], readonly stderr: string = "") {
    super(reason)
    this.name = "GitFailure"
  }
}

export const ownershipError = (stderr: string) => /^fatal: (?:detected dubious ownership in repository|unsafe repository \(').*/m.exec(stderr)?.[0]
export const gitFailureReason = (stderr: string) => ownershipError(stderr) ? "repository-ownership" : "git-failed"

let trustDirectory = ""
function trustFile(text: string): string {
  const stat = fs.lstatSync(trustDirectory, { throwIfNoEntry: false })
  if (!stat?.isDirectory() || stat.mode & 0o077 || stat.uid !== process.getuid?.()) {
    const created = trustDirectory = fs.mkdtempSync(join(tmpdir(), "corvus-git-"))
    process.once("exit", () => { try { fs.rmSync(created, { recursive: true, force: true }) } catch {} })
  }
  const path = join(trustDirectory, createHash("sha256").update(text).digest("hex"))
  fs.writeFileSync(`${path}.tmp`, text, { encoding: "latin1", mode: 0o600 })
  fs.renameSync(`${path}.tmp`, path)
  return path
}

function trustedDirectories(base: NodeJS.ProcessEnv, scrubbed: NodeJS.ProcessEnv, timeoutMs: number): string {
  try {
    const absolute = (path?: string) => path && resolve(path)
    const env = { ...scrubbed, GIT_CONFIG_NOSYSTEM: base.GIT_CONFIG_NOSYSTEM,
      GIT_CONFIG_SYSTEM: absolute(base.GIT_CONFIG_SYSTEM), GIT_CONFIG_GLOBAL: absolute(base.GIT_CONFIG_GLOBAL) }
    const { status, stdout } = spawnSync("git", ["config", "-z", "--show-scope", "--get-all", "safe.directory"],
      { cwd: "/", env, timeout: Math.max(1, Math.floor(Math.min(timeoutMs, 5_000))), killSignal: "SIGKILL" })
    const fields = stdout.toString("latin1").split("\0")
    // Only the user's own files count: a repository must never vouch for itself.
    const values = fields.filter((_, i) => i % 2 && ["system", "global"].includes(fields[i - 1]))
    if (status !== 0 || !values.length) return "/dev/null"
    return trustFile("[safe]\n" + values.map(value => `\tdirectory = "${value.replace(/[\\"]/g, "\\$&").replaceAll("\n", "\\n")}"\n`).join(""))
  } catch { return "/dev/null" }
}

export function gitEnvironment(base: NodeJS.ProcessEnv = process.env, timeoutMs = Infinity): NodeJS.ProcessEnv {
  const scrubbed = Object.fromEntries(Object.entries(base).filter(([key]) => !key.startsWith("GIT_")))
  return { ...scrubbed, ...CONTROLS, GIT_CONFIG_GLOBAL: trustedDirectories(base, scrubbed, timeoutMs) }
}

function profileEnvironment(base: NodeJS.ProcessEnv, p: GitProfile): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...p.env, ...CONTROLS, GIT_CONFIG_GLOBAL: base.GIT_CONFIG_GLOBAL }
  for (const [key, value] of [
    ["GIT_DIR", p.gitDir], ["GIT_WORK_TREE", p.workTree], ["GIT_INDEX_FILE", p.indexFile],
    ["GIT_OBJECT_DIRECTORY", p.objectDirectory],
    ["GIT_ALTERNATE_OBJECT_DIRECTORIES", p.alternates?.map(path => JSON.stringify(path)).join(delimiter)],
  ]) if (value !== undefined) env[key!] = value
  return env
}

function byteLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new GitFailure("invalid-output-limit")
  return Math.min(value, GIT_MAX_BYTES)
}

function execute(argv: string[], options: Parameters<GitExec>[1], onOutput?: (chunk: Buffer) => boolean): Promise<Omit<GitRunResult, "argv"> & { exceeded: boolean }> {
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn> | undefined, failure: GitFailure | undefined, exceeded = false, inputFd: number | undefined
    let outBytes = 0, errBytes = 0
    const out: Buffer[] = [], err: Buffer[] = []
    const stop = (reason: string) => {
      failure ??= new GitFailure(reason, argv, Buffer.concat(err).toString("utf8"))
      clearTimeout(timer)
      child?.kill("SIGKILL")
      reject(failure)
    }
    const timer = setTimeout(() => stop("timeout"), options.timeoutMs)
    try {
      if (options.inputFile !== undefined) inputFd = fs.openSync(options.inputFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
      child = spawn("git", argv, { cwd: options.cwd, env: options.env, stdio: [inputFd ?? "pipe", "pipe", "pipe"] })
      if (inputFd !== undefined) { fs.closeSync(inputFd); inputFd = undefined }
      child.stdout!.on("data", (chunk: Buffer) => {
        if (failure || exceeded) return
        try {
          if (onOutput) {
            if (!onOutput(chunk)) {
              exceeded = true
              clearTimeout(timer)
              child!.kill("SIGKILL")
              resolve({ code: -1, stdout: Buffer.alloc(0), stderr: Buffer.concat(err).toString("utf8"), exceeded })
            }
          } else {
            outBytes += chunk.length
            if (outBytes > options.maxBytes) stop("output-limit")
            else out.push(chunk)
          }
        } catch (error) { stop(error instanceof GitFailure ? error.reason : "output-write-failed") }
      })
      child.stderr!.on("data", (chunk: Buffer) => {
        if (failure) return
        errBytes += chunk.length
        if (errBytes > MAX_STDERR) stop("output-limit")
        else err.push(chunk)
      })
      child.stdin?.on("error", error => { if ((error as NodeJS.ErrnoException).code !== "EPIPE") stop("exec-failed") })
      child.once("error", () => stop("exec-failed"))
      child.once("close", code => {
        clearTimeout(timer)
        if (failure) reject(failure)
        else if (code === null && !exceeded) reject(new GitFailure("exec-failed", argv, Buffer.concat(err).toString("utf8")))
        else resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8"), exceeded })
      })
      child.stdin?.end(options.input)
    } catch {
      clearTimeout(timer)
      child?.kill("SIGKILL")
      if (inputFd !== undefined) fs.closeSync(inputFd)
      reject(new GitFailure("exec-failed", argv))
    }
  })
}

/** Every spawn uses scrubbed environment, fixed controls and the remaining deadline; stdout ceilings clamp to 64 MiB before writes.
 * Overflow rejects buffered reads or removes streamed output; profiles cannot bypass limits, and injected executors own cancellation. */
export function createGitRunner(o: { timeoutMs?: number; exec?: GitExec; env?: NodeJS.ProcessEnv } = {}): GitRunner {
  const timeout = o.timeoutMs ?? 60_000
  if (!Number.isFinite(timeout) || timeout <= 0) throw new GitFailure("invalid-timeout")
  const deadline = Date.now() + timeout, caller = { ...(o.env ?? process.env) }
  let base: NodeJS.ProcessEnv | undefined
  const remainingMs = () => Math.max(0, deadline - Date.now())
  const prepare = (p: GitProfile, args: string[], maxBytes: number, input?: Buffer, inputFile?: string) => {
    const argv = ["--no-pager", ...[...HARDENED_CONFIG, ...(p.config ?? [])].flatMap(([key, value]) => ["-c", `${key}=${value}`]), ...args]
    base ??= gitEnvironment(caller, remainingMs())
    const timeoutMs = remainingMs()
    if (!timeoutMs) throw new GitFailure("timeout", argv)
    if (input !== undefined && inputFile !== undefined) throw new GitFailure("invalid-input", argv)
    return { argv, options: { cwd: p.cwd, env: profileEnvironment(base, p), input, ...(inputFile === undefined ? {} : { inputFile }), timeoutMs, maxBytes: byteLimit(maxBytes) } }
  }
  const invoke = async (argv: string[], options: Parameters<GitExec>[1]) => {
    const result = o.exec ? await o.exec(argv, options) : await execute(argv, options)
    if (!result || !Number.isInteger(result.code) || !Buffer.isBuffer(result.stdout) || typeof result.stderr !== "string") throw new GitFailure("invalid-exec-result", argv)
    if (result.stdout.length > options.maxBytes || Buffer.byteLength(result.stderr) > MAX_STDERR) throw new GitFailure("output-limit", argv)
    return result
  }
  const run: GitRunner["run"] = async (p, args, io = {}) => {
    const { argv, options } = prepare(p, args, io.maxBytes ?? GIT_MAX_BYTES, io.input, io.inputFile)
    const { code, stdout, stderr } = await invoke(argv, options)
    return { code, stdout, stderr, argv }
  }
  return {
    run, remainingMs,
    read: async (p, args, io) => {
      const result = await run(p, args, io)
      if (result.code !== 0) throw new GitFailure(gitFailureReason(result.stderr), result.argv, result.stderr)
      return result.stdout
    },
    stream: async (p, args, sink) => {
      const { argv, options } = prepare(p, args, byteLimit(sink.ceilingBytes))
      const fd = fs.openSync(sink.path, "wx", 0o600), hash = createHash("sha256")
      let bytes = 0, remove = true
      const collect = (chunk: Buffer) => {
        bytes += chunk.length
        if (!remainingMs()) throw new GitFailure("timeout", argv)
        if (bytes > options.maxBytes) return false
        let written = 0
        while (written < chunk.length) written += fs.writeSync(fd, chunk, written, chunk.length - written)
        hash.update(chunk)
        return true
      }
      try {
        let result: Omit<GitRunResult, "argv">, exceeded: boolean
        if (o.exec) {
          result = await o.exec(argv, options)
          if (!result || !Number.isInteger(result.code) || !Buffer.isBuffer(result.stdout) || typeof result.stderr !== "string") throw new GitFailure("invalid-exec-result", argv)
          if (Buffer.byteLength(result.stderr) > MAX_STDERR) throw new GitFailure("output-limit", argv)
          exceeded = !collect(result.stdout)
        } else {
          const streamed = await execute(argv, options, collect)
          result = streamed
          exceeded = streamed.exceeded
        }
        remove = exceeded
        return { code: result.code, bytes, sha256: hash.digest("hex"), exceeded, stderr: result.stderr }
      } finally {
        fs.closeSync(fd)
        if (remove) fs.unlinkSync(sink.path)
      }
    },
  }
}

export async function checkGitFloor(r: GitRunner, cwd: string): Promise<{ ok: true; version: string } | { ok: false; reason: "git-unsupported"; version?: string }> {
  try {
    const result = await r.run({ cwd }, ["--version"])
    const match = /^git version (\d+)\.(\d+)(?:\.(\d+))?(?:[ .\n-]|$)/.exec(result.stdout.toString("utf8"))
    if (result.code !== 0 || !match) return { ok: false, reason: "git-unsupported" }
    const numbers = [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)], version = numbers.join(".")
    const difference = numbers.map((number, i) => number - GIT_FLOOR[i]).find(number => number !== 0) ?? 0
    return difference >= 0 ? { ok: true, version } : { ok: false, reason: "git-unsupported", version }
  } catch { return { ok: false, reason: "git-unsupported" } }
}

export type MergeBaseOutcome = { ok: true; merge_base: string } | { ok: false; reason: "multiple-merge-bases" | "unrelated-histories" | "history-shallow" | "objects-unavailable" }

export async function mergeBaseOutcome(r: GitRunner, p: GitProfile, base: string, head: string): Promise<MergeBaseOutcome> {
  const result = await r.run(p, ["merge-base", "--all", base, head])
  if (result.code !== 0 && result.code !== 1) return { ok: false, reason: "objects-unavailable" }
  const lines = result.stdout.toString("utf8").trim().split("\n").filter(Boolean)
  if (lines.some(line => !/^[a-f0-9]{40}$/.test(line))) return { ok: false, reason: "objects-unavailable" }
  const shallow = (await r.read(p, ["rev-parse", "--is-shallow-repository"], { maxBytes: 16 })).toString("utf8").trim() === "true"
  if (shallow) {
    if (lines.length !== 1 || result.code !== 0) return { ok: false, reason: "history-shallow" }
    try {
      // Every shallow boundary is a visible root; roots outside the candidate's ancestry prevent proof.
      const roots = await r.read(p, ["rev-list", "--max-parents=0", "--max-count=1", base, head, "--not", lines[0]], { maxBytes: 64 })
      if (roots.length) return { ok: false, reason: "history-shallow" }
    } catch { return { ok: false, reason: "history-shallow" } }
  }
  if (lines.length > 1) return { ok: false, reason: "multiple-merge-bases" }
  if (lines.length === 1 && result.code === 0) return { ok: true, merge_base: lines[0] }
  return { ok: false, reason: "unrelated-histories" }
}
