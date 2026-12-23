import { Buffer } from "node:buffer"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import * as nodeFs from "node:fs"
import { isAbsolute, resolve, sep } from "node:path"
import { canonicalize, verify, type CandidateRequest, type ReviewPayloadFs } from "./review-payload"
import { identity, parseReviewMarker, reviewMark, reviews, type PrOptions } from "./review-pr"
import { plain, splitReview } from "./review-split"
import { isReviewCallerAllowed } from "./review-callers"
import { classifyReviewPath, LIGHT_REVIEW_DIRECTORY } from "./review-storage-class"
import { lightReviewDirectory } from "./review-worktree"
import { githubCommitReader, resolveCodeHead } from "./review-code-head"

export type PostInput = {
  artifactPath: string
  expectedSha256: string
  repo: { owner: string; name: string }
  prNumber: number
  headSha: string
  event: CandidateRequest["event"]
}

export type PostExecResult = { code: number; stdout: string; stderr: string }
export type PostExec = (argv: string[], stdin?: string) => Promise<PostExecResult>
export type PostOptions = {
  reviewStateRoot: string
  directory?: string
  fs?: ReviewPayloadFs
  exec?: PostExec
  timeoutMs?: number
}
export type TransportResult = {
  outcome: "posted" | "rejected" | "unknown"
  http_status?: number
  review_url?: string
  reason?: string
  inline_comments_posted?: number // Only for a review sent in parts: the inline comments that this call sent.
  tool_api_calls: number
}

const DEFAULT_TIMEOUT_MS = 60_000
const RETRY_DELAY_MS = 2_000
const PART_DELAY_MS = 1_000 // GitHub asks for at least one second between posts.
const INPUT_KEYS = ["artifactPath", "expectedSha256", "repo", "prNumber", "headSha", "event"]
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const matches = (value: unknown, pattern: RegExp): value is string =>
  typeof value === "string" && pattern.exec(value)?.[0] === value
const rejected = (reason: string, calls = 0): TransportResult =>
  ({ outcome: "rejected", reason, tool_api_calls: calls })

/**
 * The closed descriptor is the input oracle, checked before file I/O or exec.
 * Invalid controls reject for direct callers and the tool wrapper alike; exact
 * regex matches prevent trailing-newline acceptance. No argument bypasses this.
 */
function invalidInput(input: unknown): string | undefined {
  if (!isRecord(input) || Object.keys(input).some(key => !INPUT_KEYS.includes(key))) return "arguments"
  if (typeof input.artifactPath !== "string" || input.artifactPath.length === 0 || input.artifactPath.includes("\0")) return "artifactPath"
  if (!matches(input.expectedSha256, /^[a-f0-9]{64}$/)) return "expectedSha256"
  if (!isRecord(input.repo) || Object.keys(input.repo).some(key => key !== "owner" && key !== "name")) return "repo"
  if (!matches(input.repo.owner, /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/)) return "repo.owner"
  if (!matches(input.repo.name, /^[A-Za-z0-9._-]{1,100}$/) || input.repo.name === "." || input.repo.name === "..") return "repo.name"
  if (typeof input.prNumber !== "number" || !Number.isSafeInteger(input.prNumber) || input.prNumber <= 0) return "prNumber"
  if (!matches(input.headSha, /^[a-f0-9]{40}$/)) return "headSha"
  if (input.event !== "APPROVE" && input.event !== "REQUEST_CHANGES" && input.event !== "COMMENT") return "event"
}

type ArtifactResult = { ok: true; path: string; request: CandidateRequest } | { ok: false; reason: string }

/**
 * verify owns containment, schema, canonical-byte and digest checks.
 * Prefix relative paths with the captured host directory before verification;
 * preserve traversal segments so containment rejects them rather than normalizing.
 * Capture its read so commit/event checks inspect those same bytes, not a second
 * unchecked read. Before GET and each POST, failures reject without that exec;
 * injected filesystems cannot disable verification. No filesystem write is used.
 */
