import { createHash } from "node:crypto"

export const IDENTITY_UNAVAILABLE_REASONS = [
  "code-head-unverified", "repository-unavailable", "history-unavailable",
  "objects-unavailable", "git-unsupported", "local-state-unsupported",
] as const

export const PATCH_UNAVAILABLE_REASONS = [
  "multiple-merge-bases", "unrelated-histories", "history-shallow", "objects-unavailable",
  "patch-too-large", "listing-incomplete", "git-unsupported", "capture-failed",
] as const

export type IdentityUnavailableReason = typeof IDENTITY_UNAVAILABLE_REASONS[number]
export type PatchUnavailableReason = typeof PATCH_UNAVAILABLE_REASONS[number]

export type LocalSnapshotFields = {
  policy: "local-snapshot/1"
  head: string
  index_tree: string
  worktree_tree: string
}

export type LocalSnapshot = LocalSnapshotFields & { id: string }

export type EvidencePatch = {
  policy: "canonical-patch/1"
  id: string
  source: "git-objects" | "api-bracketed"
  sha256: string
  files: number
  reviewable_files: number
  hunks: number
  bytes: number
} | { unavailable: PatchUnavailableReason }

export type EvidenceIdentityFields = {
  schema: "evidence/1"
  name: string
  observed_head: string
  code_head: string
  requested_base: string
  merge_base: string | null
  merge_base_source: "local" | "api-compare" | null
  patch: EvidencePatch
} & ({ mode: "pr"; owner: string; pr: number; local_snapshot: null }
  | { mode: "local"; owner: null; pr: null; local_snapshot: LocalSnapshot })

export type EvidenceIdentity = EvidenceIdentityFields & { evidence_id: string }
export type EvidenceKey = EvidenceIdentity | { unavailable: IdentityUnavailableReason }
export type EvidenceValidationResult<T = EvidenceIdentity> = { ok: true; identity: T }
  | { ok: false; pointer: string; reason: string }

const pointerOf = (parent: string, key: string): string => `${parent}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`

function compareCodePoints(left: string, right: string): number {
  const a = Array.from(left, char => char.codePointAt(0)!)
  const b = Array.from(right, char => char.codePointAt(0)!)
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return a.length - b.length
}

export function canonicalEvidenceJson(value: unknown): string {
  const ancestors = new Set<object>()
  function encode(current: unknown): string {
    if (current === null) return "null"
    if (typeof current === "string" || typeof current === "boolean") return JSON.stringify(current)
    if (typeof current === "number" && Number.isSafeInteger(current)) return JSON.stringify(current)
    if (typeof current !== "object" || ancestors.has(current)) throw new TypeError("Expected acyclic JSON with safe integers only")
    ancestors.add(current)
    try {
      if (Array.isArray(current)) {
        if (Object.getOwnPropertySymbols(current).length
          || Object.getOwnPropertyNames(current).length !== current.length + 1) throw new TypeError("Expected a dense JSON array")
        const values: string[] = []
        for (let i = 0; i < current.length; i++) {
          const descriptor = Object.getOwnPropertyDescriptor(current, String(i))
          if (!descriptor || !("value" in descriptor)) throw new TypeError("Expected a dense JSON array")
          values.push(encode(descriptor.value))
        }
        return `[${values.join(",")}]`
      }
      if ((Object.getPrototypeOf(current) !== Object.prototype && Object.getPrototypeOf(current) !== null)
        || Object.getOwnPropertySymbols(current).length) throw new TypeError("Expected a plain JSON object")
      return `{${Object.getOwnPropertyNames(current).sort(compareCodePoints).map(key => {
        const descriptor = Object.getOwnPropertyDescriptor(current, key)!
        if (!("value" in descriptor) || !descriptor.enumerable) throw new TypeError("Expected JSON data properties")
        return `${JSON.stringify(key)}:${encode(descriptor.value)}`
      }).join(",")}}`
    } finally {
      ancestors.delete(current)
    }
  }
  return encode(value)
}

const digest = (value: unknown): string => createHash("sha256").update(canonicalEvidenceJson(value), "utf8").digest("hex")

export function localSnapshotIdOf(fields: LocalSnapshotFields): string {
  return digest(fields)
}

export function evidenceIdOf(fields: EvidenceIdentityFields): string {
  return digest(fields)
}

export function sealEvidenceIdentity(fields: EvidenceIdentityFields): EvidenceIdentity {
  return { ...fields, evidence_id: evidenceIdOf(fields) }
}

export function isMergeBaseUniquenessUnverified(identity: EvidenceIdentity): identity is EvidenceIdentity & { merge_base_source: "api-compare" } {
  return identity.merge_base_source === "api-compare"
}

class InvalidEvidence extends Error {
  constructor(readonly pointer: string, reason: string) { super(reason) }
}

function requireValue(valid: boolean, pointer: string, reason: string): asserts valid {
  if (!valid) throw new InvalidEvidence(pointer, reason)
}

