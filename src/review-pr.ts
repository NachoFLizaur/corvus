import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createHash } from "node:crypto"
import { resolve } from "node:path"
import yaml from "js-yaml"
import { isReviewCallerAllowed } from "./review-callers"
import { findingIdsInText, parseFindingId } from "./review-finding-id"
import { gitCommitReader, githubCommitReader, resolveCodeHead } from "./review-code-head"
import { captureEvidence, EVIDENCE_COORDINATE_MAX_LENGTH, inventoryEvidence, readEvidence, type CaptureApi, type CaptureInput, type CaptureSuccess, type EvidenceInput, type EvidenceOptions, type EvidenceSuccess, type InventoryInput, type InventorySuccess } from "./review-evidence-ops"
import type { RawPrFileRecord } from "./review-evidence-capture"
import { readContextJson, type ContextJson } from "./review-evidence-context"
import { validUnit } from "./review-evidence-coverage"
import { addNotes, briefUnit, decideFindings, reportUnit, reviewState,
  type DecideInput, type NotesInput, type ReportInput, type StateInput } from "./review-detection"
import { acceptedPlan } from "./review-unit-plan"
import { BLAME_MAX_LINES, HISTORY_MAX_COMMITS, readBlame, readContent, readHistory, readLineage, validReadPath, type BlameInput, type BlameSuccess, type ContentInput, type ContentSuccess, type HistoryInput, type HistorySuccess, type LineageInput, type LineageSuccess } from "./review-evidence-reads"

export type PrExecResult = { code: number; stdout: string; stderr: string; stdout_truncated?: true }
export type PrExec = (argv: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }) => Promise<PrExecResult>
export type PrOptions = { exec?: PrExec; timeoutMs?: number; cwd?: string } & EvidenceOptions
export type PrRepoInput = { cwd?: string }
export type PrFindInput = PrRepoInput & { branch?: string }
export type PrLocalInput = PrRepoInput & { base?: string }
export type PrCandidate = { number: number; url: string; state: string; headRefName: string }
export type PrLocator = { owner: string; name: string; pr: number | string }
export type PrAnchor = { path: string; line: number; start_line?: number }
export type PrAnchorResult = PrAnchor & {
  postable: boolean
  source: "api" | "local"
  reason?: "path-not-in-pr" | "no-patch" | "outside-hunk" | "spans-hunks" | "incomplete-pagination"
  diff_anchor: string
}
export type PrFilesInput = PrLocator & { paginate: true; include_corvus?: boolean; names_only?: boolean; paths?: string[]; anchors?: PrAnchor[] }
export type PrConfigInput = { owner: string; name: string; ref: string }
export type PrMetadata = {
  number: number
  url: string
  title: string
  body: string
  labels: Record<string, unknown>[]
  closingIssuesReferences: Record<string, unknown>[]
  latestReviews: Record<string, unknown>[]
  reviewDecision: string | null
  state: string
  isDraft: boolean
  mergeable: string
  author: { login: string } | null
  baseRefName: string
  baseRefOid: string
  headRefName: string
  headRefOid: string
  head_sha: string
  code_head: string
  isCrossRepository: boolean
  changedFiles: number
  additions: number
  deletions: number
}
export type PrFile = {
  filename: string; status: string; additions: number; deletions: number
  has_patch: boolean; patch?: string; diff_anchor?: string
}
export type PrReview = {
  id: number; user: string | null; state: string; commit_id: string | null
  submitted_at: string | null; html_url: string; body: string; body_marker?: string
}
type FindingIdentity = {
  finding_id: string
  axis?: "standards" | "spec"
  dimension?: "architecture" | "correctness" | "conventions" | "security"
}
export type PrComment = FindingIdentity & {
  id: number; pull_request_review_id: number; in_reply_to_id: number | null
  html_url: string; body: string; path: string; line: number | null; original_line: number | null
  start_line?: number | null; original_start_line?: number | null
  user: string | null; commit_id: string; original_commit_id: string
}
export type PrThread = { root: PrComment; replies: PrComment[] }
export type PrFeedbackThread = PrThread & {
  is_corvus_review: boolean; is_resolved: boolean | null; is_outdated: boolean | null
}
export type PrDisposition = FindingIdentity & {
  thread_url: string; state: "unknown"; evidence: string
}
export type PrCheck = { name: string; state: string; link: string }
export type PrData = Record<"brief" | "report" | "state" | "decide" | "notes", Record<string, unknown>> & {
  capture: Omit<CaptureSuccess, "ok">
  inventory: Omit<InventorySuccess, "ok">
  evidence: Omit<EvidenceSuccess, "ok">
  content: Omit<ContentSuccess, "ok">
  history: Omit<HistorySuccess, "ok">
  blame: Omit<BlameSuccess, "ok">
  lineage: Omit<LineageSuccess, "ok">
  repo: { owner: string; name: string; source: "gh" | "git-remote" }
  find: { found: true; number: number; url: string; state: string } | { found: false; candidates: PrCandidate[] }
  local: {
    branch: string | null; head_sha: string; code_head: string; default_branch: string; merge_base: string; excluded_corvus: number
    ahead: number; changed_files: string[]; stat: string; diff: string; oversized: boolean; dirty: boolean
    disclosures: import("./review-local-snapshot").LocalDisclosure[]
  }
  metadata: PrMetadata
  head: { head_sha: string; code_head: string; base_sha: string }
  files: { files?: PrFile[] | string[]; complete_pagination: boolean; excluded_corvus: number; missing_paths?: string[]; anchors?: PrAnchorResult[] }
  diff: { oversized: false; text: string; excluded_corvus: number } | { oversized: true; http_status?: number }
  reviews: {
    reviews: PrReview[]; threads: PrThread[]; dispositions: PrDisposition[]; prior_threads?: PrFeedbackThread[]
    complete_pagination: boolean; complete_threads: boolean
  }
  checks: { checks: PrCheck[] }
  identity: { login: string }
  config: { present: false; http_status: 404 } | { present: true; yaml: string }
}
export type PrOperation = keyof PrData
/**
 * Host agent identity and the requested operation are read before PR I/O by both
 * hosts. Unknown callers/ops reject; light retains six detector reads and writer
 * anchor/history reads. Full readers gain frozen reads; only full orchestrators capture.
 * No tool argument or option disables this caller fence.
 */
export function isPrCallerAllowed(caller: unknown, op: unknown): boolean {
  return isReviewCallerAllowed("corvus_review_pr", caller, { op })
}
export type PrFailure = {
  reason: string; http_status?: number; unavailable?: true; login?: null; pages?: number
  files?: PrFile[] | string[]; excluded_corvus?: number; missing_paths?: string[]; anchors?: PrAnchorResult[]; reviews?: PrReview[]; threads?: PrThread[]; dispositions?: PrDisposition[]; prior_threads?: PrFeedbackThread[]
  complete_pagination?: false; complete_threads?: boolean
}
export type PrResult<T> = ({ ok: true } & T | { ok: false } & PrFailure) & { api_calls: number }
type ReviewInput = ReportInput & StateInput & DecideInput & NotesInput
export type PrInput =
  | ({ op: "capture" } & CaptureInput)
  | ({ op: "inventory" } & InventoryInput)
  | ({ op: "evidence" } & EvidenceInput)
  | ({ op: "brief" | "report" | "state" | "decide" | "notes" } & ReviewInput)
  | ({ op: "content" } & ContentInput)
  | ({ op: "history" } & HistoryInput)
  | ({ op: "blame" } & BlameInput)
  | ({ op: "lineage" } & LineageInput)
  | ({ op: "metadata" | "head" | "diff" | "reviews" | "checks" } & PrLocator)
  | ({ op: "files" } & PrFilesInput)
  | ({ op: "config" } & PrConfigInput)
  | { op: "identity" }
  | ({ op: "repo" } & PrRepoInput)
  | ({ op: "find" } & PrFindInput)
  | ({ op: "local" } & PrLocalInput)

const DEFAULT_TIMEOUT_MS = 60_000
export const MAX_DIFF_BYTES = 512_000
// Fifty input entries bound each selector; the writer batches larger path sets.
// 1,024 UTF-16 code units per path caps their combined text at 51,200 before escaping.
const MAX_FILE_PATHS = 50
const MAX_FILE_PATH_LENGTH = 1_024
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/
const NAME = /^[A-Za-z0-9._-]{1,100}$/
const SHA = /^[A-Fa-f0-9]{40}$/
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?(?:\[bot\])?$/
const APP_LOGIN = /^app\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/
const ACCEPT_JSON = ["-H", "Accept: application/vnd.github+json"]
const METADATA_FIELDS = "number,url,title,body,author,baseRefName,baseRefOid,headRefName,headRefOid,labels,reviewRequests,isDraft,mergeable,state,mergedAt,additions,deletions,changedFiles,files,closingIssuesReferences,latestReviews,reviewDecision,isCrossRepository"
const KEYS: Record<PrOperation, readonly string[]> = {
  capture: ["owner", "name", "pr", "runId", "head_sha", "base_sha", "mode", "cwd", "base", "committed_range"],
  inventory: ["capture", "cursor"], evidence: ["capture", "coordinates", "cursor", "resolve_only", "page", "unit"], brief: ["evidence_id", "unit", "page"],
  report: ["evidence_id", "unit", "findings", "done"], state: ["evidence_id", "page", "retry", "id"],
  decide: ["evidence_id", "present", "merge", "drop"], notes: ["evidence_id", "notes"],
  content: ["capture", "path", "side", "start_line", "end_line", "cursor"], history: ["capture", "path", "limit"],
  blame: ["capture", "path", "side", "start_line", "end_line"], lineage: ["capture", "reviewed_head", "path", "cursor"],
  metadata: ["owner", "name", "pr"], head: ["owner", "name", "pr"],
  files: ["owner", "name", "pr", "paginate", "include_corvus", "names_only", "paths", "anchors"], diff: ["owner", "name", "pr"],
  reviews: ["owner", "name", "pr"], checks: ["owner", "name", "pr"],
  identity: [], config: ["owner", "name", "ref"], repo: ["cwd"],
  find: ["cwd", "branch"], local: ["cwd", "base"],
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const matches = (value: unknown, pattern: RegExp): value is string =>
  typeof value === "string" && pattern.exec(value)?.[0] === value

class ReadFailure extends Error {
  constructor(readonly result: PrFailure) { super(result.reason) }
}
const fail = (reason: string): never => { throw new ReadFailure({ reason }) }

/**
 * Closed plain-data descriptors are copied and checked before exec. Invalid
 * controls reject for direct callers and the JSON executor without a request.
 * Full-string regex matches exclude trailing newlines; only immutable SHA refs
 * enter config URLs. No tool field can change options, headers, method or exec.
 */
function argumentsObject(input: unknown): Record<string, unknown> {
  if (!isRecord(input) || (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
    || Object.getOwnPropertySymbols(input).length) return fail("invalid-arguments")
  return Object.fromEntries(Object.getOwnPropertyNames(input).map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(input, key)!
    if (!("value" in descriptor)) return fail("invalid-arguments")
    return [key, descriptor.value]
  }))
}