function readArtifact(input: PostInput, opts: PostOptions): ArtifactResult {
  const fs = opts.fs ?? nodeFs
  const artifactPath = isAbsolute(input.artifactPath) || !opts.directory
    ? input.artifactPath : `${opts.directory}${sep}${input.artifactPath}`
  // Host layout, namespace and PR leaf are checked before transport; full LOCAL and wrong roles reject.
  // Non-review library roots retain verify's contract; no descriptor bypasses checks inside a review layout.
  let realRoot: string
  try { realRoot = fs.realpathSync(opts.reviewStateRoot) }
  catch { return { ok: false, reason: "artifact-verify-failed:path-resolution-error" } }
  const coord = (target: string) => classifyReviewPath(resolve(target), { hostRoot: opts.reviewStateRoot, realRoot }).path
  const light = (position: string | null) => position !== null && classifyReviewPath(position).kind === "light"
  const lightLeaf = (position: string | null) => {
    if (position === null) return false
    const classified = classifyReviewPath(position)
    return classified.namespace !== null && classified.namespace.endsWith(`/pr${input.prNumber}`)
      && classified.namespaceRelative === `${LIGHT_REVIEW_DIRECTORY}/post-request.json`
  }
  const requested = coord(artifactPath)
  if (light(requested) && !lightLeaf(requested)) return { ok: false, reason: "artifact-verify-failed:path-outside-root" }
  try {
    if (requested !== null && !light(requested) && light(coord(fs.realpathSync(artifactPath)))) return { ok: false, reason: "artifact-verify-failed:path-outside-root" }
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || !["ENOENT", "ENOTDIR"].includes(String(error.code))) {
      return { ok: false, reason: "artifact-verify-failed:artifact-read-error" }
    }
  }
  const fullLeaf = (position: string | null): string | undefined => {
    if (position === null || light(position)) return
    const classified = classifyReviewPath(position)
    if (classified.namespace?.split("/").at(-1)?.startsWith("local-")) return "local-delivery-refused"
    if (classified.kind !== "root-delivery-artifact" || !classified.namespace?.endsWith(`/pr${input.prNumber}`)) {
      return "artifact-verify-failed:artifact-path-not-allowed"
    }
  }
  const requestedFailure = fullLeaf(requested)
  if (requestedFailure) return { ok: false, reason: requestedFailure }
  let bytes: Buffer | undefined
  let path = artifactPath
  const checked = verify(artifactPath, input.expectedSha256, {
    reviewStateRoot: opts.reviewStateRoot,
    fs: {
      readFileSync(target) {
        path = target
        bytes = Buffer.from(fs.readFileSync(target))
        return bytes
      },
      realpathSync: target => fs.realpathSync(target),
      statSync: target => fs.statSync(target),
      lstatSync: target => fs.lstatSync(target),
      writeFileSync() { throw new Error("artifact-write-disabled") },
    },
  })
  if (!checked.ok) return { ok: false, reason: `artifact-verify-failed:${checked.reason ?? "unknown"}` }
  const actual = coord(path)
  if ((light(requested) || light(actual)) && (!lightLeaf(requested) || requested !== actual)) return { ok: false, reason: "artifact-verify-failed:path-outside-root" }
  const actualFailure = fullLeaf(actual)
  if (actualFailure) return { ok: false, reason: actualFailure }
  if (requested !== null && !light(requested) && requested !== actual) return { ok: false, reason: "artifact-verify-failed:artifact-path-not-allowed" }
  if (!bytes) return { ok: false, reason: "artifact-verify-failed:artifact-read-error" }
  const request = JSON.parse(bytes.toString("utf8")) as CandidateRequest
  /** The verified class path and those same artifact bytes are the event oracle
   * before GET and every POST. Light APPROVE rejects with zero new API calls;
   * no descriptor override disables this. Full artifacts keep all three events. */
  if (light(actual) && request.event === "APPROVE") return { ok: false, reason: "artifact-event-not-allowed" }
  if (request.commit_id !== input.headSha) return { ok: false, reason: "artifact-head-mismatch" }
  if (request.event !== input.event) return { ok: false, reason: "artifact-event-mismatch" }
  return { ok: true, path, request }
}

class ExecTimeout extends Error {}

/**
 * A per-attempt deadline starts before exec/spawn. Expiry rejects to unknown,
 * kills the owned gh process, and never authorizes a retry. Injected executors
 * get the same deadline but own cancellation of their work; no option disables
 * the deadline. PATH and the inherited environment select gh, never a shell.
 */
