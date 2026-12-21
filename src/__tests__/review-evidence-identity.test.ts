import { describe, expect, test } from "bun:test"
import {
  canonicalEvidenceJson, evidenceIdOf, IDENTITY_UNAVAILABLE_REASONS, isMergeBaseUniquenessUnverified,
  localSnapshotIdOf, PATCH_UNAVAILABLE_REASONS, sealEvidenceIdentity, validateEvidenceIdentity, validateEvidenceKey,
  type EvidenceIdentityFields, type LocalSnapshotFields,
} from "../review-evidence-identity"

function fields(): EvidenceIdentityFields {
  return {
    schema: "evidence/1", mode: "pr", owner: "owner", name: "repository", pr: 7,
    observed_head: "a".repeat(40), code_head: "b".repeat(40), requested_base: "c".repeat(40),
    merge_base: "d".repeat(40), merge_base_source: "local", local_snapshot: null,
    patch: { policy: "canonical-patch/1", id: "capture", source: "git-objects", sha256: "e".repeat(64), files: 3, reviewable_files: 2, hunks: 4, bytes: 80 },
  }
}

function localFields(): EvidenceIdentityFields {
  const snapshot: LocalSnapshotFields = {
    policy: "local-snapshot/1", head: "a".repeat(40), index_tree: "b".repeat(40), worktree_tree: "c".repeat(40),
  }
  return { ...fields(), mode: "local", owner: null, pr: null, local_snapshot: { ...snapshot, id: localSnapshotIdOf(snapshot) } }
}

function permute(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value
  return Object.fromEntries(Object.entries(value).reverse().map(([key, child]) => [key, permute(child)]))
}

function replace(value: EvidenceIdentityFields, path: string, replacement: unknown): EvidenceIdentityFields {
  const copy = structuredClone(value)
  const keys = path.split(".")
  let parent = copy as unknown as Record<string, unknown>
  for (const key of keys.slice(0, -1)) parent = parent[key] as Record<string, unknown>
  parent[keys[keys.length - 1]] = replacement
  return copy
}

