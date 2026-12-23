import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import * as nodeFs from "node:fs"
import { dirname } from "node:path"
import { VerdictError } from "./review-document-shape"
import { validateControls } from "./review-controls"
import { readSealedEvidence, sameStableEvidence, stableEvidenceIdentity, type StableEvidence } from "./review-evidence-binding"
import { resolveEvidenceRecord } from "./review-evidence-ops"
import { IDENTITY_UNAVAILABLE_REASONS } from "./review-evidence-identity"
import { selectGeneration, type CurrentGeneration, type GenerationOptions, type SelectedGeneration, type ReviewGenerationFs } from "./review-generation-store"
import { historyLocation, readRoundVerdict, validateHistoryIdentity } from "./review-history"
import { candidateFindingIdentities } from "./review-markdown"
import { measure, type CandidateRequest } from "./review-payload"
import { resolveReviewDirectory, ReviewDirectoryError, type PersistOptions } from "./review-persist"
import { fullReviewPresentation } from "./review-presentation"
import { boundedRegularFileBytes, isReviewDigest as hash, isReviewHead, isReviewUuid as uuid, reviewIoCode,
  reviewIoDiagnostic, unexpectedReviewIo } from "./review-state-io"

export const SAVED_PART_ENCODED_LIMIT = 5_000
export type SavedCandidateQuery = { reviewRoot: string; code_head: string; round?: number; generation_id?: string;
  owner?: string; name?: string; pr?: number | null; branch?: string }
export type CandidateSeed = { round: number; generation_id: string; manifest_digest: string; candidate_sha256: string; comments: number;
  query: SavedCandidateQuery }
export type SavedCandidateFailure = { ok: false; reason: string; code?: string }
type Anchor = Omit<CandidateRequest["comments"][number], "path" | "body">
type StringIndex = { id: string; length: number; sha256: string; parts: number }
export type SavedCandidateResult = SavedCandidateFailure | {
  ok: true; round: number; revision: number; generation_id: string; manifest_digest: string; candidate_sha256: string; controls_sha256: string;
  commit_id: string; event: CandidateRequest["event"]; full: boolean; complete: boolean; comments: number; anchors: Anchor[]; strings: StringIndex[]
  evidence: { available: boolean; complete: boolean; reason?: string; stable: StableEvidence | null }
  evidence_match?: "same" | "different" | "unknown"
  presentation_recovery: { eligible: boolean; reason: string }
  newer_gap_rounds?: Array<{ round: number; reason: string }>
} | { ok: true; text: string; part: number; parts: number; sha256: string; candidate_sha256: string; manifest_digest: string; generation_id: string }
export class SavedCandidateError extends Error {
  constructor(readonly reason: string, readonly code?: string) { super(reason) }
}
const fail = (reason: string, code?: string): never => { throw new SavedCandidateError(reason, code) }
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
const integer = (value: unknown, minimum = 0): value is number => Number.isSafeInteger(value) && (value as number) >= minimum
const digest = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex")
const anchorOf = ({ path: _path, body: _body, ...anchor }: CandidateRequest["comments"][number]): Anchor => anchor
const options = (opts: PersistOptions): GenerationOptions => ({ ...opts, fs: opts.fs as ReviewGenerationFs | undefined })
export const PRESENTATION_RECOVERY_EVIDENCE_REASONS = ["evidence-absent", "evidence-unknown", "evidence-released", "evidence-run-unverified",
  ...IDENTITY_UNAVAILABLE_REASONS] as const

/** Greedy JSON-string widths include quotes; code points keep valid surrogate pairs together. */
export function savedStringParts(text: string): string[] {
  const result: string[] = []
  let start = 0, offset = 0, width = 2
  for (const point of text) {
    const next = JSON.stringify(point).length - 2
    if (width + next > SAVED_PART_ENCODED_LIMIT) { result.push(text.slice(start, offset)); start = offset; width = 2 }
    width += next; offset += point.length
  }
  result.push(text.slice(start))
  return result
}

