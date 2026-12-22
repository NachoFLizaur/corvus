import { Buffer } from "node:buffer"
import { classifyReviewPath } from "./review-storage-class"
import { REVIEW_CALLERS } from "./review-callers"
import { createHash, randomUUID } from "node:crypto"
import * as nodeFs from "node:fs"
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path"
import { fitReview, type ReviewOmissions } from "./review-fit"
import { inspectDeliverySeal, type DeliverySeal } from "./review-delivery"
import type { ReceiptOptions } from "./review-receipts"
import { reviewFileSize, unexpectedReviewIo } from "./review-state-io"

export type CandidateRequest = {
  commit_id: string
  event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT"
  body: string
  comments: Array<{
    path: string
    line: number
    side: "LEFT" | "RIGHT"
    start_line?: number
    start_side?: "LEFT" | "RIGHT"
    body: string
  }>
}

export const LIMITS = Object.freeze({ body: 24000, comment: 4000, total: 48000 })

export type Size = { codePoints: number; utf8Bytes: number }
export type Measurements = {
  body: Size
  comments: Array<Size & { index: number }>
  total: Size
}
export type Violation = {
  field: "body" | `comments[${number}].body` | "total"
  unit: keyof Size
  limit: number
  actual: number
  reason: "limit-exceeded"
}
export type CandidateRejection = {
  ok: false
  reason: "unknown-field" | "missing-field" | "invalid-field"
  field: string
}
export type MeasureResult = CandidateRejection | {
  ok: boolean
  canonical: string
  sha256: string
  measurements: Measurements
  violations: Violation[]
}

export type ReviewPayloadFs = {
  readFileSync(path: string): Buffer
  writeFileSync(path: string, data: Uint8Array, options?: { flag: "wx"; mode: number }): void
  renameSync?(from: string, to: string): void
  unlinkSync?(path: string): void
  realpathSync(path: string): string
  statSync(path: string): Pick<nodeFs.Stats, "isFile" | "isDirectory">
  lstatSync(path: string): Pick<nodeFs.Stats, "isSymbolicLink">
}
export type ReviewPayloadOptions = {
  reviewStateRoot: string
  fs?: ReviewPayloadFs
  storageClass?: "light" | "full"
  sealStatus?: (candidatePath: string, candidate: CandidateRequest, sha256: string) => DeliverySeal
}

type PathRejection = {
  ok: false
  reason: "path-outside-root" | "path-resolution-error" | "not-regular-file" | "candidate-path-not-allowed" | "artifact-path-not-allowed" | "local-delivery-refused"
  path: string
}
type ParseReason = "parse-error" | "duplicate-key" | "encoding-error"
export type FreezeResult =
  | ({ ok: true; artifactPath: string; sha256: string; measurements: Measurements; fitted: boolean; omitted: ReviewOmissions }
    & Partial<DeliverySeal & { candidate_sha256: string }>)
  | CandidateRejection
  | PathRejection
  | { ok: false; reason: "candidate-bom" | `candidate-${ParseReason}` | "candidate-read-error" | "artifact-write-error" | "artifact-read-error"
    | "artifact-event-not-allowed" | "atomic-rename-unavailable" | "artifact-rollback-error" }
  | { ok: false; reason: "readback-mismatch"; expectedBytes: number; actualBytes: number }

export type VerifyResult = {
  ok: boolean
  sha256Match: boolean
  canonical: boolean
  violations: Violation[]
  measurements: Measurements | null
  reason?: PathRejection["reason"] | CandidateRejection["reason"] | `artifact-${ParseReason}`
    | "artifact-read-error" | "artifact-bom" | "artifact-crlf" | "missing-final-lf"
    | "non-canonical" | "budget-violation" | "sha256-mismatch"
  field?: string
  path?: string
}

export type PreviewResult =
  | (VerifyResult & { ok: false })
  | (CandidateRequest & { ok: true; sha256: string; measurements: Measurements })

const REQUEST_KEYS = ["commit_id", "event", "body", "comments"] as const
const COMMENT_KEYS = ["path", "line", "side", "start_line", "start_side", "body"] as const
const COMMENT_REQUIRED = ["path", "line", "side", "body"] as const
const hasOwn = (value: object, key: string): boolean => Object.hasOwn(value, key)
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const isSide = (value: unknown): value is "LEFT" | "RIGHT" => value === "LEFT" || value === "RIGHT"
const isLine = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0
const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0
const invalid = (field: string): CandidateRejection => ({ ok: false, reason: "invalid-field", field })

function checkKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  prefix = "",
): CandidateRejection | undefined {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) return { ok: false, reason: "unknown-field", field: prefix + key }
  }
  for (const key of required) {
    if (!hasOwn(value, key)) return { ok: false, reason: "missing-field", field: prefix + key }
  }
}

/**
 * The closed schema is the oracle, inspected before serialization or file writes.
 * R3/R4 receive a rejection and R5 cannot verify invalid input; no option disables
 * validation. Bodies are opaque strings, never diagnostic values.
 */
function checkCandidate(value: unknown): CandidateRejection | undefined {
  if (!isRecord(value)) return invalid("request")
  const keys = checkKeys(value, REQUEST_KEYS, REQUEST_KEYS)
  if (keys) return keys
  if (typeof value.commit_id !== "string" || value.commit_id.length !== 40 || !/^[a-f0-9]{40}$/.test(value.commit_id)) return invalid("commit_id")
  if (value.event !== "APPROVE" && value.event !== "REQUEST_CHANGES" && value.event !== "COMMENT") return invalid("event")
  if (!nonempty(value.body)) return invalid("body")
  if (!Array.isArray(value.comments)) return invalid("comments")
  for (let index = 0; index < value.comments.length; index++) {
    const comment: unknown = value.comments[index]
    const field = `comments[${index}]`
    if (!isRecord(comment)) return invalid(field)
    const keys = checkKeys(comment, COMMENT_KEYS, COMMENT_REQUIRED, `${field}.`)
    if (keys) return keys
    if (!nonempty(comment.path) || /^[A-Za-z]:/.test(comment.path)
      || /[\\\u0000-\u001f\u007f]/.test(comment.path)
      || comment.path.split("/").some((part) => part === "" || part === "." || part === "..")) {
      return invalid(`${field}.path`)
    }
    if (!isLine(comment.line)) return invalid(`${field}.line`)
    if (!isSide(comment.side)) return invalid(`${field}.side`)
    if (!nonempty(comment.body)) return invalid(`${field}.body`)
    const hasStartLine = hasOwn(comment, "start_line")
    const hasStartSide = hasOwn(comment, "start_side")
    if (hasStartLine !== hasStartSide) return invalid(`${field}.${hasStartLine ? "start_side" : "start_line"}`)
    if (hasStartLine) {
      if (!isLine(comment.start_line) || comment.start_line >= comment.line) return invalid(`${field}.start_line`)
      if (!isSide(comment.start_side) || comment.start_side !== comment.side) return invalid(`${field}.start_side`)
    }
  }
}

function serialize(req: CandidateRequest): string {
  return JSON.stringify({
    commit_id: req.commit_id,
    event: req.event,
    body: req.body,
    comments: req.comments.map((comment) => ({
      path: comment.path,
      line: comment.line,
      side: comment.side,
      ...(hasOwn(comment, "start_line") ? { start_line: comment.start_line } : {}),
      ...(hasOwn(comment, "start_side") ? { start_side: comment.start_side } : {}),
      body: comment.body,
    })),
  }, null, 2) + "\n"
}

/** R3/R4 serialize exact strings and ordered API keys; invalid input throws a TypeError with a CandidateRejection cause. */
export function canonicalize(req: CandidateRequest): string {
  const rejection = checkCandidate(req)
  if (rejection) throw new TypeError("Invalid review candidate", { cause: rejection })
  return serialize(req)
}

const size = (text: string): Size => ({ codePoints: [...text].length, utf8Bytes: Buffer.byteLength(text, "utf8") })
const digest = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

/**
 * R3 measures rendered candidates; R4 and writer/R5 repeat the same checks.
 * Decoded bodies and the entire canonical serialization are the size oracle,
 * read before any write. Either unit exceeding its ceiling rejects posting;
 * no option or empty comments array disables a ceiling. Only `canonical`
 * contains payload text; diagnostics contain fields and measurements only.
 */
