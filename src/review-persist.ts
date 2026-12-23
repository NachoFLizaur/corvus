import { Buffer } from "node:buffer"
import { createHash, randomUUID } from "node:crypto"
import * as nodeFs from "node:fs"
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path"
import { isDeepStrictEqual } from "node:util"
import yaml from "js-yaml"
import { measure, type CandidateRequest, type ReviewPayloadFs } from "./review-payload"
import { isReviewCallerAllowed, REVIEW_CALLERS } from "./review-callers"
import { classifyReviewPath, completedStagingName, LIGHT_REVIEW_DIRECTORY, reviewStagingPath, UNIT_PLAN_REJECTION_FILE } from "./review-storage-class"
import { fullReviewPresentation } from "./review-presentation"
import { DIMENSIONS, identityFromRoot, invocationIdentity, unitPlanIssue, type UnitPlanIssue, type UnitTuple } from "./review-document-shape"
import { REVIEW_INPUT_MAX_BYTES, largestInputFields, validateEvidenceReference, validateReviewInput, validateReviewInputFields, type InputFieldSize, type ReviewInputValidation } from "./review-input-schema"
import { canonicalEvidenceJson } from "./review-evidence-identity"
import { resolveEvidenceRecord } from "./review-evidence-ops"
import { dispatchLine, INPUT_FIRST, planUnits, sharedInput } from "./review-detection"
import { capturedByRun, checkPlan, planEvidence, type PlanReport, type PlanRequest } from "./review-unit-plan"
import { frozenContextSummary, readFrozenContext } from "./review-evidence-context"
import { candidateMarkdownWarnings, type ReviewCandidateWarning } from "./review-markdown"
import type { ReceiptOptions } from "./review-receipts"
import { executeDelivery, type DeliveryResult } from "./review-delivery"
import { assembleSeededCandidate, beginCandidateSeed, readCandidateSeed, readSavedCandidate, savedCandidateErrorReason, SavedCandidateError,
  seededCommentOrder, validCandidateSeed, type CandidateSeed, type SavedCandidateResult } from "./review-saved-candidate"
import { canonicalJsonBytes, isReviewDigest, isReviewHead, isReviewUuid, regularFileBytes,
  ReviewStateFileError, reviewIoDiagnostic } from "./review-state-io"
import { status as lockStatus } from "./review-lock"
export { localReviewNamespace } from "./review-document-shape"

export type ReviewPersistFs = Omit<ReviewPayloadFs, "writeFileSync"> & {
  writeFileSync(path: string, data: Uint8Array, options: { flag: "wx"; mode: number }): void
  mkdirSync(path: string): void
  renameSync(oldPath: string, newPath: string): void
  unlinkSync(path: string): void
  rmSync?(path: string, options: { recursive: true; force: true }): void
  linkSync?(existingPath: string, newPath: string): void
}
export type PersistOptions = { reviewStateRoot: string; fs?: ReviewPersistFs; stateDirectory?: string; receipts?: ReceiptOptions }
type InputInput = { reviewRoot: string; input: object }
type MetaInput = { reviewRoot: string; headSha: string; meta: object; name: string }
type FactsInput = { reviewRoot: string; facts: object }
type CandidateInput = { reviewRoot: string; candidate: CandidateRequest }
type PersistRejection = {
  ok: false
  reason: "invalid-arguments" | "invalid-op" | "invalid-review-state-root" | "invalid-head-sha"
    | "stale-generation" | "seed-digest-mismatch" | "seed-read-error" | "revision-gains-identities" | "base-comments-required" | "invalid-base-comments"
    | "generation-read-error" | "generation-member-digest-mismatch" | "generation-manifest-digest-mismatch" | "invalid-generation-candidate"
    | "receipt-store-unavailable" | "saved-elsewhere-no-local-receipt" | "missing-or-corrupt" | "publication-outcome-unknown"
    | "duplicate-or-contradictory" | "unbalanced-markdown"
    | "invalid-json" | "invalid-yaml"
    | "unknown-field" | "missing-field" | "invalid-field" | "chunk-field-collision"
    | "unbreakable-line" | "line-too-long" | "path-outside-root" | "path-resolution-error"
    | "not-regular-file" | "symlink-target" | "write-error" | "read-error" | "encoding-error"
    | "readback-mismatch" | "cleanup-error" | "unknown-record" | "not-found"
    | "unknown-staging" | "incomplete-staging" | "chunk-too-large"
    | "part-count-conflict" | "part-type-conflict" | "merge-conflict" | "caller-not-allowed" | "artifact-event-not-allowed"
    | "input-schema" | "input-too-large" | "evidence-unknown" | "context-unknown"
    | "invalid-review-identity" | "plan-too-large" | "not-lock-owner" | "plan-incomplete" | "review-input-missing"
  pointer?: string
  detail?: string
  bytes?: number
  limit?: number
  largest_fields?: InputFieldSize[]
  count?: number
  expectedBytes?: number
  actualBytes?: number
  length?: number
  missing?: StagingGap[]
  unexpected?: Array<number | string>
  index?: number
  field?: string
  value?: unknown
  expected?: string
  code?: string
}
export type WriteResult = PersistRejection | {
  ok: true; path: string; sha256: string; lines: number; bytes: number
  warnings?: ReviewCandidateWarning[]
}
type ReadFactsResult = PersistRejection | {
  ok: true; facts: object; sha256: string; lines: number; copied_forward?: true
}
type ReadFactsInput = { reviewRoot: string; legacy_root?: string; owner?: string; name?: string; pr?: number | null; branch?: string }

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
type Operation = "write_input" | "write_meta" | "write_candidate" | "write_facts" | "read_facts" | "read_generation"
  | "write_delivery" | "read_delivery"
type StagingOperation = "begin" | "append" | "finalize" | "abort" | "status"
type StagingFs = ReviewPersistFs & Required<Pick<ReviewPersistFs, "rmSync" | "linkSync">>
const LINE_LIMIT = 1_900
const STRING_LIMIT = 1_500
const KEYS: Record<Operation, readonly string[]> = {
  write_input: ["reviewRoot", "input"],
  write_meta: ["reviewRoot", "headSha", "meta", "name"],
  write_candidate: ["reviewRoot", "candidate"],
  write_facts: ["reviewRoot", "facts"],
  read_facts: ["reviewRoot", "legacy_root", "owner", "name", "pr", "branch"],
  read_generation: ["reviewRoot", "code_head", "round", "generation_id", "owner", "name", "pr", "branch", "field", "comment", "part", "evidence_id"],
  write_delivery: ["reviewRoot", "code_head", "round", "generation_id", "runId", "owner", "name", "pr", "branch", "delivery"],
  read_delivery: ["reviewRoot", "code_head", "round", "generation_id", "owner", "name", "pr", "branch"],
}
const META_NAMES = new Set(["decision.yaml", "completion.yaml", "authorization.yaml", "review-action.yaml", "unit-plan.yaml"])
const STAGING_KEYS: Record<StagingOperation, readonly string[]> = {
  begin: ["reviewRoot", "target", "commit_id", "event",
    "base", "code_head", "owner", "name", "pr", "branch"],
  append: ["reviewRoot", "staging_id", "part", "parts", "key", "value", "chunk", "path", "comment", "field", "text", "anchor"],
  finalize: ["reviewRoot", "staging_id", "expected_keys", "expected_comments", "base_comments"],
  abort: ["reviewRoot", "staging_id"],
  status: ["reviewRoot", "staging_id"],
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const digest = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex")
const lineCount = (text: string): number => text === "" ? 0 : text.split("\n").length - Number(text.endsWith("\n"))
const overlong = (text: string): boolean => text.split("\n").some(line => line.length > LINE_LIMIT)
const missing = (error: unknown): boolean => isRecord(error) && error.code === "ENOENT"
const inside = (root: string, path: string): boolean => {
  const suffix = relative(root, path)
  return suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix)
}

class PersistFailure extends Error {
  constructor(readonly result: PersistRejection) { super(result.reason) }
}
function fail(reason: PersistRejection["reason"], details: Pick<PersistRejection, "field"> = {}): never { throw new PersistFailure({ ok: false, reason, ...details }) }

/** Validation reads only the JSON snapshot before filesystem mutation. Diagnostics
 * retain small offending values; JSON over 256 characters becomes a 256-character
 * preview (including ellipsis), never an unbounded echo. Rejection stays advisory
 * bookkeeping, and no caller can disable validation or this output bound. */
function rejectUnitPlan(issue: UnitPlanIssue): never {
  const value = issue.value ?? null
  const encoded = JSON.stringify(value)
  throw new PersistFailure({ ok: false, reason: "invalid-field", ...issue, value: encoded.length > 256 ? encoded.slice(0, 255) + "…" : value })
}

export const UNIT_PLAN_MAX_TUPLES = 512
const PLAN_FOCUS_MAX_LENGTH = 400
const PLAN_REJECTION_MAX_BYTES = 1_024
const UNIT_PLAN_ROW_HINT = "unit_plan row must be [pass_style, unit_id, axis, dimension, ...dimensions]"
type PlanRejection = { schema: "unit-plan-rejection/1"; run_key: string; code_head: string; count: number; limit: number }