function execute(argv: string[], exec: PostExec | undefined, timeoutMs: number, stdin?: string): Promise<PostExecResult> {
  return new Promise((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams | undefined
    const timer = setTimeout(() => {
      reject(new ExecTimeout())
      child?.kill("SIGKILL")
    }, timeoutMs)
    const done = (result: PostExecResult) => { clearTimeout(timer); resolve(result) }
    const failed = (error: unknown) => { clearTimeout(timer); reject(error) }
    try {
      if (exec) {
        exec(argv, stdin).then(done, failed)
        return
      }
      child = spawn("gh", argv.slice(1), { stdio: "pipe", env: process.env })
      let stdout = ""
      let stderr = ""
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk })
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk })
      child.once("error", failed)
      child.once("close", code => {
        if (code === null) failed(new Error("exec-signal"))
        else done({ code, stdout, stderr })
      })
      child.stdin.on("error", failed)
      child.stdin.end(stdin)
    } catch (error) {
      failed(error)
    }
  })
}

function jsonRecord(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

function httpStatus(result: PostExecResult): number | undefined {
  for (const text of [result.stderr, result.stdout]) {
    const match = /\bHTTP\s+([45][0-9]{2})\b/.exec(text)
    if (match) return Number(match[1])
  }
  for (const text of [result.stdout, result.stderr]) {
    const status = jsonRecord(text)?.status
    if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599) return status
    if (matches(status, /^[45][0-9]{2}$/)) return Number(status)
  }
}

/**
 * Only API message fields or gh's first diagnostic line feed failure reasons;
 * response bodies, error objects and raw command output are never returned.
 * Artifact bodies and their lines/JSON escapes are the redaction oracle before
 * returning a remote message. A match suppresses the message; no caller bypasses
 * redaction. This does not identify arbitrary paraphrases of review content.
 */
function failureReason(result: PostExecResult, status: number, request: CandidateRequest): string {
  const prefix = `HTTP ${status}`
  let message: string | undefined
  for (const text of [result.stdout, result.stderr]) {
    const value = jsonRecord(text)?.message
    if (typeof value === "string" && value.trim()) { message = value; break }
  }
  message ??= result.stderr.split(/\r?\n/).find(line => line.startsWith("gh: "))
    ?.slice(4).replace(/\s*\(HTTP [0-9]{3}\)\s*$/, "")
  if (!message) return `${prefix}: request failed`
  const bodies = [request.body, ...request.comments.map(comment => comment.body)]
  for (const body of bodies) {
    const fragments = [body, ...body.split(/\r?\n/)].filter(fragment => fragment.trim().length > 0)
    if (fragments.some(fragment => message.includes(fragment) || message.includes(JSON.stringify(fragment).slice(1, -1)))) {
      return `${prefix}: remote message redacted`
    }
  }
  return `${prefix}: ${message.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 512)}`
}

function failure(result: PostExecResult, request: CandidateRequest, calls: number): TransportResult {
  const status = httpStatus(result)
  if (status === undefined) return { outcome: "unknown", reason: "transport-error", tool_api_calls: calls }
  return {
    outcome: status < 500 ? "rejected" : "unknown",
    http_status: status,
    reason: failureReason(result, status, request),
    tool_api_calls: calls,
  }
}

function reviewUrl(stdout: string): string | undefined {
  const value = jsonRecord(stdout)?.html_url
  if (typeof value !== "string" || value.trim() !== value) return undefined
  try {
    const url = new URL(value)
    return url.protocol === "https:" && !url.username && !url.password ? value : undefined
  } catch {
    return undefined
  }
}