function closedObject(value: unknown, keys: readonly string[], pointer: string): Record<string, unknown> {
  requireValue(value !== null && typeof value === "object" && !Array.isArray(value), pointer, "Expected an object")
  requireValue(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null, pointer, "Expected a plain object")
  requireValue(Object.getOwnPropertySymbols(value).length === 0, pointer, "Unknown symbol key")
  const result: Record<string, unknown> = Object.create(null)
  for (const key of Object.getOwnPropertyNames(value)) {
    requireValue(keys.includes(key), pointerOf(pointer, key), "Unknown field")
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!
    requireValue("value" in descriptor && descriptor.enumerable === true, pointerOf(pointer, key), "Expected a JSON data property")
    result[key] = descriptor.value
  }
  for (const key of keys) requireValue(Object.hasOwn(result, key), pointerOf(pointer, key), "Missing field")
  return result
}

function hex(value: unknown, length: 40 | 64, pointer: string): void {
  requireValue(typeof value === "string" && value.length === length && new RegExp(`^[a-f0-9]{${length}}$`).test(value), pointer, `Expected lowercase ${length}-hex`)
}

function member(value: unknown, values: readonly unknown[], pointer: string): void {
  requireValue(values.includes(value), pointer, "Unknown value")
}

function unavailable(value: unknown, reasons: readonly string[], pointer: string): boolean {
  if (value === null || typeof value !== "object" || !Object.hasOwn(value, "unavailable")) return false
  const object = closedObject(value, ["unavailable"], pointer)
  member(object.unavailable, reasons, pointerOf(pointer, "unavailable"))
  return true
}

function checkIdentity(value: unknown): EvidenceIdentity {
  const identity = closedObject(value, [
    "schema", "mode", "owner", "name", "pr", "observed_head", "code_head", "requested_base",
    "merge_base", "merge_base_source", "local_snapshot", "patch", "evidence_id",
  ], "")
  member(identity.schema, ["evidence/1"], "/schema")
  member(identity.mode, ["pr", "local"], "/mode")
  requireValue(typeof identity.name === "string", "/name", "Expected a string")
  for (const key of ["observed_head", "code_head", "requested_base"] as const) hex(identity[key], 40, `/${key}`)
  member(identity.merge_base_source, ["local", "api-compare", null], "/merge_base_source")
  if (identity.merge_base !== null) hex(identity.merge_base, 40, "/merge_base")
  requireValue((identity.merge_base === null) === (identity.merge_base_source === null), "/merge_base_source", "Must be null exactly when merge_base is null")
  if (identity.mode === "pr") {
    requireValue(typeof identity.owner === "string", "/owner", "Expected a string for PR mode")
    requireValue(typeof identity.pr === "number" && Number.isSafeInteger(identity.pr) && identity.pr > 0, "/pr", "Expected a positive safe integer for PR mode")
    requireValue(identity.local_snapshot === null, "/local_snapshot", "Expected null for PR mode")
  } else {
    requireValue(identity.owner === null, "/owner", "Expected null for LOCAL mode")
    requireValue(identity.pr === null, "/pr", "Expected null for LOCAL mode")
    const snapshot = closedObject(identity.local_snapshot, ["policy", "id", "head", "index_tree", "worktree_tree"], "/local_snapshot")
    member(snapshot.policy, ["local-snapshot/1"], "/local_snapshot/policy")
    for (const key of ["head", "index_tree", "worktree_tree"] as const) hex(snapshot[key], 40, `/local_snapshot/${key}`)
    hex(snapshot.id, 64, "/local_snapshot/id")
    const { id, ...fields } = snapshot
    requireValue(id === localSnapshotIdOf(fields as LocalSnapshotFields), "/local_snapshot/id", "Digest mismatch")
  }
  if (!unavailable(identity.patch, PATCH_UNAVAILABLE_REASONS, "/patch")) {
    const patch = closedObject(identity.patch, ["policy", "id", "source", "sha256", "files", "reviewable_files", "hunks", "bytes"], "/patch")
    member(patch.policy, ["canonical-patch/1"], "/patch/policy")
    requireValue(typeof patch.id === "string" && patch.id.length > 0, "/patch/id", "Expected a capture handle")
    member(patch.source, ["git-objects", "api-bracketed"], "/patch/source")
    hex(patch.sha256, 64, "/patch/sha256")
    for (const key of ["files", "reviewable_files", "hunks", "bytes"] as const) {
      requireValue(typeof patch[key] === "number" && Number.isSafeInteger(patch[key]) && patch[key] >= 0, `/patch/${key}`, "Expected a non-negative safe integer")
    }
  }
  hex(identity.evidence_id, 64, "/evidence_id")
  const { evidence_id, ...fields } = identity
  requireValue(evidence_id === evidenceIdOf(fields as EvidenceIdentityFields), "/evidence_id", "Digest mismatch")
  return value as EvidenceIdentity
}

function validated<T>(check: () => T): EvidenceValidationResult<T> {
  try { return { ok: true, identity: check() } } catch (error) {
    return error instanceof InvalidEvidence
      ? { ok: false, pointer: error.pointer, reason: error.message }
      : { ok: false, pointer: "", reason: "Expected JSON data" }
  }
}

export function validateEvidenceIdentity(value: unknown): EvidenceValidationResult {
  return validated(() => checkIdentity(value))
}

export function validateEvidenceKey(value: unknown): EvidenceValidationResult<EvidenceKey> {
  return validated(() => unavailable(value, IDENTITY_UNAVAILABLE_REASONS, "") ? value as EvidenceKey : checkIdentity(value))
}