function normalizeUnitPlanMeta(meta: unknown): { unit_plan: UnitTuple[]; count: number } {
  const { unit_plan, evidence_id, groups = {}, final = false, delta_base, focus = {}, exclusions = [], passes = {}, ...extra } = isRecord(meta) ? meta : {}
  const checkable = isReviewDigest(evidence_id) && typeof final === "boolean" && (delta_base === undefined || isReviewHead(delta_base)) && isRecord(groups)
    && Object.values(groups).every(selectors => Array.isArray(selectors) && selectors.every(selector => typeof selector === "string"))
    && isRecord(focus) && Object.values(focus).every(text => typeof text === "string" && text.trim().length > 0 && text.length <= PLAN_FOCUS_MAX_LENGTH)
    && isRecord(passes) && Object.entries(passes).every(([check, on]) => DIMENSIONS.some(value => value === check) && typeof on === "boolean")
    && Array.isArray(exclusions) && exclusions.every(row => isRecord(row) && Object.keys(row).sort().join(",") === "dimensions,pattern" && typeof row.pattern === "string" && Array.isArray(row.dimensions) && row.dimensions.every(value => DIMENSIONS.includes(value)))
  if (!isRecord(meta) || unit_plan === undefined && evidence_id === null || Object.keys(extra).length || !(evidence_id === null ? Object.keys(meta).length === 2 : checkable))
    rejectUnitPlan({ index: -1, field: "meta", value: meta,
      expected: "{unit_plan, evidence_id: null} or {evidence_id, groups: {m001: [path#*, path#2, folder/#*]}, unit_plan?, passes?: {security: false}, final?: boolean, delta_base?: 40-hex head, focus?: {q001: at most 400 characters}, exclusions?: [{pattern, dimensions}]}" })
  if (!Array.isArray(unit_plan ?? [])) rejectUnitPlan({ index: -1, field: "meta", value: meta.unit_plan,
    expected: "unit_plan must be an array of tuple or grouped rows" })
  const plan: UnitTuple[] = [], seen = new Set<string>()
  let count = 0
  for (const [index, row] of ((unit_plan ?? []) as unknown[]).entries()) {
    if (!Array.isArray(row) || row.length < 4) rejectUnitPlan({ index, field: "meta", value: row, expected: UNIT_PLAN_ROW_HINT })
    for (let column = 3; column < row.length; column++) {
      const tuple = [row[0], row[1], row[2], row[column]], issue = unitPlanIssue([tuple])
      if (issue) rejectUnitPlan({ ...issue, index,
        field: issue.field.replace("unit_plan[0]", `unit_plan[${index}]`).replace(/\[3\]$/, `[${column}]`) })
      const key = JSON.stringify(tuple)
      if (seen.has(key)) rejectUnitPlan({ index, field: "meta", value: row, expected: "unit_plan tuples must be unique" })
      seen.add(key); count++
      if (count <= UNIT_PLAN_MAX_TUPLES) plan.push(tuple as UnitTuple)
    }
  }
  return { unit_plan: plan, count }
}

function planRunKey(reviewRoot: string, opts: PersistOptions): string | null {
  const lock = lockStatus({ reviewRoot }, opts)
  if (!("holders" in lock) || !lock.holders.length || lock.holders.some(row => row.run_id !== lock.holders[0].run_id)) return null
  return digest(Buffer.from(lock.holders[0].run_id))
}

function planRejection(reviewRoot: string, runKey: string, codeHead: string, opts: PersistOptions): PlanRejection | null {
  try {
    const bytes = regularFileBytes(targetPath(reviewRoot, UNIT_PLAN_REJECTION_FILE, opts, false), opts.fs ?? nodeFs, undefined, PLAN_REJECTION_MAX_BYTES)
    const value: unknown = JSON.parse(bytes.toString("utf8"))
    if (!isRecord(value) || Object.keys(value).sort().join(",") !== "code_head,count,limit,run_key,schema"
      || value.schema !== "unit-plan-rejection/1" || value.run_key !== runKey || value.code_head !== codeHead
      || !Number.isSafeInteger(value.count) || (value.count as number) <= UNIT_PLAN_MAX_TUPLES || value.limit !== UNIT_PLAN_MAX_TUPLES) return null
    return value as PlanRejection
  } catch (error) {
    if (error instanceof ReviewStateFileError || error instanceof SyntaxError || missing(error)
      || error instanceof PersistFailure && ["not-found", "symlink-target", "not-regular-file"].includes(error.result.reason)) return null
    throw error
  }
}

/** A bounded regular record is read only for the requested run/head; foreign or malformed records cannot establish a ceiling reason. */
export function hasUnitPlanRejection(reviewRoot: string, runId: string, codeHead: string, opts: PersistOptions): boolean {
  return planRejection(reviewRoot, digest(Buffer.from(runId)), codeHead, opts) !== null
}

function rejectPlanSize(reviewRoot: string, codeHead: string, count: number, opts: PersistOptions): PersistRejection {
  const runKey = planRunKey(reviewRoot, opts)
  if (!runKey) fail("not-lock-owner")
  const record: PlanRejection = { schema: "unit-plan-rejection/1", run_key: runKey, code_head: codeHead, count, limit: UNIT_PLAN_MAX_TUPLES }
  const path = targetPath(reviewRoot, UNIT_PLAN_REJECTION_FILE, opts, true)
  if (planRunKey(reviewRoot, opts) !== runKey) fail("not-lock-owner")
  const saved = persist(path, canonicalJsonBytes(record).toString("utf8"), opts.fs ?? nodeFs)
  return saved.ok ? { ok: false, reason: "plan-too-large", count, limit: UNIT_PLAN_MAX_TUPLES } : saved
}

function clearPlanRejection(reviewRoot: string, codeHead: string, opts: PersistOptions): void {
  const runKey = planRunKey(reviewRoot, opts)
  if (!runKey) return
  let rejected: PlanRejection | null
  try { rejected = planRejection(reviewRoot, runKey, codeHead, opts) }
  catch (error) { if (error instanceof PersistFailure) throw error; throw new PersistFailure({ ok: false, reason: "read-error", ...reviewIoDiagnostic(error) }) }
  if (!rejected) return
  if (planRunKey(reviewRoot, opts) !== runKey) fail("not-lock-owner")
  try { (opts.fs ?? nodeFs).unlinkSync(targetPath(reviewRoot, UNIT_PLAN_REJECTION_FILE, opts, false)) }
  catch { fail("cleanup-error") }
}

/** Only the run that captured the evidence and holds the lock plans it. Its old plan is withdrawn and removed before anything is checked, so no rejected write leaves one in force.
 * Only a null write from a run without a captured patch keeps it. The caller calls `owned` right before it writes the file and `accept` right after; a lock taken over meanwhile refuses there. */
function checkUnitPlan(reviewRoot: string, headSha: string, meta: unknown, opts: PersistOptions): ReturnType<typeof normalizeUnitPlanMeta> & { report?: PlanReport; owned?: () => void; accept?: () => boolean } {
  const id = isRecord(meta) ? meta.evidence_id : undefined, state = opts.stateDirectory, runKey = planRunKey(reviewRoot, opts)
  const evidence = state && typeof id === "string" ? planEvidence(state, id, headSha) : undefined, held = evidence ? [evidence] : state && runKey ? capturedByRun(state, runKey, headSha) : []
  if (evidence && evidence.runKey !== runKey) fail("not-lock-owner")
  for (const old of held) old.withdraw()
  if (held.length) try { (opts.fs ?? nodeFs).unlinkSync(targetPath(reviewRoot, `${headSha}/unit-plan.yaml`, opts, false)) }
  catch (error) { if (!(error instanceof PersistFailure)) fail("cleanup-error"); else if (error.result.reason !== "not-found") throw error }
  const plan = normalizeUnitPlanMeta(meta)
  if (id === null ? held.length : !evidence) throw new PersistFailure({ ok: false, reason: "evidence-unknown",
    pointer: "/meta/evidence_id", detail: "Supply the evidence_id captured for headSha; null is only for a head this run has not captured with a patch." })
  if (!evidence || plan.count > UNIT_PLAN_MAX_TUPLES) return plan
  const review_root = resolveReviewDirectory(reviewRoot, opts.reviewStateRoot, opts.fs ?? nodeFs, true).path
  if (!sharedInput(review_root, evidence.identity.evidence_id)) throw new PersistFailure({ ok: false, reason: "review-input-missing", expected: INPUT_FIRST })
  const { plan: checked, report } = checkPlan(evidence, { ...meta as PlanRequest, unit_plan: plan.unit_plan, review_root })
  if (!checked) throw new PersistFailure({ ok: false, reason: "plan-incomplete", ...report,
    expected: "Correct the groups once and send final: true. A group of several files holds at most 800 changed code lines and 3,200 in total; a requirement group at most 3,200, so name the files its requirements concern. Writes are not merged, so each one carries all groups and focus texts." })
  const owned = () => { if (planRunKey(reviewRoot, opts) !== evidence.runKey) fail("not-lock-owner") }
  return { unit_plan: checked.unit_plan, count: checked.unit_plan.length, owned, accept: () => { owned(); return evidence.accept(checked) }, report: { ...report, dispatch: planUnits(checked).map(unit => dispatchLine(checked.evidence_id, unit)) } }
}

/**
 * JSON data descriptors are the serialization oracle, read before any mutation.
 * All writers reject cycles, accessors and non-JSON values rather than invoking
 * toJSON or silently dropping evidence. No option bypasses this snapshot.
 */
function snapshot(value: unknown, ancestors = new Set<object>()): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value !== "object" || ancestors.has(value)) fail("invalid-json")
  const array = Array.isArray(value)
  if (!array && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) fail("invalid-json")
  if (Object.getOwnPropertySymbols(value).length) fail("invalid-json")
  const keys = Object.keys(value)
  if (array && (keys.length !== value.length || keys.some((key, index) => key !== String(index)))) fail("invalid-json")
  ancestors.add(value)
  const entries = keys.map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !("value" in descriptor)) fail("invalid-json")
    return [key, snapshot(descriptor.value, ancestors)] as const
  })
  ancestors.delete(value)
  return array ? entries.map(([, item]) => item) : Object.fromEntries(entries)
}

type DirectoryReason = "invalid-review-state-root" | "path-outside-root" | "path-resolution-error" | "not-found"
export class ReviewDirectoryError extends Error {
  constructor(readonly reason: DirectoryReason, readonly path: string, cause?: unknown) {
    super(reason, { cause })
  }
}
type DirectoryFs = Pick<ReviewPersistFs, "lstatSync" | "statSync" | "realpathSync" | "mkdirSync">

export const isReviewPath = (path: string): boolean => classifyReviewPath(path).reviewPath
export const isLegacyReviewPath = (path: string): boolean => classifyReviewPath(path).legacyReviewPath
export { LIGHT_REVIEW_DIRECTORY } from "./review-storage-class"

