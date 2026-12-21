import { describe, expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import { evidenceIdOf, localSnapshotIdOf, type EvidenceIdentityFields, type LocalSnapshotFields } from "../review-evidence-identity"
import { auditPersistedReviewInput, INPUT_CEILING_GAP, largestInputFields, REVIEW_INPUT_FIELDS, REVIEW_INPUT_MAX_BYTES, REVIEW_INPUT_SCHEMA, validateEvidenceReference, validateReviewInput } from "../review-input-schema"

test("writer references are closed and cannot masquerade as persisted identities", () => {
  const reference = { evidence_id: "a".repeat(64) }
  expect(validateEvidenceReference(reference)).toBe(true)
  for (const value of [{ ...reference, patch: "transport" }, { evidence_id: "A".repeat(64) }, { evidence_id: `${"a".repeat(64)}\n` }, { unavailable: "objects-unavailable" }, []]) expect(validateEvidenceReference(value)).toBe(false)
  expect(validateReviewInput({ ...input(), evidence: reference })).toMatchObject({ ok: false, pointer: "/evidence/schema" })
  expect(auditPersistedReviewInput(JSON.stringify({ ...input(), evidence: reference }))).toMatchObject({ ok: false })
})

const input = () => ({
  schema: REVIEW_INPUT_SCHEMA, mode: "pr", repo: "owner/repository", pr_number: 7,
  evidence: { unavailable: "repository-unavailable" }, description: { source: "pr-body", text: "" },
})

function identity(mode: "pr" | "local") {
  const snapshot: LocalSnapshotFields = { policy: "local-snapshot/1", head: "a".repeat(40), index_tree: "b".repeat(40), worktree_tree: "c".repeat(40) }
  const fields: EvidenceIdentityFields = {
    schema: "evidence/1", name: "repository", observed_head: "a".repeat(40), code_head: "a".repeat(40),
    requested_base: "b".repeat(40), merge_base: "b".repeat(40), merge_base_source: "local",
    patch: { policy: "canonical-patch/1", id: "capture", source: "git-objects", sha256: "c".repeat(64), files: 1, reviewable_files: 1, hunks: 2, bytes: 100 },
    ...(mode === "pr" ? { mode, owner: "owner", pr: 7, local_snapshot: null }
      : { mode, owner: null, pr: null, local_snapshot: { ...snapshot, id: localSnapshotIdOf(snapshot) } }),
  }
  return { ...fields, evidence_id: evidenceIdOf(fields) }
}

describe("reference input schema", () => {
  test.each(["pr", "local"] as const)("accepts complete %s identities and unavailable evidence", mode => {
    const value = { ...input(), mode, pr_number: mode === "pr" ? 7 : null, pr_url: null,
      description: mode === "pr" ? { source: "pr-body", text: "" } : { source: "local" } }
    expect(validateReviewInput(value)).toEqual({ ok: true })
    expect(validateReviewInput({ ...value, evidence: identity(mode) })).toEqual({ ok: true })
    expect(validateReviewInput({ ...value, description: { source: "unavailable" } })).toEqual({ ok: true })
  })

  test.each(Object.entries(REVIEW_INPUT_FIELDS).filter(([, rule]) => "required" in rule && rule.required).map(([key]) => key))(
    "requires %s", key => {
      const value: Record<string, unknown> = input()
      delete value[key]
      expect(validateReviewInput(value)).toMatchObject({ ok: false, pointer: `/${key}`, reason: "missing-field" })
    },
  )

  test("rejects unknown fields with escaped JSON pointers and bounded hints", () => {
    expect(validateReviewInput({ ...input(), "extra/~": true })).toEqual({ ok: false, pointer: "/extra~1~0", reason: "unknown-key", expected: "documented reference-input field" })
    expect(validateReviewInput({ ...input(), schema: "review-input/2" })).toMatchObject({ ok: false, pointer: "/schema", reason: "invalid-value" })
    expect(validateReviewInput({ ...input(), evidence: { unavailable: "unknown" } })).toMatchObject({ ok: false, pointer: "/evidence/unavailable" })
  })

  test.each(["patch", "patches", "diff", "diffs", "diff_hunks", "hunks", "hunk", "hunk_lines", "hunk_text", "body_chunks"])(
    "rejects nested patch transport field %s without inspecting prose", key => {
      const value = { ...input(), conventions: { rules: [{ [key]: "quoted text" }] } }
      expect(validateReviewInput(value)).toMatchObject({ ok: false, pointer: `/conventions/rules/0/${key}`, reason: "patch-transport-key" })
      expect(validateReviewInput({ ...input(), [key]: [] })).toMatchObject({ ok: false, pointer: `/${key}`, reason: "unknown-key" })
    },
  )

  test("accepts descriptions and requirement quotes containing code and unified diffs", () => {
    const quote = '```typescript\nconst patch = "diff"\n```\ndiff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-before\n+after'
    expect(validateReviewInput({ ...input(), description: { source: "pr-body", text: quote }, linked_issues_detail: [{ requirement_quote: quote }] })).toEqual({ ok: true })
  })

  test("checks description source and text presence independently of content", () => {
    for (const [description, pointer] of [
      [{ source: "pr-body" }, "/description/text"], [{ text: "" }, "/description/source"],
      [{ source: "unavailable", text: "" }, "/description/text"], [{ source: "local", patch: "" }, "/description/patch"],
      [{ source: "local", text: 1 }, "/description/text"],
    ] as const) expect(validateReviewInput({ ...input(), description })).toMatchObject({ ok: false, pointer })
    expect(validateReviewInput({ ...input(), description: { source: "local", text: "" } })).toEqual({ ok: true })
  })

  test("enforces scalar types, repository bounds and mode-dependent PR numbers", () => {
    for (const [key, value] of [
      ["repo", ""], ["repo", "x".repeat(141)], ["repo", "owner/\nrepo"], ["repo", "owner/\u0085repo"],
      ["pr_number", 0], ["pr_number", Number.MAX_SAFE_INTEGER + 1], ["pr_number", null],
      ["pr_url", "x".repeat(301)], ["ci_status", "unknown"], ["gaps", [null]],
    ] as const) expect(validateReviewInput({ ...input(), [key]: value }).ok).toBe(false)
    expect(validateReviewInput({ ...input(), mode: "local" })).toMatchObject({ ok: false, pointer: "/pr_number", reason: "mode-mismatch" })
    expect(validateReviewInput({ ...input(), repo: "x".repeat(140), pr_url: "x".repeat(300), pr_number: Number.MAX_SAFE_INTEGER })).toEqual({ ok: true })
  })

  test("enforces closed CI records, flag limits and flag key grammar", () => {
    const flags = Object.fromEntries(Array.from({ length: 32 }, (_, index) => [`flag_${index}`, true]))
    expect(validateReviewInput({ ...input(), flags, ci_checks: Array.from({ length: 200 }, () => ({ name: "build", state: "pending", link: "" })) })).toEqual({ ok: true })
    for (const extra of [
      { flags: { ...flags, extra: false } }, { flags: { invalid_key: 1 } }, { flags: { "Bad-key": true } }, { flags: { note_chunks: true } },
      { ci_checks: Array(201).fill({ name: "build", state: "pass" }) }, { ci_checks: [{ name: "build" }] },
      { ci_checks: [{ name: "build", state: "pass", patch: "" }] }, { ci_checks: [{ name: "build", state: "pass", link: null }] },
    ]) expect(validateReviewInput({ ...input(), ...extra }).ok).toBe(false)
  })

  test("bounds fact depth, array lengths, JSON leaves and object key grammar", () => {
    const nested = (depth: number): unknown => depth ? { child: nested(depth - 1) } : "leaf"
    expect(validateReviewInput({ ...input(), verified_facts: nested(6), gaps: Array(2_000).fill("") })).toEqual({ ok: true })
    expect(validateReviewInput({ ...input(), verified_facts: nested(7) })).toMatchObject({ ok: false, reason: "depth-limit" })
    for (const facts of [Array(2_001).fill(""), { "src/a.ts": {} }, { ["a".repeat(65)]: true }]) {
      expect(validateReviewInput({ ...input(), verified_facts: facts }).ok).toBe(false)
    }
    expect(validateReviewInput({ ...input(), verified_facts: { total: NaN } })).toMatchObject({ ok: false, pointer: "/verified_facts/total", reason: "invalid-json" })
    expect(validateReviewInput({ ...input(), file_notes: [{ path: "src/a.ts", note: "covered", count: 1.5, active: true, parent: null }] })).toEqual({ ok: true })
    expect(validateReviewInput({ ...input(), file_notes: [{ path: 1 }] })).toMatchObject({ ok: false, pointer: "/file_notes/0/path" })
    expect(validateReviewInput({ ...input(), file_notes: [{ note: "missing path" }] })).toMatchObject({ ok: false, pointer: "/file_notes/0/path" })
    expect(validateReviewInput({ ...input(), file_notes: { file: { note: "path-keyed" } } })).toMatchObject({ ok: false, pointer: "/file_notes" })
  })

  test("rejects non-JSON values without evaluating getters or serializers", () => {
    let invoked = false
    const evidence = Object.defineProperty({}, "unavailable", { enumerable: true, get() { invoked = true; return "repository-unavailable" } })
    expect(validateReviewInput({ ...input(), evidence }).ok).toBe(false)
    expect(invoked).toBe(false)
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle
    for (const value of [cycle, new Date(), undefined, () => true]) expect(validateReviewInput({ ...input(), conventions: value }).ok).toBe(false)
  })
})

describe("persisted reference input audit", () => {
  test("checks valid bytes independently of a receipt and detects extra fields", () => {
    const valid = JSON.stringify(input(), null, 2) + "\n"
    expect(auditPersistedReviewInput(valid)).toEqual({ ok: true, bytes: Buffer.byteLength(valid) })
    expect(auditPersistedReviewInput(Buffer.from(valid))).toEqual({ ok: true, bytes: Buffer.byteLength(valid) })
    expect(auditPersistedReviewInput(JSON.stringify({ ...input(), extra: true }))).toMatchObject({ ok: false, reason: "unknown-key", pointer: "/extra" })
    for (const invalid of ["[]", "null", "{", Buffer.from([0xff])]) expect(auditPersistedReviewInput(invalid).ok).toBe(false)
  })

  test("rejects missing discriminators and copied-hunk transport independently of write receipts", () => {
    const { schema: _schema, ...withoutSchema } = input()
    expect(auditPersistedReviewInput(JSON.stringify(withoutSchema))).toMatchObject({ ok: false, pointer: "/schema", reason: "missing-field" })
    for (const value of [{ files: [{ hunk_lines: ["+copied"] }] }, { ...input(), files_chunks: ["+copied"] }, { ...input(), conventions: { patch_chunks: ["+copied"] } }]) {
      expect(auditPersistedReviewInput(JSON.stringify(value)).ok).toBe(false)
    }
  })

  test("rejects oversized bytes before parsing and reports the actual byte count", () => {
    const bytes = Buffer.alloc(REVIEW_INPUT_MAX_BYTES + 1, 32)
    expect(auditPersistedReviewInput(bytes)).toEqual({ ok: false, reason: "input-too-large", bytes: 65_537, limit: 65_536, largest_fields: [] })
  })

  test("restores tool-chunked descriptions and string array entries before validation", () => {
    const chunks = ["x".repeat(1_500), "quoted code\n```typescript\nconst value = 1\n```"]
    const value = { ...input(), description: { source: "pr-body", text_chunks: chunks }, gaps: [["x".repeat(1_500), "tail"]] }
    const bytes = JSON.stringify(value, null, 2) + "\n"
    expect(auditPersistedReviewInput(bytes)).toEqual({ ok: true, bytes: Buffer.byteLength(bytes) })
    expect(validateReviewInput(value)).toMatchObject({ ok: false, pointer: "/description/text_chunks", reason: "unknown-key" })
    expect(auditPersistedReviewInput(JSON.stringify({ ...value, description: { source: "pr-body", text: "collision", text_chunks: chunks } })))
      .toMatchObject({ ok: false, reason: "chunk-field-collision", pointer: "/description/text_chunks" })
    expect(auditPersistedReviewInput(JSON.stringify({ ...value, conventions: { patch_chunks: chunks } })))
      .toMatchObject({ ok: false, reason: "patch-transport-key", pointer: "/conventions/patch" })
    expect(auditPersistedReviewInput(JSON.stringify({ ...value, description: { source: "pr-body", text_chunks: [1] } })))
      .toMatchObject({ ok: false, reason: "invalid-chunks" })
  })
})

test("audits closed frozen-context references bound to the persisted evidence identity", () => {
  const evidence = identity("pr"), context = evidence.evidence_id, text = { bytes: 42, sha256: "c".repeat(64), truncated: false }
  const value = { ...input(), evidence, description: { source: "pr-body", context, ...text }, linked_issues_detail: [
    { number: 1, title: '"漢字😀"', url: "https://github.com/owner/repository/issues/1", context, ...text },
    { number: 2, url: "https://github.com/owner/repository/issues/2", context, unavailable: "not-found" },
  ] }
  expect(validateReviewInput(value)).toEqual({ ok: true })
  expect(auditPersistedReviewInput(JSON.stringify(value))).toMatchObject({ ok: true })
  expect(validateReviewInput({ ...value, description: { ...value.description, context: "d".repeat(64) } })).toMatchObject({ ok: false, reason: "context-mismatch", pointer: "/description/context" })
  expect(validateReviewInput({ ...value, description: { ...value.description, text: "inline" } })).toMatchObject({ ok: false, pointer: "/description/text" })
  expect(validateReviewInput({ ...value, linked_issues_detail: [{ ...value.linked_issues_detail[0], text: "inline" }] })).toMatchObject({ ok: false, pointer: "/linked_issues_detail/0/text" })
  expect(validateReviewInput({ ...value, description: { source: "unavailable", reason: "timeout" } })).toEqual({ ok: true })
})

test("ceiling outcomes identify the five largest serialized fields and export the disclosure token", () => {
  const value = { ...input(), file_notes: [{ path: "src/file.ts", note: "x".repeat(70_000) }], conventions: { rules: "y".repeat(2000) } }
  const bytes = JSON.stringify(value), audit = auditPersistedReviewInput(bytes)
  expect(audit).toEqual({ ok: false, reason: "input-too-large", bytes: Buffer.byteLength(bytes), limit: REVIEW_INPUT_MAX_BYTES, largest_fields: largestInputFields(value) })
  expect(largestInputFields(value)).toHaveLength(5)
  expect(largestInputFields(value)[0]).toEqual({ field: "file_notes", bytes: Buffer.byteLength(JSON.stringify(value.file_notes)) })
  expect(INPUT_CEILING_GAP).toBe("input-ceiling-reached")
})