/**
 * Plain array entries are checked and copied before PR I/O: only normalized
 * repository-relative paths select records, never endpoints or argv. Invalid,
 * sparse or accessor-backed selectors fail invalid-input:paths without a read.
 * Count bounds apply before deduplication; empty selects none. Only omission
 * disables selection. Names-only modes reject selection rather than lose patches.
 */
function validFilePath(path: unknown): path is string {
  return typeof path === "string" && path.length <= MAX_FILE_PATH_LENGTH
    && !/[\u0000-\u001f\u007f-\u009f\\]/.test(path) && !/^[A-Za-z]:/.test(path)
    && !path.split("/").some(segment => segment === "" || segment === "." || segment === "..")
}

function filePaths(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_FILE_PATHS) return fail("invalid-input:paths")
  const paths: string[] = []
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
    const path: unknown = descriptor && "value" in descriptor ? descriptor.value : undefined
    if (!validFilePath(path)) return fail("invalid-input:paths")
    paths.push(path)
  }
  return [...new Set(paths)]
}

/** Closed, dense plain-data anchors are copied before PR I/O. The shared path
 * oracle and safe positive RIGHT coordinates reject invalid ranges with zero
 * requests; count is bounded before copying. Only omission disables verification. */
function fileAnchors(value: unknown): PrAnchor[] {
  if (!Array.isArray(value) || value.length > MAX_FILE_PATHS) return fail("invalid-input:anchors")
  const anchors: PrAnchor[] = []
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
    if (!descriptor || !("value" in descriptor)) return fail("invalid-input:anchors")
    let item: Record<string, unknown>
    try { item = argumentsObject(descriptor.value) } catch { return fail("invalid-input:anchors") }
    const positive = (number: unknown): number is number => typeof number === "number" && Number.isSafeInteger(number) && number >= 1
    if (Object.keys(item).some(key => !["path", "line", "start_line"].includes(key))
      || !validFilePath(item.path) || !positive(item.line)
      || (Object.hasOwn(item, "start_line") && (!positive(item.start_line) || item.start_line > item.line))) return fail("invalid-input:anchors")
    anchors.push({ path: item.path, line: item.line, ...(Object.hasOwn(item, "start_line") ? { start_line: item.start_line as number } : {}) })
  }
  return anchors
}

type Target = { repo: string; endpoint: string; pr: string; cwd?: string; branch?: string; base?: string; include_corvus?: boolean; names_only?: boolean; paths?: string[]; anchors?: PrAnchor[]; captureInput?: CaptureInput; inventoryInput?: InventoryInput; evidenceInput?: EvidenceInput; reviewInput?: ReviewInput; contentInput?: ContentInput; historyInput?: HistoryInput; blameInput?: BlameInput; lineageInput?: LineageInput }
function target(op: PrOperation, input: unknown): Target {
  const args = argumentsObject(input)
  if (Object.keys(args).some(key => !KEYS[op].includes(key))) return fail("invalid-arguments")
  if (op === "brief" && args.page !== undefined && !(Number.isSafeInteger(args.page) && Number(args.page) >= 1)) return fail("invalid-input:page")
  if (["brief", "report", "state", "decide", "notes"].includes(op)) return { repo: "", endpoint: "", pr: "", reviewInput: args as unknown as ReviewInput }
  if (["content", "history", "blame", "lineage"].includes(op)) {
    if (typeof args.capture !== "string" || !args.capture.length || args.capture.length > 256) return fail("capture-unknown")
    if ((op !== "lineage" || args.path !== undefined) && !validReadPath(args.path)) return fail("invalid-input:path")
    if (args.cursor !== undefined && (typeof args.cursor !== "string" || !args.cursor.length || args.cursor.length > 2048)) return fail("invalid-cursor")
    if (args.side !== undefined && args.side !== "head" && args.side !== "base") return fail("invalid-input:side")
    for (const field of ["start_line", "end_line", "limit"] as const) {
      if (args[field] !== undefined && (typeof args[field] !== "number" || !Number.isSafeInteger(args[field]) || args[field] < 1)) return fail(`invalid-input:${field}`)
    }
    if (args.start_line !== undefined && args.end_line !== undefined && (args.start_line as number) > (args.end_line as number)) return fail("invalid-input:end_line")
    if (op === "content") return { repo: "", endpoint: "", pr: "", contentInput: args as ContentInput }
    if (op === "history") {
      if (args.limit !== undefined && (args.limit as number) > HISTORY_MAX_COMMITS) return fail("invalid-input:limit")
      return { repo: "", endpoint: "", pr: "", historyInput: args as HistoryInput }
    }
    if (op === "blame") {
      if (args.start_line === undefined) return fail("invalid-input:start_line")
      if (args.end_line === undefined || (args.end_line as number) - (args.start_line as number) >= BLAME_MAX_LINES) return fail("invalid-input:end_line")
      return { repo: "", endpoint: "", pr: "", blameInput: args as BlameInput }
    }
    if (!matches(args.reviewed_head, /^[a-f0-9]{40}$/)) return fail("invalid-input:reviewed_head")
    return { repo: "", endpoint: "", pr: "", lineageInput: args as LineageInput }
  }
  if (op === "inventory" || op === "evidence") {
    if (typeof args.capture !== "string" || !args.capture.length || args.capture.length > 256) return fail("capture-unknown")
    if (args.cursor !== undefined && (typeof args.cursor !== "string" || !args.cursor.length || args.cursor.length > 2048)) return fail("invalid-cursor")
    if (args.page !== undefined && args.cursor !== undefined) return fail("invalid-arguments")
    if (args.page !== undefined && (typeof args.page !== "number" || !Number.isSafeInteger(args.page) || args.page < 1)) return fail("invalid-input:page")
    if (args.unit !== undefined && !validUnit(args.unit)) return fail("invalid-input:unit")
    const selected: InventoryInput = { capture: args.capture, ...(args.cursor === undefined ? {} : { cursor: args.cursor as string }) }
    if (op === "inventory") return { repo: "", endpoint: "", pr: "", inventoryInput: selected }
    if (args.coordinates === undefined && args.unit !== undefined && !args.resolve_only) return { repo: "", endpoint: "", pr: "", evidenceInput: { ...args, coordinates: [] } as unknown as EvidenceInput }
    if (!Array.isArray(args.coordinates) || args.coordinates.length < 1 || args.coordinates.length > MAX_FILE_PATHS) return fail("invalid-input:coordinates")
    const coordinates: string[] = []
    for (let index = 0; index < args.coordinates.length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(args.coordinates, String(index))
      const value = descriptor && "value" in descriptor ? descriptor.value : undefined
      if (typeof value !== "string" || !value.length || value.length > EVIDENCE_COORDINATE_MAX_LENGTH) return fail("invalid-input:coordinates")
      coordinates.push(value)
    }
    if (args.resolve_only !== undefined && typeof args.resolve_only !== "boolean") return fail("invalid-input:resolve_only")
    return { repo: "", endpoint: "", pr: "", evidenceInput: { ...selected, coordinates, ...(args.resolve_only === undefined ? {} : { resolve_only: args.resolve_only as boolean }),
      ...(args.page === undefined ? {} : { page: args.page as number }), ...(args.unit === undefined ? {} : { unit: args.unit as string }) } }
  }
  if (op === "capture") {
    if (typeof args.runId !== "string" || !args.runId.trim()) return fail("invalid-input:runId")
    if (!matches(args.name, NAME) || args.name === "." || args.name === "..") return fail("invalid-input:name")
    if (args.mode !== undefined && args.mode !== "local" && args.mode !== "pr") return fail("invalid-input:mode")
    if (args.mode === "local") {
      if (["owner", "pr", "head_sha", "base_sha"].some(key => Object.hasOwn(args, key))) return fail("invalid-arguments")
      if (args.committed_range !== undefined && args.committed_range !== true) return fail("invalid-input:committed_range")
      if (args.cwd !== undefined && (typeof args.cwd !== "string" || !args.cwd.length || /[\0\r\n]/.test(args.cwd))) return fail("invalid-input:cwd")
      if (args.base !== undefined && (typeof args.base !== "string" || !args.base.length || args.base.startsWith("-") || /[\u0000-\u0020\u007f]/.test(args.base))) return fail("invalid-input:base")
      return { repo: "", endpoint: "", pr: "", captureInput: args as CaptureInput }
    }
    if (["cwd", "base", "committed_range"].some(key => Object.hasOwn(args, key))) return fail("invalid-arguments")
    for (const field of ["head_sha", "base_sha"] as const) if (!matches(args[field], /^[a-f0-9]{40}$/)) return fail(`invalid-input:${field}`)
  }
  if (op === "identity") return { repo: "", endpoint: "", pr: "" }
  if (op === "repo" || op === "find" || op === "local") {
    if (args.cwd !== undefined && (typeof args.cwd !== "string" || args.cwd.length === 0 || /[\0\r\n]/.test(args.cwd))) return fail("invalid-input:cwd")
    for (const key of ["branch", "base"] as const) {
      if (args[key] !== undefined && (typeof args[key] !== "string" || !args[key].length || args[key].startsWith("-")
        || /[\u0000-\u0020\u007f]/.test(args[key]))) return fail(`invalid-input:${key}`)
    }
    return { repo: "", endpoint: "", pr: "", ...(typeof args.cwd === "string" ? { cwd: args.cwd } : {}),
      ...(typeof args.branch === "string" ? { branch: args.branch } : {}), ...(typeof args.base === "string" ? { base: args.base } : {}) }
  }
  if (!matches(args.owner, OWNER)) return fail("invalid-input:owner")
  if (!matches(args.name, NAME) || args.name === "." || args.name === "..") return fail("invalid-input:name")
  const repo = `${args.owner}/${args.name}`
  if (op === "config") {
    if (!matches(args.ref, SHA)) return fail("invalid-input:ref")
    return { repo, endpoint: `repos/${repo}/contents/.opencode/review-config.yaml?ref=${args.ref}`, pr: "" }
  }
  const pr = typeof args.pr === "number" ? String(args.pr) : args.pr
  if (!matches(pr, /^[1-9][0-9]*$/) || !Number.isSafeInteger(Number(pr))) return fail("invalid-input:pr")
  if (op === "capture") return { repo, endpoint: `repos/${repo}/pulls/${pr}`, pr, captureInput: { ...args, pr: Number(pr) } as CaptureInput }
  if (op === "files" && args.paginate !== true) return fail("invalid-input:paginate")
  for (const key of ["include_corvus", "names_only"] as const) {
    if (args[key] !== undefined && typeof args[key] !== "boolean") return fail(`invalid-input:${key}`)
  }
  const paths = args.paths === undefined ? undefined : filePaths(args.paths)
  if (paths !== undefined && (args.names_only === true || args.include_corvus === true)) return fail("invalid-input:paths")
  const anchors = args.anchors === undefined ? undefined : fileAnchors(args.anchors)
  if (anchors !== undefined && (args.names_only === true || args.include_corvus === true)) return fail("invalid-input:anchors")
  return { repo, endpoint: `repos/${repo}/pulls/${pr}`, pr,
    include_corvus: args.include_corvus === true, names_only: args.names_only === true || args.include_corvus === true,
    ...(paths === undefined ? {} : { paths }), ...(anchors === undefined ? {} : { anchors }) }
}