function reviewLocation(reviewRoot: string, reviewStateRoot: string, fs: DirectoryFs) {
  const configured = resolve(reviewStateRoot)
  const conventional = basename(configured) === "reviews" && basename(dirname(configured)) === ".corvus"
  const workspaceRoot = basename(configured) === ".corvus"
  const anchor = conventional ? dirname(dirname(configured)) : dirname(configured)
  const realAnchor = fs.realpathSync(anchor)
  const root = resolve(realAnchor, relative(anchor, configured))
  const absolute = resolve((conventional || workspaceRoot) && reviewRoot.startsWith(".corvus/") ? anchor : configured, reviewRoot)
  return { configured, conventional, workspaceRoot, anchor, realAnchor, root, absolute }
}

/**
 * The canonical new-layout namespace is read before creating the tool-owned
 * class. Callers supply the shared root, never a class or descendant. A real,
 * direct class child is required; aliases reject even inside the host root.
 * Failure withholds all light writes; no input can disable this routing.
 */
export function resolveLightReviewDirectory(reviewRoot: string, reviewStateRoot: string, fs: DirectoryFs, create: boolean): string {
  const namespace = (hostRoot: string, path: string) => {
    return classifyReviewPath(path, { hostRoot }).kind === "namespace-root"
  }
  const location = reviewLocation(reviewRoot, reviewStateRoot, fs)
  const requested = classifyReviewPath(location.absolute, { hostRoot: location.configured, realRoot: location.root })
  if (requested.kind !== "namespace-root") {
    throw new ReviewDirectoryError("path-outside-root", reviewRoot)
  }
  const { root, path: parent } = resolveReviewDirectory(reviewRoot, reviewStateRoot, fs, create)
  if (!namespace(root, parent)) {
    throw new ReviewDirectoryError("path-outside-root", reviewRoot)
  }
  const expected = resolve(parent, LIGHT_REVIEW_DIRECTORY)
  const path = resolveReviewDirectory(expected, reviewStateRoot, fs, create).path
  if (path !== expected || fs.lstatSync(expected).isSymbolicLink()) throw new ReviewDirectoryError("path-outside-root", expected)
  return path
}

/**
 * The host workspace and real directory chain are the containment oracle. Check
 * the requested namespace before mkdir, then check each ancestor before creating
 * its child and recheck before descent. Host-root components cannot redirect via
 * symlinks; namespace symlinks must stay inside that root. Persist writers and
 * lock.acquire create missing directories; reads/release never do. Invalid paths
 * fail closed for every consumer, with no bypass. Preflight cannot prevent a
 * concurrent directory replacement between checks and filesystem operations.
 * A .corvus host root admits only reviews/<namespace> or tasks/<task>/reviews/<namespace>;
 * this layout is checked before descent. Legacy namespaces are read-only, and
 * symlinked directories under the widened host root reject instead of admitting task files.
 */
export function resolveReviewDirectory(reviewRoot: string, reviewStateRoot: string, fs: DirectoryFs, create: boolean): { root: string; path: string } {
  const reject = (reason: DirectoryReason, path = reviewRoot): never => { throw new ReviewDirectoryError(reason, path) }
  if (typeof reviewStateRoot !== "string" || !isAbsolute(reviewStateRoot)
    || /[\u0000-\u001f\u007f]/.test(reviewStateRoot)) reject("invalid-review-state-root")
  if (!reviewRoot || /[\\\u0000-\u001f\u007f]/.test(reviewRoot) || reviewRoot.split("/").includes("..")) reject("path-outside-root")
  try {
     const { configured, conventional, workspaceRoot, anchor, realAnchor, root, absolute } = reviewLocation(reviewRoot, reviewStateRoot, fs)
     if (!fs.statSync(realAnchor).isDirectory()) reject("path-resolution-error", anchor)
     const base = inside(configured, absolute) ? configured : inside(root, absolute) ? root : undefined
     if (!base || absolute === base) return reject("path-outside-root")
     if (workspaceRoot && !isReviewPath(relative(base, absolute))) return reject("path-outside-root")
     if (create && (workspaceRoot || conventional) && isLegacyReviewPath(absolute)) return reject("path-outside-root")
    const descend = (parent: string, part: string, hostRoot: boolean): string => {
      const next = resolve(parent, part)
      try { fs.lstatSync(next) } catch (error) {
        if (!create || !missing(error)) throw error
        try { fs.mkdirSync(next) } catch (mkdirError) {
          if (!isRecord(mkdirError) || mkdirError.code !== "EEXIST") throw mkdirError
        }
      }
      const real = fs.realpathSync(next)
       if (hostRoot ? real !== next : !inside(root, real)) reject("path-outside-root", next)
       if (workspaceRoot && real !== next) reject("path-outside-root", next)
      if (!fs.statSync(real).isDirectory()) reject("path-resolution-error", next)
      return real
    }
    let parent = realAnchor
    for (const part of relative(anchor, configured).split(sep).filter(Boolean)) parent = descend(parent, part, true)
    for (const part of relative(base, absolute).split(sep).filter(Boolean)) parent = descend(parent, part, false)
    return { root, path: parent }
  } catch (error) {
    if (error instanceof ReviewDirectoryError) throw error
    throw new ReviewDirectoryError(missing(error) ? "not-found" : "path-resolution-error", reviewRoot, error)
  }
}

function rejectTargetError(error: unknown): never {
  if (error instanceof PersistFailure) throw error
  fail(error instanceof ReviewDirectoryError ? error.reason : missing(error) ? "not-found" : "path-resolution-error")
}

/** The contained directory is checked before leaf I/O; symlink/non-file leaves fail closed without a bypass. */
function targetPath(reviewRoot: string, file: string, opts: PersistOptions, create: boolean): string {
  const fs = opts.fs ?? nodeFs
  try {
    const { path: parent } = resolveReviewDirectory(`${reviewRoot}/${dirname(file)}`, opts.reviewStateRoot, fs, create)
    const target = resolve(parent, basename(file))
    let metadata: ReturnType<ReviewPersistFs["lstatSync"]>
    try { metadata = fs.lstatSync(target) } catch (error) {
      if (create && missing(error)) return target
      throw error
    }
    if (metadata.isSymbolicLink()) fail("symlink-target")
    if (!fs.statSync(target).isFile()) fail("not-regular-file")
    return target
  } catch (error) {
    rejectTargetError(error)
  }
}

function preflightInputTarget(input: unknown, opts: PersistOptions, operation?: string): void {
  if (!input || typeof input !== "object" || !opts || typeof opts.reviewStateRoot !== "string" || !isAbsolute(opts.reviewStateRoot)) return
  const value = (key: string) => Object.getOwnPropertyDescriptor(input, key)?.value
  const op = operation ?? value("op"), root = value("reviewRoot")
  if (typeof root !== "string" || !(op === "write_input" || op === "begin" && value("target") === "input")) return
  const fs = opts.fs ?? nodeFs
  let location: ReturnType<typeof reviewLocation>
  try { location = reviewLocation(root, opts.reviewStateRoot, fs) }
  catch (error) { rejectTargetError(error) }
  if ((location.workspaceRoot || location.conventional) && isLegacyReviewPath(location.absolute)) fail("path-outside-root")
  try { targetPath(root, op === "begin" ? ".staging/input/manifest.json" : "review-input.json", opts, false) }
  catch (error) {
    // Missing contained targets are created only after content validation succeeds.
    if (!(error instanceof PersistFailure && error.result.reason === "not-found")) throw error
  }
}

/**
 * Serialized bytes are the write oracle. An exclusive sibling temp is written
 * before rename; full final-file read-back must equal those bytes before success
 * or a digest is returned. Every writer rejects I/O, cleanup or equality failure,
 * with no body diagnostics and no bypass. Rename is atomic, not a durability or
 * rollback guarantee: a failure after rename may leave the new file installed.
 */
function persist(path: string, text: string, fs: ReviewPersistFs): WriteResult {
  const expected = Buffer.from(text, "utf8")
  const temp = resolve(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)
  let temporary = false
  let result: WriteResult
  try {
    try {
      fs.writeFileSync(temp, Buffer.from(expected), { flag: "wx", mode: 0o600 })
      temporary = true
      fs.renameSync(temp, path)
      temporary = false
    } catch (error) {
      // A failed exclusive write can leave a partial file, but EEXIST is not ours.
      if (!isRecord(error) || error.code !== "EEXIST") temporary = true
      fail("write-error")
    }
    let actual: Buffer
    try { actual = fs.readFileSync(path) } catch { fail("read-error") }
    if (!actual.equals(expected)) {
      result = { ok: false, reason: "readback-mismatch", expectedBytes: expected.length, actualBytes: actual.length }
    } else {
      result = { ok: true, path, sha256: digest(actual), lines: lineCount(text), bytes: actual.length }
    }
  } catch (error) {
    result = error instanceof PersistFailure ? error.result : { ok: false, reason: "write-error" }
  }
  if (temporary) {
    try { fs.unlinkSync(temp) } catch (error) {
      if (!missing(error)) return { ok: false, reason: "cleanup-error" }
    }
  }
  return result
}

function boundary(text: string, limit: number): number {
  let end = 0
  for (let index = 0; index < Math.min(text.length, limit); index++) {
    if (text[index] === " " || text[index] === "\t" || text[index] === ",") end = index + 1
  }
  return end
}

function wrapQuotedYaml(line: string): string {
  if (line.length <= LINE_LIMIT) return line
  const token = [...line.matchAll(/"(?:\\.|[^"\\])*"/g)].at(-1)
  if (!token || token.index + token[0].length !== line.length) fail("unbreakable-line")
  let prefix = line.slice(0, token.index + 1)
  let rest = token[0].slice(1, -1)
  const indent = /^ */.exec(line)![0] + "  "
  const lines: string[] = []
  while (prefix.length + rest.length + 1 > LINE_LIMIT) {
    let end = 0
    const limit = LINE_LIMIT - prefix.length - 1
    for (let index = 0; index < rest.length && index < limit; index++) {
      if (rest[index] === "\\") { index++; continue }
      if (rest[index] === " " || rest[index] === ",") end = index + 1
    }
    if (!end) fail("unbreakable-line")
    lines.push(prefix + rest.slice(0, end) + "\\")
    rest = rest.slice(end)
    prefix = indent + (rest.startsWith(" ") ? "\\" : "")
  }
  return [...lines, prefix + rest + '"'].join("\n")
}

