import { describe, expect, test } from "bun:test"
import { sameStableEvidence, stableEvidenceIdentity } from "../review-evidence-binding"
import { localSnapshotIdOf, sealEvidenceIdentity, type EvidenceIdentity, type EvidenceIdentityFields } from "../review-evidence-identity"

const HEAD = "a".repeat(40), BASE = "b".repeat(40)
function identity(): EvidenceIdentity {
  return sealEvidenceIdentity({ schema: "evidence/1", mode: "pr", owner: "owner", name: "repo", pr: 42,
    observed_head: HEAD, code_head: HEAD, requested_base: BASE, merge_base: BASE, merge_base_source: "local", local_snapshot: null,
    patch: { policy: "canonical-patch/1", id: "capture-id", source: "git-objects", sha256: "c".repeat(64), files: 2, reviewable_files: 1, hunks: 3, bytes: 512 } })
}

describe("stable evidence comparison", () => {
  test("every stable field, patch availability and snapshot id can distinguish evidence", () => {
    const value = identity(), { evidence_id: _id, ...fields } = value
    if ("unavailable" in fields.patch) throw new Error("Expected patch")
    const snapshot = { policy: "local-snapshot/1" as const, head: HEAD, index_tree: HEAD, worktree_tree: BASE }
    const local = sealEvidenceIdentity({ ...fields, mode: "local", owner: null, pr: null, local_snapshot: { ...snapshot, id: localSnapshotIdOf(snapshot) } })
    for (const changed of [{ code_head: BASE }, { requested_base: HEAD }, { merge_base: HEAD }, { owner: "other" }, { name: "other" }, { pr: 43 },
      { patch: { ...fields.patch, sha256: "d".repeat(64) } }, { patch: { ...fields.patch, source: "api-bracketed" as const } },
      { patch: { unavailable: "capture-failed" as const } }]) {
      expect(sameStableEvidence(value, sealEvidenceIdentity({ ...fields, ...changed } as EvidenceIdentityFields))).toBe(false)
    }
    expect(sameStableEvidence(value, local)).toBe(false)
    expect(stableEvidenceIdentity(local).mode).not.toBe(stableEvidenceIdentity(value).mode)
    const nextSnapshot = { ...snapshot, worktree_tree: HEAD }
    const { evidence_id: _localId, ...localFields } = local
    const changedLocal = sealEvidenceIdentity({ ...localFields, mode: "local", owner: null, pr: null,
      local_snapshot: { ...nextSnapshot, id: localSnapshotIdOf(nextSnapshot) } })
    expect(sameStableEvidence(local, changedLocal)).toBe(false)
    expect(sameStableEvidence({ ...value, observed_head: BASE, merge_base_source: "api-compare" }, value)).toBe(true)
  })
})