/**
 * A deadline starts before every injected exec or owned spawn. Expiry fails the
 * read, kills the owned process and permits no retry of that command; injected exec owns its
 * cancellation. Positive finite timer bounds are required and cannot be disabled.
 * PATH resolves fixed gh/git commands without a shell; stdin is always closed.
 * Reads inherit env by default; the local-anchor oracle supplies scrubbed Git env.
 */
function execute(argv: string[], opts: PrOptions & { env?: NodeJS.ProcessEnv }, timeoutMs: number, stdoutLimit?: number): Promise<PrExecResult> {
  return new Promise((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams | undefined
    const timer = setTimeout(() => {
      reject(new ReadFailure({ reason: "timeout" }))
      child?.kill("SIGKILL")
    }, timeoutMs)
    const done = (value: PrExecResult) => { clearTimeout(timer); resolve(value) }
    const failed = () => { clearTimeout(timer); reject(new ReadFailure({ reason: "exec-failed" })) }
    try {
      if (opts.exec) { opts.exec(argv, { cwd: opts.cwd, ...(opts.env ? { env: opts.env } : {}) }).then(done, failed); return }
      child = spawn(argv[0], argv.slice(1), { stdio: "pipe", env: opts.env ?? process.env, cwd: opts.cwd })
      let stdout = ""
      let stderr = ""
      let stdoutBytes = 0
      let truncated = false
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        if (truncated) return
        stdoutBytes += Buffer.byteLength(chunk)
        if (stdoutLimit !== undefined && stdoutBytes > stdoutLimit) { stdout = ""; truncated = true }
        else stdout += chunk
      })
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk })
      child.once("error", failed)
      child.once("close", code => { if (code === null) failed(); else done({ code, stdout, stderr, ...(truncated ? { stdout_truncated: true } : {}) }) })
      child.stdin.on("error", failed)
      child.stdin.end()
    } catch { failed() }
  })
}

function httpStatus(result: PrExecResult): number | undefined {
  const match = /\bHTTP\s+([45][0-9]{2})\b/.exec(result.stderr)
  return match ? Number(match[1]) : undefined
}
function failure(result: PrExecResult): PrFailure {
  const status = httpStatus(result)
  if (status !== undefined) {
    const reason = status === 403 ? "forbidden" : status === 404 ? "not-found"
      : status === 406 ? "not-acceptable" : status === 413 ? "payload-too-large"
      : status === 429 ? "rate-limited" : status >= 500 ? "server-error" : "http-error"
    return { reason, http_status: status }
  }
  return { reason: /(?:error connecting to|connection (?:refused|reset)|no such host|network is unreachable|TLS handshake|unexpected EOF|i\/o timeout|dial tcp)/i.test(result.stderr)
    ? "network-error" : "exec-failed" }
}
function requireSuccess(result: PrExecResult): void {
  if (result.code !== 0 || httpStatus(result) !== undefined) throw new ReadFailure(failure(result))
}
function json(text: string): unknown {
  try { return JSON.parse(text) as unknown } catch { return fail("invalid-response") }
}
function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : fail("invalid-response")
}
function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(record) : fail("invalid-response")
}
function string(value: unknown): string {
  return typeof value === "string" ? value : fail("invalid-response")
}
function count(value: unknown, minimum = 0): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum ? value : fail("invalid-response")
}
function sha(value: unknown): string {
  return matches(value, SHA) ? value.toLowerCase() : fail("invalid-response")
}
/** GraphQL uses app/<slug>, REST <slug>[bot]; normalize at the read boundary for exact identity comparison.
 * Full-string API login validation precedes return; login() rejects malformed names as invalid-response, without a bypass. */
function canonicalLogin(value: unknown): string | undefined {
  if (matches(value, LOGIN)) return value
  return matches(value, APP_LOGIN) ? `${value.slice(4)}[bot]` : undefined
}
function login(value: unknown): string | null {
  if (value === null) return null
  return canonicalLogin(record(value).login) ?? fail("invalid-response")
}
export function parseReviewMarker(body: unknown): { head: string; path?: string; round?: number; marker: string } | undefined {
  if (typeof body !== "string") return undefined
  const first = body.split(/\r?\n/, 1)[0]
  const v1 = /^<!-- corvus-review v1 head:([A-Fa-f0-9]{40}) -->$/.exec(first)
  if (v1?.[0] === first) return { head: v1[1].toLowerCase(), marker: `<!-- corvus-review v1 head:${v1[1].toLowerCase()} -->` }
  const v2 = /^<!-- corvus-review v2 path=(\.corvus\/(?:reviews|tasks\/[A-Za-z0-9._-]+\/reviews)\/(?:pr[1-9][0-9]*|local-[A-Za-z0-9._-]+)) head=([A-Fa-f0-9]{40}) round=([1-9][0-9]*) -->$/.exec(first)
  if (!v2 || v2[0] !== first || v2[1].split("/").some(part => part === "." || part === "..") || !Number.isSafeInteger(Number(v2[3]))) return undefined
  return { path: v2[1], head: v2[2].toLowerCase(), round: Number(v2[3]),
    marker: `<!-- corvus-review v2 path=${v2[1]} head=${v2[2].toLowerCase()} round=${v2[3]} -->` }
}
/** What names a Corvus post: its round marker, or the key line on the other posts of a review that needed several. */
export const reviewMark = (body: string): string | undefined => parseReviewMarker(body)?.marker ?? /^<!-- corvus-review part=[a-f0-9]{64} -->(?=\r?\n)/.exec(body)?.[0]
function marker(body: unknown): { body_marker?: string } {
  if (typeof body !== "string") return {}
  const parsed = parseReviewMarker(body)
  return parsed ? { body_marker: parsed.marker } : {}
}

type Pages = { pages: unknown[][]; complete: boolean }
/**
 * gh's concatenated JSON page arrays are scanned before projecting any records.
 * Success requires exit success, at least one page, and exhaustion of valid JSON;
 * malformed/truncated/error output retains only validated evidence with false
 * completeness for files and reviews. Neither empty records nor patches bypass it.
 */
function pages(text: string): Pages {
  const result: unknown[][] = []
  let start = 0
  while (start < text.length) {
    while (start < text.length && /[\t\r\n ]/.test(text[start])) start++
    if (start === text.length) break
    if (text[start] !== "[") return { pages: result, complete: false }
    let depth = 0
    let quoted = false
    let escaped = false
    let end = start
    for (; end < text.length; end++) {
      const character = text[end]
      if (quoted) {
        if (escaped) escaped = false
        else if (character === "\\") escaped = true
        else if (character === '"') quoted = false
      } else if (character === '"') quoted = true
      else if (character === "[") depth++
      else if (character === "]" && --depth === 0) { end++; break }
    }
    if (depth !== 0 || quoted) return { pages: result, complete: false }
    try {
      const page: unknown = JSON.parse(text.slice(start, end))
      if (!Array.isArray(page)) return { pages: result, complete: false }
      result.push(page)
    } catch { return { pages: result, complete: false } }
    start = end
  }
  return { pages: result, complete: result.length > 0 }
}

/** Reads by unit use the checked assignment; explicit reads keep their coordinates. */
function plannedAssignment(options: EvidenceOptions | undefined, id: string, unit: string) {
  const plan = acceptedPlan(options?.stateDirectory ?? "", id)
  return (plan?.unit_plan.some(row => `${row[0]}/${row[1]}` === unit) ? plan.assigned[unit.split("/")[1]] : undefined) ?? fail(plan ? "unit-not-planned" : "plan-unavailable")
}
const plannedEvidence = (input: EvidenceInput, options?: EvidenceOptions): EvidenceInput => input.coordinates.length ? input : { ...input,
  coordinates: plannedAssignment(options, input.capture, input.unit!).find(part => part.capture === input.capture)?.coordinates ?? fail("nothing-assigned") }