// YAML line lengths and decoded equality are checked before writes; unsplittable or changed values reject.
// No option disables this ceiling; canonical candidate strings are measured separately.
function formatYaml(text: string): string {
  if (!overlong(text)) return text
  for (const token of text.matchAll(/[^\s,]+/g)) {
    if (token[0].length > LINE_LIMIT) fail("unbreakable-line")
  }
  try {
    const value: unknown = yaml.load(text, { schema: yaml.JSON_SCHEMA })
    const options = { schema: yaml.JSON_SCHEMA, indent: 2, lineWidth: 1_800, noRefs: false }
    let emitted = yaml.dump(value, options)
    if (overlong(emitted)) {
      emitted = yaml.dump(value, { ...options, forceQuotes: true, quotingType: '"', lineWidth: -1 })
        .split("\n").map(wrapQuotedYaml).join("\n")
    }
    if (overlong(emitted)) fail("unbreakable-line")
    if (!isDeepStrictEqual(value, yaml.load(emitted, { schema: yaml.JSON_SCHEMA }))) fail("invalid-yaml")
    return text.endsWith("\n") ? emitted : emitted.replace(/\n$/, "")
  } catch (error) {
    if (error instanceof PersistFailure) throw error
    fail("invalid-yaml")
  }
}

/**
 * Decoded string lengths and escaped JSON line lengths are checked before writes.
 * Chunks retain every delimiter: joining them recovers the original string.
 * Prefer newline boundaries, then word/comma boundaries, then a Unicode-safe cut
 * for a single oversized source line. R2 rejects key collisions or a serialized
 * line that still exceeds the ceiling; neither ceiling has a bypass.
 */
// JSON.stringify's escaped length (ECMA-262 QuoteJSONString), per code point.
function jsonCharWidth(text: string, index: number): readonly [length: number, cost: number] {
  const code = text.charCodeAt(index)
  if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) return [1, 2]
  if (code < 0x20) return [1, 6]
  if (code >= 0xd800 && code <= 0xdfff) {
    const next = code <= 0xdbff ? text.charCodeAt(index + 1) : NaN
    return next >= 0xdc00 && next <= 0xdfff ? [2, 2] : [1, 6]
  }
  return [1, 1]
}

function chunks(text: string, depth: number): string[] {
  const budget = LINE_LIMIT - depth * 2 - 1
  if (budget < 2) fail("line-too-long")
  if (!text) return [""]
  const output: string[] = []
  let start = 0
  while (start < text.length) {
    let end = start
    let encodedLength = 2
    while (end < text.length) {
      const [length, cost] = jsonCharWidth(text, end)
      if (end + length - start > STRING_LIMIT || encodedLength + cost > budget) break
      encodedLength += cost
      end += length
    }
    if (end <= start) fail("unbreakable-line")
    if (end < text.length && text.charCodeAt(end - 1) !== 0x0a) {
      const segment = text.slice(start, end)
      const newline = segment.lastIndexOf("\n")
      end = newline >= 0 ? start + newline + 1 : start + (boundary(segment, segment.length) || segment.length)
    }
    output.push(text.slice(start, end))
    start = end
  }
  return output
}

const CHUNKS_SUFFIX = "_chunks"

function chunkField(key: string, item: JsonValue, depth: number): [string, JsonValue] {
  if (typeof item === "string" && (item.length > STRING_LIMIT
    || (depth + 1) * 2 + JSON.stringify(key).length + 3 + JSON.stringify(item).length > LINE_LIMIT)) {
    return [`${key}${CHUNKS_SUFFIX}`, chunks(item, depth + 2)]
  }
  return [key, chunkInput(item, depth + 1)]
}

function chunkInput(value: JsonValue, depth = 0): JsonValue {
  if (Array.isArray(value)) return value.map(item => {
    if (typeof item === "string" && (item.length > STRING_LIMIT || depth * 2 + 3 + JSON.stringify(item).length > LINE_LIMIT)) {
      return chunks(item, depth + 2)
    }
    return chunkInput(item, depth + 1)
  })
  if (!isRecord(value)) return value
  const entries: Array<[string, JsonValue]> = []
  const used = new Set<string>()
  for (const [key, item] of Object.entries(value)) {
    const [name, next] = chunkField(key, item as JsonValue, depth)
    if (used.has(name) || (name !== key && Object.hasOwn(value, name))) fail("chunk-field-collision")
    used.add(name)
    entries.push([name, next])
  }
  return Object.fromEntries(entries)
}

function assembleInput(input: JsonValue, opts: PersistOptions): string {
  if (!isRecord(input)) fail("invalid-arguments")
  input = resolveInputEvidence(input, opts)
  rejectInputIssue(validateReviewInput(input))
  const text = JSON.stringify(chunkInput(input), null, 2) + "\n"
  enforceInputBytes(Buffer.byteLength(text, "utf8"), JSON.parse(text))
  if (overlong(text)) fail("line-too-long")
  return text
}

// Live run-area records are resolved before validation and again at finalization; missing provenance fails closed, while unavailable evidence only downgrades coverage.
function resolveInputEvidence(input: Record<string, JsonValue>, opts: PersistOptions): Record<string, JsonValue> {
  const description = isRecord(input.description) ? input.description : null
  const issues = input.linked_issues_detail
  const references = [
    ...(description && Object.hasOwn(description, "context") ? [{ pointer: "/description/context", id: description.context }] : []),
    ...(isRecord(issues) && Object.hasOwn(issues, "context") ? [{ pointer: "/linked_issues_detail/context", id: issues.context }] : []),
    ...(Array.isArray(issues) ? issues.flatMap((issue, index) => isRecord(issue) && Object.hasOwn(issue, "context") ? [{ pointer: `/linked_issues_detail/${index}/context`, id: issue.context }] : []) : []),
  ]
  const rejectContext = (pointer: string): never => { throw new PersistFailure({ ok: false, reason: "context-unknown", pointer, detail: "Supply a context reference for the same live evidence identity; missing or released context cannot be reused. Capture again." }) }
  if (!Object.hasOwn(input, "evidence")) {
    if (references.length) rejectContext(references[0].pointer)
    return input
  }
  const evidence = input.evidence
  if (!isRecord(evidence) || Object.hasOwn(evidence, "unavailable")) {
    if (references.length) rejectContext(references[0].pointer)
    return input
  }
  const id = evidence.evidence_id
  const reject = (detail: string): never => { throw new PersistFailure({ ok: false, reason: "evidence-unknown", pointer: "/evidence", detail }) }
  if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) return reject("Supply an evidence_id from a live capture.")
  if (!opts.stateDirectory) return reject("The host state directory is unavailable; capture evidence again in this repository.")
  const record = resolveEvidenceRecord(opts.stateDirectory, id)
  if (!record.ok) {
    if (references.length) rejectContext(references[0].pointer)
    return reject(record.reason === "released" ? "The evidence run area was released; capture evidence again." : "No live evidence record matches this id; capture evidence again (released records cannot be reused).")
  }
  if (!validateEvidenceReference(evidence) && canonicalEvidenceJson(evidence) !== canonicalEvidenceJson(record.identity)) return reject("The supplied identity differs from the live evidence record; supply only its evidence_id.")
  const resolved: Record<string, JsonValue> = { ...input, evidence: record.identity as unknown as JsonValue }
  for (const reference of references) if (reference.id !== id) rejectContext(reference.pointer)
  const context = readFrozenContext(opts.stateDirectory, id)
  if (!context.ok) {
    if (references.length || context.reason === "context-invalid" || description?.source === "pr-body" && !Object.hasOwn(description, "text")) rejectContext(references[0]?.pointer ?? "/description/context")
    return resolved
  }
  const summary = frozenContextSummary(context.area, context.record)
  if (description?.source === "pr-body") resolved.description = "unavailable" in summary.description
    ? { source: "unavailable", reason: summary.description.unavailable }
    : { source: "pr-body", context: id, ...summary.description }
  resolved.linked_issues_detail = summary.issues.map(issue => ({ context: id, ...issue })) as JsonValue
  return resolved
}

function rejectInputIssue(result: ReviewInputValidation): void {
  if (!result.ok) throw new PersistFailure({ ok: false, reason: "input-schema", pointer: result.pointer.slice(0, 256), detail: result.reason,
    ...(result.expected ? { expected: result.expected } : {}) })
}

function enforceInputBytes(bytes: number, input: unknown): void {
  if (bytes > REVIEW_INPUT_MAX_BYTES) throw new PersistFailure({ ok: false, reason: "input-too-large", bytes, limit: REVIEW_INPUT_MAX_BYTES, largest_fields: largestInputFields(input) })
}

function factsText(facts: unknown): string {
  if (!isRecord(facts)) fail("invalid-arguments")
  const text = formatYaml(yaml.dump(facts, { indent: 2, sortKeys: true, noRefs: true, lineWidth: 1_800 }))
  if (Buffer.from(text, "utf8").toString("utf8") !== text) fail("encoding-error")
  return text
}
function readFactsFile(reviewRoot: string, opts: PersistOptions): ReadFactsResult {
  const fs = opts.fs ?? nodeFs, path = targetPath(reviewRoot, "verified_facts.yaml", opts, false)
  let bytes: Buffer
  try { bytes = fs.readFileSync(path) } catch { fail("read-error") }
  const text = bytes.toString("utf8")
  if (!Buffer.from(text, "utf8").equals(bytes) || text.startsWith("\ufeff")) fail("encoding-error")
  let facts: unknown
  try { facts = snapshot(yaml.load(text, { schema: yaml.JSON_SCHEMA })) } catch { fail("invalid-yaml") }
  if (!isRecord(facts)) fail("invalid-yaml")
  return { ok: true, facts, sha256: digest(bytes), lines: lineCount(text) }
}