export function measure(req: unknown): MeasureResult {
  const rejection = checkCandidate(req)
  if (rejection) return rejection
  const candidate = req as CandidateRequest
  const canonical = serialize(candidate)
  const measurements: Measurements = {
    body: size(candidate.body),
    comments: candidate.comments.map((comment, index) => ({ index, ...size(comment.body) })),
    total: size(canonical),
  }
  const violations: Violation[] = []
  const check = (field: Violation["field"], measured: Size, limit: number): void => {
    for (const unit of ["codePoints", "utf8Bytes"] as const) {
      if (measured[unit] > limit) violations.push({ field, unit, limit, actual: measured[unit], reason: "limit-exceeded" })
    }
  }
  check("body", measurements.body, LIMITS.body)
  for (const comment of measurements.comments) check(`comments[${comment.index}].body`, comment, LIMITS.comment)
  check("total", measurements.total, LIMITS.total)
  return { ok: violations.length === 0, canonical, sha256: digest(canonical), measurements, violations }
}

function inside(root: string, path: string): boolean {
  const suffix = relative(root, path)
  return suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix)
}

function isMissing(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT"
}

/**
 * The real review root, real parent and any existing leaf target are the oracle,
 * checked before reads/writes. R4/R5 reject traversal and escapes; missing parents
 * fail closed, and only an absent artifact leaf is permitted for creation.
 * No option disables containment. These preflight checks are not an atomic
 * filesystem snapshot and do not prevent concurrent path replacement.
 * With a .corvus host root, both the requested and real paths must include the
 * review layout before I/O; artifact creation also rejects legacy namespaces.
 */
function checkedPath(
  path: string,
  opts: ReviewPayloadOptions,
  fs: ReviewPayloadFs,
  allowMissing: boolean,
  role: "candidate" | "artifact",
): { ok: true; path: string } | PathRejection {
  const reject = (reason: PathRejection["reason"]): PathRejection => ({ ok: false, reason, path })
  if (path.split(/[\\/]/).includes("..")) return reject("path-outside-root")
  // Host caller selects the class before I/O; spelling and resolved targets must
  // agree, so symlink aliases cannot move light bytes into sync-eligible state.
  // Library verify (the writer) has no class restriction; post narrows its layout.
  try {
    const configuredRoot = resolve(opts.reviewStateRoot)
    const root = fs.realpathSync(configuredRoot)
    if (!fs.statSync(root).isDirectory()) return reject("path-resolution-error")
    const absolute = resolve(path)
    if (!inside(configuredRoot, absolute) && !inside(root, absolute)) return reject("path-outside-root")
    const requested = classifyReviewPath(relative(inside(configuredRoot, absolute) ? configuredRoot : root, absolute))
    const pin = (target: string): PathRejection | undefined => {
      if (opts.storageClass !== "full") return
      const actual = classifyReviewPath(relative(inside(configuredRoot, target) ? configuredRoot : root, target))
      const kind = role === "candidate" ? "root-candidate" : "root-delivery-artifact"
      if (requested.kind !== kind || actual.kind !== kind || requested.namespace !== actual.namespace) return reject(`${role}-path-not-allowed`)
      if (allowMissing && actual.namespace?.split("/").at(-1)?.startsWith("local-")) return reject("local-delivery-refused")
    }
    const requestedPin = pin(absolute)
    if (requestedPin) return requestedPin
    const allowed = (target: string) => {
      if (opts.storageClass === undefined) return true
      const actual = classifyReviewPath(relative(inside(configuredRoot, target) ? configuredRoot : root, target))
      return opts.storageClass === "light"
        ? requested.kind === "light" && actual.kind === "light" && requested.namespace === actual.namespace
        : requested.kind !== "light" && actual.kind !== "light"
    }
    if (!allowed(absolute)) return reject("path-outside-root")
     if (basename(configuredRoot) === ".corvus" && (!requested.reviewPath
       || (allowMissing && classifyReviewPath(absolute).legacyReviewPath))) return reject("path-outside-root")
    const parent = fs.realpathSync(dirname(absolute))
     if (!inside(root, parent)) return reject("path-outside-root")
     if (basename(configuredRoot) === ".corvus" && !classifyReviewPath(relative(root, parent)).reviewPath) return reject("path-outside-root")
    if (!fs.statSync(parent).isDirectory()) return reject("path-resolution-error")
    const target = resolve(parent, basename(absolute))
    const parentPin = pin(target)
    if (parentPin) return parentPin
    if (!allowed(target)) return reject("path-outside-root")
    let metadata: ReturnType<ReviewPayloadFs["lstatSync"]>
    try {
      metadata = fs.lstatSync(target)
    } catch (error) {
      if (allowMissing && isMissing(error)) return { ok: true, path: target }
      return reject("path-resolution-error")
    }
    const realTarget = metadata.isSymbolicLink() ? fs.realpathSync(target) : target
    const resolvedPin = pin(realTarget)
    if (resolvedPin) return resolvedPin
    if (!allowed(realTarget)) return reject("path-outside-root")
    if (!inside(root, realTarget)) return reject("path-outside-root")
    if (!fs.statSync(realTarget).isFile()) return reject("not-regular-file")
    return { ok: true, path: realTarget }
  } catch {
    return reject("path-resolution-error")
  }
}

