import { namespaceRelative, reviewNamespaceOf } from "./review-storage-class"

export const STATE_COMMIT_SUBJECT_PREFIX = "corvus(review-state):"
export type CommitHeader = { sha: string; parents: readonly string[]; subject: string }
export type CommitPaths = { paths: readonly string[]; complete: boolean }
export type CommitReadFailure = { ok: false; reason: "objects-unavailable" | "transport"; http_status?: number }
export type CommitReader = {
  header(sha: string): Promise<{ ok: true; commit: CommitHeader } | CommitReadFailure>
  paths(sha: string): Promise<{ ok: true; value: CommitPaths } | CommitReadFailure>
}
export type CodeHeadResult = { ok: true; code_head: string; skipped: number }
  | { ok: false; reason: "code-head-unverified"; at: string; http_status?: number }

const SHA = /^[a-fA-F0-9]{40}$/
const isSha = (value: unknown): value is string => typeof value === "string" && SHA.exec(value)?.[0] === value
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
const unavailable = (): CommitReadFailure => ({ ok: false, reason: "objects-unavailable" })
const transport = (): CommitReadFailure => ({ ok: false, reason: "transport" })

/** The storage namespace grammar selects strict lexical descendants before classification; traversal or roots fail closed. */
export function isReviewStatePath(repoRelativePath: string): boolean {
  if (!repoRelativePath.startsWith(".corvus/") || repoRelativePath.split("/").some(part => part === "." || part === "..")) return false
  const relative = repoRelativePath.slice(".corvus/".length)
  const namespace = reviewNamespaceOf(relative)
  return namespace !== null && namespaceRelative(namespace, relative) !== null
}

/** Subject, single parent and complete non-empty namespace paths are the classification oracle; no condition is optional. */
export function isStateOnlyCommit(header: CommitHeader, paths: CommitPaths): boolean {
  return header.subject.startsWith(STATE_COMMIT_SUBJECT_PREFIX) && header.parents.length === 1
    && paths.complete && paths.paths.length > 0 && paths.paths.every(isReviewStatePath)
}

/** Exact observed-tip objects are verified before identity returns; missing reads or exhausted bounds fail closed.
 * maxCommits changes only the traversal bound, never the state-only predicate. */
export async function resolveCodeHead(observedHead: string, reader: CommitReader, limits: { maxCommits?: number } = {}): Promise<CodeHeadResult> {
  let at = observedHead
  const max = limits.maxCommits ?? 1_000
  const unverified = (http_status?: number): CodeHeadResult => ({ ok: false, reason: "code-head-unverified", at, ...(http_status === undefined ? {} : { http_status }) })
  if (!Number.isSafeInteger(max) || max < 1) return unverified()
  for (let skipped = 0; skipped < max; skipped++) {
    if (!isSha(at)) return unverified()
    try {
      const header = await reader.header(at)
      if (!header.ok) return unverified(header.http_status)
      const commit = header.commit
      if (!isSha(commit.sha) || commit.sha.toLowerCase() !== at.toLowerCase() || !commit.parents.every(isSha)) return unverified()
      if (!commit.subject.startsWith(STATE_COMMIT_SUBJECT_PREFIX) || commit.parents.length !== 1) return { ok: true, code_head: commit.sha, skipped }
      const paths = await reader.paths(at)
      if (!paths.ok) return unverified(paths.http_status)
      if (!paths.value.complete) return unverified()
      if (!isStateOnlyCommit(commit, paths.value)) return { ok: true, code_head: commit.sha, skipped }
      at = commit.parents[0]
    } catch { return unverified() }
  }
  return unverified()
}

/** Raw commit objects and explicit tree pairs are read before paths return; missing parents fail closed.
 * Replacement objects are disabled for every read, including parent verification. */
export function gitCommitReader(git: (args: string[]) => Promise<{ code: number; stdout: string }>): CommitReader {
  const cache = new Map<string, ReturnType<CommitReader["header"]>>()
  const readHeader: CommitReader["header"] = async sha => {
    try {
      const result = await git(["--no-replace-objects", "cat-file", "commit", sha])
      if (result.code !== 0) return unavailable()
      const separator = result.stdout.indexOf("\n\n")
      if (separator < 0) return transport()
      const lines = result.stdout.slice(0, separator).split("\n")
      if (!lines[0].startsWith("tree ") || !isSha(lines[0].slice(5))) return transport()
      const parents = lines.filter(line => line.startsWith("parent ")).map(line => line.slice(7))
      if (!parents.every(isSha)) return transport()
      return { ok: true, commit: { sha, parents: parents.map(parent => parent.toLowerCase()), subject: result.stdout.slice(separator + 2).split(/\r?\n/, 1)[0] } }
    } catch { return unavailable() }
  }
  const header: CommitReader["header"] = sha => {
    if (!isSha(sha)) return Promise.resolve(unavailable())
    const oid = sha.toLowerCase()
    let result = cache.get(oid)
    if (!result) {
      result = readHeader(oid).then(value => {
        if (!value.ok) cache.delete(oid)
        return value
      })
      cache.set(oid, result)
    }
    return result
  }
  return {
    header,
    async paths(sha) {
      if (!isSha(sha)) return unavailable()
      try {
        const current = await header(sha)
        if (!current.ok) return current
        if (current.commit.parents.length > 1) return transport()
        const parent = current.commit.parents[0]
        if (parent) {
          const verified = await header(parent)
          if (!verified.ok) return verified
        }
        const result = await git(["--no-replace-objects", "diff-tree", "--no-commit-id", "--name-only", "-r", "-z", ...(parent ? [parent] : ["--root"]), sha, "--"])
        if (result.code !== 0) return unavailable()
        if (result.stdout !== "" && !result.stdout.endsWith("\0")) return transport()
        return { ok: true, value: { paths: result.stdout === "" ? [] : result.stdout.slice(0, -1).split("\0"), complete: true } }
      } catch { return unavailable() }
    },
  }
}