/* Invocation and legacy identities are compared before legacy I/O; malformed facts never copy, and no option bypasses containment or validation. */
function readFacts(args: Record<string, JsonValue>, opts: PersistOptions): ReadFactsResult {
  if (!Object.hasOwn(args, "legacy_root")) {
    if (["owner", "name", "pr", "branch"].some(key => Object.hasOwn(args, key))) fail("invalid-arguments")
    return readFactsFile(args.reviewRoot as string, opts)
  }
  try {
    if (typeof args.legacy_root !== "string" || typeof args.name !== "string"
      || (args.pr === null ? typeof args.branch !== "string" : typeof args.owner !== "string" || !Number.isSafeInteger(args.pr) || (args.pr as number) < 1)) fail("invalid-review-identity")
    const { path: _path, ...identity } = invocationIdentity(args.reviewRoot as string, args)
    if (!isDeepStrictEqual(identityFromRoot(args.legacy_root), identity)) fail("invalid-review-identity")
  } catch { fail("invalid-review-identity") }
  try { return readFactsFile(args.reviewRoot as string, opts) }
  catch (error) { if (!(error instanceof PersistFailure) || error.result.reason !== "not-found") throw error }
  const legacy = readFactsFile(args.legacy_root as string, opts)
  if (!legacy.ok) return legacy
  const text = factsText(legacy.facts), fs = opts.fs ?? nodeFs
  const destination = targetPath(args.reviewRoot as string, "verified_facts.yaml", opts, true)
  if (!fs.linkSync) fail("write-error")
  const temporary = resolve(dirname(destination), `.verified_facts.${randomUUID()}.tmp`)
  const staged = persist(temporary, text, fs)
  if (!staged.ok) return staged
  try {
    try { fs.linkSync(temporary, destination) }
    catch (error) { if (!isRecord(error) || error.code !== "EEXIST") fail("write-error"); return readFactsFile(args.reviewRoot as string, opts) }
    const result = readFactsFile(args.reviewRoot as string, opts)
    if (!result.ok || result.sha256 !== staged.sha256) fail("readback-mismatch")
    return { ...result, copied_forward: true }
  } finally { try { fs.unlinkSync(temporary) } catch { fail("cleanup-error") } }
}

// Closed operation keys and explicit metadata names are checked before serialization or mutation.
// Invalid arguments and unknown records reject for both library and tool callers; no option widens the record list.
function execute(op: Operation, input: unknown, opts: PersistOptions):
  WriteResult | ReadFactsResult | SavedCandidateResult | DeliveryResult {
  try {
    if (!opts || typeof opts.reviewStateRoot !== "string" || !isAbsolute(opts.reviewStateRoot)) fail("invalid-review-state-root")
    if (op === "write_input") preflightInputTarget(input, opts, op)
    const args = snapshot(input)
    if (op === "write_meta" && isRecord(args) && !Object.hasOwn(args, "name")) fail("missing-field", { field: "name" })
    if (!isRecord(args) || Object.keys(args).some(key => !KEYS[op].includes(key))
      || KEYS[op].some(key => !(op === "read_facts" || op === "read_generation" || op === "read_delivery" ? key !== "reviewRoot"
        : op === "write_delivery" ? ["owner", "name", "pr", "branch"].includes(key) : false) && !Object.hasOwn(args, key))
      || typeof args.reviewRoot !== "string") fail("invalid-arguments")
    if (KEYS[op].includes("headSha") && (typeof args.headSha !== "string" || args.headSha.length !== 40
      || !/^[a-f0-9]{40}$/.test(args.headSha))) fail("invalid-head-sha")
    const fs = opts.fs ?? nodeFs
    let text: string
    let file: string
    let report: PlanReport | undefined, owned: (() => void) | undefined, accept: (() => boolean) | undefined
    switch (op) {
      case "write_delivery":
      case "read_delivery": {
        return executeDelivery(op, args, opts)
      }
      case "read_generation":
        return readSavedCandidate(args, opts)
      case "read_facts": {
        return readFacts(args, opts)
      }
      case "write_input":
        text = assembleInput(args.input as JsonValue, opts)
        file = "review-input.json"
        break
       case "write_meta":
         if (args.name === "unit-plan.yaml") {
           const plan = checkUnitPlan(args.reviewRoot, args.headSha as string, args.meta, opts)
           if (plan.count > UNIT_PLAN_MAX_TUPLES) return rejectPlanSize(args.reviewRoot, args.headSha as string, plan.count, opts)
           args.meta = { unit_plan: plan.unit_plan }
           report = plan.report; owned = plan.owned; accept = plan.accept
         }
        if (!isRecord(args.meta)) fail("invalid-arguments")
         if (typeof args.name !== "string" || !META_NAMES.has(args.name)) fail("unknown-record")
        text = formatYaml(yaml.dump(args.meta, { indent: 2, sortKeys: true, noRefs: true, lineWidth: 1_800 }))
         file = `${args.headSha}/${args.name}`
        break
      case "write_facts":
        text = factsText(args.facts)
        file = "verified_facts.yaml"
        break
      case "write_candidate": {
        text = assembleCandidate(args.candidate, args.reviewRoot, opts)
        file = "candidate.json"
        break
      }
    }
    if (Buffer.from(text, "utf8").toString("utf8") !== text) fail("encoding-error")
    const warnings = op === "write_candidate" ? candidateWarnings(text, args.reviewRoot, opts) : []
     owned?.()
     const result = persist(targetPath(args.reviewRoot, file, opts, true), text, fs)
     if (result.ok && accept && !accept()) fail("write-error")
     if (result.ok && op === "write_meta" && args.name === "unit-plan.yaml") clearPlanRejection(args.reviewRoot, args.headSha as string, opts)
    return result.ok && (warnings.length || report) ? { ...result, ...report, ...(warnings.length ? { warnings } : {}) } : result
  } catch (error) {
    return error instanceof PersistFailure ? error.result : { ok: false, reason: "invalid-arguments" }
  }
}

export function write_input(input: InputInput, opts: PersistOptions): WriteResult {
  return execute("write_input", input, opts) as WriteResult
}
/** Ceiling records use the sole fresh lock holder before mutation; absent/changed ownership refuses recording, without an override. */
export function write_meta(input: MetaInput, opts: PersistOptions): WriteResult {
  return execute("write_meta", input, opts) as WriteResult
}
export function write_facts(input: FactsInput, opts: PersistOptions): WriteResult {
  return execute("write_facts", input, opts) as WriteResult
}
export function read_facts(input: ReadFactsInput, opts: PersistOptions): ReadFactsResult {
  return execute("read_facts", input, opts) as ReadFactsResult
}
export function write_candidate(input: CandidateInput, opts: PersistOptions): WriteResult {
  return execute("write_candidate", input, opts) as WriteResult
}