const REVIEW_STATES = { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED" }
/** Each part's URL, or null while nothing settled its POST. GitHub's list can lag behind a POST, so null blocks sending until the list shows
 * the part. Kept for the life of the process and never saved: after a restart the complete list decides. */
const sentParts = new Map<string, string | null>()

/** Sends the parts that are not on GitHub yet, in order. The last one carries the verdict, so once it is there the review was delivered.
 * Every stop says how many parts are known to be posted; an identical later call continues from there. */
async function postParts(parts: CandidateRequest[], input: PostInput, opts: PostOptions): Promise<TransportResult> {
  const { repo, prNumber, headSha } = input, readOptions: PrOptions = { timeoutMs: opts.timeoutMs, exec: opts.exec && (argv => opts.exec!(argv)) }
  const keyOf = (body: string, state: string) => JSON.stringify([`${repo.owner}/${repo.name}`.toLowerCase(), prNumber, headSha, state, reviewMark(body)])
  const keys = parts.map(part => keyOf(part.body, REVIEW_STATES[part.event])), last = keys.length - 1
  let calls = 0, inline_comments_posted = 0, wait = 0, retried = false
  const stop = (cause: Partial<TransportResult>, index?: number): TransportResult => {
    const posted = keys.filter(key => sentParts.get(key)).length, open = index !== undefined && sentParts.get(keys[index]) === null
    const known = keys.some(key => sentParts.has(key)) ? `partial: ${posted} of ${keys.length} posted; ` : ""
    const place = index === undefined ? "parts unverified: " : known && `part ${index + 1}${open ? " unconfirmed" : ""}: `
    return { outcome: place ? "unknown" : cause.outcome!, ...(cause.http_status ? { http_status: cause.http_status } : {}),
      reason: known + place + cause.reason, inline_comments_posted, tool_api_calls: calls }
  }
  if (!sentParts.get(keys[last])) {
    const listing = await reviews({ ...repo, pr: prNumber }, readOptions); calls += listing.api_calls
    if (!listing.ok) return stop(listing)
    // A user's edit keeps the round marker, so the text tells an earlier version from this one.
    // A marker without a round names only the head, so another text under it is a separate review.
    const { body } = parts[last], marker = parseReviewMarker(body), headOnly = marker && !marker.round
    const listed = listing.reviews.map(row => ({ ...row, key: keyOf(row.body, row.state),
      earlier: reviewMark(row.body) === reviewMark(body) && plain(row.body) !== plain(body) }))
      .filter(row => row.commit_id === headSha && row.html_url.startsWith("https://github.com/")
        && (row.earlier ? !headOnly : keys.includes(row.key) && !sentParts.get(row.key)))
    if (listed.length) { // Anyone can copy a marker or key, so only the posting account's own reviews count.
      const viewer = await identity(readOptions); calls += viewer.api_calls
      if (!viewer.ok) return stop(viewer)
      const own = listed.filter(row => row.user?.toLowerCase() === viewer.login.toLowerCase()), earlier = own.findLast(row => row.earlier)
      for (const row of own) if (!row.earlier) sentParts.set(row.key, row.html_url)
      if (earlier && !sentParts.get(keys[last])) return { outcome: "unknown", inline_comments_posted, tool_api_calls: calls,
        reason: `an earlier version of this review is already posted: ${earlier.html_url}` }
    }
  }
  for (let index = 0; index <= last && !sentParts.get(keys[last]);) {
    const key = keys[index], part = parts[index]
    if (sentParts.get(key)) { index++; continue }
    if (wait) await new Promise(resolve => setTimeout(resolve, wait))
    let reserved = false // Set together with the mark and without an await, so two running calls never send the same part.
    const result = await post(input, opts, { part, reserve: () => !sentParts.has(key) && (sentParts.set(key, null), reserved = true) })
    calls += result.tool_api_calls; wait = result.http_status === 429 ? RETRY_DELAY_MS : PART_DELAY_MS
    if (result.outcome === "posted") { sentParts.set(key, result.review_url!); inline_comments_posted += part.comments.length; continue }
    if (reserved && result.outcome === "rejected" && sentParts.get(key) === null) sentParts.delete(key) // Another call may have found it in the list.
    // A call that ran at the same time may have sent the part meanwhile. Otherwise only one 429 is tried again.
    if (!sentParts.get(key) && (!reserved || result.http_status !== 429 || retried)) return stop(result, index)
    retried ||= reserved
  }
  return { outcome: "posted", review_url: sentParts.get(keys[last])!, inline_comments_posted, tool_api_calls: calls }
}

/**
 * The validated descriptor, verified file bytes and live GET code head are the posting
 * oracles, read before POST. Preflight failures reject; HTTP 4xx reject, while
 * timeout, network, 5xx and malformed success responses remain unknown for the
 * writer/R5. Only the first POST's definitive 429 permits one retry after 2s;
 * the retry re-verifies the same descriptor and file without changing the event.
 * No body-only path or option disables these checks. Exec attempts are counted
 * before dispatch, including failures. Verification and gh's file read are not
 * atomic, and the GET head is not a lock against later head movement.
 * Exact-tip commit headers and complete namespace-only paths preserve state-only identity;
 * incomplete verification rejects as code-head-unverified without POST.
 * Above the one-post limit, postParts comes back here for each attempt, so all checks repeat. reserve claims the part right before its POST.
 */
export async function post(input: PostInput, opts: PostOptions, attempt?: { part: CandidateRequest; reserve(): boolean }): Promise<TransportResult> {
  const invalid = invalidInput(input)
  if (invalid) return rejected(`invalid-input:${invalid}`)
  if (!opts || typeof opts.reviewStateRoot !== "string" || !opts.reviewStateRoot.trim()) return rejected("invalid-review-state-root")
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) return rejected("invalid-timeout")
  const descriptor: PostInput = { ...input, repo: { ...input.repo } }
  const options: PostOptions = { ...opts }
  let artifact = readArtifact(descriptor, options)
  if (!artifact.ok) return rejected(artifact.reason)
  const parts = attempt ? [attempt.part] : splitReview(artifact.request)
  if (parts.length > 1) return postParts(parts, descriptor, options)
  const endpoint = `repos/${descriptor.repo.owner}/${descriptor.repo.name}/pulls/${descriptor.prNumber}`
  const accept = ["-H", "Accept: application/vnd.github+json"]
  let calls = 0
  const run = (argv: string[], stdin?: string) => {
    calls++
    return execute(argv, options.exec, timeoutMs, stdin)
  }
  try {
    const head = await run(["gh", "api", "--method", "GET", endpoint, ...accept])
    if (head.code !== 0) return failure(head, artifact.request, calls)
    const tip = jsonRecord(head.stdout)?.head
    if (!isRecord(tip) || !matches(tip.sha, /^[a-fA-F0-9]{40}$/)) return { outcome: "unknown", reason: "transport-error", tool_api_calls: calls }
    const currentHead = await resolveCodeHead(tip.sha.toLowerCase(), githubCommitReader(run, descriptor.repo))
    if (!currentHead.ok) return { ...rejected("code-head-unverified", calls), ...(currentHead.http_status === undefined ? {} : { http_status: currentHead.http_status }) }
    if (currentHead.code_head !== descriptor.headSha) return rejected("head-moved", calls)
    let retried = false
    for (;;) {
      artifact = readArtifact(descriptor, options)
      if (!artifact.ok) return rejected(artifact.reason, calls)
      if (attempt && !attempt.reserve()) return { outcome: "unknown", reason: "sent earlier, not listed yet", tool_api_calls: calls }
      const result = await run(["gh", "api", "--method", "POST", `${endpoint}/reviews`, "--input", attempt ? "-" : artifact.path, ...accept], attempt && canonicalize(attempt.part))
      if (result.code === 0) {
        const url = reviewUrl(result.stdout)
        return url ? { outcome: "posted", review_url: url, tool_api_calls: calls }
          : { outcome: "unknown", reason: "invalid-post-response", tool_api_calls: calls }
      }
      if (httpStatus(result) !== 429 || retried || attempt) return failure(result, parts[0], calls)
      retried = true
      await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS))
    }
  } catch (error) {
    return { outcome: "unknown", reason: error instanceof ExecTimeout ? "timeout" : "exec-failed", tool_api_calls: calls }
  }
}