function queryOf(value: Record<string, unknown>): SavedCandidateQuery {
  if (typeof value.reviewRoot !== "string" || !isReviewHead(value.code_head)
    || (Object.hasOwn(value, "round") && !integer(value.round, 1))
    || (Object.hasOwn(value, "generation_id") && !uuid(value.generation_id))) return fail("invalid-arguments")
  return { reviewRoot: value.reviewRoot, code_head: value.code_head,
    ...Object.fromEntries(["round", "generation_id", "owner", "name", "pr", "branch"].filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]])) }
}

function selectCurrent(query: SavedCandidateQuery, opts: PersistOptions): SelectedGeneration {
  const checked = queryOf(query as unknown as Record<string, unknown>), generationOpts = options(opts)
  const identity = validateHistoryIdentity(checked, checked as unknown as Record<string, unknown>, generationOpts)
  const location = historyLocation(checked, identity, generationOpts)
  if (!location.path) return fail("not-found")
  const selected = selectGeneration({ reviewRoot: checked.reviewRoot, identity: location.identity, codeHead: checked.code_head,
    round: checked.round, generationId: checked.generation_id }, generationOpts)
  if (!selected.ok) return fail(selected.reason, selected.code)
  readRoundVerdict(selected.current)
  return selected
}

/** Receipt inventory is checked before reads or seed assembly; failures withhold bytes, without recovery, writes, fallback or bypass. */
export function selectSavedCandidate(query: SavedCandidateQuery, opts: PersistOptions): CurrentGeneration {
  try { return selectCurrent(query, opts).current }
  catch (error) { return fail(savedCandidateErrorReason(error), reviewIoDiagnostic(error).code) }
}

function candidateFrom(bytes: Uint8Array): CandidateRequest {
  const text = Buffer.from(bytes).toString("utf8")
  if (!Buffer.from(text).equals(Buffer.from(bytes))) return fail("invalid-generation-candidate")
  let value: unknown
  try { value = JSON.parse(text) } catch { return fail("invalid-generation-candidate") }
  const measured = measure(value)
  if (!("canonical" in measured) || measured.canonical !== text) return fail("invalid-generation-candidate")
  return value as CandidateRequest
}

/** Receipted members precede index/part reads; generation_id rejects superseded parts instead of switching strings.
 * Optional live capture lookup compares stable identities; unavailable sides return unknown, without a match bypass. */