type StagingGap = { key?: string; parts?: number[] }
type CandidateAnchor = Omit<CandidateRequest["comments"][number], "path" | "body">
type CandidatePart = { comment?: number; field: "path" | "body"; anchor?: CandidateAnchor }
type StagedPart = Partial<CandidatePart> & { key?: string; path?: string[]; part: number; parts: number; file: string; bytes: number; sha256: string }
type StagingManifest = {
  staging_id: string; target: "input" | "candidate"; reviewRoot: string
  commit_id?: string; event?: CandidateRequest["event"]
  seed?: CandidateSeed
  received: StagedPart[]
}
export type StagingResult = PersistRejection | {
  ok: true; staging_id: string; replaced_stale?: boolean; received?: StagedPart[]; missing?: StagingGap[]
  target?: StagingManifest["target"]; appended_parts?: number
} | (Extract<WriteResult, { ok: true }> & { keys?: string[]; parts?: number; staged_bytes?: number; cleanup_pending?: boolean })
const STAGING_ID = /^(?:input|candidate):([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/
const nonnegative = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0
const positive = (value: unknown): value is number => nonnegative(value) && value > 0
const candidateIdentity = (comment: number | undefined, field: "path" | "body"): string => comment === undefined ? field : `comments[${comment}].${field}`
const partIdentity = (part: StagedPart): string => part.field === undefined ? part.key! : candidateIdentity(part.comment, part.field)
const valueType = (value: JsonValue): string => Array.isArray(value) ? "array" : value === null ? "null" : typeof value

/**
 * The shared candidate schema is read before either writer mutates its final
 * target. Full roots project local provenance before measure on both paths;
 * light roots bypass projection. Both use canonical bytes and reject schema failures;
 * size violations deliberately remain input to freeze, not persistence failures.
 * No option disables schema validation or routes candidates through input formatting.
 */
function assembleCandidate(candidate: unknown, reviewRoot: string, opts: PersistOptions): string {
  const measured = measure(lightReviewRoot(reviewRoot, opts) ? candidate : fullReviewPresentation(candidate))
  if ("reason" in measured) fail(measured.reason, measured.reason === "invalid-field" ? { field: measured.field } : {})
  rejectLightApproval((candidate as CandidateRequest).event, reviewRoot, opts)
  return measured.canonical
}

function candidateWarnings(text: string, reviewRoot: string, opts: PersistOptions): ReviewCandidateWarning[] {
  return lightReviewRoot(reviewRoot, opts) ? [] : candidateMarkdownWarnings(JSON.parse(text) as CandidateRequest)
}

/** Host-root coordinates and the validated event are read before candidate or
 * staging writes. Light APPROVE rejects for single-call, begin and finalize;
 * full-class APPROVE stays valid. Caller/config cannot disable this path guard. */
function rejectLightApproval(event: unknown, reviewRoot: string, opts: PersistOptions): void {
  if (event !== "APPROVE") return
  if (lightReviewRoot(reviewRoot, opts)) fail("artifact-event-not-allowed")
}

/** Host coordinates select the storage class before candidate measurement or
 * mutation, sharing the approval guard's oracle. Classification errors propagate
 * as persistence failures; caller/config cannot opt light into full presentation. */
function lightReviewRoot(reviewRoot: string, opts: PersistOptions): boolean {
  const { configured, conventional, root, absolute } = reviewLocation(reviewRoot, opts.reviewStateRoot, opts.fs ?? nodeFs)
  return classifyReviewPath(absolute, { hostRoot: conventional ? dirname(configured) : configured,
    realRoot: conventional ? dirname(root) : root }).kind === "light"
}

function candidateHeader(value: Record<string, unknown>): boolean {
  return !("reason" in measure({ commit_id: value.commit_id, event: value.event, body: "staged", comments: [] }))
}

// Snapshotted fields and manifest parts are checked before writes; anchors occur only on comment path part 0.
// Misplaced anchors, duplicate parts and changed counts reject without a bypass; completed candidates undergo normal validation.
function candidatePart(value: Record<string, unknown>): CandidatePart {
  if ((value.field !== "body" && value.field !== "path")
    || (Object.hasOwn(value, "comment") ? !nonnegative(value.comment) : value.field !== "body")) fail("invalid-arguments")
  const needsAnchor = value.comment !== undefined && value.field === "path" && value.part === 0
  if (needsAnchor && !Object.hasOwn(value, "anchor")) fail("incomplete-staging")
  if (needsAnchor) {
    if (!isRecord(value.anchor) || Object.keys(value.anchor).some(key => !["line", "side", "start_line", "start_side"].includes(key))
      || "reason" in measure({ commit_id: "0".repeat(40), event: "COMMENT", body: "staged", comments: [{ ...value.anchor, path: "staged", body: "staged" }] })) fail("invalid-arguments")
  } else if (Object.hasOwn(value, "anchor")) fail("invalid-arguments")
  return { field: value.field, ...(value.comment !== undefined ? { comment: value.comment as number } : {}),
    ...(needsAnchor ? { anchor: value.anchor as CandidateAnchor } : {}) }
}

// JSON-encoded UTF-16 length is checked before part mutation; excess payloads reject at 6,000 units.
// Encoding preserves split surrogate pairs. No option disables the bound; callers also bound the complete envelope.
function boundedPart(value: JsonValue): string {
  const text = JSON.stringify(value)
  if (text.length > 6_000) throw new PersistFailure({ ok: false, reason: "chunk-too-large", length: text.length })
  if (Buffer.from(text, "utf8").toString("utf8") !== text) fail("encoding-error")
  return text
}

/**
 * The shared containment resolver checks the namespace before staging I/O.
 * Staging descendants additionally reject all symlinks,
 * including aliases to other contained directories. The shared resolver's
 * concurrent-replacement caveat applies.
 */
function stagingDirectory(reviewRoot: string, file: string, opts: PersistOptions, create: boolean): string {
  const fs = opts.fs ?? nodeFs
  let parent = resolveReviewDirectory(reviewRoot, opts.reviewStateRoot, fs, create).path
  for (const component of file.split("/")) {
    const path = resolve(parent, component)
    try { fs.lstatSync(path) } catch (error) {
      if (!create || !missing(error)) throw error
      fs.mkdirSync(path)
    }
    if (fs.lstatSync(path).isSymbolicLink()) fail("path-outside-root")
    if (!fs.statSync(path).isDirectory()) fail("path-resolution-error")
    parent = path
  }
  return resolveReviewDirectory(`${reviewRoot}/${file}`, opts.reviewStateRoot, fs, create).path
}

function stagingLocation(reviewRoot: string, stagingId: unknown, opts: PersistOptions): { directory: string; file: string } {
  if (typeof stagingId !== "string") fail("unknown-staging")
  const match = STAGING_ID.exec(stagingId)
  if (!match || match[0] !== stagingId) fail("unknown-staging")
  const file = reviewStagingPath(stagingId.split(":")[0] as "input" | "candidate")
  const directory = stagingDirectory(reviewRoot, file, opts, false)
  return { directory, file }
}

/**
 * The shared writer verifies an exclusive candidate before installation. A hard
 * link preserves any previous inode before atomic replacement; final readback
 * failure restores it (or removes a newly created target). All consumers reject
 * I/O/equality failures, with no bypass. As with containment, concurrent external
 * mutation and a filesystem refusing rollback cannot be made transactional here.
 */
function installVerified(path: string, text: string, fs: StagingFs, workDirectory = dirname(path)): WriteResult {
  const candidate = resolve(workDirectory, `.${basename(path)}.${randomUUID()}.ready`)
  const backup = resolve(workDirectory, `.${basename(path)}.${randomUUID()}.previous`)
  let linked = false, installed = false, preserveBackup = false
  try {
    const result = persist(candidate, text, fs)
    if (!result.ok) return result
    try { fs.linkSync(path, backup); linked = true } catch (error) { if (!missing(error)) fail("write-error") }
    fs.renameSync(candidate, path)
    installed = true
    let actual: Buffer
    try { actual = fs.readFileSync(path) } catch { fail("read-error") }
    const expected = Buffer.from(text, "utf8")
    if (!actual.equals(expected)) throw new PersistFailure({ ok: false, reason: "readback-mismatch", expectedBytes: expected.length, actualBytes: actual.length })
    if (linked) { fs.unlinkSync(backup); linked = false }
    return { ...result, path, sha256: digest(actual) }
  } catch (error) {
    if (installed) {
      try {
        if (linked) { fs.renameSync(backup, path); linked = false }
        else fs.unlinkSync(path)
      } catch { preserveBackup = true; return { ok: false, reason: "cleanup-error" } }
    }
    return error instanceof PersistFailure ? error.result : { ok: false, reason: "write-error" }
  } finally {
    for (const temporary of [candidate, ...(linked && !preserveBackup ? [backup] : [])]) {
      try { fs.unlinkSync(temporary) } catch { /* A failed cleanup never removes the installed target. */ }
    }
  }
}

/** Host filesystem capabilities are checked before any staging mutation; incomplete injected adapters fail closed, with no fallback to real filesystem writes. */
function stagingFs(opts: PersistOptions): StagingFs {
  const fs = opts.fs ?? nodeFs
  if (typeof fs.rmSync !== "function" || typeof fs.linkSync !== "function") fail("write-error")
  return fs as StagingFs
}

function stageWrite(reviewRoot: string, file: string, text: string, opts: PersistOptions): void {
  stagingDirectory(reviewRoot, dirname(file), opts, true)
  const result = installVerified(targetPath(reviewRoot, file, opts, true), text, stagingFs(opts))
  if (!result.ok) throw new PersistFailure(result)
}

/** A strict self-locating ID and the manifest's canonical namespace/target are checked before consuming parts or mutating state. Missing or mismatched identities reject, without a bypass. */
function readManifest(reviewRoot: string, stagingId: unknown, opts: PersistOptions): { manifest: StagingManifest; directory: string; file: string } {
  const location = stagingLocation(reviewRoot, stagingId, opts)
  const fs = opts.fs ?? nodeFs
  const path = targetPath(reviewRoot, `${location.file}/manifest.json`, opts, false)
  let value: JsonValue
  try { value = snapshot(JSON.parse(fs.readFileSync(path).toString("utf8"))) } catch { fail("unknown-staging") }
  const root = resolveReviewDirectory(reviewRoot, opts.reviewStateRoot, fs, false).path
  if (!isRecord(value) || value.staging_id !== stagingId || value.reviewRoot !== root
    || (value.target !== "input" && value.target !== "candidate") || !Array.isArray(value.received)
    || !(stagingId as string).startsWith(`${value.target}:`) || value.headSha !== undefined
    || (value.target === "candidate" ? !candidateHeader(value) : value.commit_id !== undefined || value.event !== undefined)) fail("unknown-staging")
  if (value.target === "candidate" && Object.hasOwn(value, "seed")) {
    if (!validCandidateSeed(value.seed) || value.seed.query.code_head !== value.commit_id
      || resolveReviewDirectory(value.seed.query.reviewRoot, opts.reviewStateRoot, fs, false).path !== root) fail("unknown-staging")
    for (const item of value.received) {
      if (!isRecord(item) || !isReviewDigest(item.sha256) || typeof item.file !== "string"
        || !item.file.endsWith(".part") || !isReviewUuid(item.file.slice(0, -5))) fail("unknown-staging")
    }
  }
  const seen = new Set<string>()
  for (const item of value.received) {
    if (!isRecord(item) || !nonnegative(item.part) || !positive(item.parts) || item.part >= item.parts
      || !nonnegative(item.bytes) || typeof item.sha256 !== "string" || item.sha256.length !== 64 || !/^[a-f0-9]{64}$/.test(item.sha256)
      || typeof item.file !== "string" || item.file.length !== 41 || !/^[a-f0-9-]{36}\.part$/.test(item.file)
       || (item.path !== undefined && (!Array.isArray(item.path) || !item.path.every(segment => typeof segment === "string")))
        || (value.target === "candidate" ? ["index", "key", "path", "heading"].some(key => Object.hasOwn(item, key))
          : ["comment", "field", "anchor"].some(key => Object.hasOwn(item, key)) || typeof item.key !== "string" || item.index !== undefined)) fail("unknown-staging")
    if (value.target === "candidate") candidatePart(item)
    const identity = JSON.stringify([partIdentity(item as StagedPart), item.part])
    if (seen.has(identity)) fail("unknown-staging")
    seen.add(identity)
  }
  return { ...location, manifest: value as unknown as StagingManifest }
}

/** Part bytes and sidecars are read before merging or final-file mutation; any missing or corrupt part rejects without an integrity bypass. */
function readPart(reviewRoot: string, file: string, part: StagedPart, opts: PersistOptions): JsonValue {
  const fs = opts.fs ?? nodeFs
  const bytes = fs.readFileSync(targetPath(reviewRoot, `${file}/${part.file}`, opts, false))
  const meta = JSON.parse(fs.readFileSync(targetPath(reviewRoot, `${file}/${part.file}.meta.json`, opts, false)).toString("utf8")) as unknown
  if (!isRecord(meta) || meta.bytes !== part.bytes || meta.sha256 !== part.sha256
    || bytes.length !== part.bytes || digest(bytes) !== part.sha256) fail("readback-mismatch")
  const text = bytes.toString("utf8")
  if (!Buffer.from(text, "utf8").equals(bytes)) fail("encoding-error")
  return snapshot(JSON.parse(text))
}

function mergeParts(values: JsonValue[], complete: boolean): JsonValue {
  const first = values[0]
  if (values.some(value => valueType(value) !== valueType(first))) fail("part-type-conflict")
  if (typeof first === "string") return (values as string[]).join("")
  if (Array.isArray(first)) return (values as JsonValue[][]).flat()
  if (isRecord(first)) {
    const entries = new Map<string, JsonValue>()
    for (const value of values) for (const [key, item] of Object.entries(value as Record<string, JsonValue>)) {
      if (!entries.has(key)) entries.set(key, item)
      else {
        const previous = entries.get(key)!
        if (valueType(previous) !== valueType(item)) fail("merge-conflict")
        if (typeof item !== "string" && !Array.isArray(item) && !isRecord(item)) {
          if (!isDeepStrictEqual(previous, item)) fail("merge-conflict")
        } else entries.set(key, mergeParts([previous, item], true))
      }
    }
    return Object.fromEntries(entries)
  }
  if (!complete || values.length !== 1) fail("part-type-conflict")
  return first
}

/**
 * Verified part values and literal JSON-pointer segments under each key are read
 * in part order before final-file mutation. Nested chunks concatenate at their
 * path before merging with ordinary values; arrays concatenate and objects merge
 * recursively. Conflicting scalars or invalid array indexes reject with
 * merge-conflict for append/finalize alike. No option disables these checks.
 */
function mergeInputParts(items: StagedPart[], values: JsonValue[], complete: boolean): JsonValue {
  const ordinary = values.filter((_, index) => items[index].path === undefined)
  let result = ordinary.length ? mergeParts(ordinary, complete) : undefined
  const paths = new Map<string, { path: string[]; chunks: string[] }>()
  items.forEach((item, index) => {
    if (item.path === undefined) return
    if (typeof values[index] !== "string") fail("merge-conflict")
    const identity = JSON.stringify(item.path)
    const group = paths.get(identity) ?? { path: item.path, chunks: [] }
    group.chunks.push(values[index] as string)
    paths.set(identity, group)
  })
  const insert = (value: JsonValue | undefined, path: string[], chunk: string): JsonValue => {
    if (!path.length) {
      if (value === undefined) return chunk
      if (typeof value !== "string") fail("merge-conflict")
      return value + chunk
    }
    const [key, ...rest] = path
    if (Array.isArray(value)) {
      if (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length) fail("merge-conflict")
      return value.map((item, index) => index === Number(key) ? insert(item, rest, chunk) : item)
    }
    if (value !== undefined && !isRecord(value)) fail("merge-conflict")
    const object = (value ?? {}) as Record<string, JsonValue>
    return Object.fromEntries([...Object.entries(object).filter(([name]) => name !== key),
      [key, insert(Object.hasOwn(object, key) ? object[key] : undefined, rest, chunk)]])
  }
  for (const { path, chunks } of paths.values()) result = insert(result, path, chunks.join(""))
  return result!
}

function stagingGaps(manifest: StagingManifest, expected: string[], available = manifest.received): { missing: StagingGap[]; unexpected: string[] } {
  const missing: StagingGap[] = []
  for (const identity of expected) {
    const declared = manifest.received.filter(item => partIdentity(item) === identity)
    const received = available.filter(item => partIdentity(item) === identity)
    const label = { key: identity }
    if (!declared.length) { missing.push(label); continue }
    const parts = Array.from({ length: declared[0].parts }, (_, part) => part).filter(part => !received.some(item => item.part === part))
    if (parts.length) missing.push({ ...label, parts })
  }
  return { missing, unexpected: [...new Set(manifest.received.map(partIdentity).filter(identity => !expected.includes(identity)))] }
}

function executeStaging(op: StagingOperation, input: unknown, opts: PersistOptions): StagingResult {
  try {
    if (!opts || typeof opts.reviewStateRoot !== "string" || !isAbsolute(opts.reviewStateRoot)) fail("invalid-review-state-root")
    if (op === "begin") preflightInputTarget(input, opts, op)
    const args = snapshot(input)
    if (!isRecord(args) || typeof args.reviewRoot !== "string" || Object.keys(args).some(key => !STAGING_KEYS[op].includes(key))) fail("invalid-arguments")
    const fs = stagingFs(opts)
    if (op === "begin") {
      if (["base", "code_head", "owner", "name", "pr", "branch"].some(key => Object.hasOwn(args, key))
        && (args.target !== "candidate" || !Object.hasOwn(args, "base"))) fail("invalid-arguments")
      let seeded: ReturnType<typeof beginCandidateSeed> | undefined
      if (args.target === "candidate" && Object.hasOwn(args, "base")) {
        if (lightReviewRoot(args.reviewRoot, opts)) fail("caller-not-allowed")
        seeded = beginCandidateSeed(args, opts)
        args.commit_id = seeded.candidate.commit_id; args.event = seeded.candidate.event
      }
      if (args.target !== "input" && args.target !== "candidate") fail("invalid-arguments")
      if (args.target === "candidate" ? !candidateHeader(args) : Object.hasOwn(args, "commit_id") || Object.hasOwn(args, "event")) fail("invalid-arguments")
      if (args.target === "candidate") rejectLightApproval(args.event, args.reviewRoot, opts)
      const root = resolveReviewDirectory(args.reviewRoot, opts.reviewStateRoot, fs, true).path
      const file = reviewStagingPath(args.target)
      let replaced_stale = false
      try {
        const prior = stagingDirectory(args.reviewRoot, file, opts, false)
        fs.rmSync(prior, { recursive: true, force: true }); replaced_stale = true
      } catch (error) { if (!missing(error) && !(error instanceof ReviewDirectoryError && error.reason === "not-found")) throw error }
      const staging_id = `${args.target}:${randomUUID()}`
      const manifest: StagingManifest = { staging_id, target: args.target, reviewRoot: root, received: [],
        ...(args.target === "candidate" ? { commit_id: args.commit_id as string, event: args.event as CandidateRequest["event"] } : {}),
        ...(seeded ? { seed: seeded.seed } : {}) }
      if (seeded) stageWrite(args.reviewRoot, `${file}/seed.json`, seeded.text, opts)
      stageWrite(args.reviewRoot, `${file}/manifest.json`, JSON.stringify(manifest), opts)
      return { ok: true, staging_id, replaced_stale }
    }
    let loaded: ReturnType<typeof readManifest>
    try { loaded = readManifest(args.reviewRoot, args.staging_id, opts) } catch (error) {
      if (missing(error)) fail("unknown-staging")
      throw error
    }
    const { manifest, directory, file } = loaded
    const candidate = manifest.target === "candidate"
    if (op === "append") {
      const part = args.part ?? 0, parts = args.parts ?? 1
      if (!nonnegative(part) || !positive(parts) || part >= parts) fail("invalid-arguments")
      let candidateFields: CandidatePart | undefined
      if (candidate) {
        if (!nonnegative(args.part) || !positive(args.parts) || typeof args.text !== "string"
          || ["index", "heading", "body", "key", "value", "chunk", "path"].some(key => Object.hasOwn(args, key))) fail("invalid-arguments")
        candidateFields = candidatePart(args)
      } else if (["comment", "field", "text", "anchor"].some(key => Object.hasOwn(args, key))) fail("invalid-arguments")
      if (args.path !== undefined && (!Array.isArray(args.path) || !args.path.every(segment => typeof segment === "string") || typeof args.chunk !== "string" || Object.hasOwn(args, "value"))) fail("invalid-arguments")
      if (!candidate && (typeof args.key !== "string" || ["index", "body", "heading"].some(key => Object.hasOwn(args, key))
        || Object.hasOwn(args, "value") === Object.hasOwn(args, "chunk"))) fail("invalid-arguments")
      let value = (candidate ? args.text : Object.hasOwn(args, "value") ? args.value : args.chunk) as JsonValue
      let text = !candidate ? JSON.stringify(value) : boundedPart(value)
      const identity = candidateFields ? candidateIdentity(candidateFields.comment, candidateFields.field) : args.key as string
      const siblings = manifest.received.filter(item => partIdentity(item) === identity)
      if (siblings.some(item => item.parts !== parts)) fail("part-count-conflict")
      // Candidate parts are immutable: duplicate indexes reject before any write.
      if (candidate && siblings.some(item => item.part === part)) fail("incomplete-staging")
      const others = siblings.filter(item => item.part !== part)
      const record: StagedPart = { ...(candidateFields ?? { key: args.key as string }),
        ...(args.path !== undefined ? { path: args.path as string[] } : {}),
        part, parts, file: `${randomUUID()}.part`, bytes: Buffer.byteLength(text, "utf8"), sha256: digest(Buffer.from(text, "utf8")) }
      if (!candidate) {
        const items = [...others, record].sort((a, b) => a.part - b.part)
        const key = args.key as string
        const merged = mergeInputParts(items, items.map(item => item === record ? value : readPart(args.reviewRoot as string, file, item, opts)), parts === 1)
        const received = manifest.received.filter(item => item.key !== key).concat(items)
        const incomplete: string[] = []
        const entries = [...new Set(received.map(item => item.key!))].map(name => {
          const group = received.filter(item => item.key === name).sort((a, b) => a.part - b.part)
          if (group.length !== group[0].parts) incomplete.push(name)
          return [name, name === key ? merged : mergeInputParts(group,
            group.map(item => readPart(args.reviewRoot as string, file, item, opts)), group[0].parts === 1)]
        })
        const accumulated = resolveInputEvidence(Object.fromEntries(entries), opts)
        rejectInputIssue(validateReviewInputFields(accumulated, incomplete))
        enforceInputBytes(Buffer.byteLength(JSON.stringify(accumulated), "utf8"), accumulated)
        if (parts === 1 && args.path === undefined && (key === "description" || key === "linked_issues_detail")) value = accumulated[key]
        text = boundedPart(value)
        record.bytes = Buffer.byteLength(text, "utf8")
        record.sha256 = digest(Buffer.from(text, "utf8"))
      }
      try {
        stageWrite(args.reviewRoot, `${file}/${record.file}`, text, opts)
        stageWrite(args.reviewRoot, `${file}/${record.file}.meta.json`, JSON.stringify({ bytes: record.bytes, sha256: record.sha256 }), opts)
        const received = manifest.received.filter(item => partIdentity(item) !== identity || item.part !== part).concat(record)
        stageWrite(args.reviewRoot, `${file}/manifest.json`, JSON.stringify({ ...manifest, received }), opts)
      } catch (error) {
        for (const name of [record.file, `${record.file}.meta.json`]) {
          try { fs.unlinkSync(targetPath(args.reviewRoot, `${file}/${name}`, opts, false)) } catch { /* Unpublished parts are not consumed. */ }
        }
        throw error
      }
      return { ok: true, staging_id: manifest.staging_id, received: [record] }
    }
    let expected: string[]
    let seededText: string | undefined
    if (!candidate && Object.hasOwn(args, "base_comments")) fail("invalid-arguments")
    if (!candidate && Object.hasOwn(args, "expected_comments")) fail("invalid-arguments")
    if (candidate) {
      if (Object.hasOwn(args, "expected_keys")
        || (op === "finalize" && !nonnegative(args.expected_comments))) fail("invalid-arguments")
      const count = op === "finalize" ? args.expected_comments as number
        : manifest.received.reduce((total, item) => Math.max(total, (item.comment ?? -1) + 1), 0)
      if (manifest.seed) {
        if (op === "finalize") seededCommentOrder(manifest.seed, args.expected_comments, args.base_comments)
        expected = [...new Set(manifest.received.map(partIdentity))]
        if (op === "finalize" && manifest.received.some(item => item.comment !== undefined && item.comment >= count)) fail("incomplete-staging")
      } else {
        if (Object.hasOwn(args, "base_comments")) fail("invalid-arguments")
        expected = ["body", ...Array.from({ length: count }, (_, comment) => [candidateIdentity(comment, "path"), candidateIdentity(comment, "body")]).flat()]
      }
    } else {
      if (op === "finalize" && (!Array.isArray(args.expected_keys) || !args.expected_keys.every(key => typeof key === "string") || new Set(args.expected_keys).size !== args.expected_keys.length)) fail("invalid-arguments")
      expected = op === "finalize" ? args.expected_keys as string[] : [...new Set(manifest.received.map(item => item.key!))]
    }
    const available = manifest.received.filter(item => {
      try {
        targetPath(args.reviewRoot as string, `${file}/${item.file}`, opts, false)
        targetPath(args.reviewRoot as string, `${file}/${item.file}.meta.json`, opts, false)
        return true
      } catch (error) {
        if (error instanceof PersistFailure && error.result.reason === "not-found") return false
        throw error
      }
    })
    const gaps = stagingGaps(manifest, expected, available)
    if (op === "status" || op === "abort") {
      // Manifest receipts count accepted, currently staged parts, not attempts or
      // replacements. Gaps use available files and declared counts before deletion;
      // undeclared input keys/comments cannot be inferred. No bypass invents them.
      const summary = { ok: true as const, staging_id: manifest.staging_id, target: manifest.target, appended_parts: manifest.received.length, missing: gaps.missing }
      if (op === "abort") { fs.rmSync(directory, { recursive: true, force: true }); return summary }
      return { ...summary, received: available }
    }
    if (gaps.missing.length || gaps.unexpected.length) return { ok: false, reason: "incomplete-staging", ...gaps }
    if (candidate && manifest.seed) {
      const replacements = new Map<string, string>(), anchors = new Map<number, CandidateAnchor>()
      for (const identity of expected) {
        const items = manifest.received.filter(item => partIdentity(item) === identity).sort((a, b) => a.part - b.part)
        if (items.some(item => item.parts !== items[0].parts)) fail("part-count-conflict")
        const values = items.map(item => readPart(args.reviewRoot as string, file, item, opts))
        if (!values.every(value => typeof value === "string")) fail("part-type-conflict")
        replacements.set(identity as string, (values as string[]).join(""))
        if (items[0].anchor) anchors.set(items[0].comment!, items[0].anchor)
      }
      const bytes = readCandidateSeed(manifest.seed, resolve(directory, "seed.json"), opts)
      seededText = assembleCandidate(assembleSeededCandidate(manifest.seed, bytes, args.expected_comments, args.base_comments, replacements, anchors, opts), args.reviewRoot, opts)
      expected = []
    }
    const assembled = expected.map(identity => {
      const items = manifest.received.filter(item => partIdentity(item) === identity).sort((a, b) => a.part - b.part)
      if (items.some(item => item.parts !== items[0].parts)) fail("part-count-conflict")
      const values = items.map(item => readPart(args.reviewRoot as string, file, item, opts))
      if (candidate) {
        if (!values.every(value => typeof value === "string")) fail("part-type-conflict")
        return (values as string[]).join("")
      }
      return mergeInputParts(items, values, items[0].parts === 1)
    })
    const text = candidate ? seededText ?? assembleCandidate({ commit_id: manifest.commit_id, event: manifest.event, body: assembled[0],
      comments: Array.from({ length: args.expected_comments as number }, (_, comment) => ({
        ...manifest.received.find(item => item.comment === comment && item.field === "path" && item.part === 0)!.anchor,
        path: assembled[1 + comment * 2], body: assembled[2 + comment * 2],
      })) }, args.reviewRoot, opts)
      : assembleInput(Object.fromEntries(expected.map((key, index) => [key, assembled[index]])) as JsonValue, opts)
    if (Buffer.from(text, "utf8").toString("utf8") !== text) fail("encoding-error")
    const warnings = candidate ? candidateWarnings(text, args.reviewRoot, opts) : []
    const path = targetPath(args.reviewRoot, candidate ? "candidate.json" : "review-input.json", opts, true)
    const completed = resolve(dirname(directory), completedStagingName(randomUUID()))
    fs.renameSync(directory, completed)
    const result = installVerified(path, text, fs, completed)
    if (!result.ok) {
      try { fs.renameSync(completed, directory) } catch { fail("cleanup-error") }
      return result
    }
    let cleanup_pending = false
    try { fs.rmSync(completed, { recursive: true, force: true }) } catch { cleanup_pending = true }
    if (candidate) return { ...result, ...(warnings.length ? { warnings } : {}), ...(cleanup_pending ? { cleanup_pending } : {}) }
    return { ...result, ...(warnings.length ? { warnings } : {}), keys: expected, parts: manifest.received.length,
      staged_bytes: manifest.received.reduce((total, item) => total + item.bytes, 0), ...(cleanup_pending ? { cleanup_pending } : {}) }
  } catch (error) {
    if (error instanceof SavedCandidateError) return { ok: false, reason: savedCandidateErrorReason(error) as PersistRejection["reason"], ...reviewIoDiagnostic(error) }
    if (error instanceof PersistFailure) return error.result.reason === "not-found" ? { ok: false, reason: "unknown-staging" } : error.result
    if (error instanceof ReviewDirectoryError) return { ok: false, reason: error.reason === "not-found" ? "unknown-staging" : error.reason }
    return { ok: false, reason: missing(error) ? "incomplete-staging" : "write-error" }
  }
}

export const begin = (input: unknown, opts: PersistOptions): StagingResult => executeStaging("begin", input, opts)
export const append = (input: unknown, opts: PersistOptions): StagingResult => executeStaging("append", input, opts)
export const finalize = (input: unknown, opts: PersistOptions): StagingResult => executeStaging("finalize", input, opts)
export const abort = (input: unknown, opts: PersistOptions): StagingResult => executeStaging("abort", input, opts)
export const status = (input: unknown, opts: PersistOptions): StagingResult => executeStaging("status", input, opts)

/** Snapshotted operation/target/ID/name are checked before state I/O; unknown routes reject.
 * Host filesystem injection cannot widen the operation, staging-target or metadata-name lists. */
export function createPersistExecutor(
  reviewStateRoot: string,
  options: Omit<PersistOptions, "reviewStateRoot"> = {},
): (input: unknown, caller?: string) => string {
  const opts: PersistOptions = { fs: options.fs, stateDirectory: options.stateDirectory, receipts: options.receipts, reviewStateRoot }
  return (input, caller) => {
    try {
      if (caller !== REVIEW_CALLERS.lightOrchestrator) preflightInputTarget(input, opts)
      const value = snapshot(input)
      if (!isRecord(value)) fail("invalid-arguments")
      const { op, ...args } = value
      if (caller === REVIEW_CALLERS.lightOrchestrator
        && !isReviewCallerAllowed("corvus_review_persist", caller, value)) fail("caller-not-allowed")
      if (typeof op !== "string" || !Object.hasOwn(KEYS, op) && !Object.hasOwn(STAGING_KEYS, op)) fail("invalid-op")
      if (op === "begin" && args.target !== "input" && args.target !== "candidate") fail("invalid-arguments")
      if (["append", "finalize", "abort", "status"].includes(op)
        && typeof args.staging_id === "string" && !STAGING_ID.test(args.staging_id)) fail("invalid-arguments")
      if (op === "write_meta") {
        if (!Object.hasOwn(args, "name")) fail("missing-field", { field: "name" })
        if (typeof args.name !== "string" || !META_NAMES.has(args.name)) fail("unknown-record")
      }
      if (caller === REVIEW_CALLERS.lightOrchestrator) {
        if (typeof args.reviewRoot !== "string" || !args.reviewRoot) fail("invalid-arguments")
        args.reviewRoot = resolveLightReviewDirectory(args.reviewRoot, reviewStateRoot, opts.fs ?? nodeFs, op === "begin" || op === "write_candidate")
      } else if (typeof args.reviewRoot === "string") {
        // Same coordinate construction as containment, before any directory or
        // record write. Full callers reject the private class; library APIs keep
        // their existing contract and no tool argument disables this guard.
        const { configured, conventional, root, absolute } = reviewLocation(args.reviewRoot, reviewStateRoot, opts.fs ?? nodeFs)
        if (classifyReviewPath(absolute, { hostRoot: conventional ? dirname(configured) : configured,
          realRoot: conventional ? dirname(root) : root }).kind === "light") fail("path-outside-root")
      }
      if (typeof op === "string" && Object.hasOwn(STAGING_KEYS, op)) return JSON.stringify(executeStaging(op as StagingOperation, args, opts))
      if (typeof op !== "string" || !Object.hasOwn(KEYS, op)) fail("invalid-op")
      return JSON.stringify(execute(op as Operation, args, opts))
    } catch (error) {
      if (error instanceof ReviewDirectoryError) return JSON.stringify({ ok: false, reason: error.reason })
      return JSON.stringify(error instanceof PersistFailure ? error.result : { ok: false, reason: "invalid-arguments" })
    }
  }
}