type Context = { calls: number; evidenceOptions?: EvidenceOptions; contextRead?: (argv: string[], timeoutMs: number) => Promise<ContextJson>; run: (argv: string[], stdoutLimit?: number, controls?: { cwd?: string; env: NodeJS.ProcessEnv }) => Promise<PrExecResult> }
type Listing<T> = { items: T[]; complete: boolean; error?: PrFailure }
async function listing<T>(endpoint: string, context: Context, project: (value: unknown) => T): Promise<Listing<T>> {
  const items: T[] = []
  try {
    const result = await context.run(["gh", "api", "--method", "GET", "--paginate", endpoint, ...ACCEPT_JSON])
    const parsed = pages(result.stdout)
    const unsuccessful = result.code !== 0 || httpStatus(result) !== undefined
    context.calls += Math.max(0, parsed.pages.length - 1) + ((unsuccessful || !parsed.complete) && parsed.pages.length > 0 ? 1 : 0)
    let invalidRecord = false
    for (const page of parsed.pages) {
      for (const value of page) {
        try { items.push(project(value)) } catch { invalidRecord = true }
      }
    }
    const error = unsuccessful ? failure(result)
      : !parsed.complete || invalidRecord ? { reason: "invalid-response" } : undefined
    return { items, complete: !error, ...(error ? { error } : {}) }
  } catch (error) {
    return { items, complete: false, error: error instanceof ReadFailure ? error.result : { reason: "exec-failed" } }
  }
}

// Keep rename provenance internal: public files output is unchanged, but a
// new-path-only diff cannot verify GitHub's rename hunks.
const renamedFiles = new WeakSet<PrFile>()
function file(value: unknown): PrFile {
  const item = record(value)
  if (item.patch !== undefined && typeof item.patch !== "string") return fail("invalid-response")
  const projected: PrFile = {
    filename: string(item.filename), status: string(item.status),
    additions: count(item.additions), deletions: count(item.deletions),
    has_patch: typeof item.patch === "string",
    ...(typeof item.patch === "string" ? { patch: item.patch } : {}),
  }
  if (Object.hasOwn(item, "previous_filename")) renamedFiles.add(projected)
  return projected
}

function rawFile(value: unknown): RawPrFileRecord {
  const item = record(value), projected = file(value)
  return { filename: projected.filename, status: projected.status, additions: projected.additions, deletions: projected.deletions,
    ...(projected.patch === undefined ? {} : { patch: projected.patch }), ...(item.previous_filename === undefined ? {} : { previous_filename: string(item.previous_filename) }) }
}

async function prHeads(target: Target, context: Context): Promise<{ head: string; base: string }> {
  const result = await context.run(["gh", "api", "--method", "GET", target.endpoint, ...ACCEPT_JSON])
  requireSuccess(result)
  const item = record(json(result.stdout))
  if (count(item.number, 1) !== Number(target.pr)
    || string(item.html_url).toLowerCase() !== `https://github.com/${target.repo}/pull/${target.pr}`.toLowerCase()) return fail("metadata-identity-mismatch")
  return { head: sha(record(item.head).sha), base: sha(record(item.base).sha) }
}

function captureApi(target: Target, context: Context): CaptureApi {
  const [owner, name] = target.repo.split("/")
  let cached: { body: unknown } | undefined
  return {
    context: {
      description: () => cached,
      async pull(timeoutMs) {
        const response = await context.contextRead!(["gh", "pr", "view", target.pr, "--repo", target.repo, "--json", cached ? "closingIssuesReferences" : "body,closingIssuesReferences"], timeoutMs)
        return response.ok && cached ? { ok: true, value: { ...response.value, body: cached.body } } : response
      },
      issue: (issue, timeoutMs) => {
        const [issueOwner, issueName] = new URL(issue.url).pathname.split("/").slice(1)
        return context.contextRead!(["gh", "api", "--method", "GET", `repos/${issueOwner}/${issueName}/issues/${issue.number}`, ...ACCEPT_JSON], timeoutMs)
      },
    },
    async heads() {
      try {
        const response = await context.contextRead!(["gh", "api", "--method", "GET", target.endpoint, ...ACCEPT_JSON], context.evidenceOptions?.timeoutMs ?? DEFAULT_TIMEOUT_MS)
        if (!response.ok) return response
        const item = response.value
        if (count(item.number, 1) !== Number(target.pr) || string(item.html_url).toLowerCase() !== `https://github.com/${target.repo}/pull/${target.pr}`.toLowerCase()) return { ok: false, reason: "metadata-identity-mismatch" }
        if (Object.hasOwn(item, "body")) cached ??= { body: item.body }
        return { ok: true, head: sha(record(item.head).sha), base: sha(record(item.base).sha) }
      }
      catch (error) { return { ok: false, ...(error instanceof ReadFailure ? error.result : { reason: "invalid-response" }) } }
    },
    async compare(base, head) {
      try {
        const response = await context.run(["gh", "api", "--method", "GET", `repos/${target.repo}/compare/${base}...${head}`, ...ACCEPT_JSON])
        requireSuccess(response)
        return { ok: true, merge_base: sha(record(record(json(response.stdout)).merge_base_commit).sha) }
      } catch (error) { return { ok: false, ...(error instanceof ReadFailure ? error.result : { reason: "invalid-response" }) } }
    },
    files: () => listing(`${target.endpoint}/files`, context, rawFile),
    commitReader: githubCommitReader(async argv => {
      const response = await context.run(argv)
      try {
        const value: unknown = JSON.parse(response.stdout)
        if (Array.isArray(value)) context.calls += Math.max(0, value.length - 1)
          + ((response.code !== 0 || httpStatus(response) !== undefined) && value.length > 0 ? 1 : 0)
      } catch {}
      return response
    }, { owner, name }),
  }
}

const diffAnchor = (path: string): string => `diff-${createHash("sha256").update(path).digest("hex")}`
type RightHunk = { start: number; end: number }
/** API/local patch headers and every body prefix/count are the RIGHT-line oracle,
 * read after pagination and before returning postability. Only complete hunks
 * contribute contiguous added/context intervals; deleted lines never advance
 * RIGHT. Malformed/truncated hunks contribute none. No caller bypass exists. */
function rightHunks(patch: string): RightHunk[] {
  const hunks: RightHunk[] = []
  let hunk: { start: number; oldCount: number; newCount: number; old: number; right: number; valid: boolean } | undefined
  const finish = () => {
    if (hunk?.valid && hunk.old === hunk.oldCount && hunk.right === hunk.newCount && hunk.newCount > 0) {
      hunks.push({ start: hunk.start, end: hunk.start + hunk.newCount - 1 })
    }
  }
  const rows = patch.split("\n")
  if (rows.at(-1) === "") rows.pop()
  for (const row of rows) {
    if (row.startsWith("@@")) {
      finish()
      hunk = undefined
      const header = /^@@ -([0-9]+)(?:,([0-9]+))? \+([0-9]+)(?:,([0-9]+))? @@(?: .*)?$/.exec(row)
      if (!header) continue
      const oldStart = Number(header[1]), oldCount = Number(header[2] ?? 1)
      const start = Number(header[3]), newCount = Number(header[4] ?? 1)
      if (![oldStart, oldCount, start, newCount, oldStart + oldCount, start + newCount].every(Number.isSafeInteger)
        || (oldCount > 0 && oldStart < 1) || (newCount > 0 && start < 1)) continue
      hunk = { start, oldCount, newCount, old: 0, right: 0, valid: true }
    } else if (hunk) {
      if (row === "\\ No newline at end of file") continue
      if (row[0] === " ") { hunk.old++; hunk.right++ }
      else if (row[0] === "+") hunk.right++
      else if (row[0] === "-") hunk.old++
      else hunk.valid = false
      if (hunk.old > hunk.oldCount || hunk.right > hunk.newCount) hunk.valid = false
    }
  }
  finish()
  return hunks
}

/** All validated pages and eligible files are read before anchor decisions.
 * Incomplete pagination fails every anchor closed, including early matches;
 * missing files/patches and ranges outside one complete hunk remain unpostable.
 * Anchor-only results never include patches. Only omission skips these checks. */
const needsLocalPatch = (item: PrFile) => !item.patch || /patch[ _-]?omitted/i.test(item.status)
function verifyAnchors(anchors: PrAnchor[], items: PrFile[], complete: boolean, localPatches = new Map<string, string>()): PrAnchorResult[] {
  const byPath = new Map(items.map(item => [item.filename, item]))
  const parsed = new Map<string, RightHunk[]>()
  return anchors.map(anchor => {
    const item = byPath.get(anchor.path)
    const patch = item && (needsLocalPatch(item) ? localPatches.get(anchor.path) : item.patch)
    const source = complete && localPatches.has(anchor.path) ? "local" : "api"
    let reason: PrAnchorResult["reason"]
    if (!complete) reason = "incomplete-pagination"
    else if (!item) reason = "path-not-in-pr"
    else if (!patch) reason = "no-patch"
    else {
      let hunks = parsed.get(anchor.path)
      if (!hunks) { hunks = rightHunks(patch); parsed.set(anchor.path, hunks) }
      const start = anchor.start_line ?? anchor.line
      if (!hunks.some(hunk => start >= hunk.start && anchor.line <= hunk.end)) {
        reason = hunks.filter(hunk => start <= hunk.end && anchor.line >= hunk.start).length > 1 ? "spans-hunks" : "outside-hunk"
      }
    }
    return { ...anchor, postable: reason === undefined, source, ...(reason ? { reason } : {}), diff_anchor: diffAnchor(anchor.path) }
  })
}