export function readSavedCandidate(value: Record<string, unknown>, opts: PersistOptions): SavedCandidateResult {
  try {
    const query = queryOf(value)
    if (Object.hasOwn(value, "evidence_id") && !hash(value.evidence_id)) return fail("invalid-arguments")
    if (value.field === undefined ? Object.hasOwn(value, "comment") || Object.hasOwn(value, "part")
      : !["body", "path", "controls"].includes(value.field as string) || !integer(value.part)
        || (Object.hasOwn(value, "comment") ? !integer(value.comment) || value.field === "controls" : value.field === "path")) return fail("invalid-arguments")
    const selectedGeneration = selectCurrent(query, opts), current = selectedGeneration.current, candidate = candidateFrom(current.members["candidate.json"])
    const controls = Buffer.from(current.members["controls.json"]).toString("utf8")
    const checkedControls = validateControls(JSON.parse(controls))
    if (!checkedControls.ok) return fail("invalid-generation-controls")
    const strings = [{ id: "body", text: candidate.body }, ...candidate.comments.flatMap((comment, index) => [
      { id: `comments[${index}].path`, text: comment.path }, { id: `comments[${index}].body`, text: comment.body }]), { id: "controls", text: controls }]
    const binding = { generation_id: current.generationId, manifest_digest: current.manifestDigest, candidate_sha256: digest(current.members["candidate.json"]) }
    if (value.field === undefined) {
      const verdict = readRoundVerdict(current)
      const sealed = readSealedEvidence(current.members["evidence.json"])
      const evidence = sealed?.ok ? { available: true, complete: sealed.complete, stable: stableEvidenceIdentity(sealed.identity),
        ...(sealed.reason ? { reason: sealed.reason } : {}) }
        : { available: false, complete: false, reason: sealed?.reason ?? "invalid-evidence", stable: null }
      let evidence_match: "same" | "different" | "unknown" = "unknown"
      const live = value.evidence_id !== undefined && opts.stateDirectory ? resolveEvidenceRecord(opts.stateDirectory, value.evidence_id as string) : undefined
      if (live?.ok && sealed?.ok) evidence_match = sameStableEvidence(sealed.identity, live.identity) ? "same" : "different"
      let recoveryReason = sealed?.ok ? "evidence-available" : sealed?.reason ?? "invalid-evidence"
      let eligible = !sealed?.ok && PRESENTATION_RECOVERY_EVIDENCE_REASONS.includes(recoveryReason as typeof PRESENTATION_RECOVERY_EVIDENCE_REASONS[number])
      const analysis = checkedControls.controls.analysis
      if (eligible && analysis.mode === "local") {
        if (!analysis.local_snapshot_id || !live?.ok || !live.identity.local_snapshot) { eligible = false; recoveryReason = "local-snapshot-unknown" }
        else if (analysis.local_snapshot_id !== live.identity.local_snapshot.id) { eligible = false; recoveryReason = "local-snapshot-mismatch" }
      }
      if (eligible && live?.ok && (live.identity.code_head !== query.code_head || live.identity.mode !== analysis.mode
        || live.identity.name !== analysis.repo || live.identity.owner !== analysis.owner || live.identity.pr !== analysis.pr_number)) {
        eligible = false; recoveryReason = "evidence-identity-mismatch"
      }
      return { ok: true, ...binding, round: current.round, revision: current.manifest.revision,
      controls_sha256: digest(current.members["controls.json"]), commit_id: candidate.commit_id, event: candidate.event, full: verdict.full, complete: verdict.complete,
      evidence, ...(value.evidence_id !== undefined ? { evidence_match } : {}), presentation_recovery: { eligible, reason: recoveryReason },
      comments: candidate.comments.length, anchors: candidate.comments.map(anchorOf),
      ...(query.round === undefined ? { newer_gap_rounds: selectedGeneration.newerGapRounds } : {}),
      strings: strings.map(({ id, text }) => ({ id, length: text.length, sha256: digest(text), parts: savedStringParts(text).length })) }
    }
    const id = value.comment === undefined ? value.field : `comments[${value.comment}].${value.field}`
    const selected = strings.find(row => row.id === id)
    if (!selected) return fail("invalid-arguments")
    const parts = savedStringParts(selected.text)
    if ((value.part as number) >= parts.length) return fail("invalid-arguments")
    return { ok: true, ...binding, text: parts[value.part as number], part: value.part as number, parts: parts.length, sha256: digest(selected.text) }
  } catch (error) { return { ok: false, reason: savedCandidateErrorReason(error), ...reviewIoDiagnostic(error) } }
}

export function savedCandidateErrorReason(error: unknown): string {
  return error instanceof SavedCandidateError ? error.reason : unexpectedReviewIo(error) ? "generation-read-error" : error instanceof ReviewDirectoryError ? error.reason
    : error instanceof VerdictError ? error.message : "generation-read-error"
}

export function beginCandidateSeed(args: Record<string, unknown>, opts: PersistOptions): { seed: CandidateSeed; candidate: CandidateRequest; text: string } {
  if (!object(args.base) || Object.keys(args.base).sort().join(",") !== "generation_id,round"
    || !integer(args.base.round, 1) || !uuid(args.base.generation_id)) return fail("invalid-arguments")
  const query = queryOf({ ...args, code_head: args.code_head ?? args.commit_id, ...args.base })
  if (args.commit_id !== undefined && args.commit_id !== query.code_head) return fail("invalid-arguments")
  const current = selectSavedCandidate(query, opts), bytes = current.members["candidate.json"], candidate = candidateFrom(bytes)
  if (candidate.commit_id !== query.code_head || args.event !== undefined && args.event !== candidate.event) return fail("invalid-arguments")
  return { candidate, text: Buffer.from(bytes).toString("utf8"), seed: { round: current.round, generation_id: current.generationId,
    manifest_digest: current.manifestDigest, candidate_sha256: digest(bytes), comments: candidate.comments.length, query } }
}

