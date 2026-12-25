import * as nodeFs from "node:fs"
import { basename, dirname, resolve } from "node:path"
import { VerdictError, type Identity } from "./review-document-shape"
import type { CurrentGeneration, GenerationGap, GenerationOptions } from "./review-generation-store"
import type { PublicationReceipt, ReceiptIdentity } from "./review-receipts"
import { classifyReviewPath } from "./review-storage-class"
import { isReviewHex as sha, isReviewUuid as uuid, isReviewTimestamp as iso, normalizeReviewPostedAt } from "./review-state-io"

export const SAVED_ROUND_GAP_REASONS = ["posted-without-saved-evidence", "saved-elsewhere-no-local-receipt", "receipt-store-unavailable",
  "missing-or-corrupt", "publication-outcome-unknown", "duplicate-or-contradictory", "missing-number", "generation-read-error",
  "record-read-error", "record-over-limit"] as const
export type SavedRoundGapReason = typeof SAVED_ROUND_GAP_REASONS[number]
export const ROUND_VERDICT_SCHEMA = "round-verdict/2"

export function savedRoundGapReason(reason: string): SavedRoundGapReason {
  return SAVED_ROUND_GAP_REASONS.find(value => value === reason) ?? "missing-or-corrupt"
}

/** Verified generation bytes and published receipts precede evidence use; only the latest published revision qualifies, without a bypass. */
export function isTrustedGeneration(generation: CurrentGeneration | GenerationGap, receipts: readonly PublicationReceipt[]): generation is CurrentGeneration {
  if (!generation.ok) return false
  const published = receipts.filter(receipt => receipt.allocation_id === generation.allocationId && receipt.state === "published")
  const current = published.sort((a, b) => b.revision - a.revision)[0]
  return !!current && new Set(published.map(receipt => receipt.revision)).size === published.length
    && current.generation_id === generation.generationId && current.manifest_digest === generation.manifestDigest
    && current.revision === generation.manifest.revision && current.round === generation.round && current.code_head === generation.manifest.code_head
    && generation.receipt.state === "published" && generation.receipt.manifest_digest === current.manifest_digest
}

