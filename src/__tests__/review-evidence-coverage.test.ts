import { expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, truncateSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { captureApiBracketed, captureTrees, openCapture, patchSummary } from "../review-evidence-capture"
import { COVERAGE_MAX_ARGUMENT_BYTES, COVERAGE_MAX_SETTLEMENTS, COVERAGE_RESULT_MAX_BYTES, COVERAGE_RECORD_SCHEMA, DELIVERY_MAX_RECORDS, DELIVERY_MAX_REQUESTS, readCoverageRecord, readRunCoverage, validCoverageInput, type CoverageRecord } from "../review-evidence-coverage"
import { canonicalEvidenceJson, sealEvidenceIdentity } from "../review-evidence-identity"
import { EVIDENCE_RESPONSE_MAX_BYTES } from "../review-evidence-ops"
import { createPrExecutor } from "../review-pr"
import { captureDirectory, createRunArea, locateCapture, newCaptureId, openEvidenceStore, releaseRunArea, writeIdentityRecord } from "../review-run-area"
import { createGitRunner } from "../review-git"
import { registerTools } from "../v2/register-tools"
import { createFakeContext } from "./fake-context"
import { createEvidenceTrees } from "./fixtures/review-evidence-trees"
import { withLocalEnvironment } from "./fixtures/review-local-states"
import { commitFiles, createFixtureRepository, withTemporaryDirectory } from "./fixtures/review-repo-preservation"

type Value = Record<string, any>
function registerCapture(root: string, runId: string, capture: string): string {
  const area = createRunArea(root, runId), manifest = openCapture(captureDirectory(area, capture)).manifest
  const identity = sealEvidenceIdentity({ schema: "evidence/1", mode: "pr", owner: "example", name: "project", pr: 1,
    observed_head: manifest.head, code_head: manifest.head, requested_base: manifest.base, merge_base: manifest.base,
    merge_base_source: manifest.source === "api-bracketed" ? "api-compare" : "local", local_snapshot: null, patch: patchSummary(manifest) })
  writeIdentityRecord(area, identity)
  return identity.evidence_id
}
async function withFixture(verify: (fixture: { capture: string; evidenceId: string; stagedCapture?: string; root: string; call: (input: Value, session?: string | null, agent?: string) => Promise<Value>; deliver: (unit: string, coordinates: string[], session?: string, extra?: Value) => Promise<Value[]> }) => Promise<void>) {
  const repo = createFixtureRepository({ files: { "mixed.txt": "before\nshared\n", "mode.sh": "echo ok\n", "old.txt": "rename me\n", "binary": Buffer.from([0, 1]) } })
  try {
    const base = repo.git(["rev-parse", "HEAD"]).toString().trim()
    commitFiles(repo, { "mixed.txt": "after\nshared\n", "old.txt": null, "renamed.txt": "rename me\n", "binary": Buffer.from([0, 2]), "large.txt": `${"x".repeat(30000)}\n${"line with valid text\n".repeat(8000)}` })
    chmodSync(join(repo.root, "mode.sh"), 0o755)
    chmodSync(join(repo.root, "mixed.txt"), 0o755)
    await withTemporaryDirectory(directory => withLocalEnvironment({ ...repo.env, XDG_CACHE_HOME: join(directory, "cache") }, async () => {
      const call = async (input: Value, session: string | null = "detector", agent = "pr-code-reviewer") => JSON.parse(await createPrExecutor({ cwd: repo.root, stateDirectory: repo.root, ...(session === null ? {} : { sessionId: session }), agent })(input))
      const captured = await call({ op: "capture", mode: "local", name: "project", runId: "coverage", base })
      expect(captured.ok).toBe(true)
      const capture = captured.capture
      const deliver = async (unit: string, coordinates: string[], session = "detector", extra: Value = {}) => {
        const input = { op: "evidence", capture, coordinates, unit, ...extra }
        const first = await call({ ...input, page: 1 }, session)
        expect(first.ok).toBe(true)
        const remaining = await Promise.all(Array.from({ length: first.pages - 1 }, (_, index) => call({ ...input, page: index + 2 }, session)))
        return [first, ...remaining]
      }
      await verify({ capture, evidenceId: captured.evidence_id, stagedCapture: captured.staged_capture, root: repo.root, call, deliver })
    }))
  } finally { repo.cleanup() }
}

test("indexed evidence matches cursor pages and repeated layouts deterministically", () => withFixture(async ({ capture, call, deliver }) => {
  const indexed = await deliver("whole", ["#*"])
  expect(indexed.length).toBeGreaterThan(2)
  let cursor: string | undefined
  for (const [index, page] of indexed.entries()) {
    const sequential = await call({ op: "evidence", capture, coordinates: ["#*"], unit: "whole", ...(cursor ? { cursor } : {}) })
    const { receipt: ignored, ...actual } = sequential, { receipt: other, ...expected } = page
    expect(actual).toEqual(expected)
    expect(page.page).toBe(index + 1)
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(EVIDENCE_RESPONSE_MAX_BYTES)
    cursor = sequential.next
  }
  expect(cursor).toBeUndefined()
  const repeated = await call({ op: "evidence", capture, coordinates: ["#*"], unit: "whole", page: 1 })
  expect(repeated.receipt).toMatch(/^[a-f0-9]{24}$/)
  expect((await call({ op: "evidence", capture, coordinates: ["#*"], unit: "whole", page: indexed.length })).receipt).toBe(repeated.receipt)
  expect(await call({ op: "evidence", capture, coordinates: ["#*"], page: indexed.length + 1 })).toMatchObject({ ok: false, reason: "page-out-of-range", pages: indexed.length })
  expect((await call({ op: "evidence", capture, coordinates: ["#*"], page: 1, cursor: indexed[0].next })).reason).toBe("invalid-arguments")
}))

test("complete labelled delivery covers text and metadata records in one session", () => withFixture(async ({ capture, call, deliver }) => {
  await deliver("whole", ["#*"])
  const result = await call({ op: "coverage", units: [{ unit: "whole", assigned: [{ capture, coordinates: ["#*"] }] }] })
  expect(result).toMatchObject({ ok: true, totals: { units: 1, covered_units: 1, units_with_gaps: 0, units_without_delivery: 0 }, summary: { units: [{ unit: "whole", status: "covered", sessions: 1, assigned: 1, covered: 1, gaps: {} }] } })
  expect(result.summary.captures[0]).toMatchObject({ covered_hunks: 2, uncovered_hunks: 0, uncovered_records: 0 })
  expect(result.details).toContainEqual(expect.objectContaining({ session: "detector", status: "covered" }))
}))

test("continuations accumulate without pooling sessions or inheriting a prior session", () => withFixture(async ({ capture, call, deliver }) => {
  const assigned = [{ capture, coordinates: ["mixed.txt#*", "large.txt#*"] }]
  await deliver("split", ["mixed.txt#*"], "first")
  await deliver("split", ["large.txt#*"], "second")
  const query = { op: "coverage", units: [{ unit: "split", assigned }] }
  const split = await call(query)
  expect(split.summary.units[0]).toMatchObject({ status: "gaps", sessions: 2, covered: 1, gaps: { "not-retrieved": 1 } })
  expect(split.details.every((detail: Value) => !detail.unit || detail.status === "gaps")).toBe(true)
  await deliver("split", ["mixed.txt#*"], "retry")
  expect((await call(query)).summary.units[0]).toMatchObject({ status: "gaps", sessions: 3 })
  await deliver("split", ["large.txt#*"], "first")
  expect((await call(query)).summary.units[0]).toMatchObject({ status: "covered", sessions: 3, covered: 2 })
}))

test("missing pages remain gaps until parallel remaining-page retrieval finishes", () => withFixture(async ({ capture, call }) => {
  const input = { op: "evidence", capture, coordinates: ["large.txt#*"], unit: "parallel" }
  const first = await call({ ...input, page: 1 })
  expect(first.receipt).toBeUndefined()
  const query = { op: "coverage", units: [{ unit: "parallel", assigned: [{ capture, coordinates: input.coordinates }] }] }
  expect((await call(query)).summary.units[0]).toMatchObject({ status: "gaps", gaps: { "not-retrieved": 1 } })
  const remaining = await Promise.all(Array.from({ length: first.pages - 1 }, (_, index) => call({ ...input, page: index + 2 })))
  expect(remaining.filter(page => page.receipt)).toHaveLength(1)
  expect((await call(query)).summary.units[0].status).toBe("covered")
}))

test("parent gatherer unattributed unlabelled and resolve-only reads cannot dispatch a unit", () => withFixture(async ({ capture, call }) => {
  const coordinates = ["mixed.txt#*"]
  for (const agent of ["corvus-review", "pr-context-gatherer"]) await call({ op: "evidence", capture, coordinates, unit: agent }, "parent", agent)
  await call({ op: "evidence", capture, coordinates, unit: "unattributed" }, null)
  await call({ op: "evidence", capture, coordinates })
  const resolved = await call({ op: "evidence", capture, coordinates, unit: "resolved", resolve_only: true })
  expect(resolved.receipt).toBeUndefined()
  const units = ["corvus-review", "pr-context-gatherer", "unattributed", "unlabelled", "resolved"].map(unit => ({ unit, assigned: [{ capture, coordinates }] }))
  const result = await call({ op: "coverage", units })
  expect(result.totals).toEqual({ units: 5, covered_units: 0, units_with_gaps: 0, units_without_delivery: 5 })
  expect(result.summary.units.every((unit: Value) => unit.status === "no-delivery" && unit.sessions === 0)).toBe(true)
}))

test("side slices require complete unions of both nonempty hunk sides", () => withFixture(async ({ capture, call, deliver }) => {
  const variants = { left: ["mixed.txt#1:L1-2"], gapped: ["mixed.txt#1:L1-1", "mixed.txt#1:R1-2"], complete: ["mixed.txt#1:L1-1", "mixed.txt#1:L2-2", "mixed.txt#1:R1-2"] }
  for (const [unit, coordinates] of Object.entries(variants)) {
    await deliver(unit, coordinates)
    const result = await call({ op: "coverage", units: [{ unit, assigned: [{ capture, coordinates }] }] })
    expect(result.summary.units[0].status).toBe("covered")
    expect(result.summary.captures[0].covered_hunks).toBe(unit === "complete" ? 1 : 0)
    expect(result.details.some((detail: Value) => detail.capture === capture && detail.coordinate === "mixed.txt#1")).toBe(unit !== "complete")
  }
  await deliver("right", ["mixed.txt#1:R1-2"], "another-session")
  const result = await call({ op: "coverage", units: [{ unit: "left", assigned: [{ capture, coordinates: variants.left }] }, { unit: "right", assigned: [{ capture, coordinates: ["mixed.txt#1:R1-2"] }] }] })
  expect(result.summary.captures[0].covered_hunks).toBe(1)
}))

test("whole-file metadata includes modes object identities and rename similarity", () => withFixture(async ({ capture, call, deliver }) => {
  const inventory = await call({ op: "inventory", capture })
  const file = inventory.files.find((file: Value) => file.path === "mode.sh")
  expect(file).toMatchObject({ kind: "mode-only", old_mode: "100644", new_mode: "100755" })
  expect(file.old_oid).toMatch(/^[a-f0-9]{40}$/)
  expect(file.new_oid).toBe(file.old_oid)
  const pages = await deliver("mode", ["mode.sh#*"])
  expect(pages[0].items[0]).toMatchObject({ old_mode: file.old_mode, new_mode: file.new_mode, old_oid: file.old_oid, new_oid: file.new_oid })
  expect(inventory.files.find((file: Value) => file.path === "renamed.txt").similarity).toBe(100)
  expect((await call({ op: "evidence", capture, coordinates: ["mixed.txt#1"] })).items[0]).toMatchObject({ old_mode: "100644", new_mode: "100755" })
  expect(inventory.files.every((file: Value) => ["old_mode", "new_mode", "old_oid", "new_oid"].every(key => Object.hasOwn(file, key)))).toBe(true)
  const result = await call({ op: "coverage", units: [{ unit: "mode", assigned: [{ capture, coordinates: ["mode.sh#*"] }] }] })
  expect(result.summary.units[0].status).toBe("covered")
}))

test("coordinate errors and unavailable bytes are explicit coverage gaps", () => withFixture(async ({ capture, root, call, deliver }) => {
  const located = locateCapture(root, capture)
  if (!located.ok) throw new Error(located.reason)
  const path = join(located.directory, "manifest.json"), manifest = JSON.parse(readFileSync(path, "utf8"))
  manifest.files.find((file: Value) => file.path === "binary").unavailable = "patch-omitted"
  writeFileSync(path, JSON.stringify(manifest))
  const coordinates = ["missing#*", "binary#*"]
  await deliver("gaps", coordinates)
  const result = await call({ op: "coverage", units: [{ unit: "gaps", assigned: [{ capture, coordinates }] }] })
  expect(result.summary.units[0]).toMatchObject({ status: "gaps", gaps: { "coordinate-error": 1, unavailable: 1 } })
  expect(result.details).toContainEqual(expect.objectContaining({ gaps: [expect.objectContaining({ reason: "coordinate-error", error: "unknown-path" })] }))
  expect(result.details).toContainEqual(expect.objectContaining({ gaps: [expect.objectContaining({ reason: "unavailable", unavailable: "patch-omitted" })] }))
}))

test("invalid UTF-8 is not normalized into evidence or complete coverage", async () => {
  const repo = createFixtureRepository({ files: { "latin.txt": Buffer.from("caf\xe9 before\n", "latin1") } })
  try {
    const base = repo.git(["rev-parse", "HEAD"]).toString().trim()
    commitFiles(repo, { "latin.txt": Buffer.from("caf\xe9 after\n", "latin1") })
    await withTemporaryDirectory(directory => withLocalEnvironment({ ...repo.env, XDG_CACHE_HOME: join(directory, "cache") }, async () => {
      const executor = createPrExecutor({ cwd: repo.root, stateDirectory: repo.root, sessionId: "utf8", agent: "pr-code-reviewer" })
      const call = async (input: Value) => JSON.parse(await executor(input))
      const captured = await call({ op: "capture", mode: "local", name: "project", runId: "utf8", base })
      const evidence = await call({ op: "evidence", capture: captured.capture, coordinates: ["#*"], unit: "utf8" })
      expect(JSON.stringify(evidence)).not.toContain("�")
      expect(evidence.items).toContainEqual(expect.objectContaining({ unavailable: "non-utf8-content" }))
      const result = await call({ op: "coverage", units: [{ unit: "utf8", assigned: [{ capture: captured.capture, coordinates: ["#*"] }] }] })
      expect(result.summary.units[0]).toMatchObject({ status: "gaps", gaps: { unavailable: 1 } })
      expect(result.details).toContainEqual(expect.objectContaining({ gaps: [expect.objectContaining({ unavailable: "non-utf8-content" })] }))
      expect(result.summary.captures[0].uncovered_records).toBe(1)
      expect(result.details).toContainEqual(expect.objectContaining({ coordinate: "latin.txt#1", reason: "unavailable", detail: "non-utf8-content" }))
    }))
  } finally { repo.cleanup() }
})

test("API evidence remains limited even after every page is delivered", () => withFixture(async ({ root, call }) => {
  const area = createRunArea(root, "api"), capture = newCaptureId(area), head = "a".repeat(40), base = "b".repeat(40)
  const result = await captureApiBracketed({ api: { heads: async () => ({ ok: true, head, base }), files: async () => ({ complete: true, items: [{ filename: "file", status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-old\n+new\n" }] }) }, expected: { head, base }, directory: captureDirectory(area, capture), captureId: capture, ceilingBytes: 4096, gaps: [] })
  expect(result.ok).toBe(true)
  registerCapture(root, "api", capture)
  const evidence = await call({ op: "evidence", capture, coordinates: ["#*"], unit: "limited" })
  expect(evidence.items[0]).toMatchObject({ old_mode: null, new_mode: null, old_oid: null, new_oid: null, modes: "unavailable" })
  expect(evidence.receipt).toBeString()
  const coverage = await call({ op: "coverage", units: [{ unit: "limited", assigned: [{ capture, coordinates: ["#*"] }] }] })
  expect(coverage.summary.units[0]).toMatchObject({ status: "gaps", covered: 0, gaps: { limitation: 1 } })
  expect(coverage.summary.captures[0]).toMatchObject({ covered_hunks: 0, uncovered_hunks: 1 })
}))

test("a detector reading the wrong capture is dispatched but does not cover its assignment", () => withFixture(async ({ capture, root, call }) => {
  const area = createRunArea(root, "coverage"), other = newCaptureId(area), head = "a".repeat(40), base = "b".repeat(40)
  expect((await captureApiBracketed({ api: { heads: async () => ({ ok: true, head, base }), files: async () => ({ complete: true, items: [] }) }, expected: { head, base }, directory: captureDirectory(area, other), captureId: other, ceilingBytes: 4096, gaps: [] })).ok).toBe(true)
  await call({ op: "evidence", capture: other, coordinates: ["#*"], unit: "wrong" })
  const result = await call({ op: "coverage", units: [{ unit: "wrong", assigned: [{ capture, coordinates: ["#*"] }] }] })
  expect(result.summary.units[0]).toMatchObject({ status: "gaps", sessions: 1, covered: 0, gaps: { "not-retrieved": 1 } })
}))

test("coverage pages retain complete summary counts and enumerate all session gaps", () => withFixture(async ({ capture, call, deliver }) => {
  await Promise.all(Array.from({ length: 40 }, (_, index) => deliver("many", ["mixed.txt#*"], `session-${index}`)))
  const units = [{ unit: "many", assigned: [{ capture, coordinates: ["mixed.txt#*", ...Array.from({ length: 20 }, (_, index) => `missing-${index}#*`)] }] }]
  const first = await call({ op: "coverage", units })
  expect(first.pages).toBeGreaterThan(1)
  let gaps = 0
  for (let page = 1; page <= first.pages; page++) {
    const result = await call({ op: "coverage", units, page })
    expect(result.summary).toEqual(first.summary)
    expect(result.coverage_id).toBe(first.coverage_id)
    expect(result.totals).toEqual(first.totals)
    expect(result.summary_complete).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(EVIDENCE_RESPONSE_MAX_BYTES)
    gaps += result.details.filter((detail: Value) => detail.unit).length
  }
  expect(gaps).toBe(800)
  expect((await call({ op: "coverage", units, page: first.pages + 1 })).reason).toBe("page-out-of-range")
}))

test("coverage bounds and unavailable capture handles fail closed", () => withFixture(async ({ capture, root, call }) => {
  const group = { capture, coordinates: ["#*"] }
  expect(validCoverageInput({ units: Array.from({ length: 64 }, (_, index) => ({ unit: `unit-${index}`, assigned: [group] })) })).toBe(true)
  for (const units of [[], Array.from({ length: 65 }, (_, index) => ({ unit: `unit-${index}`, assigned: [group] })), [{ unit: "x", assigned: [{ capture, coordinates: Array(257).fill("#*") }] }], [{ unit: "x\n", assigned: [group] }]]) {
    expect((await call({ op: "coverage", units })).reason).toBe("invalid-input:units")
  }
  const oversized = { op: "coverage", units: [{ unit: "large", assigned: [{ capture, coordinates: Array(70).fill("x".repeat(1024) + "#*") }] }] }
  expect(Buffer.byteLength(JSON.stringify(oversized))).toBeGreaterThan(COVERAGE_MAX_ARGUMENT_BYTES)
  expect((await call(oversized)).reason).toBe("invalid-input:units")
  expect((await call({ op: "coverage", units: [{ unit: "unknown", assigned: [{ capture: "missing", coordinates: ["#*"] }] }] })).reason).toBe("capture-unknown")
  releaseRunArea(root, "coverage")
  expect((await call({ op: "coverage", units: [{ unit: "released", assigned: [group] }] })).reason).toBe("capture-released")
}))

test("ledger write failures cannot return unrecorded evidence", () => withFixture(async ({ capture, root, call }) => {
  const located = locateCapture(root, capture)
  if (!located.ok) throw new Error(located.reason)
  writeFileSync(join(located.area.root, "delivery"), "not a directory")
  expect((await call({ op: "evidence", capture, coordinates: ["mixed.txt#*"], unit: "blocked" })).reason).toBe("ledger-unavailable")
  expect(DELIVERY_MAX_RECORDS).toBe(65_536)
}))

test("registered evidence uses host session and agent identities for delivery", () => withFixture(async ({ capture, root }) => {
  const fake = createFakeContext(root), cleanup = await registerTools(fake.ctx)
  try {
    const tool = fake.tools.get("corvus_review_pr")!
    const execute = async (input: Value, sessionID: string, agent: string) => JSON.parse((await tool.execute(input, { sessionID, agent } as Parameters<typeof tool.execute>[1])).content as string)
    expect((await execute({ op: "evidence", capture, coordinates: ["mixed.txt#*"], unit: "host" }, "child-host", "security-reviewer")).receipt).toBeString()
    const coverage = await execute({ op: "coverage", units: [{ unit: "host", assigned: [{ capture, coordinates: ["mixed.txt#*"] }] }] }, "parent-host", "corvus-review")
    expect(coverage.summary.units[0].status).toBe("covered")
    expect(coverage.details).toContainEqual(expect.objectContaining({ session: "child-host", agent: "security-reviewer" }))
    expect((await execute({ op: "coverage", units: [] }, "child-host", "security-reviewer")).reason).toBe("caller-not-allowed")
    expect((await execute({ op: "evidence", capture, coordinates: ["mixed.txt#*"], sessionId: "forged" }, "child-host", "security-reviewer")).reason).toBe("invalid-arguments")
    const properties = (tool.input as { properties: Value }).properties
    expect(properties.page).toEqual({ type: "integer", minimum: 1 })
    expect(properties.unit).toMatchObject({ type: "string", minLength: 1, maxLength: 128 })
    expect(properties.units).toMatchObject({ type: "array", minItems: 1, maxItems: 64 })
  } finally { await cleanup?.() }
}))

test("summary overflow pages every count without silently omitting units", () => withFixture(async ({ capture, call }) => {
  const units = Array.from({ length: 64 }, (_, index) => ({ unit: "界".repeat(125) + index, assigned: [{ capture, coordinates: ["#*"] }] }))
  const first = await call({ op: "coverage", units })
  expect(first.ok).toBe(true)
  expect(first.summary_complete).toBe(false)
  let unitCount = 0, captureCount = 0
  for (let page = 1; page <= first.pages; page++) {
    const result = await call({ op: "coverage", units, page })
    expect(result.totals).toEqual({ units: 64, covered_units: 0, units_with_gaps: 0, units_without_delivery: 64 })
    expect(result.summary.captures.map((capture: Value) => capture.view)).toEqual(["primary", "staged"])
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(EVIDENCE_RESPONSE_MAX_BYTES)
    unitCount += result.summary.units.length; captureCount += result.summary.captures.length
  }
  expect(unitCount).toBe(64)
  expect(captureCount).toBe(2 * first.pages)
}))

test("ledger request exhaustion returns an explicit limit rather than invisible delivery", () => withFixture(async ({ capture, root, call }) => {
  const located = locateCapture(root, capture)
  if (!located.ok) throw new Error(located.reason)
  const directory = join(located.area.root, "delivery", "requests")
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  for (let index = 0; index < DELIVERY_MAX_REQUESTS; index++) writeFileSync(join(directory, `${index}.json`), JSON.stringify({ key: `other-${index}`, coordinates: [] }))
  expect((await call({ op: "evidence", capture, coordinates: ["#*"], unit: "full" })).reason).toBe("ledger-limit")
}))

test("whole-file delivery covers gitlinks symlinks type transitions and empty records", async () => {
  const fixture = createEvidenceTrees()
  try {
    await withTemporaryDirectory(directory => withLocalEnvironment({ ...fixture.repo.env, XDG_CACHE_HOME: join(directory, "cache") }, async () => {
      const area = createRunArea(fixture.repo.root, "records"), runner = createGitRunner(), store = await openEvidenceStore(area, runner, { commonDir: join(fixture.repo.root, ".git") })
      const capture = newCaptureId(area)
      expect((await captureTrees({ runner, profile: store.read, base: fixture.oldTree, head: fixture.newTree, directory: captureDirectory(area, capture), captureId: capture, ceilingBytes: 1024 * 1024 })).ok).toBe(true)
      registerCapture(fixture.repo.root, "records", capture)
      const call = async (input: Value) => JSON.parse(await createPrExecutor({ stateDirectory: fixture.repo.root, sessionId: "records", agent: "pr-code-reviewer" })(input))
      const coordinates = ["binary.dat#*", "mode.txt#*", "gitlink-add#*", "link-add#*", "empty-added.txt#*", "file-to-link#*"]
      const result = await call({ op: "evidence", capture, coordinates, unit: "records" })
      expect(result).toMatchObject({ ok: true, complete: true, errors: [] })
      expect(new Set(result.items.map((item: Value) => item.kind))).toEqual(new Set(["binary", "mode-only", "gitlink", "symlink", "empty", "type-change"]))
      const coverage = await call({ op: "coverage", units: [{ unit: "records", assigned: [{ capture, coordinates }] }] })
      expect(coverage.summary.units[0]).toMatchObject({ status: "covered", covered: 6 })
      expect(coverage.details.filter((detail: Value) => detail.capture).every((detail: Value) => !coordinates.includes(detail.coordinate))).toBe(true)
      await call({ op: "evidence", capture, coordinates: ["gitlink-add#1"], unit: "hunk-only" })
      const partial = await call({ op: "coverage", units: [{ unit: "hunk-only", assigned: [{ capture, coordinates: ["gitlink-add#1"] }] }] })
      expect(partial.summary.units[0].status).toBe("covered")
      expect(partial.details).toContainEqual(expect.objectContaining({ coordinate: "gitlink-add#*", reason: "not-covered" }))
    }))
  } finally { fixture.repo.cleanup() }
})

test("coverage publishes one canonical immutable record matching every response row", () => withFixture(async ({ capture, root, call, deliver }) => {
  const assigned = [{ capture, coordinates: ["mixed.txt#*", "mode.sh#*"] }], units = [{ unit: "stored", assigned }]
  await deliver("stored", assigned[0].coordinates)
  const response = await call({ op: "coverage", units })
  expect(response.coverage_id).toMatch(/^[a-f0-9]{24}$/)
  const read = readCoverageRecord(root, response.coverage_id)
  if (!read.ok) throw new Error(read.reason)
  const record = read.record
  expect(record.schema).toBe(COVERAGE_RECORD_SCHEMA)
  expect(record.totals).toEqual(response.totals)
  expect(record.units.map(unit => ({ unit: unit.unit, status: unit.status, sessions: unit.sessions.length, assigned: unit.assigned_count, covered: unit.covered_count, gaps: unit.gaps }))).toEqual(response.summary.units)
  expect(record.units[0]).toMatchObject({ assigned, assigned_count: 2, covered_count: 2, settled_session: "detector", sessions: [{ session: "detector", agent: "pr-code-reviewer", status: "covered", covered_count: 2, gaps: [] }] })
  expect(record.captures.map(({ evidence_id, uncovered, excluded, ...summary }) => summary)).toEqual(response.summary.captures)
  for (const group of record.captures) {
    for (const gap of group.uncovered) expect(response.details).toContainEqual({ capture: group.capture, ...gap })
    for (const exclusion of group.excluded) expect(response.details).toContainEqual({ capture: group.capture, coordinate: exclusion.coordinate, excluded: exclusion.reason })
  }
  const { coverage_id, settled_at, ...body } = record
  expect(coverage_id).toBe(createHash("sha256").update(canonicalEvidenceJson(body)).digest("hex").slice(0, 24))
  const located = locateCapture(root, capture)
  if (!located.ok) throw new Error(located.reason)
  const directory = join(located.area.root, "coverage"), path = join(directory, `${coverage_id}.json`), bytes = readFileSync(path, "utf8")
  expect(bytes).toBe(canonicalEvidenceJson(record))
  expect((await call({ op: "coverage", units })).coverage_id).toBe(coverage_id)
  expect(readFileSync(path, "utf8")).toBe(bytes)
  expect(readdirSync(directory)).toEqual([`${coverage_id}.json`])
}))

test("new deliveries change settlement identity without replacing an earlier record", () => withFixture(async ({ capture, root, call, deliver }) => {
  const units = [{ unit: "changing", assigned: [{ capture, coordinates: ["mixed.txt#*", "mode.sh#*"] }] }]
  await deliver("changing", ["mixed.txt#*"])
  const first = await call({ op: "coverage", units })
  await deliver("changing", ["mode.sh#*"])
  const second = await call({ op: "coverage", units })
  expect(second.coverage_id).not.toBe(first.coverage_id)
  const prior = readCoverageRecord(root, first.coverage_id), current = readCoverageRecord(root, second.coverage_id)
  expect(prior.ok && prior.record.units[0].status).toBe("gaps")
  expect(current.ok && current.record.units[0].status).toBe("covered")
}))

test("coverage readers reject path tricks unknown ids and released runs", () => withFixture(async ({ capture, root, call }) => {
  const response = await call({ op: "coverage", units: [{ unit: "readable", assigned: [{ capture, coordinates: ["#*"] }] }] })
  expect(readCoverageRecord(root, response.coverage_id).ok).toBe(true)
  expect(readCoverageRecord(root, "0".repeat(24))).toEqual({ ok: false, reason: "coverage-unknown" })
  for (const id of ["../record", `../${response.coverage_id}`, `${response.coverage_id}.json`, `/coverage/${response.coverage_id}`, "A".repeat(24)]) {
    expect(readCoverageRecord(root, id)).toEqual({ ok: false, reason: "coverage-invalid" })
  }
  await withTemporaryDirectory(directory => expect(readCoverageRecord(directory, response.coverage_id)).toEqual({ ok: false, reason: "coverage-unknown" }))
  releaseRunArea(root, "coverage")
  expect(readCoverageRecord(root, response.coverage_id)).toEqual({ ok: false, reason: "coverage-released" })
}))

test("tampered coverage records fail validation and cannot be republished as success", () => withFixture(async ({ capture, root, call }) => {
  const input = { op: "coverage", units: [{ unit: "tampered", assigned: [{ capture, coordinates: ["#*"] }] }] }, result = await call(input)
  const located = locateCapture(root, capture)
  if (!located.ok) throw new Error(located.reason)
  const path = join(located.area.root, "coverage", `${result.coverage_id}.json`), record = JSON.parse(readFileSync(path, "utf8"))
  record.totals.covered_units++
  writeFileSync(path, canonicalEvidenceJson(record))
  expect(readCoverageRecord(root, result.coverage_id)).toEqual({ ok: false, reason: "coverage-invalid" })
  expect((await call(input)).reason).toBe("coverage-record-invalid")
}))

test("coverage distinguishes incomplete base and head slice unions in records and pages", () => withFixture(async ({ capture, root, call, deliver }) => {
  const cases: { unit: string; coordinates: string[]; reasons: CoverageRecord["captures"][number]["uncovered"][number]["reason"][] }[] = [
    { unit: "left-only", coordinates: ["mixed.txt#1:L1-2"], reasons: ["head-side-uncovered"] },
    { unit: "right-only", coordinates: ["mixed.txt#1:R1-2"], reasons: ["base-side-uncovered"] },
    { unit: "both-partial", coordinates: ["mixed.txt#1:L1-1", "mixed.txt#1:R1-1"], reasons: ["base-side-uncovered", "head-side-uncovered"] },
  ]
  for (const item of cases) {
    await deliver(item.unit, item.coordinates)
    const response = await call({ op: "coverage", units: [{ unit: item.unit, assigned: [{ capture, coordinates: item.coordinates }] }] })
    const record = readCoverageRecord(root, response.coverage_id)
    if (!record.ok) throw new Error(record.reason)
    const rows = record.record.captures[0].uncovered.filter(row => row.coordinate === "mixed.txt#1")
    expect(rows.map(row => row.reason)).toEqual(item.reasons)
    for (const row of rows) expect(response.details).toContainEqual({ capture, ...row })
  }
}))

test("one coverage settlement cannot span multiple run areas", () => withFixture(async ({ capture, root, call }) => {
  const area = createRunArea(root, "separate"), other = newCaptureId(area), head = "a".repeat(40), base = "b".repeat(40)
  expect((await captureApiBracketed({ api: { heads: async () => ({ ok: true, head, base }), files: async () => ({ complete: true, items: [] }) }, expected: { head, base }, directory: captureDirectory(area, other), captureId: other, ceilingBytes: 4096, gaps: [] })).ok).toBe(true)
  const result = await call({ op: "coverage", units: [{ unit: "multi-run", assigned: [{ capture, coordinates: ["#*"] }, { capture: other, coordinates: ["#*"] }] }] })
  expect(result).toMatchObject({ ok: false, reason: "invalid-input:units" })
}))

test("coverage publication failures return no successful settlement", () => withFixture(async ({ capture, root, call }) => {
  const located = locateCapture(root, capture)
  if (!located.ok) throw new Error(located.reason)
  writeFileSync(join(located.area.root, "coverage"), "not a directory")
  expect((await call({ op: "coverage", units: [{ unit: "unwritable", assigned: [{ capture, coordinates: ["#*"] }] }] })).reason).toBe("coverage-record-unavailable")
}))

test("coverage refuses records larger than its byte ceiling", () => withFixture(async ({ capture, root, call }) => {
  const input = { op: "coverage", units: [{ unit: "bounded", assigned: [{ capture, coordinates: ["#*"] }] }] }
  const clock = spyOn(Date.prototype, "toISOString").mockReturnValue("x".repeat(COVERAGE_RESULT_MAX_BYTES))
  try { expect((await call(input)).reason).toBe("coverage-result-limit") } finally { clock.mockRestore() }
  const result = await call(input), located = locateCapture(root, capture)
  if (!located.ok) throw new Error(located.reason)
  truncateSync(join(located.area.root, "coverage", `${result.coverage_id}.json`), COVERAGE_RESULT_MAX_BYTES + 1)
  expect(readCoverageRecord(root, result.coverage_id)).toEqual({ ok: false, reason: "coverage-invalid" })
}))

test("a live run without settlements lists both views as wholly uncovered", () => withFixture(async ({ evidenceId, root }) => {
  const result = readRunCoverage(root, evidenceId)
  if (!result.ok) throw new Error(result.reason)
  expect(result.record.units).toEqual([])
  expect(result.record.totals).toEqual({ units: 0, covered_units: 0, units_with_gaps: 0, units_without_delivery: 0 })
  expect(result.record.captures.map(capture => capture.view)).toEqual(["primary", "staged"])
  expect(result.record.captures.every(capture => capture.covered_hunks === 0 && capture.uncovered_hunks === capture.hunks && capture.uncovered.every(row => row.reason === "not-covered"))).toBe(true)
  expect(readRunCoverage(root, "0".repeat(64))).toEqual({ ok: false, reason: "coverage-unknown" })
  releaseRunArea(root, "coverage")
  expect(readRunCoverage(root, evidenceId)).toEqual({ ok: false, reason: "coverage-released" })
}))

test("unnamed staged evidence stays present and uncovered in call and run records", () => withFixture(async ({ capture, evidenceId, stagedCapture, root, call, deliver }) => {
  expect(stagedCapture).toBeString()
  await deliver("primary", ["#*"])
  const response = await call({ op: "coverage", units: [{ unit: "primary", assigned: [{ capture, coordinates: ["#*"] }] }] })
  expect(response.summary.captures.map((capture: Value) => capture.view)).toEqual(["primary", "staged"])
  const stored = readCoverageRecord(root, response.coverage_id), run = readRunCoverage(root, evidenceId)
  if (!stored.ok || !run.ok) throw new Error("Coverage unavailable")
  for (const record of [stored.record, run.record]) {
    const staged = record.captures.find(view => view.capture === stagedCapture)!
    expect(staged).toMatchObject({ view: "staged", evidence_id: evidenceId, covered_hunks: 0 })
    expect(staged.uncovered_hunks).toBe(staged.hunks)
    expect(staged.hunks).toBeGreaterThan(0)
    expect(staged.uncovered.every(row => row.reason === "not-covered")).toBe(true)
    expect(record.units.every(unit => unit.assigned.every(group => group.capture !== stagedCapture))).toBe(true)
  }
  expect(run.record.coverage_id).toBe(response.coverage_id)
}))

test("run coverage merges more than sixty-four latest units across overlapping calls", () => withFixture(async ({ capture, evidenceId, root, call, deliver }) => {
  const units = Array.from({ length: 80 }, (_, index) => ({ unit: `scope-${index}`, assigned: [{ capture, coordinates: [index === 0 ? "large.txt#1" : "mixed.txt#1"] }] }))
  for (const unit of units) await deliver(unit.unit, unit.assigned[0].coordinates)
  for (const group of [units.slice(0, 40), units.slice(30, 70), units.slice(70)]) expect((await call({ op: "coverage", units: group })).ok).toBe(true)
  const first = readRunCoverage(root, evidenceId)
  if (!first.ok) throw new Error(first.reason)
  expect(first.record.totals).toEqual({ units: 80, covered_units: 80, units_with_gaps: 0, units_without_delivery: 0 })
  expect(first.record.units.map(unit => unit.unit)).toEqual(units.map(unit => unit.unit))
  expect(first.record.captures[0].covered_hunks).toBe(2)
  const replacement = { unit: units[0].unit, assigned: [{ capture, coordinates: ["large.txt#*"] }] }
  await call({ op: "coverage", units: [replacement] })
  const gaps = readRunCoverage(root, evidenceId)
  if (!gaps.ok) throw new Error(gaps.reason)
  expect(gaps.record.units[0].status).toBe("gaps")
  expect(gaps.record.totals).toMatchObject({ covered_units: 79, units_with_gaps: 1 })
  expect(gaps.record.captures[0].covered_hunks).toBe(1)
  await deliver(replacement.unit, replacement.assigned[0].coordinates)
  const recovered = await call({ op: "coverage", units: [replacement] }), stored = readCoverageRecord(root, recovered.coverage_id)
  const covered = readRunCoverage(root, evidenceId)
  if (!covered.ok || !stored.ok) throw new Error("Coverage unavailable")
  expect(covered.record.units[0]).toEqual(stored.record.units[0])
  expect(covered.record.totals.covered_units).toBe(80)
  expect(covered.record.captures[0].covered_hunks).toBe(2)
  const retried = { ...replacement, unit: `${replacement.unit}#2` }
  await deliver(retried.unit, retried.assigned[0].coordinates)
  await call({ op: "coverage", units: [retried] })
  const retry = readRunCoverage(root, evidenceId)
  if (!retry.ok) throw new Error(retry.reason)
  expect(retry.record.units.at(-1)!.unit).toBe("scope-0#2")
  expect(retry.record.totals.units).toBe(81)
}))

test("journal sequence orders same-millisecond and idempotently repeated settlements", () => withFixture(async ({ capture, evidenceId, root, call, deliver }) => {
  await deliver("ordered", ["mixed.txt#1"])
  const covered = { unit: "ordered", assigned: [{ capture, coordinates: ["mixed.txt#1"] }] }, gaps = { unit: "ordered", assigned: [{ capture, coordinates: ["mixed.txt#*"] }] }
  const clock = spyOn(Date.prototype, "toISOString").mockReturnValue("2020-01-01T00:00:00.000Z")
  try {
    const first = await call({ op: "coverage", units: [covered] }), second = await call({ op: "coverage", units: [gaps] }), repeated = await call({ op: "coverage", units: [covered] })
    expect(repeated.coverage_id).toBe(first.coverage_id)
    const run = readRunCoverage(root, evidenceId)
    if (!run.ok) throw new Error(run.reason)
    expect(run.record.units[0].status).toBe("covered")
    expect(run.record.settled_at).toBe("2020-01-01T00:00:00.000Z")
    expect(readRunCoverage(root, evidenceId)).toEqual(run)
    const located = locateCapture(root, capture)
    if (!located.ok) throw new Error(located.reason)
    const journal = readdirSync(join(located.area.root, "coverage-order")).sort().map(name => JSON.parse(readFileSync(join(located.area.root, "coverage-order", name), "utf8")))
    expect(journal.map(entry => entry.sequence)).toEqual([1, 2, 3])
    expect(journal.map(entry => entry.coverage_id)).toEqual([first.coverage_id, second.coverage_id, first.coverage_id])
    expect(journal.every(entry => entry.settled_at === journal[0].settled_at)).toBe(true)
  } finally { clock.mockRestore() }
}))

test("side slices union across calls but superseded units lose their contribution", () => withFixture(async ({ capture, evidenceId, root, call, deliver }) => {
  const left = { unit: "left", assigned: [{ capture, coordinates: ["mixed.txt#1:L1-2"] }] }, right = { unit: "right", assigned: [{ capture, coordinates: ["mixed.txt#1:R1-2"] }] }
  await deliver(left.unit, left.assigned[0].coordinates); await call({ op: "coverage", units: [left] })
  await deliver(right.unit, right.assigned[0].coordinates); await call({ op: "coverage", units: [right] })
  const full = readRunCoverage(root, evidenceId)
  expect(full.ok && full.record.captures[0].covered_hunks).toBe(1)
  await call({ op: "coverage", units: [{ unit: "left", assigned: [{ capture, coordinates: ["mixed.txt#1:L1-1"] }] }] })
  const partial = readRunCoverage(root, evidenceId)
  if (!partial.ok) throw new Error(partial.reason)
  expect(partial.record.captures[0].covered_hunks).toBe(0)
  expect(partial.record.captures[0].uncovered).toContainEqual({ coordinate: "mixed.txt#1", reason: "base-side-uncovered", detail: "base-range-not-covered" })
}))

test("new evidence reads do not change a run until a new settlement is published", () => withFixture(async ({ capture, evidenceId, root, call, deliver }) => {
  const units = [{ unit: "settled", assigned: [{ capture, coordinates: ["mixed.txt#1"] }] }]
  await call({ op: "coverage", units })
  await deliver("settled", ["mixed.txt#1"])
  const before = readRunCoverage(root, evidenceId)
  expect(before.ok && before.record.units[0].status).toBe("no-delivery")
  await call({ op: "coverage", units })
  const after = readRunCoverage(root, evidenceId)
  expect(after.ok && after.record.units[0].status).toBe("covered")
}))

test("a run reader ignores settlements and invalid records in another live run", () => withFixture(async ({ capture, evidenceId, root, call, deliver }) => {
  await deliver("local", ["mixed.txt#1"])
  await call({ op: "coverage", units: [{ unit: "local", assigned: [{ capture, coordinates: ["mixed.txt#1"] }] }] })
  const other = await call({ op: "capture", mode: "local", name: "project", runId: "other", base: "HEAD" })
  await call({ op: "evidence", capture: other.capture, coordinates: ["#*"], unit: "foreign" })
  const response = await call({ op: "coverage", units: [{ unit: "foreign", assigned: [{ capture: other.capture, coordinates: ["#*"] }] }] })
  const located = locateCapture(root, other.capture)
  if (!located.ok) throw new Error(located.reason)
  writeFileSync(join(located.area.root, "coverage", `${response.coverage_id}.json`), "{}")
  expect(readRunCoverage(root, other.evidence_id)).toEqual({ ok: false, reason: "coverage-invalid" })
  const run = readRunCoverage(root, evidenceId)
  if (!run.ok) throw new Error(run.reason)
  expect(run.record.units.map(unit => unit.unit)).toEqual(["local"])
}))

test("invalid stored settlements or journal entries invalidate the whole run", () => withFixture(async ({ capture, evidenceId, root, call }) => {
  const response = await call({ op: "coverage", units: [{ unit: "validate", assigned: [{ capture, coordinates: ["#*"] }] }] })
  const located = locateCapture(root, capture)
  if (!located.ok) throw new Error(located.reason)
  const path = join(located.area.root, "coverage", `${response.coverage_id}.json`), original = readFileSync(path)
  writeFileSync(path, "{}")
  expect(readRunCoverage(root, evidenceId)).toEqual({ ok: false, reason: "coverage-invalid" })
  writeFileSync(path, original)
  const journal = join(located.area.root, "coverage-order", "00000001.json"), entry = JSON.parse(readFileSync(journal, "utf8"))
  entry.coverage_id = "0".repeat(24); writeFileSync(journal, canonicalEvidenceJson(entry))
  expect(readRunCoverage(root, evidenceId)).toEqual({ ok: false, reason: "coverage-invalid" })
}))

test("degraded captures remain limited in an empty or settled run", () => withFixture(async ({ root, call }) => {
  const area = createRunArea(root, "degraded-run"), capture = newCaptureId(area), head = "a".repeat(40), base = "b".repeat(40)
  expect((await captureApiBracketed({ api: { heads: async () => ({ ok: true, head, base }), files: async () => ({ complete: true, items: [{ filename: "api", status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+api\n" }] }) }, expected: { head, base }, directory: captureDirectory(area, capture), captureId: capture, ceilingBytes: 4096, gaps: [] })).ok).toBe(true)
  const evidenceId = registerCapture(root, "degraded-run", capture), empty = readRunCoverage(root, evidenceId)
  if (!empty.ok) throw new Error(empty.reason)
  expect(empty.record.captures[0].uncovered[0].reason).toBe("limitation")
  await call({ op: "evidence", capture, coordinates: ["#*"], unit: "api" })
  await call({ op: "coverage", units: [{ unit: "api", assigned: [{ capture, coordinates: ["#*"] }] }] })
  const settled = readRunCoverage(root, evidenceId)
  expect(settled.ok && settled.record.totals.units_with_gaps).toBe(1)
  expect(settled.ok && settled.record.captures[0].covered_hunks).toBe(0)
}))

test("a full settlement journal rejects another call before publishing a record", () => withFixture(async ({ capture, root, call }) => {
  const located = locateCapture(root, capture)
  if (!located.ok) throw new Error(located.reason)
  const directory = join(located.area.root, "coverage-order")
  mkdirSync(directory, { mode: 0o700 })
  for (let sequence = 1; sequence <= COVERAGE_MAX_SETTLEMENTS; sequence++) writeFileSync(join(directory, `${String(sequence).padStart(8, "0")}.json`), "{}")
  const result = await call({ op: "coverage", units: [{ unit: "bounded-order", assigned: [{ capture, coordinates: ["#*"] }] }] })
  expect(result).toMatchObject({ ok: false, reason: "coverage-journal-limit" })
  expect(existsSync(join(located.area.root, "coverage"))).toBe(false)
}))