function responseHeader(value: unknown, expected: string): CommitHeader | undefined {
  if (!isRecord(value) || !isSha(value.sha) || value.sha.toLowerCase() !== expected.toLowerCase()
    || !Array.isArray(value.parents) || !value.parents.every(parent => isRecord(parent) && isSha(parent.sha))
    || !isRecord(value.commit) || typeof value.commit.message !== "string") return undefined
  return { sha: value.sha.toLowerCase(), parents: value.parents.map(parent => (parent.sha as string).toLowerCase()), subject: value.commit.message.split(/\r?\n/, 1)[0] }
}

/** Parsed matching headers survive file-page failures; incomplete paths cannot establish state-only identity.
 * Missing first pages allow one cached header-only retry; mismatches and failed retries remain unavailable, without an override. */
export function githubCommitReader(run: (argv: string[]) => Promise<{ code: number; stdout: string; stderr: string }>, repo: { owner: string; name: string }): CommitReader {
  type Read = { header: Awaited<ReturnType<CommitReader["header"]>>; paths: Awaited<ReturnType<CommitReader["paths"]>> }
  const cache = new Map<string, Promise<Read>>()
  const failed = (failure: CommitReadFailure): Read => ({ header: failure, paths: failure })
  async function headerOnly(sha: string, failure: CommitReadFailure): Promise<Read> {
    try {
      const single = await run(["gh", "api", "--method", "GET", `repos/${repo.owner}/${repo.name}/commits/${sha}`, "-H", "Accept: application/vnd.github+json"])
      if (single.code !== 0 || /\bHTTP\s+[45][0-9]{2}\b/.test(single.stderr)) return failed(failure)
      const header = responseHeader(JSON.parse(single.stdout), sha)
      return header ? { header: { ok: true, commit: header }, paths: failure } : failed(failure)
    } catch { return failed(failure) }
  }
  async function read(sha: string): Promise<Read> {
    if (!isSha(sha)) return failed(unavailable())
    try {
      let result: Awaited<ReturnType<typeof run>>
      try { result = await run(["gh", "api", "--method", "GET", "--paginate", "--slurp", `repos/${repo.owner}/${repo.name}/commits/${sha}`, "-H", "Accept: application/vnd.github+json"]) }
      catch { return headerOnly(sha, transport()) }
      const status = /\bHTTP\s+([45][0-9]{2})\b/.exec(result.stderr)
      const http_status = status ? Number(status[1]) : undefined
      const failure: CommitReadFailure = { ok: false, reason: http_status === 404 || http_status === 422 ? "objects-unavailable" : "transport", ...(http_status === undefined ? {} : { http_status }) }
      let pages: unknown
      try { pages = JSON.parse(result.stdout) } catch {}
      if (!Array.isArray(pages) || !pages.length) return headerOnly(sha, failure)
      const header = responseHeader(pages[0], sha)
      if (!header) return failed(failure)
      if (result.code !== 0 || http_status !== undefined) return { header: { ok: true, commit: header }, paths: failure }
      const paths = new Set<string>()
      let complete = true, files = 0
      for (const page of pages) {
        if (!responseHeader(page, sha) || !isRecord(page) || !Array.isArray(page.files)) { complete = false; continue }
        files += page.files.length
        for (const file of page.files) {
          if (!isRecord(file) || typeof file.filename !== "string" || !file.filename.length
            || (file.previous_filename !== undefined && (typeof file.previous_filename !== "string" || !file.previous_filename.length))) { complete = false; continue }
          paths.add(file.filename)
          if (typeof file.previous_filename === "string") paths.add(file.previous_filename)
        }
      }
      return { header: { ok: true, commit: header }, paths: { ok: true, value: { paths: [...paths], complete: complete && files < 3_000 } } }
    } catch { return failed(transport()) }
  }
  const get = (sha: string) => {
    let value = cache.get(sha)
    if (!value) { value = read(sha); cache.set(sha, value) }
    return value
  }
  return { header: async sha => (await get(sha)).header, paths: async sha => (await get(sha)).paths }
}