const hasBom = (bytes: Buffer): boolean => bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf

/**
 * JSON syntax and decoded object keys are checked before measurement or writes.
 * R4/R5 reject invalid UTF-8 and duplicate keys instead of accepting replacement
 * characters or last-key-wins parsing; there is no bypass.
 */
function parse(bytes: Buffer): { ok: true; value: unknown } | { ok: false; reason: ParseReason } {
  const text = bytes.toString("utf8")
  if (!Buffer.from(text, "utf8").equals(bytes)) return { ok: false, reason: "encoding-error" }
  try {
    const value: unknown = JSON.parse(text)
    const stack: Array<Set<string> | null> = []
    for (const token of text.matchAll(/"(?:\\.|[^"\\])*"|[{}]|\[|\]/g)) {
      const part = token[0]
      if (part === "{") stack.push(new Set())
      else if (part === "[") stack.push(null)
      else if (part === "}" || part === "]") stack.pop()
      else if (/^\s*:/.test(text.slice(token.index + part.length))) {
        const keys = stack[stack.length - 1]
        const key: string = JSON.parse(part)
        if (keys?.has(key)) return { ok: false, reason: "duplicate-key" }
        keys?.add(key)
      }
    }
    return { ok: true, value }
  } catch {
    return { ok: false, reason: "parse-error" }
  }
}

/** Reads body line 2. Freeze and the proof share it, so neither can miss a line that the other one sees. */
export function roundDigestOf(body: string): string | undefined {
  return /^<!-- corvus-review round-digest=([a-f0-9]{64}) -->$/.exec(body.trimEnd().split(/\r?\n/, 2)[1] ?? "")?.[1]
}

/** Builds what freeze writes for a schema-valid candidate, with its round digest on line 2 when there is room. Without a
 * genuine line, a planted one becomes [removed]. The result depends only on the arguments, so a later review can rebuild it. */
export function deliveredReview(candidate: CandidateRequest, roundDigest?: string): { request: CandidateRequest; fitted: boolean; omitted: ReviewOmissions } {
  const fitted = !measure(candidate).ok
  const reserve = roundDigest ? 128 : 0 // The line has 100 characters plus a line break, which JSON writes as two.
  const { request, omitted } = fitted ? fitReview(candidate, { ...LIMITS, body: LIMITS.body - reserve, total: LIMITS.total - reserve })
    : { request: candidate, omitted: { comments: 0, findings: 0 } }
  const [first, ...rest] = request.body.split("\n"), withBody = (...lines: string[]) => ({ ...request, body: lines.join("\n") })
  const named = roundDigest && withBody(first, `<!-- corvus-review round-digest=${roundDigest} -->`, ...rest)
  if (named && measure(named).ok) return { request: named, fitted, omitted }
  return { request: roundDigestOf(request.body) ? withBody(first, "[removed]", ...rest.slice(1)) : request, fitted, omitted }
}

/** Contained role/class paths precede replacement; an inode backup preserves prior bytes without reading them, and expected lengths bound new readback.
 * Failures restore prior state or retain its backup with a rollback error; full LOCAL/wrong-role paths reject without a bypass.
 * Seal lookup reports status and names the saved round on line 2, never refuses; no option disables integrity or fitting. */