export function validCandidateSeed(value: unknown): value is CandidateSeed {
  if (!object(value) || Object.keys(value).sort().join(",") !== "candidate_sha256,comments,generation_id,manifest_digest,query,round"
    || !integer(value.round, 1) || !uuid(value.generation_id) || !hash(value.manifest_digest) || !hash(value.candidate_sha256)
    || !integer(value.comments) || !object(value.query)) return false
  try { const query = queryOf(value.query); return query.round === value.round && query.generation_id === value.generation_id }
  catch { return false } // Query validation is pure and malformed seeds are never admitted.
}

/** The receipted current manifest bounds the staged copy before reading; oversize or I/O failure rejects, with no bypass. */
export function readCandidateSeed(seed: CandidateSeed, path: string, opts: PersistOptions): Buffer {
  try {
    const current = selectSavedCandidate(seed.query, opts), fs = opts.fs ?? nodeFs
    if (current.manifestDigest !== seed.manifest_digest) return fail("seed-digest-mismatch")
    if (resolveReviewDirectory(dirname(path), opts.reviewStateRoot, fs, false).path !== dirname(path)) return fail("path-outside-root")
    if (fs.lstatSync(path).isSymbolicLink()) return fail("symlink-target")
    return boundedRegularFileBytes(path, fs, current.manifest.members["candidate.json"]!.bytes,
      oversized => fail(oversized ? "seed-digest-mismatch" : "not-regular-file"))
  } catch (error) {
    if (error instanceof SavedCandidateError) throw error
    if (reviewIoCode(error) === "ENOENT" || error instanceof ReviewDirectoryError && error.reason === "not-found") return fail("unknown-staging")
    if (error instanceof ReviewDirectoryError && !unexpectedReviewIo(error)) return fail(error.reason)
    return fail("seed-read-error", reviewIoDiagnostic(error).code)
  }
}

export function seededCommentOrder(seed: CandidateSeed, count: unknown, mapping: unknown): number[] {
  if (!integer(count)) return fail("invalid-arguments")
  if (mapping === undefined) {
    if (count !== seed.comments) return fail("base-comments-required")
    return Array.from({ length: count }, (_, index) => index)
  }
  if (!Array.isArray(mapping) || mapping.length !== count || mapping.some(index => !integer(index) || index >= seed.comments)
    || new Set(mapping).size !== mapping.length) return fail("invalid-base-comments")
  return mapping as number[]
}

/** Finalization rechecks current receipt and seed bytes before assembly; gained identities reject, with sealing still authoritative. */
export function assembleSeededCandidate(seed: CandidateSeed, bytes: Uint8Array, count: unknown, mapping: unknown,
  replacements: Map<string, string>, anchors: Map<number, Anchor>, opts: PersistOptions): CandidateRequest {
  const current = selectSavedCandidate(seed.query, opts)
  if (current.manifestDigest !== seed.manifest_digest || digest(current.members["candidate.json"]) !== seed.candidate_sha256
    || digest(bytes) !== seed.candidate_sha256) return fail("seed-digest-mismatch")
  const base = candidateFrom(bytes), order = seededCommentOrder(seed, count, mapping)
  if (base.comments.length !== seed.comments) return fail("seed-digest-mismatch")
  const candidate = { ...base, body: replacements.get("body") ?? base.body, comments: order.map((source, index) => ({
    ...(anchors.get(index) ?? anchorOf(base.comments[source])), path: replacements.get(`comments[${index}].path`) ?? base.comments[source].path,
    body: replacements.get(`comments[${index}].body`) ?? base.comments[source].body,
  })) }
  const old = candidateFindingIdentities(base), next = candidateFindingIdentities(fullReviewPresentation(candidate) as CandidateRequest)
  if (!old.ok) return fail("invalid-generation-candidate")
  if (!next.ok) return fail("unbalanced-markdown")
  const identities = new Set(old.identities.map(row => row.finding_id))
  if (next.identities.some(row => !identities.has(row.finding_id))) return fail("revision-gains-identities")
  return candidate
}