/**
 * Capture the host-supplied absolute review-state root and optional session
 * directory, never tool arguments. Relative/full paths retain that context. For
 * the standard <session>/.corvus root only, the shared locate-receipt helper may
 * select a canonical located repo's .corvus for an absolute light artifact before
 * post verifies it. Unlocated paths retain session containment and reject before
 * any API call; custom library roots keep their existing verification semantics.
 * The host receives JSON transport results; invalid context rejects before I/O.
 * No input overrides the root or directory.
 *
 * The caller oracle is host ctx.agent, forwarded separately on each invocation
 * before artifact I/O or transport. Only pr-comment-writer passes; missing or
 * other identities reject with zero tool_api_calls. No tool
 * argument or option disables this check.
 */
export function createPostExecutor(reviewStateRoot: string, directory?: string): (input: unknown, caller?: unknown) => Promise<string> {
  const root = typeof reviewStateRoot === "string" && isAbsolute(reviewStateRoot) ? reviewStateRoot : undefined
  return async (input, caller) => {
    if (!isReviewCallerAllowed("corvus_review_post", caller)) return JSON.stringify(rejected("caller-not-allowed"))
    if (!root) return JSON.stringify(rejected("invalid-review-state-root"))
    const invalid = invalidInput(input)
    if (invalid) return JSON.stringify(rejected(`invalid-input:${invalid}`))
    const cwd = directory && root === resolve(directory, ".corvus")
      ? lightReviewDirectory(directory, input, caller) : directory
    const selectedRoot = cwd && cwd !== directory ? resolve(cwd, ".corvus") : root
    return JSON.stringify(await post(input as PostInput, { reviewStateRoot: selectedRoot, directory: cwd }))
  }
}