/** Fallback oracle: validated REST PR identity/head/base bracket a fresh complete
 * file listing and local object reads,
 * before anchor decisions. Exact commit resolution and stable SHAs are required;
 * missing objects, movement, malformed/truncated output or Git failure leaves
 * no-patch, never a guessed anchor. Only complete listings with requested patchless
 * non-renamed files enable this route; renamed/previous_filename records retain
 * no-patch because a new-path-only diff loses rename pairing. Paths-only/unfiltered
 * reads never invoke it. Git controls
 * are scrubbed before exec, replacement/lazy-fetch disabled and literal pathspecs
 * plus no external diff/textconv keep PR paths/config out of execution. No bypass. */
async function localAnchorPatches(target: Target, context: Context, items: PrFile[], complete: boolean): Promise<Map<string, string>> {
  const patches = new Map<string, string>()
  const requested = new Set(target.anchors?.map(anchor => anchor.path))
  const missing = items.filter(item => requested.has(item.filename) && needsLocalPatch(item)
    && item.status !== "renamed" && !renamedFiles.has(item))
  if (!complete || !missing.length) return patches
  try {
    const identity = () => prHeads(target, context)
    const before = await identity()
    const fresh = await listing(`${target.endpoint}/files`, context, file)
    if (!fresh.complete || missing.some(item => !fresh.items.some(current => current.filename === item.filename
      && current.status === item.status && current.additions === item.additions && current.deletions === item.deletions
      && needsLocalPatch(current) && current.status !== "renamed" && !renamedFiles.has(current)))) return patches
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")))
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1",
      GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1" })
    const git = async (args: string[], cwd?: string) => {
      const result = await context.run(["git", "-c", "core.fsmonitor=false", ...args], 64 * 1024 * 1024, { ...(cwd ? { cwd } : {}), env })
      if (result.code !== 0 || result.stdout_truncated) return fail("git-read-failed")
      return result.stdout
    }
    const root = (await git(["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, "")
    if (!root.startsWith("/") || /[\0\r\n]/.test(root)) return patches
    for (const ref of [before.base, before.head]) {
      if (sha((await git(["rev-parse", "--verify", `${ref}^{commit}`], root)).trim()) !== ref) return patches
    }
    const merge = sha((await git(["merge-base", before.base, before.head], root)).trim())
    for (const item of missing) {
      try {
        const patch = await git(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-U3", `${merge}...${before.head}`, "--", item.filename], root)
        if (patch) patches.set(item.filename, patch)
      } catch { /* One unreadable file does not discard other verified file hunks. */ }
    }
    const after = await identity()
    if (after.head !== before.head || after.base !== before.base) patches.clear()
  } catch { patches.clear() }
  return patches
}
function review(value: unknown): PrReview {
  const item = record(value)
  return {
    id: count(item.id, 1), user: login(item.user), state: string(item.state),
    commit_id: item.commit_id === null ? null : sha(item.commit_id),
    submitted_at: item.submitted_at === null ? null : string(item.submitted_at),
    html_url: string(item.html_url), body: string(item.body), ...marker(item.body),
  }
}
function findingIdentity(body: unknown, id: number): FindingIdentity {
  const identities = typeof body === "string" ? [...new Set(findingIdsInText(body))] : []
  if (identities.length !== 1) return { finding_id: `thread-${id}` }
  return parseFindingId(identities[0])!
}
function comment(value: unknown): PrComment {
  const item = record(value)
  const id = count(item.id, 1)
  return {
    id, pull_request_review_id: count(item.pull_request_review_id, 1),
    in_reply_to_id: item.in_reply_to_id === undefined || item.in_reply_to_id === null ? null : count(item.in_reply_to_id, 1),
    html_url: string(item.html_url), body: string(item.body), path: string(item.path),
    line: item.line === null ? null : count(item.line, 1),
    original_line: item.original_line === null ? null : count(item.original_line, 1),
    ...(item.start_line === undefined ? {} : { start_line: item.start_line === null ? null : count(item.start_line, 1) }),
    ...(item.original_start_line === undefined ? {} : { original_start_line: item.original_start_line === null ? null : count(item.original_start_line, 1) }),
    user: login(item.user), commit_id: sha(item.commit_id), original_commit_id: sha(item.original_commit_id),
    ...findingIdentity(item.body, id),
  }
}

/**
 * Only API-rooted threads from review IDs with a marker or part key produce legacy threads/dispositions.
 * Additive prior_threads includes all reviewers; REST cannot establish resolution
 * or outdated state, so both stay null (a null line alone is not either oracle).
 * Read IDs/reply links before joining; duplicates, missing parents or cycles keep
 * thread coverage incomplete. Bodies remain untrusted source evidence, so every disposition is unknown
 * with commit evidence, never a claimed fix/refusal. No marker grants authority.
 */
function threads(reviews: PrReview[], comments: PrComment[], complete: boolean): Pick<PrData["reviews"], "threads" | "dispositions" | "complete_threads" | "prior_threads"> {
  const priorIds = new Set(reviews.filter(item => reviewMark(item.body)).map(item => item.id))
  const byId = new Map(comments.map(item => [item.id, item]))
  const allRoots = comments.filter(item => item.in_reply_to_id === null)
  const roots = allRoots.filter(item => priorIds.has(item.pull_request_review_id))
  const groups = new Map(allRoots.map(root => [root.id, { root, replies: [] as PrComment[] }]))
  const legacyGroups = new Map(roots.map(root => [root.id, { root, replies: [] as PrComment[] }]))
  let completeThreads = complete && byId.size === comments.length && new Set(reviews.map(item => item.id)).size === reviews.length
  for (const item of comments) {
    if (item.in_reply_to_id === null) continue
    let current = item
    const seen = new Set([item.id])
    while (current.in_reply_to_id !== null) {
      const parent = byId.get(current.in_reply_to_id)
      if (!parent || seen.has(parent.id)) { completeThreads = false; break }
      seen.add(parent.id)
      current = parent
    }
    if (current.in_reply_to_id === null) {
      groups.get(current.id)?.replies.push(item)
      legacyGroups.get(current.id)?.replies.push(item)
    }
  }
  return {
    threads: [...legacyGroups.values()], complete_threads: completeThreads,
    prior_threads: [...groups.values()].map(group => ({ ...group,
      is_corvus_review: priorIds.has(group.root.pull_request_review_id), is_resolved: null, is_outdated: null })),
    dispositions: roots.map(root => ({
      finding_id: root.finding_id, ...(root.axis ? { axis: root.axis } : {}),
      ...(root.dimension ? { dimension: root.dimension } : {}),
      thread_url: root.html_url, state: "unknown", evidence: root.original_commit_id,
    })),
  }
}

/**
 * Auth status account entries, not arbitrary login-like text, are the fallback
 * oracle. Inspect each entry's own success and active flag for github.com before
 * returning a login. Ambiguity or malformed flags fail unknown even if another
 * entry looks usable. Only user-API HTTP 403 enables this one fallback; nothing
 * permits inactive, failed, timed-out or other-host entries to establish identity.
 */
function activeLogin(result: PrExecResult): string | undefined {
  if (![0, 1].includes(result.code)) return undefined
  const candidates: string[] = []
  let activeEntries = 0
  let invalid = false
  for (const output of [result.stdout, result.stderr]) {
    const lines = output.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/)
    let entry: { github: boolean; login?: string; active: string[] } | undefined
    const finish = () => {
      if (entry?.github) {
        if (entry.active.length !== 1 || !["true", "false"].includes(entry.active[0])) invalid = true
        else if (entry.active[0] === "true") {
          activeEntries++
          if (entry.login) candidates.push(entry.login)
        }
      }
      entry = undefined
    }
    for (const line of lines) {
      const heading = /^\s*[✓✔Xx!]\s+(?:Logged in to|Failed to log in to|Timeout trying to log in to)\s/.test(line)
      if (heading) {
        finish()
        const success = /^\s*[✓✔]\s+Logged in to github\.com account (\S+) \([^\r\n]+\)\s*$/.exec(line)
        entry = {
          github: /(?:Logged in to|Failed to log in to|Timeout trying to log in to) github\.com (?:account|using token)\b/.test(line),
          active: [], ...(success && matches(success[1], LOGIN) ? { login: success[1] } : {}),
        }
      } else if (/^\S/.test(line)) finish()
      else {
        const active = /^\s*- Active account: (\S+)\s*$/.exec(line)
        if (entry && active) entry.active.push(active[1])
      }
    }
    finish()
  }
  return !invalid && activeEntries === 1 && candidates.length === 1 ? candidates[0] : undefined
}

type OperationResult<O extends PrOperation> = ({ ok: true } & PrData[O]) | ({ ok: false } & PrFailure)
type Handlers = { [O in PrOperation]: (target: Target, context: Context) => Promise<OperationResult<O>> }

function repository(text: string): { owner: string; name: string } | undefined {
  const parts = text.split("/")
  if (parts.length !== 2) return undefined
  const [owner, name] = parts
  return matches(owner, OWNER) && matches(name, NAME) && name !== "." && name !== ".." ? { owner, name } : undefined
}

/**
 * Repository identity comes from validated gh output, then origin's GitHub URL,
 * read before any PR request or mutation. Both failures return no-repository;
 * malformed or other-host remotes never establish a target. Only a usable gh
 * result skips the fallback; cwd selects process context, never shell arguments.
 */
async function repositoryFromContext(context: Context): Promise<OperationResult<"repo">> {
  try {
    const result = await context.run(["gh", "repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"])
    requireSuccess(result)
    const repo = repository(result.stdout.replace(/\r?\n$/, ""))
    if (repo) return { ok: true, ...repo, source: "gh" }
  } catch { /* The local origin remains available when gh fails. */ }
  try {
    const result = await context.run(["git", "remote", "get-url", "origin"])
    if (result.code !== 0) return { ok: false, reason: "no-repository" }
    const remote = result.stdout.replace(/\r?\n$/, "")
    const match = /^(?:git@github\.com:|ssh:\/\/git@github\.com(?::[0-9]+)?\/|https:\/\/github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(remote)
    const repo = match?.[0] === remote ? repository(match[1]) : undefined
    if (repo) return { ok: true, ...repo, source: "git-remote" }
  } catch { /* Neither source established a repository. */ }
  return { ok: false, reason: "no-repository" }
}

/**
 * UTF-8 patch bytes (or the owned spawn's overflow flag) are checked before a
 * diff is returned. Both PR and local consumers get oversized, never a partial
 * patch, above MAX_DIFF_BYTES; equality is allowed. No caller option disables
 * this ceiling. Owned spawns discard overflow while draining; injected execs
 * own their buffering. These read operations perform no repository mutation.
 */
function boundedDiff(result: PrExecResult): { diff: string; oversized: boolean } {
  const oversized = result.stdout_truncated === true || Buffer.byteLength(result.stdout) > MAX_DIFF_BYTES
  return { diff: oversized ? "" : result.stdout, oversized }
}

function candidate(value: unknown): PrCandidate {
  const item = record(value)
  return { number: count(item.number, 1), url: string(item.url), state: string(item.state), headRefName: string(item.headRefName) }
}

async function gitRead(context: Context, args: string[], stdoutLimit?: number): Promise<PrExecResult> {
  const result = await context.run(["git", ...args], stdoutLimit)
  if (result.code !== 0) return fail("git-read-failed")
  return result
}

async function defaultBranch(context: Context): Promise<{ name: string; ref: string }> {
  const remote = await context.run(["git", "symbolic-ref", "refs/remotes/origin/HEAD"])
  if (remote.code === 0) {
    const ref = remote.stdout.replace(/\r?\n$/, "")
    if (!ref.startsWith("refs/remotes/origin/") || /[\u0000-\u0020\u007f]/.test(ref)) return fail("invalid-response")
    const name = ref.slice("refs/remotes/origin/".length)
    if (!name) return fail("invalid-response")
    return { name, ref }
  }
  for (const name of ["main", "master"]) {
    const ref = `refs/heads/${name}`
    const result = await context.run(["git", "show-ref", "--verify", "--quiet", ref])
    if (result.code === 0) return { name, ref }
    if (result.code !== 1) return fail("git-read-failed")
  }
  return fail("no-default-branch")
}

async function localChanges(target: Target, context: Context): Promise<OperationResult<"local">> {
  const { checkGitFloor, createGitRunner, GitFailure, CANONICAL_DIFF_CONFIG, CANONICAL_DIFF_FLAGS } = await import("./review-git")
  const { crossesReviewStateBoundary, parseRawRecords } = await import("./review-evidence-manifest")
  const fs = await import("node:fs")
  const { join } = await import("node:path")
  const { withEphemeralRunArea } = await import("./review-run-area")
  const { reviewStateDirectory } = await import("./review-state-root")
  const { captureLocalSnapshot, localLiveProfile } = await import("./review-local-snapshot")
  const { isReviewStatePath } = await import("./review-code-head")
  const locator = createGitRunner({ exec: async (argv, options) => {
    const result = await context.run(["git", ...argv], options.maxBytes, { env: options.env })
    return { code: result.code, stdout: Buffer.from(result.stdout), stderr: result.stderr }
  } })
  const location = await locator.run({ cwd: process.cwd(), indexFile: "/dev/null" }, ["rev-parse", "--show-toplevel"])
  if (location.code !== 0) return fail("repository-unavailable")
  const repoRoot = location.stdout.toString("utf8").trimEnd(), runner = createGitRunner({ timeoutMs: context.evidenceOptions?.timeoutMs })
  const stateDirectory = await reviewStateDirectory(repoRoot, async args => {
    const result = await runner.run({ cwd: repoRoot, indexFile: "/dev/null" }, args)
    return { code: result.code, stdout: result.stdout.toString("utf8"), stderr: result.stderr }
  })
  if (!stateDirectory) return fail("repository-unavailable")
  const operation = async (area: import("./review-run-area").RunArea): Promise<OperationResult<"local">> => {
    const captured = await captureLocalSnapshot({ repoRoot, base: target.base, area, runner })
    if (!captured.ok && captured.reason === "git-unsupported") {
      const floor = await checkGitFloor(runner, repoRoot)
      if (!floor.ok || (floor.version.split(".").map((part, i) => Number(part) - [2, 36, 0][i]).find(value => value !== 0) ?? 0) >= 0) return fail("git-unsupported")
      let profile: import("./review-git").GitProfile = { cwd: repoRoot, indexFile: join(area.root, "unused-index"), config: [["core.fsmonitor", ""]] }
      const run = async (args: string[]) => {
        const value = await runner.run(profile, args)
        return { code: value.code, stdout: value.stdout.toString("utf8"), stderr: value.stderr }
      }
      const read = async (args: string[]) => {
        const value = await run(args)
        if (value.code !== 0) return fail("git-read-failed")
        return value.stdout
      }
      const branch = (await read(["branch", "--show-current"])).trimEnd() || null
      const head_sha = sha((await read(["rev-parse", "HEAD"])).trim())
      const { gitCommitReader } = await import("./review-code-head")
      const code = await resolveCodeHead(head_sha, gitCommitReader(run))
      if (!code.ok) return fail(code.reason)
      const base = await defaultBranch({ ...context, run: argv => run(argv.slice(1)) })
      const merge_base = sha((await read(["merge-base", target.base ?? base.ref, head_sha])).trim())
      const aheadText = (await read(["rev-list", "--count", `${merge_base}..${head_sha}`])).trim()
      if (!matches(aheadText, /^[0-9]+$/)) return fail("invalid-response")
      const live = await localLiveProfile({ repoRoot, head: head_sha, area, runner }).catch(() => fail(runner.remainingMs() ? "git-read-failed" : "timeout"))
      profile = live.profile
      const ahead = count(Number(aheadText)), flags = ["--no-ext-diff", "--no-textconv", "--no-color"]
      const stat = await read(["diff", ...flags, "--stat", merge_base, "--", ".", ":(top,exclude).corvus/**"])
      const names = await read(["diff", ...flags, "--name-only", "-z", merge_base, "--"])
      const status = await run(["status", "--porcelain"]), indexFlags = await run(["ls-files", "-v", "-z"])
      const dirty = status.code !== 0 || status.stdout.length > 0 || indexFlags.code !== 0
        || indexFlags.stdout.split("\0").some(record => /^[a-zS] /.test(record)) || live.configuredFilters
      const path = join(area.root, "local-live.patch")
      const patch = await runner.stream(profile, ["diff", ...flags, "-p", merge_base, "--", ".", ":(top,exclude).corvus/**"], { path, ceilingBytes: MAX_DIFF_BYTES })
      if (!patch.exceeded && patch.code !== 0) return fail("git-read-failed")
      if (!runner.remainingMs()) return fail("timeout")
      const bounded = patch.exceeded ? { diff: "", oversized: true } : boundedDiff({ code: 0, stdout: fs.readFileSync(path, "utf8"), stderr: "" })
      return { ok: true, branch, head_sha, code_head: code.code_head, default_branch: base.name, merge_base, ahead,
        excluded_corvus: names.split("\0").filter(isCorvusFile).length, changed_files: names.split("\0").filter(Boolean), stat, ...bounded, dirty,
        disclosures: [{ kind: "local-snapshot-unavailable", detail: `Git ${floor.version}: live tracked-file diff only; frozen staged/disk views and untracked-file patches are unavailable. Content filters are disabled; configured filters, index flags or unavailable status count as dirty.` }] }
    }
    if (!captured.ok) return fail(captured.detail === "listing-deadline" ? "timeout" : captured.detail === "no-default-branch" ? captured.detail : captured.reason)
    if (captured.merge_base === null || captured.base_tree === null) return fail(captured.patch_unavailable ?? "objects-unavailable")
    const { branch, code_head, default_branch, merge_base, dirty, disclosures } = captured
    const profile = { ...captured.store.read, config: [...captured.store.read.config ?? [], ...CANONICAL_DIFF_CONFIG] }
    const pair = [captured.base_tree, captured.worktree_tree, "--"]
    let inventory = parseRawRecords(await runner.read(profile, ["diff", ...CANONICAL_DIFF_FLAGS, "--raw", "-z", ...pair]))
    const flags = inventory.some(record => (record.status === "R" || record.status === "C") && record.old_path !== undefined
      && (crossesReviewStateBoundary(record.path, record.old_path) || isCorvusFile(record.path) !== isCorvusFile(record.old_path)))
      ? [...CANONICAL_DIFF_FLAGS.filter(flag => !/^-[MCl]/.test(flag)), "--no-renames"] : CANONICAL_DIFF_FLAGS
    if (flags !== CANONICAL_DIFF_FLAGS) inventory = parseRawRecords(await runner.read(profile, ["diff", ...flags, "--raw", "-z", ...pair]))
    const names = (await runner.read(profile, ["diff", ...flags, "--name-only", "-z", ...pair])).toString("utf8")
    const committed = (await runner.read(profile, ["diff", ...CANONICAL_DIFF_FLAGS, "--no-renames", "--name-only", "-z", merge_base, captured.observed_head, "--"])).toString("utf8")
    const changed_files = [...new Set([...names.split("\0").filter(Boolean), ...committed.split("\0").filter(isReviewStatePath)])]
      .sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
    let stat = (await runner.read(profile, ["diff", ...flags, "--stat", ...pair])).toString("utf8")
    const numeric = (await runner.read(profile, ["diff", ...flags, "--numstat", "-z", ...pair])).toString("utf8").split("\0")
    const rows: { excluded: boolean; added: number; deleted: number }[] = []
    for (let at = 0; at < numeric.length && numeric[at]; at++) {
      const record = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(numeric[at])
      if (!record) return fail("invalid-response")
      const paths = record[3] ? [record[3]] : [numeric[++at], numeric[++at]]
      rows.push({ excluded: paths.every(isCorvusFile), added: Number(record[1]) || 0, deleted: Number(record[2]) || 0 })
    }
    if (rows.some(row => row.excluded)) {
      const lines = stat.split("\n"), included = rows.filter(row => !row.excluded)
      const added = included.reduce((sum, row) => sum + row.added, 0), deleted = included.reduce((sum, row) => sum + row.deleted, 0)
      const summary = [` ${included.length} file${included.length === 1 ? "" : "s"} changed`,
        ...(added || !deleted ? [`${added} insertion${added === 1 ? "" : "s"}(+)`] : []),
        ...(deleted || !added ? [`${deleted} deletion${deleted === 1 ? "" : "s"}(-)`] : [])].join(", ")
      stat = included.length ? [...rows.flatMap((row, index) => row.excluded ? [] : [lines[index]]), summary, ""].join("\n") : ""
    }
    const patchPath = join(area.root, "local.patch")
    const patchPair = [...pair, ".", ":(top,exclude).corvus/**"]
    const streamed = await runner.stream(profile, ["diff", ...flags, "-p", "-U3", ...patchPair], { path: patchPath, ceilingBytes: MAX_DIFF_BYTES })
    const result = (bounded: { diff: string; oversized: boolean }): OperationResult<"local"> => ({ ok: true, branch, head_sha: captured.observed_head, code_head, default_branch, merge_base,
      ahead: captured.ahead!, changed_files, stat, ...bounded, dirty, disclosures, excluded_corvus: changed_files.filter(isCorvusFile).length })
    if (streamed.exceeded) return result({ diff: "", oversized: true })
    if (streamed.code !== 0) return fail("git-read-failed")
    return result(boundedDiff({ code: 0, stdout: fs.readFileSync(patchPath, "utf8"), stderr: "" }))
  }
  let operationFailure: { error: unknown } | undefined
  try {
    return await withEphemeralRunArea(stateDirectory, area => operation(area).catch(error => {
      operationFailure = { error }
      throw error
    }))
  } catch (error) {
    if (operationFailure && error === operationFailure.error) {
      if (error instanceof GitFailure) return fail(error.reason === "timeout" ? "timeout" : "git-read-failed")
      throw error
    }
    return fail("run-area-unavailable")
  }
}

const isCorvusFile = (name: string): boolean => name.startsWith(".corvus/")

async function codeHead(target: Target, context: Context, tip: string): Promise<string> {
  const [owner, name] = target.repo.split("/")
  const result = await resolveCodeHead(tip, githubCommitReader(async argv => {
    const response = await context.run(argv)
    try {
      const pages: unknown = JSON.parse(response.stdout)
      if (Array.isArray(pages)) context.calls += Math.max(0, pages.length - 1)
        + ((response.code !== 0 || httpStatus(response) !== undefined) && pages.length > 0 ? 1 : 0)
    } catch {}
    return response
  }, { owner, name }))
  if (!result.ok) throw new ReadFailure({ reason: result.reason, ...(result.http_status === undefined ? {} : { http_status: result.http_status }) })
  return result.code_head
}

function reviewStateHeader(header: string): boolean {
  const quoted = /^diff --git "a\/\.corvus\/(?:[^"\\]|\\.)*" (.*)$/.exec(header)
  if (quoted) return /^(?:"b\/\.corvus\/(?:[^"\\]|\\.)*"|b\/\.corvus\/[^"\\]*)$/.test(quoted[1])
  if (!header.startsWith("diff --git a/.corvus/")) return false
  const quote = header.indexOf(' "')
  if (quote >= 0) return /^"b\/\.corvus\/(?:[^"\\]|\\.)*"$/.test(header.slice(quote + 1))
  if (/["\\]/.test(header)) return false
  const body = header.slice("diff --git ".length), middle = (body.length - 1) / 2
  if (Number.isInteger(middle) && body.startsWith(" b/", middle) && body.slice(2, middle) === body.slice(middle + 3)) return true
  let candidates = 0
  for (const match of header.matchAll(/ b\//g)) {
    candidates++
    if (!header.startsWith(".corvus/", match.index! + 3)) return false
  }
  return candidates > 0
}

function filterDiff(text: string): { text: string; excluded_corvus: number } {
  let excluded_corvus = 0
  const sections = text.split(/(?=^diff --git )/m).filter(section => {
    const header = section.split("\n", 1)[0]
    const renamed = /^(rename|copy) from ([^\n]*)\n\1 to ([^\n]*)(?:\n|$)/m.exec(section)
    const statePath = (path: string) => isCorvusFile(path.startsWith('"') ? path.slice(1, -1) : path)
    const excluded = renamed ? statePath(renamed[2]) && statePath(renamed[3]) : reviewStateHeader(header)
    if (excluded) excluded_corvus++
    return !excluded
  })
  return { text: sections.join(""), excluded_corvus }
}

const handlers: Handlers = {
  async capture(target, context) { return captureEvidence(target.captureInput!, context.evidenceOptions ?? {}, target.captureInput!.mode === "local" ? undefined : captureApi(target, context)) },
  async inventory(target, context) { return inventoryEvidence(target.inventoryInput!, context.evidenceOptions ?? {}) },
  async evidence(target, context) { return readEvidence(plannedEvidence(target.evidenceInput!, context.evidenceOptions), context.evidenceOptions ?? {}) },
  async brief(target, context) { return briefUnit(target.reviewInput!, context.evidenceOptions ?? {}) },
  async report(target, context) { return reportUnit(target.reviewInput!, context.evidenceOptions ?? {}) },
  async state(target, context) { return reviewState(target.reviewInput!, context.evidenceOptions ?? {}) },
  async decide(target, context) { return decideFindings(target.reviewInput!, context.evidenceOptions ?? {}) },
  async notes(target, context) { return addNotes(target.reviewInput!, context.evidenceOptions ?? {}) },
  async content(target, context) { return readContent(target.contentInput!, context.evidenceOptions ?? {}) },
  async history(target, context) { return readHistory(target.historyInput!, context.evidenceOptions ?? {}) },
  async blame(target, context) { return readBlame(target.blameInput!, context.evidenceOptions ?? {}) },
  async lineage(target, context) { return readLineage(target.lineageInput!, context.evidenceOptions ?? {}) },
  async repo(_target, context) { return repositoryFromContext(context) },
  async find(target, context) {
    const result = await context.run(target.branch === undefined
      ? ["gh", "pr", "view", "--json", "number,url,headRefName,state"]
      : ["gh", "pr", "list", "--head", target.branch, "--state", "all", "--json", "number,url,state,headRefName", "--limit", "5"])
    if (result.code !== 0 && httpStatus(result) === undefined && /^no pull requests found\b[^\r\n]*\r?\n?$/i.test(result.stderr)) {
      return { ok: true, found: false, candidates: [] }
    }
    requireSuccess(result)
    const candidates = target.branch === undefined ? [candidate(json(result.stdout))] : records(json(result.stdout)).map(candidate)
    if (target.branch !== undefined && candidates.some(item => item.headRefName !== target.branch)) return fail("discovery-branch-mismatch")
    if (candidates.length !== 1) return { ok: true, found: false, candidates }
    const { number, url, state } = candidates[0]
    return { ok: true, found: true, number, url, state }
  },
  async local(target, context) { return localChanges(target, context) },
  async metadata(target, context) {
    const result = await context.run(["gh", "pr", "view", target.pr, "--repo", target.repo, "--json", METADATA_FIELDS])
    requireSuccess(result)
    const item = record(json(result.stdout))
    const number = count(item.number, 1)
    const url = string(item.url)
    if (number !== Number(target.pr) || url.toLowerCase() !== `https://github.com/${target.repo}/pull/${target.pr}`.toLowerCase()) return fail("metadata-identity-mismatch")
    if (typeof item.isDraft !== "boolean" || typeof item.isCrossRepository !== "boolean") return fail("invalid-response")
    const head_sha = sha(item.headRefOid)
    const code_head = await codeHead(target, context, head_sha)
    return {
      ok: true, number, url, title: string(item.title), state: string(item.state),
      body: string(item.body), labels: records(item.labels),
      closingIssuesReferences: records(item.closingIssuesReferences), latestReviews: records(item.latestReviews),
      reviewDecision: item.reviewDecision === null ? null : string(item.reviewDecision),
      isDraft: item.isDraft, mergeable: string(item.mergeable), head_sha, code_head, isCrossRepository: item.isCrossRepository,
      author: item.author === null ? null : { login: login(item.author)! },
      baseRefName: string(item.baseRefName), baseRefOid: sha(item.baseRefOid),
      headRefName: string(item.headRefName), headRefOid: sha(item.headRefOid), changedFiles: count(item.changedFiles),
      additions: count(item.additions), deletions: count(item.deletions),
    }
  },
  async head(target, context) {
    const result = await context.run(["gh", "api", "--method", "GET", target.endpoint, ...ACCEPT_JSON])
    requireSuccess(result)
    const item = record(json(result.stdout))
    const head_sha = sha(record(item.head).sha)
    return { ok: true, head_sha, code_head: await codeHead(target, context, head_sha), base_sha: sha(record(item.base).sha) }
  },
  async files(target, context) {
    const result = await listing(`${target.endpoint}/files`, context, value => target.names_only ? string(record(value).filename) : file(value))
    const items = result.items.filter(item => target.include_corvus || !isCorvusFile(typeof item === "string" ? item : item.filename))
    // Select only after validating every page/record; a matching early page never
    // proves complete pagination. Patches are returned intact, without truncation.
    // missing_paths means not observed when pagination failed, not confirmed absent;
    // .corvus exclusion still applies and its count excludes only state records.
    const requested = target.paths === undefined ? undefined : new Set(target.paths)
    // Only selected patch records gain GitHub's Files-tab anchor, hashing the
    // exact API filename as UTF-8; unfiltered/names-only serialization stays intact.
    const selected = requested === undefined ? items : (items as PrFile[])
      .filter(item => requested.has(item.filename))
      .map(item => ({ ...item, diff_anchor: diffAnchor(item.filename) }))
    const found = new Set(result.items.map(item => typeof item === "string" ? item : item.filename))
    const localPatches = target.anchors === undefined ? undefined : await localAnchorPatches(target, context, items as PrFile[], result.complete)
    const data = { ...(target.anchors !== undefined && target.paths === undefined ? {} : { files: selected as PrFile[] | string[] }),
      excluded_corvus: result.items.length - items.length,
      ...(target.paths === undefined ? {} : { missing_paths: target.paths.filter(path => !found.has(path)) }),
      ...(target.anchors === undefined ? {} : { anchors: verifyAnchors(target.anchors, items as PrFile[], result.complete, localPatches) }) }
    return result.error ? { ok: false, ...result.error, ...data, complete_pagination: false }
      : { ok: true, ...data, complete_pagination: result.complete }
  },
  async diff(target, context) {
    const result = await context.run(["gh", "api", "--method", "GET", target.endpoint, "-H", "Accept: application/vnd.github.v3.diff"], MAX_DIFF_BYTES)
    const status = httpStatus(result)
    if (status === 406 || status === 413) return { ok: true, oversized: true, http_status: status }
    requireSuccess(result)
    const bounded = boundedDiff(result)
    return bounded.oversized ? { ok: true, oversized: true } : { ok: true, oversized: false, ...filterDiff(bounded.diff) }
  },
  async reviews(target, context) {
    const reviews = await listing(`${target.endpoint}/reviews`, context, review)
    const comments: Listing<PrComment> = reviews.error ? { items: [], complete: false } : await listing(`${target.endpoint}/comments`, context, comment)
    const complete = reviews.complete && comments.complete
    const data = { reviews: reviews.items, ...threads(reviews.items, comments.items, complete), complete_pagination: complete }
    const error = reviews.error ?? comments.error
    return error ? { ok: false, ...error, ...data, complete_pagination: false } : { ok: true, ...data }
  },
  async checks(target, context) {
    const result = await context.run(["gh", "pr", "checks", target.pr, "--repo", target.repo, "--json", "name,state,link"])
    if (httpStatus(result) !== undefined) throw new ReadFailure(failure(result))
    if (result.code === 1 && result.stdout.trim() === "" && /^no checks reported on the '[^\r\n]*' branch\r?\n?$/.test(result.stderr)) {
      return { ok: true, checks: [] }
    }
    if (![0, 1, 8].includes(result.code) || (result.code !== 0 && (result.stderr.trim() !== "" || result.stdout.trim() === ""))) throw new ReadFailure(failure(result))
    const items = json(result.stdout)
    if (!Array.isArray(items)) return fail("invalid-response")
    return { ok: true, checks: items.map(value => {
      const item = record(value)
      return { name: string(item.name), state: string(item.state), link: string(item.link) }
    }) }
  },
  async identity(_target, context) {
    const result = await context.run(["gh", "api", "user", "--jq", ".login"])
    if (httpStatus(result) === 403) {
      const status = await context.run(["gh", "auth", "status"])
      const name = activeLogin(status)
      if (name) return { ok: true, login: name }
      return { ok: false, login: null, reason: "identity-unavailable", http_status: 403 }
    }
    requireSuccess(result)
    const name = result.stdout.replace(/\r?\n$/, "")
    if (!matches(name, LOGIN)) return fail("identity-unavailable")
    return { ok: true, login: name }
  },
  async config(target, context) {
    const result = await context.run(["gh", "api", "--method", "GET", target.endpoint, "-H", "Accept: application/vnd.github.raw+json"])
    if (httpStatus(result) === 404) return { ok: true, present: false, http_status: 404 }
    requireSuccess(result)
    return { ok: true, present: true, yaml: result.stdout }
  },
}

/**
 * Validation precedes every read; only fixed handlers can construct argv. Errors
 * return fixed reason codes and stderr HTTP status, never raw diagnostics/bodies.
 * Explicit diff text, file patches, config YAML and metadata/review/comment bodies
 * are untrusted source data. These rules apply to all exported entrypoints.
 * api_calls counts dispatched gh commands plus observed extra pagination arrays and
 * a failed next page. gh's hidden internal requests and pages lost on timeout are
 * not observable through exec; the count is not an HTTP wire-traffic measurement.
 */
async function perform<O extends PrOperation>(op: O, input: unknown, options: PrOptions): Promise<PrResult<PrData[O]>> {
  const context: Context = { calls: 0, run: async () => fail("invalid-options") }
  try {
    const destination = target(op, input)
    if (options.cwd !== undefined && (typeof options.cwd !== "string" || options.cwd.length === 0 || /[\0\r\n]/.test(options.cwd))) return fail("invalid-cwd")
    const opts = { exec: options.exec, timeoutMs: options.timeoutMs,
      cwd: destination.cwd === undefined ? options.cwd : resolve(options.cwd ?? process.cwd(), destination.cwd) }
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) return fail("invalid-timeout")
    if (opts.exec !== undefined && typeof opts.exec !== "function") return fail("invalid-exec")
    const capturedOp = op === "capture" || op === "inventory" || op === "evidence"
    const deadline = Date.now() + timeoutMs
    context.evidenceOptions = { stateDirectory: options.stateDirectory, cwd: opts.cwd, timeoutMs, gitExec: options.gitExec, sessionId: options.sessionId, agent: options.agent, callId: options.callId }
    if (op === "capture") context.contextRead = (argv, remaining) => {
      context.calls++
      return readContextJson(argv, { exec: opts.exec, cwd: opts.cwd, timeoutMs: Math.max(1, Math.min(remaining, deadline - Date.now())) })
    }
    context.run = async (argv, stdoutLimit, controls) => {
      const remaining = capturedOp ? Math.min(timeoutMs, deadline - Date.now()) : timeoutMs
      if (remaining <= 0) return fail("timeout")
      if (argv[0] === "gh") context.calls++
      const result = await execute(argv, controls ? { ...opts, ...controls, cwd: controls.cwd ?? opts.cwd } : opts, remaining, stdoutLimit)
      if (!isRecord(result) || !Number.isInteger(result.code) || typeof result.stdout !== "string" || typeof result.stderr !== "string") return fail("invalid-exec-result")
      return result
    }
    return { ...await handlers[op](destination, context), api_calls: context.calls }
  } catch (error) {
    return {
      ok: false, ...(error instanceof ReadFailure ? error.result : { reason: "invalid-response" }),
      ...(op === "identity" ? { login: null } : {}), ...(op === "checks" ? { unavailable: true as const } : {}),
      ...(op === "files" || op === "reviews" ? { complete_pagination: false as const } : {}),
      api_calls: context.calls,
    }
  }
}

export const metadata = (input: PrLocator, opts: PrOptions = {}) => perform("metadata", input, opts)
export const head = (input: PrLocator, opts: PrOptions = {}) => perform("head", input, opts)
export const files = (input: PrFilesInput, opts: PrOptions = {}) => perform("files", input, opts)
export const diff = (input: PrLocator, opts: PrOptions = {}) => perform("diff", input, opts)
export const reviews = (input: PrLocator, opts: PrOptions = {}) => perform("reviews", input, opts)
export const checks = (input: PrLocator, opts: PrOptions = {}) => perform("checks", input, opts)
export const identity = (opts: PrOptions = {}) => perform("identity", {}, opts)
export const repo = (input: PrRepoInput = {}, opts: PrOptions = {}) => perform("repo", input, opts)
export const find = (input: PrFindInput = {}, opts: PrOptions = {}) => perform("find", input, opts)
export const local = (input: PrLocalInput = {}, opts: PrOptions = {}) => perform("local", input, opts)
export const config = (input: PrConfigInput, opts: PrOptions = {}) => perform("config", input, opts)

const POSTED_REVIEWS = `query($owner:String!,$name:String!,$pr:Int!){viewer{login} repository(owner:$owner,name:$name){
  object(expression:"HEAD:.opencode/review-config.yaml"){... on Blob{text isTruncated}}
  pullRequest(number:$pr){reviews(last:100){nodes{fullDatabaseId body lastEditedAt}}}}}`
/** Read for the proof of pulled rounds, not a tool operation: the asking account, the default branch's trusted_reviewers and the bodies of
 * reviews that were never edited. An unusable list trusts nobody else; every other missing field rejects. */
export async function postedReviews(owner: string, name: string, pr: number, options: PrOptions): Promise<{ viewer: string; trusted: string[]; bodies: Map<string, string> }> {
  const result = await execute(["gh", "api", "--hostname", "github.com", "graphql", "-f", `query=${POSTED_REVIEWS}`, "-f", `owner=${owner}`,
    "-f", `name=${name}`, "-F", `pr=${pr}`], options, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  requireSuccess(result)
  const { viewer, repository } = record(record(json(result.stdout)).data), { object, pullRequest } = record(repository)
  const unedited = records(record(record(pullRequest).reviews).nodes).filter(node => node.lastEditedAt === null)
  let list: unknown
  try { if (record(object).isTruncated === false) list = record(yaml.load(string(record(object).text), { schema: yaml.JSON_SCHEMA })).trusted_reviewers } catch {}
  return { viewer: string(login(viewer)).toLowerCase(), bodies: new Map(unedited.map(node => [string(node.fullDatabaseId), string(node.body)])),
    trusted: Array.isArray(list) && list.every(item => matches(item, LOGIN)) ? list.map(item => item.toLowerCase()) : [] }
}

/** Capture host-only exec/deadline options; tool callers receive JSON strings. */
export function createPrExecutor(options: PrOptions = {}): (input: unknown) => Promise<string> {
  const opts = { exec: options.exec, timeoutMs: options.timeoutMs, cwd: options.cwd, stateDirectory: options.stateDirectory, gitExec: options.gitExec, sessionId: options.sessionId, agent: options.agent, callId: options.callId }
  return async input => {
    try {
      const { op, ...args } = argumentsObject(input)
      if (typeof op !== "string" || !Object.hasOwn(KEYS, op)) return fail("invalid-op")
      return JSON.stringify(await perform(op as PrOperation, args, opts))
    } catch (error) {
      return JSON.stringify({ ok: false, ...(error instanceof ReadFailure ? error.result : { reason: "invalid-arguments" }), api_calls: 0 })
    }
  }
}
