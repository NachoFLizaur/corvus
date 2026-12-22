import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { canonicalEvidenceJson, IDENTITY_UNAVAILABLE_REASONS, validateEvidenceKey,
  type EvidenceIdentity, type EvidenceKey, type PatchUnavailableReason } from "./review-evidence-identity"
import { resolveEvidenceRecord } from "./review-evidence-ops"
import { deriveRunArea, locateCapture, openRunArea } from "./review-run-area"

const digest = (value: Buffer): string => createHash("sha256").update(value).digest("hex")
export const EVIDENCE_SEAL_REASONS = [...IDENTITY_UNAVAILABLE_REASONS, "evidence-absent", "invalid-evidence", "evidence-run-mismatch",
  "evidence-unknown", "evidence-released", "evidence-run-unverified", "review-input-too-large"] as const
const unavailableReasons = EVIDENCE_SEAL_REASONS
export type EvidenceUnavailableReason = typeof unavailableReasons[number]
export type ReferenceEvidence = {
  ok: true; identity: EvidenceIdentity; member: Buffer; digest: string; evidence_id: string; complete: boolean
  reason?: PatchUnavailableReason | "api-bracketed"
} | { ok: false; reason: EvidenceUnavailableReason; member: Buffer; digest: string }

function unavailable(reason: EvidenceUnavailableReason): ReferenceEvidence {
  const member = Buffer.from(canonicalEvidenceJson({ unavailable: reason }), "utf8")
  return { ok: false, reason, member, digest: digest(member) }
}

function reference(key: EvidenceKey, member = Buffer.from(canonicalEvidenceJson(key), "utf8")): ReferenceEvidence {
  if ("unavailable" in key) return { ok: false, reason: key.unavailable, member, digest: digest(member) }
  const reason = "unavailable" in key.patch ? key.patch.unavailable : key.patch.source === "api-bracketed" ? "api-bracketed" : undefined
  return { ok: true, identity: key, member, digest: digest(member), evidence_id: key.evidence_id, complete: reason === undefined,
    ...(reason ? { reason } : {}) }
}

/** Live capture and run markers precede evidence use; foreign or unavailable ownership withholds certification without a bypass. */
export function captureRunOwnership(stateDirectory: string, runId: string, captureId: string):
  { ok: true } | { ok: false; reason: "evidence-released" | "evidence-run-unverified" | "evidence-run-mismatch" } {
  const capture = locateCapture(stateDirectory, captureId), run = openRunArea(stateDirectory, runId)
  if (!capture.ok) return { ok: false, reason: capture.reason === "released" ? "evidence-released" : "evidence-run-unverified" }
  if (!run.ok) return { ok: false, reason: "evidence-run-unverified" }
  const expected = deriveRunArea(stateDirectory, runId)
  return capture.area.runKey === expected.runKey && capture.area.repoKey === expected.repoKey && capture.area.root === run.area.root
    ? { ok: true } : { ok: false, reason: "evidence-run-mismatch" }
}

/** Live record lookup and owned capture/run exports precede sealing; absent ownership proof withholds evidence without a bypass. */
export function resolveSealingEvidence(stateDirectory: string | undefined, runId: string,
  input: { evidence_id: string } | { unavailable: string } | undefined): { evidence: ReferenceEvidence; resolvedIdentity?: EvidenceIdentity } {
  if (!input) return { evidence: unavailable("evidence-absent") }
  if ("unavailable" in input) return { evidence: unavailable(unavailableReasons.includes(input.unavailable as EvidenceUnavailableReason)
    ? input.unavailable as EvidenceUnavailableReason : "invalid-evidence") }
  if (!stateDirectory) return { evidence: unavailable("evidence-run-unverified") }
  const resolved = resolveEvidenceRecord(stateDirectory, input.evidence_id)
  if (!resolved.ok) return { evidence: unavailable(resolved.reason === "released" ? "evidence-released"
    : resolved.reason === "unknown" ? "evidence-unknown" : "invalid-evidence") }
  const identity = resolved.identity, result = (evidence: ReferenceEvidence) => ({ evidence, resolvedIdentity: identity })
  if (!("id" in identity.patch)) return result(unavailable("evidence-run-unverified"))
  const ownership = captureRunOwnership(stateDirectory, runId, identity.patch.id)
  return result(ownership.ok ? reference(identity) : unavailable(ownership.reason))
}

/** Sealed members retain their exact bytes; only validated identities or explicit unavailable reasons can be inherited. */
export function readSealedEvidence(member: Uint8Array): ReferenceEvidence | null {
  const bytes = Buffer.from(member), text = bytes.toString("utf8")
  if (!Buffer.from(text).equals(bytes)) return null
  let value: unknown
  try { value = JSON.parse(text) } catch { return null }
  const result = validateEvidenceKey(value)
  if (result.ok) return reference(result.identity, bytes)
  if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).join(",") === "unavailable"
    && unavailableReasons.includes((value as { unavailable: EvidenceUnavailableReason }).unavailable)) {
    return { ok: false, reason: (value as { unavailable: EvidenceUnavailableReason }).unavailable, member: bytes, digest: digest(bytes) }
  }
  return null
}

export type StableEvidence = Pick<EvidenceIdentity, "mode" | "owner" | "name" | "pr" | "code_head" | "requested_base" | "merge_base"> & {
  patch: { available: true; sha256: string; source: "git-objects" | "api-bracketed" } | { available: false; reason: PatchUnavailableReason }
  local_snapshot: { id: string } | null
}

/** Revision/content comparison excludes expiring capture handles and their enclosing run-specific digest. */
export function stableEvidenceIdentity(identity: EvidenceIdentity): StableEvidence {
  const { mode, owner, name, pr, code_head, requested_base, merge_base, patch, local_snapshot } = identity
  return { mode, owner, name, pr, code_head, requested_base, merge_base,
    patch: "unavailable" in patch ? { available: false, reason: patch.unavailable } : { available: true, sha256: patch.sha256, source: patch.source },
    local_snapshot: local_snapshot ? { id: local_snapshot.id } : null }
}

export function sameStableEvidence(left: EvidenceIdentity, right: EvidenceIdentity): boolean {
  return canonicalEvidenceJson(stableEvidenceIdentity(left)) === canonicalEvidenceJson(stableEvidenceIdentity(right))
}