describe("canonical evidence identity", () => {
  test("digests ignore object insertion order at every level", () => {
    for (const value of [fields(), localFields()]) {
      expect(evidenceIdOf(value)).toBe(evidenceIdOf(permute(value) as EvidenceIdentityFields))
      expect(canonicalEvidenceJson(value)).toBe(canonicalEvidenceJson(permute(value)))
    }
  })

  test("canonical JSON sorts by code point, including integer-like and supplementary keys", () => {
    expect(canonicalEvidenceJson({ "2": true, "10": null, "\u{10000}": "x", "\ue000": "\n\"\\" }))
      .toBe('{"10":null,"2":true,"\ue000":"\\n\\\"\\\\","\u{10000}":"x"}')
    expect(canonicalEvidenceJson([1, false, null, { b: 2, a: 1 }])).toBe('[1,false,null,{"a":1,"b":2}]')
  })

  test.each([1e21, 2 ** 53, -(2 ** 53), NaN, Infinity, -Infinity, 1.5, undefined, 1n, new Date(), [undefined], Array(1)])("rejects non-JSON values and numbers outside the safe integer range", value => {
    expect(() => canonicalEvidenceJson(value)).toThrow()
  })

  test("accepts safe integer boundaries at every nesting level", () => {
    for (const value of [-(2 ** 53 - 1), 2 ** 53 - 1]) {
      expect(canonicalEvidenceJson(value)).toBe(JSON.stringify(value))
      expect(canonicalEvidenceJson({ value: [value] })).toBe(JSON.stringify({ value: [value] }))
    }
    expect(() => canonicalEvidenceJson({ value: [2 ** 53] })).toThrow()
  })

  test("rejects cycles and accessors without invoking getters", () => {
    const cycle: { child?: unknown } = {}
    cycle.child = cycle
    expect(() => canonicalEvidenceJson(cycle)).toThrow()
    let reads = 0
    expect(() => canonicalEvidenceJson({ get value() { reads++; return 1 } })).toThrow()
    expect(reads).toBe(0)
  })

  test("every identity and patch field contributes to the digest", () => {
    const changes: Record<string, unknown> = {
      schema: "evidence/2", mode: "local", owner: "other", name: "other", pr: 8,
      observed_head: "f".repeat(40), code_head: "f".repeat(40), requested_base: "f".repeat(40),
      merge_base: null, merge_base_source: "api-compare", local_snapshot: localFields().local_snapshot,
      patch: { unavailable: "capture-failed" }, "patch.policy": "canonical-patch/2", "patch.id": "other",
      "patch.source": "api-bracketed", "patch.sha256": "f".repeat(64), "patch.files": 4,
      "patch.reviewable_files": 3, "patch.hunks": 5, "patch.bytes": 81,
    }
    const original = fields(), id = evidenceIdOf(original)
    for (const [path, value] of Object.entries(changes)) expect(evidenceIdOf(replace(original, path, value))).not.toBe(id)
    const missingPatch = { ...original, patch: { unavailable: "objects-unavailable" } } as EvidenceIdentityFields
    expect(evidenceIdOf({ ...missingPatch, patch: { unavailable: "capture-failed" } })).not.toBe(evidenceIdOf(missingPatch))
  })

  test("every snapshot field contributes to its digest and the identity digest", () => {
    const original = localFields(), id = evidenceIdOf(original)
    for (const [key, replacement] of Object.entries({ policy: "local-snapshot/2", id: "f".repeat(64), head: "f".repeat(40), index_tree: "f".repeat(40), worktree_tree: "f".repeat(40) })) {
      const changed = replace(original, `local_snapshot.${key}`, replacement)
      expect(evidenceIdOf(changed)).not.toBe(id)
      if (key !== "id" && original.local_snapshot && changed.local_snapshot) {
        const { id: oldId, ...oldFields } = original.local_snapshot
        const { id: newId, ...newFields } = changed.local_snapshot
        expect(localSnapshotIdOf(newFields)).not.toBe(localSnapshotIdOf(oldFields))
      }
    }
  })

  test("sealing attaches only the identity digest and valid identities round-trip", () => {
    for (const value of [fields(), localFields()]) {
      const identity = sealEvidenceIdentity(value)
      expect(identity).toEqual({ ...value, evidence_id: evidenceIdOf(value) })
      expect(validateEvidenceIdentity(identity)).toEqual({ ok: true, identity })
    }
  })

  test("merge-base provenance is paired and API selection alone marks unverified uniqueness", () => {
    const identity = sealEvidenceIdentity(fields())
    for (const invalid of [{ ...identity, merge_base: null }, { ...identity, merge_base_source: null }])
      expect(validateEvidenceIdentity(invalid)).toMatchObject({ ok: false, pointer: "/merge_base_source" })
    const absent = sealEvidenceIdentity({ ...fields(), merge_base: null, merge_base_source: null })
    expect(validateEvidenceIdentity(absent).ok).toBe(true)
    expect(isMergeBaseUniquenessUnverified(absent)).toBe(false)
    expect(isMergeBaseUniquenessUnverified(identity)).toBe(false)
    const api = sealEvidenceIdentity({ ...fields(), merge_base_source: "api-compare" })
    expect(validateEvidenceIdentity(api).ok).toBe(true)
    expect(isMergeBaseUniquenessUnverified(api)).toBe(true)
  })

  test("mode controls owner, number and snapshot nullability", () => {
    const pr = sealEvidenceIdentity(fields()), local = sealEvidenceIdentity(localFields())
    for (const value of [{ ...pr, owner: null }, { ...pr, pr: null }, { ...pr, local_snapshot: local.local_snapshot },
      { ...local, owner: "owner" }, { ...local, pr: 7 }, { ...local, local_snapshot: null }])
      expect(validateEvidenceIdentity(value).ok).toBe(false)
  })

  test("every object is closed and every field is required", () => {
    const identity = sealEvidenceIdentity(fields()), local = sealEvidenceIdentity(localFields())
    for (const value of [{ ...identity, extra: 1 }, { ...identity, patch: { ...identity.patch, extra: 1 } },
      { ...local, local_snapshot: { ...local.local_snapshot, extra: 1 } },
      { ...identity, patch: { unavailable: "capture-failed", extra: 1 } }])
      expect(validateEvidenceIdentity(value).ok).toBe(false)
    for (const source of [identity, local]) {
      for (const key of Object.keys(source)) {
        const copy: Record<string, unknown> = { ...source }
        delete copy[key]
        expect(validateEvidenceIdentity(copy)).toMatchObject({ ok: false, pointer: `/${key}` })
      }
    }
    if (!("unavailable" in identity.patch)) for (const key of Object.keys(identity.patch)) {
      const patch: Record<string, unknown> = { ...identity.patch }
      delete patch[key]
      expect(validateEvidenceIdentity({ ...identity, patch })).toMatchObject({ ok: false, pointer: `/patch/${key}` })
    }
    for (const key of Object.keys(local.local_snapshot!)) {
      const snapshot: Record<string, unknown> = { ...local.local_snapshot }
      delete snapshot[key]
      expect(validateEvidenceIdentity({ ...local, local_snapshot: snapshot })).toMatchObject({ ok: false, pointer: `/local_snapshot/${key}` })
    }
  })

  test("validates digest bytes, lowercase hex, safe numbers and integer counts", () => {
    const identity = sealEvidenceIdentity(fields()), local = sealEvidenceIdentity(localFields())
    expect(validateEvidenceIdentity({ ...identity, name: "changed" })).toMatchObject({ ok: false, pointer: "/evidence_id" })
    expect(validateEvidenceIdentity({ ...local, local_snapshot: { ...local.local_snapshot, id: "f".repeat(64) } }))
      .toMatchObject({ ok: false, pointer: "/local_snapshot/id" })
    for (const value of ["A".repeat(40), `${"a".repeat(40)}\n`, "a".repeat(39)])
      expect(validateEvidenceIdentity({ ...identity, code_head: value })).toMatchObject({ ok: false, pointer: "/code_head" })
    for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
      expect(validateEvidenceIdentity({ ...identity, pr: value })).toMatchObject({ ok: false, pointer: "/pr" })
    for (const key of ["files", "reviewable_files", "hunks", "bytes"]) for (const value of [-1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1])
      expect(validateEvidenceIdentity({ ...identity, patch: { ...identity.patch, [key]: value } })).toMatchObject({ ok: false, pointer: `/patch/${key}` })
  })

  test("evidence keys accept full identities or closed identity-level unavailable records only", () => {
    const identity = sealEvidenceIdentity(fields())
    expect(validateEvidenceKey(identity)).toEqual({ ok: true, identity })
    for (const reason of IDENTITY_UNAVAILABLE_REASONS) {
      const unavailable = { unavailable: reason }
      expect(validateEvidenceKey(unavailable)).toEqual({ ok: true, identity: unavailable })
      expect(validateEvidenceIdentity(unavailable).ok).toBe(false)
    }
    for (const reason of PATCH_UNAVAILABLE_REASONS) {
      const unavailable = sealEvidenceIdentity({ ...fields(), patch: { unavailable: reason } })
      expect(validateEvidenceIdentity(unavailable).ok).toBe(true)
    }
    for (const value of [{ unavailable: "unknown" }, { unavailable: "capture-failed" }, { unavailable: "history-unavailable", extra: 1 }, { evidence_id: identity.evidence_id }])
      expect(validateEvidenceKey(value).ok).toBe(false)
    expect(validateEvidenceIdentity({ ...identity, patch: { unavailable: "unknown" } }))
      .toMatchObject({ ok: false, pointer: "/patch/unavailable" })
    expect(validateEvidenceIdentity({ ...identity, patch: { unavailable: "code-head-unverified" } }).ok).toBe(false)
  })
})