export function freeze(candidatePath: string, artifactPath: string, opts: ReviewPayloadOptions): FreezeResult {
  const fs = opts.fs ?? nodeFs
  const candidate = checkedPath(candidatePath, opts, fs, false, "candidate")
  if (!candidate.ok) return candidate
  const artifact = checkedPath(artifactPath, opts, fs, true, "artifact")
  if (!artifact.ok) return artifact
  let bytes: Buffer
  try {
    bytes = fs.readFileSync(candidate.path)
  } catch {
    return { ok: false, reason: "candidate-read-error" }
  }
  if (hasBom(bytes)) return { ok: false, reason: "candidate-bom" }
  const parsed = parse(bytes)
  if (!parsed.ok) return { ok: false, reason: `candidate-${parsed.reason}` }
  let measured = measure(parsed.value)
  if ("reason" in measured) return measured
  /** Contained canonical paths and schema-checked event are read before fitting
   * or writes. Light APPROVE fails closed, including library calls without a
   * storageClass option; only full-class paths permit APPROVE. No bypass exists. */
  if ((parsed.value as CandidateRequest).event === "APPROVE") {
    let classRoot: string
    try { classRoot = fs.realpathSync(opts.reviewStateRoot) }
    catch { return { ok: false, reason: "path-resolution-error", path: candidatePath } }
    if (basename(classRoot) === "reviews" && basename(dirname(classRoot)) === ".corvus") classRoot = dirname(classRoot)
    const lightPath = (path: string) => classifyReviewPath(relative(classRoot, path)).kind === "light"
    if (lightPath(candidate.path) || lightPath(artifact.path)) return { ok: false, reason: "artifact-event-not-allowed" }
  }
  let seal: DeliverySeal = { sealed: "unknown", sealed_reason: "seal-status-unavailable" }
  if (opts.storageClass === "full" && opts.sealStatus) {
    try { seal = opts.sealStatus(candidate.path, parsed.value as CandidateRequest, digest(bytes)) }
    catch (error) { seal = { sealed: "unknown", sealed_reason: unexpectedReviewIo(error) ? "seal-read-error" : "seal-status-unavailable" } }
  }
  const { request, fitted, omitted } = deliveredReview(parsed.value as CandidateRequest, seal.sealed === "sealed" ? seal.manifest_digest : undefined)
  measured = measure(request)
  if ("reason" in measured || !measured.ok) throw new Error("Review fitting invariant violated")
  const expected = Buffer.from(measured.canonical, "utf8")
  if (!fs.renameSync || !fs.unlinkSync) return { ok: false, reason: "atomic-rename-unavailable" }
  const temporary = resolve(dirname(artifact.path), `.${basename(artifact.path)}.${randomUUID()}.tmp`)
  const previous = resolve(dirname(artifact.path), `.${basename(artifact.path)}.${randomUUID()}.previous`)
  let replacing = false, backup: "none" | "linked" | "moved" = "none"
  const owned = new Set<string>()
  const writeTemporary = (path: string, data: Buffer) => {
    owned.add(path)
    try { fs.writeFileSync(path, data, { flag: "wx", mode: 0o600 }) }
    catch (error) { if (isRecord(error) && error.code === "EEXIST") owned.delete(path); throw error }
  }
  let failure: FreezeResult = { ok: false, reason: "artifact-write-error" }
  const readAtomic = (path: string, maximum: number): Buffer => {
    const size = reviewFileSize(fs.statSync(path))
    if (size === undefined || size > maximum) throw new Error("Artifact exceeds expected size")
    return fs.readFileSync(path)
  }
  const exists = (path: string): boolean => {
    try { fs.lstatSync(path); return true } catch (error) { if (isMissing(error)) return false; throw error }
  }
  const removeOwned = (path: string): void => {
    if (!owned.has(path)) return
    try { fs.unlinkSync!(path) }
    catch (error) { if (exists(path)) throw error } // Post-error absence confirms completed cleanup, not a failed install.
    owned.delete(path)
  }
  const sameInode = (): boolean => {
    const left = fs.statSync(previous), right = fs.statSync(artifact.path)
    return "ino" in left && "ino" in right && "dev" in left && "dev" in right && left.ino === right.ino && left.dev === right.dev
  }
  try {
    writeTemporary(temporary, expected)
    failure = { ok: false, reason: "artifact-read-error" }
    let actual = readAtomic(temporary, expected.length)
    if (!actual.equals(expected)) {
      failure = { ok: false, reason: "readback-mismatch", expectedBytes: expected.length, actualBytes: actual.length }
      throw new Error("Readback mismatch")
    }
    failure = { ok: false, reason: "artifact-write-error" }
    if (exists(artifact.path)) {
      if ("linkSync" in fs && typeof fs.linkSync === "function") {
        backup = "linked"; owned.add(previous)
        try { fs.linkSync(artifact.path, previous) }
        catch (error) {
          if (isRecord(error) && error.code === "EEXIST") { owned.delete(previous); backup = "none"; throw error }
          if (exists(previous)) throw error
          owned.delete(previous); backup = "none"
          if (!isRecord(error) || !["EXDEV", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EPERM", "EMLINK"].includes(String(error.code))) throw error
        }
      }
      if (backup === "none") {
        if (exists(previous)) throw new Error("Backup destination exists")
        backup = "moved"; owned.add(previous)
        fs.renameSync(artifact.path, previous)
      }
    }
    replacing = true
    fs.renameSync(temporary, artifact.path)
    owned.delete(temporary)
    failure = { ok: false, reason: "artifact-read-error" }
    actual = readAtomic(artifact.path, expected.length)
    if (!actual.equals(expected)) {
      failure = { ok: false, reason: "readback-mismatch", expectedBytes: expected.length, actualBytes: actual.length }
      throw new Error("Readback mismatch")
    }
    failure = { ok: false, reason: "artifact-write-error" }
    removeOwned(previous)
  } catch { // Each I/O boundary sets its truthful operation reason before attempting it.
    try {
      removeOwned(temporary)
      if (owned.has(previous) && exists(previous)) {
        if (replacing || backup === "moved") {
          try { fs.renameSync(previous, artifact.path) }
          catch (error) { if (!exists(artifact.path) || exists(previous) && !sameInode()) throw error }
        }
        removeOwned(previous)
      } else if (replacing && backup === "none") {
        try { fs.unlinkSync(artifact.path) } catch (error) { if (exists(artifact.path)) throw error }
      } else if (backup === "moved" && !exists(artifact.path)) throw new Error("Missing rollback backup")
    } catch { return { ok: false, reason: "artifact-rollback-error" } }
    return failure
  }
  return { ok: true, artifactPath: artifact.path, sha256: measured.sha256, measurements: measured.measurements, fitted, omitted,
    ...(opts.storageClass === "full" ? { candidate_sha256: digest(bytes), ...seal } : {}) }
}

/**
 * Writer/R5 verify without writing. The trusted expected digest and canonical
 * reserialization are the oracles for the bytes read on this call, before posting.
 * Any path, read, schema, format, digest or budget failure rejects posting; no
 * option disables a check. This does not attest to bytes changed after the read.
 */
export function verify(artifactPath: string, expectedSha256: string, opts: ReviewPayloadOptions): VerifyResult {
  const fs = opts.fs ?? nodeFs
  const failed: VerifyResult = { ok: false, sha256Match: false, canonical: false, violations: [], measurements: null }
  const artifact = checkedPath(artifactPath, opts, fs, false, "artifact")
  if (!artifact.ok) return { ...failed, reason: artifact.reason, path: artifact.path }
  let bytes: Buffer
  try {
    bytes = fs.readFileSync(artifact.path)
  } catch {
    return { ...failed, reason: "artifact-read-error" }
  }
  const sha256Match = digest(bytes) === expectedSha256
  const readFailure = { ...failed, sha256Match }
  if (hasBom(bytes)) return { ...readFailure, reason: "artifact-bom" }
  const formattingReason = bytes.includes(Buffer.from("\r\n")) ? "artifact-crlf"
    : bytes[bytes.length - 1] !== 0x0a ? "missing-final-lf" : undefined
  const parsed = parse(bytes)
  if (!parsed.ok) return { ...readFailure, reason: formattingReason ?? `artifact-${parsed.reason}` }
  const measured = measure(parsed.value)
  if ("reason" in measured) return { ...readFailure, reason: measured.reason, field: measured.field }
  const canonical = !formattingReason && Buffer.from(measured.canonical, "utf8").equals(bytes)
  const reason = formattingReason ?? (!canonical ? "non-canonical"
    : !measured.ok ? "budget-violation" : !sha256Match ? "sha256-mismatch" : undefined)
  return {
    ok: sha256Match && canonical && measured.ok,
    sha256Match,
    canonical,
    violations: measured.violations,
    measurements: measured.measurements,
    ...(reason ? { reason } : {}),
  }
}

/**
 * R4 previews only the bytes accepted by verify's containment, schema, canonical,
 * digest and budget checks. Capture that read before decoding; a second unchecked
 * read could show different text. Any verification failure withholds review text,
 * and no option disables verification. Writes are disabled even for injected
 * filesystems. This preview does not attest to bytes changed after its read.
 */
export function preview(artifactPath: string, expectedSha256: string, opts: ReviewPayloadOptions): PreviewResult {
  const fs = opts.fs ?? nodeFs
  let bytes: Buffer | undefined
  const checked = verify(artifactPath, expectedSha256, {
    reviewStateRoot: opts.reviewStateRoot,
    storageClass: opts.storageClass,
    fs: {
      readFileSync(target) {
        bytes = Buffer.from(fs.readFileSync(target))
        return bytes
      },
      realpathSync: target => fs.realpathSync(target),
      statSync: target => fs.statSync(target),
      lstatSync: target => fs.lstatSync(target),
      writeFileSync() { throw new Error("artifact-write-disabled") },
    },
  })
  if (!checked.ok) return { ...checked, ok: false }
  if (!bytes || !checked.measurements) return { ...checked, ok: false, reason: "artifact-read-error" }
  const request = JSON.parse(bytes.toString("utf8")) as CandidateRequest
  return { ok: true, ...request, sha256: expectedSha256, measurements: checked.measurements }
}

/** Measure a contained candidate file without returning its review text or writing it. */
export function measureFile(candidatePath: string, opts: ReviewPayloadOptions) {
  const fs = opts.fs ?? nodeFs
  const candidate = checkedPath(candidatePath, opts, fs, false, "candidate")
  if (!candidate.ok) return candidate
  let bytes: Buffer
  try {
    bytes = fs.readFileSync(candidate.path)
  } catch {
    return { ok: false, reason: "candidate-read-error" } as const
  }
  if (hasBom(bytes)) return { ok: false, reason: "candidate-bom" } as const
  const parsed = parse(bytes)
  if (!parsed.ok) return { ok: false, reason: `candidate-${parsed.reason}` } as const
  const measured = measure(parsed.value)
  if ("reason" in measured) return measured
  const { canonical: _canonical, ...result } = measured
  return result
}

/**
 * The host directory captured at registration is the root oracle, never tool args
 * or process cwd. Closed operation-specific keys are checked before any file I/O;
 * relative paths retain traversal segments for checkedPath to reject. R3/R4 receive
 * a failure for missing host context, invalid args or containment failures. No
 * argument disables containment. Only freeze writes, after the core's preflight checks.
 */
export function createReviewToolExecutors(directory: string, options: { fs?: ReviewPayloadFs; receipts?: ReceiptOptions } = {}) {
  const opts = typeof directory === "string" && isAbsolute(directory)
     ? { reviewStateRoot: resolve(directory, ".corvus") } : undefined
  const path = (value: string) => isAbsolute(value) ? value : `${directory}${sep}${value}`
  const validate = (input: unknown): CandidateRejection | undefined => {
    if (!isRecord(input)) return invalid("arguments")
    if (typeof input.op !== "string" || !["measure", "freeze", "preview"].includes(input.op)) return invalid("op")
    const keys = input.op === "measure" ? ["op", "candidatePath"]
      : input.op === "freeze" ? ["op", "candidatePath", "artifactPath"]
      : ["op", "artifactPath", "expectedSha256"]
    return checkKeys(input, keys, keys) ?? keys.map(key => nonempty(input[key]) ? undefined : invalid(key)).find(Boolean)
  }
  return {
    payload(input: unknown, caller?: string): string {
      const rejection = validate(input)
      if (rejection) return JSON.stringify(rejection)
      if (!opts) return JSON.stringify({ ok: false, reason: "invalid-workspace-directory" })
      const args = input as { op: "measure"; candidatePath: string }
        | { op: "freeze"; candidatePath: string; artifactPath: string }
        | { op: "preview"; artifactPath: string; expectedSha256: string }
       const classOptions: ReviewPayloadOptions = { ...opts, fs: options.fs, storageClass: caller === REVIEW_CALLERS.lightOrchestrator ? "light" : "full",
         sealStatus(candidatePath, candidate, sha256) {
           return inspectDeliverySeal(candidatePath, candidate, sha256, { ...opts, ...options })
         } }
      return JSON.stringify(args.op === "measure"
        ? measureFile(path(args.candidatePath), classOptions)
        : args.op === "freeze" ? freeze(path(args.candidatePath), path(args.artifactPath), classOptions)
        : preview(path(args.artifactPath), args.expectedSha256, classOptions))
    },
  }
}