/** Invocation identity and canonical host coordinates determine receipt keys before reads; invalid namespaces withhold access without a bypass. */
export function deriveReceiptIdentity(reviewRoot: string, identity: Identity, opts: GenerationOptions): ReceiptIdentity {
  const fs = opts.fs ?? nodeFs, configured = resolve(opts.reviewStateRoot)
  const conventional = basename(configured) === "reviews" && basename(dirname(configured)) === ".corvus"
  const host = conventional ? dirname(configured) : configured
  const anchor = dirname(host), realHost = resolve(fs.realpathSync(anchor), basename(host))
  const namespace = classifyReviewPath(reviewRoot.replace(/^\.corvus\//, ""), { hostRoot: host, realRoot: realHost }).namespace
  if (!namespace) throw new VerdictError("invalid-review-identity")
  return identity.mode === "pr" ? { mode: "pr", owner: identity.owner, name: identity.repo, pr: identity.pr_number, namespace }
    : { mode: "local", stateDirectory: fs.realpathSync(anchor), namespace }
}

export type DeliverySeal = { sealed: "sealed"; sealed_reason: "candidate-matches-generation"; generation_id: string; manifest_digest: string }
  | { sealed: "unsealed" | "unknown"; sealed_reason: string }
export type DeliveryStatus = "synthesized" | "checkpoint-failed" | "posting-validation-failed" | "local-only-final" | "posted"
export type DeliveryFields = {
  status: DeliveryStatus
  reason: string | null
  recoverable: boolean
  posted: boolean
  review_url: string | null
  posted_at: string | null
  artifact_sha256: string | null
  history: { source: "fetched" | "local" | "unavailable"; authenticated_author: string | null }
}
export type DeliveryRecord = DeliveryFields & {
  schema_version: 1
  code_head: string
  round: number
  allocation_id: string
  generation_id: string
  manifest_digest: string
  updated_at: string
}
export type DeliveryResult = { ok: false; reason: string; code?: string; field?: string; expected?: string } | { ok: true; exists: false; superseded_delivery?: DeliveryRecord }
  | { ok: true; exists: true; delivery: DeliveryRecord }
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
const keys = (value: Record<string, unknown>, names: string[]) => Object.keys(value).sort().join(",") === names.sort().join(",")
const fields = ["status", "reason", "recoverable", "posted", "review_url", "posted_at", "artifact_sha256", "history"]
const historyFields = ["source", "authenticated_author"]
const binding = ["schema_version", "code_head", "round", "allocation_id", "generation_id", "manifest_digest", "updated_at"]

export function keyProblem(value: Record<string, unknown>, names: readonly string[], prefix = "", optional: readonly string[] = []) {
  const unknown = Object.keys(value).find(key => !names.includes(key))
  if (unknown !== undefined) return { field: prefix + unknown, expected: `only ${names.join(", ")}` }
  const absent = names.find(key => !optional.includes(key) && !Object.hasOwn(value, key))
  return absent === undefined ? undefined : { field: prefix + absent, expected: "required" }
}

function reviewUrl(value: unknown, identity: ReceiptIdentity): boolean {
  if (typeof value !== "string" || identity.mode !== "pr") return false
  try {
    const url = new URL(value), path = `/${identity.owner}/${identity.name}/pull/${identity.pr}`.toLowerCase()
    return value.startsWith("https://github.com/") && url.hostname === "github.com" && !url.port && !url.username && !url.password
      && (url.pathname.toLowerCase() === path || url.pathname.toLowerCase().startsWith(path + "/"))
      && !/[\s\u0000-\u001f\u007f]/.test(value)
  } catch { return false } // URL parsing is pure; malformed URLs are invalid fields.
}

function validFields(value: Record<string, unknown>, identity: ReceiptIdentity): boolean {
  if (!["synthesized", "checkpoint-failed", "posting-validation-failed", "local-only-final", "posted"].includes(value.status as string)
    || (value.reason !== null && (typeof value.reason !== "string" || !value.reason.trim() || value.reason.length > 240
      || /[\u0000-\u001f\u007f\u2028\u2029]/.test(value.reason)))
    || typeof value.recoverable !== "boolean" || typeof value.posted !== "boolean"
    || (value.artifact_sha256 !== null && !sha(value.artifact_sha256, 64)) || !object(value.history)
    || !keys(value.history, [...historyFields]) || !["fetched", "local", "unavailable"].includes(value.history.source as string)
    || (value.history.authenticated_author !== null && (typeof value.history.authenticated_author !== "string"
      || /^[A-Za-z0-9][A-Za-z0-9\[\]-]{0,99}$/.exec(value.history.authenticated_author)?.[0] !== value.history.authenticated_author))) return false
  const posted = value.status === "posted"
  return value.posted === posted && (posted ? reviewUrl(value.review_url, identity) && iso(value.posted_at)
    : value.review_url === null && value.posted_at === null)
}

/** Closed delivery bytes and invocation identity precede reads and mutation; invalid or foreign posting claims reject without a bypass. */
export function validateDeliveryRecord(value: unknown, identity: ReceiptIdentity): value is DeliveryRecord {
  return object(value) && keys(value, [...fields, ...binding]) && validFields(value, identity)
    && value.schema_version === 1 && sha(value.code_head, 40) && Number.isSafeInteger(value.round) && (value.round as number) > 0
    && uuid(value.allocation_id) && uuid(value.generation_id) && sha(value.manifest_digest, 64) && iso(value.updated_at)
}

/** Closed status fields and canonical posting time precede tool-owned binding assembly; invalid input or caller-supplied bindings reject without a bypass. */
export function makeDeliveryRecord(value: unknown, current: CurrentGeneration, identity: ReceiptIdentity, now: Date): DeliveryRecord {
  if (!object(value)) throw new Error("invalid-delivery")
  const problem = keyProblem(value, fields, "delivery.") ?? (object(value.history) && keyProblem(value.history, historyFields, "delivery.history."))
  if (problem) throw Object.assign(new Error("invalid-delivery"), { problem })
  const normalized = { ...value, posted_at: value.posted_at === null ? null : normalizeReviewPostedAt(value.posted_at) }
  if (!validFields(normalized, identity)) throw new Error("invalid-delivery")
  const record = { ...normalized, schema_version: 1, code_head: current.manifest.code_head, round: current.round,
    allocation_id: current.allocationId, generation_id: current.generationId, manifest_digest: current.manifestDigest, updated_at: now.toISOString() }
  if (!validateDeliveryRecord(record, identity)) throw new Error("invalid-delivery")
  return record
}
