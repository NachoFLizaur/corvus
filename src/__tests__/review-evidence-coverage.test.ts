import { expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, truncateSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { captureApiBracketed, captureTrees, openCapture, patchSummary } from "../review-evidence-capture"
import { COVERAGE_MAX_ARGUMENT_BYTES, COVERAGE_MAX_SETTLEMENTS, COVERAGE_RESULT_MAX_BYTES, COVERAGE_RECORD_SCHEMA, DELIVERY_MAX_RECORDS, DELIVERY_MAX_REQUEST_BYTES, readCoverageRecord, readRunCoverage, recordDelivery, validCoverageInput, type CoverageRecord } from "../review-evidence-coverage"
import { canonicalEvidenceJson, sealEvidenceIdentity } from "../review-evidence-identity"
import { captureEvidence, EVIDENCE_RESPONSE_MAX_BYTES, readEvidence } from "../review-evidence-ops"
import { createPrExecutor } from "../review-pr"
import { captureDirectory, createRunArea, locateCapture, newCaptureId, openEvidenceStore, releaseRunArea, writeIdentityRecord } from "../review-run-area"
import { createGitRunner, type GitExec } from "../review-git"
import { registerTools } from "../v2/register-tools"
import { createWorktreeExecutor } from "../review-worktree"
import { createFakeContext } from "./fake-context"
import { createEvidenceTrees } from "./fixtures/review-evidence-trees"
import { createLocalState, withLocalEnvironment } from "./fixtures/review-local-states"
import { commitFiles, createFixtureRepository, withTemporaryDirectory } from "./fixtures/review-repo-preservation"

type Value = Record<string, any>
function counts(capture: CoverageRecord["captures"][number]) {
  const { evidence_id, uncovered, excluded, ...result } = capture
  const uncovered_by_reason = { "not-covered": 0, "base-side-uncovered": 0, "head-side-uncovered": 0, unavailable: 0, limitation: 0 }
  for (const row of uncovered) uncovered_by_reason[row.reason]++
  return { ...result, uncovered_by_reason, limitation: capture.source === "api-bracketed" ? "api-bracketed" : null }
}
function expectedRun(record: CoverageRecord) {
  return { coverage_id: record.coverage_id, totals: record.totals, captures: record.captures.map(counts) }
}
function registerCapture(root: string, runId: string, capture: string): string {
  const area = createRunArea(root, runId), manifest = openCapture(captureDirectory(area, capture)).manifest
  const identity = sealEvidenceIdentity({ schema: "evidence/1", mode: "pr", owner: "example", name: "project", pr: 1,
    observed_head: manifest.head, code_head: manifest.head, requested_base: manifest.base, merge_base: manifest.base,
    merge_base_source: manifest.source === "api-bracketed" ? "api-compare" : "local", local_snapshot: null, patch: patchSummary(manifest) })
  writeIdentityRecord(area, identity)
  return identity.evidence_id
}
async function withFixture(verify: (fixture: { capture: string; evidenceId: string; stagedCapture?: string; root: string; call: (input: Value, session?: string | null, agent?: string, bind?: boolean) => Promise<Value>; deliver: (unit: string, coordinates: string[], session?: string, extra?: Value) => Promise<Value[]> }) => Promise<void>) {
  const repo = createFixtureRepository({ files: { "mixed.txt": "before\nshared\n", "mode.sh": "echo ok\n", "old.txt": "rename me\n", "binary": Buffer.from([0, 1]) } })
  try {
    const base = repo.git(["rev-parse", "HEAD"]).toString().trim()
    commitFiles(repo, { "mixed.txt": "after\nshared\n", "old.txt": null, "renamed.txt": "rename me\n", "binary": Buffer.from([0, 2]), "large.txt": `${"x".repeat(30000)}\n${"line with valid text\n".repeat(8000)}` })
    chmodSync(join(repo.root, "mode.sh"), 0o755)
    chmodSync(join(repo.root, "mixed.txt"), 0o755)
    await withTemporaryDirectory(directory => withLocalEnvironment({ ...repo.env, XDG_CACHE_HOME: join(directory, "cache") }, async () => {
      const dispatched = new Map<string, string>()
      const call = async (input: Value, session?: string | null, agent = "pr-code-reviewer", bind = true) => {
        const child = session === undefined ? typeof input.unit === "string" ? `child-${input.unit}` : "detector" : session
        if (input.op === "evidence" && input.unit && child && !input.resolve_only && ["pr-code-reviewer", "security-reviewer"].includes(agent) && !dispatched.has(input.unit)) dispatched.set(input.unit, child)
        if (input.op === "coverage" && bind && Array.isArray(input.units)) input = { ...input, units: input.units.map((unit: Value) => unit && typeof unit.unit === "string" && !Object.hasOwn(unit, "session") ? { ...unit, session: dispatched.get(unit.unit) ?? `child-${unit.unit}` } : unit) }
        return JSON.parse(await createPrExecutor({ cwd: repo.root, stateDirectory: repo.root, ...(child === null ? {} : { sessionId: child }), agent })(input))
      }
      const captured = await call({ op: "capture", mode: "local", name: "project", runId: "coverage", base })
      expect(captured.ok).toBe(true)
      const capture = captured.capture
      const deliver = async (unit: string, coordinates: string[], session = `child-${unit}`, extra: Value = {}) => {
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
  expect(result.details_complete).toBe(true)
  expect(Object.keys(result).sort().join(",")).toBe("api_calls,coverage_id,details,details_complete,ok,page,pages,run,settled,summary,summary_complete,totals")
  expect(result.details).toContainEqual(expect.objectContaining({ session: "child-whole", status: "covered" }))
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
      const result = await call({ op: "coverage", units: [{ unit: "utf8", session: "utf8", assigned: [{ capture: captured.capture, coordinates: ["#*"] }] }] })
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
  expect(coverage.run.captures[0]).toMatchObject({ covered_hunks: 0, uncovered_hunks: 1, limitation: "api-bracketed" })
  expect(coverage.run.captures[0].uncovered_by_reason.limitation).toBe(1)
}))

test("a detector reading the wrong capture is dispatched but does not cover its assignment", () => withFixture(async ({ capture, root, call }) => {
  const area = createRunArea(root, "coverage"), other = newCaptureId(area), head = "a".repeat(40), base = "b".repeat(40)
  expect((await captureApiBracketed({ api: { heads: async () => ({ ok: true, head, base }), files: async () => ({ complete: true, items: [] }) }, expected: { head, base }, directory: captureDirectory(area, other), captureId: other, ceilingBytes: 4096, gaps: [] })).ok).toBe(true)
  await call({ op: "evidence", capture: other, coordinates: ["#*"], unit: "wrong" })
  const result = await call({ op: "coverage", units: [{ unit: "wrong", assigned: [{ capture, coordinates: ["#*"] }] }] })
  expect(result.summary.units[0]).toMatchObject({ status: "gaps", sessions: 1, covered: 0, gaps: { "not-retrieved": 1 } })
}))

test("coverage pages retain complete summary counts and enumerate all session gaps", () => withFixture(async ({ capture, root, call, deliver }) => {
  await Promise.all(Array.from({ length: 40 }, (_, index) => deliver("many", ["mixed.txt#*"], `session-${index}`)))
  const units = [{ unit: "many", assigned: [{ capture, coordinates: ["mixed.txt#*", ...Array.from({ length: 20 }, (_, index) => `missing-${index}#*`)] }] }]
  const first = await call({ op: "coverage", units })
  expect(first.pages).toBeGreaterThan(1)
  let gaps = first.details.filter((detail: Value) => detail.unit).length
  expect(first.settled).toBe(true)
  expect(first.summary_complete).toBe(true)
  expect(first.details_complete).toBe(false)
  expect(Object.hasOwn(first, "complete")).toBe(false)
  expect(first.summary.units).toHaveLength(1)
  for (let page = 2; page <= first.pages; page++) {
    const result = await call({ op: "coverage", units, page })
    expect(result.summary).toEqual(first.summary)
    expect(result.coverage_id).toBe(first.coverage_id)
    expect(result.totals).toEqual(first.totals)
    expect(result.summary_complete).toBe(true)
    expect(result.run).toEqual(first.run)
    expect(result.settled).toBe(true)
    expect(result.details_complete).toBe(page === first.pages)
    expect(Object.hasOwn(result, "complete")).toBe(false)
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(EVIDENCE_RESPONSE_MAX_BYTES)
    gaps += result.details.filter((detail: Value) => detail.unit).length
  }
  expect(gaps).toBe(800)
  const located = locateCapture(root, capture)
  if (!located.ok) throw new Error(located.reason)
  expect(readdirSync(join(located.area.root, "coverage-order"))).toHaveLength(1)
  expect((await call({ op: "coverage", units, page: first.pages + 1 })).reason).toBe("page-out-of-range")
}))

test("coverage bounds and unavailable capture handles fail closed", () => withFixture(async ({ capture, root, call }) => {
  const group = { capture, coordinates: ["#*"] }
  expect(validCoverageInput({ units: Array.from({ length: 64 }, (_, index) => ({ unit: `unit-${index}`, assigned: [group] })) })).toBe(true)
  for (const units of [[], [{ unit: "x\n", assigned: [group] }]]) {
    expect((await call({ op: "coverage", units })).reason).toBe("invalid-input:units")
  }
  const oversized = { op: "coverage", units: [{ unit: "large", assigned: [{ capture, coordinates: Array(70).fill("x".repeat(1024) + "#*") }] }] }
  expect(Buffer.byteLength(JSON.stringify(oversized))).toBeGreaterThan(COVERAGE_MAX_ARGUMENT_BYTES)
  expect((await call(oversized)).reason).toBe("coverage-arguments-too-large")
  expect((await call({ op: "coverage", units: Array.from({ length: 65 }, (_, index) => ({ unit: `unit-${index}`, assigned: [group] })) })).reason).toBe("coverage-too-many-units")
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
    const coverage = await execute({ op: "coverage", units: [{ unit: "host", session: "child-host", assigned: [{ capture, coordinates: ["mixed.txt#*"] }] }] }, "parent-host", "corvus-review")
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

test("summary overflow rejects before settlement instead of returning partial counts", () => withFixture(async ({ capture, root, call }) => {
  const units = Array.from({ length: 64 }, (_, index) => ({ unit: "界".repeat(125) + index, assigned: [{ capture, coordinates: ["#*"] }] }))
  const first = await call({ op: "coverage", units })
  expect(first).toMatchObject({ ok: false, reason: "coverage-result-limit" })
  const located = locateCapture(root, capture)
  if (!located.ok) throw new Error(located.reason)
  expect(existsSync(join(located.area.root, "coverage-order"))).toBe(false)
}))

test("oversized delivery metadata fails before a page can be recorded", () => withFixture(async ({ capture, root }) => {
  const located = locateCapture(root, capture)
  if (!located.ok) throw new Error(located.reason)
  const result = recordDelivery({ capture, coordinates: ["x".repeat(DELIVERY_MAX_REQUEST_BYTES)], unit: "bounded" }, 1, 1, { stateDirectory: root, agent: "pr-code-reviewer", sessionId: "child" })
  expect(result).toEqual({ ok: false, reason: "ledger-limit" })
  expect(existsSync(join(located.area.root, "delivery", "detector-pages"))).toBe(false)
}))

test("whole-file delivery covers gitlinks symlinks type transitions and empty records", async () => {
  const fixture = createEvidenceTrees()
  try {
    await withTemporaryDirectory(directory => withLocalEnvironment({ ...fixture.repo.env, XDG_CACHE_HOME: join(directory, "cache") }, async () => {
      const area = createRunArea(fixture.repo.root, "records"), runner = createGitRunner(), store = await openEvidenceStore(area, runner, { commonDir: join(fixture.repo.root, ".git") })
      const capture = newCaptureId(area)
      expect((await captureTrees({ runner, profile: store.read, base: fixture.oldTree, head: fixture.newTree, directory: captureDirectory(area, capture), captureId: capture, ceilingBytes: 1024 * 1024 })).ok).toBe(true)
      registerCapture(fixture.repo.root, "records", capture)
      const call = async (input: Value) => JSON.parse(await createPrExecutor({ stateDirectory: fixture.repo.root, sessionId: input.unit ?? "records", agent: "pr-code-reviewer" })(input))
      const coordinates = ["binary.dat#*", "mode.txt#*", "gitlink-add#*", "link-add#*", "empty-added.txt#*", "file-to-link#*"]
      const result = await call({ op: "evidence", capture, coordinates, unit: "records" })
      expect(result).toMatchObject({ ok: true, complete: true, errors: [] })
      expect(new Set(result.items.map((item: Value) => item.kind))).toEqual(new Set(["binary", "mode-only", "gitlink", "symlink", "empty", "type-change"]))
      const coverage = await call({ op: "coverage", units: [{ unit: "records", session: "records", assigned: [{ capture, coordinates }] }] })
      expect(coverage.summary.units[0]).toMatchObject({ status: "covered", covered: 6 })
      expect(coverage.details.filter((detail: Value) => detail.capture).every((detail: Value) => !coordinates.includes(detail.coordinate))).toBe(true)
      await call({ op: "evidence", capture, coordinates: ["gitlink-add#1"], unit: "hunk-only" })
      const partial = await call({ op: "coverage", units: [{ unit: "hunk-only", session: "hunk-only", assigned: [{ capture, coordinates: ["gitlink-add#1"] }] }] })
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
  expect(Object.keys(record).sort().join(",")).toBe("captures,coverage_id,schema,settled_at,totals,units")
  expect(Object.keys(record.units[0]).sort().join(",")).toBe("assigned,assigned_count,covered_count,gaps,sessions,settled_session,status,unit")
  expect(Object.keys(record.units[0].sessions[0]).sort().join(",")).toBe("agent,covered_count,gaps,session,status")
  expect(record.totals).toEqual(response.totals)
  expect(record.units.map(unit => ({ unit: unit.unit, status: unit.status, sessions: unit.sessions.length, assigned: unit.assigned_count, covered: unit.covered_count, gaps: unit.gaps, other_sessions: [], other_sessions_omitted: 0 }))).toEqual(response.summary.units)
  expect(record.units[0]).toMatchObject({ assigned, assigned_count: 2, covered_count: 2, settled_session: "child-stored", sessions: [{ session: "child-stored", agent: "pr-code-reviewer", status: "covered", covered_count: 2, gaps: [] }] })
  expect(record.captures.map(counts)).toEqual(response.summary.captures)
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
  expect(readCoverageRecord(root, coverage_id)).toEqual(read)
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
  expect(response.run.captures).toContainEqual(expect.objectContaining({ capture: stagedCapture, view: "staged", covered_hunks: 0, uncovered_hunks: 2 }))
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
  expect(run.record.coverage_id).toBe(response.run.coverage_id)
  expect(run.record.coverage_id).not.toBe(response.coverage_id)
}))

test("run coverage merges more than sixty-four latest units across split calls", () => withFixture(async ({ capture, evidenceId, root, call, deliver }) => {
  const units = Array.from({ length: 80 }, (_, index) => ({ unit: `scope-${index}`, assigned: [{ capture, coordinates: [index === 0 ? "large.txt#1" : "mixed.txt#1"] }] }))
  for (const unit of units) await deliver(unit.unit, unit.assigned[0].coordinates)
  for (const group of [units.slice(0, 40), units.slice(40)]) {
    const response = await call({ op: "coverage", units: group }), current = readRunCoverage(root, evidenceId)
    expect(response.ok).toBe(true)
    if (!current.ok) throw new Error(current.reason)
    expect(response.run).toEqual(expectedRun(current.record))
    expect(readCoverageRecord(root, response.run.coverage_id)).toEqual(current)
  }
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
  expect(readCoverageRecord(root, retry.record.coverage_id)).toEqual(retry)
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

test("first-page run counts match the live reader after separate and superseding settlements", () => withFixture(async ({ capture, evidenceId, root, call, deliver }) => {
  const units = ["mixed.txt#1", "mode.sh#*", "large.txt#1"].map((coordinate, index) => ({ unit: `v3/m${index + 1}/standards`, assigned: [{ capture, coordinates: [coordinate] }] }))
  for (const unit of units) {
    await deliver(unit.unit, unit.assigned[0].coordinates)
    const response = await call({ op: "coverage", units: [unit] })
    const current = readRunCoverage(root, evidenceId)
    if (!current.ok) throw new Error(current.reason)
    expect(response.run).toEqual(expectedRun(current.record))
    expect(response.settled).toBe(true)
    expect(response.summary_complete).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(response.run))).toBeLessThanOrEqual(EVIDENCE_RESPONSE_MAX_BYTES)
    expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(EVIDENCE_RESPONSE_MAX_BYTES)
    expect(response.run.captures.every((capture: Value) => !Object.hasOwn(capture, "uncovered") && !Object.hasOwn(capture, "excluded"))).toBe(true)
  }
  const superseded = await call({ op: "coverage", units: [{ unit: units[0].unit, assigned: [{ capture, coordinates: ["mixed.txt#*"] }] }] })
  const current = readRunCoverage(root, evidenceId)
  if (!current.ok) throw new Error(current.reason)
  expect(superseded.run).toEqual(expectedRun(current.record))
  expect(superseded.run.totals).toMatchObject({ units: 3, covered_units: 2, units_with_gaps: 1 })
}))

test("detail pages retain their first-page run snapshot without settling again", () => withFixture(async ({ capture, evidenceId, root, call, deliver }) => {
  for (let index = 0; index < 40; index++) await deliver("paged", ["mixed.txt#*"], `child-${index}`)
  const units = [{ unit: "paged", assigned: [{ capture, coordinates: ["mixed.txt#*", ...Array.from({ length: 12 }, (_, index) => `missing-${index}#*`)] }] }]
  const first = await call({ op: "coverage", units })
  expect(first.pages).toBeGreaterThan(1)
  expect(first.details_complete).toBe(false)
  expect(Object.hasOwn(first, "complete")).toBe(false)
  expect(first.settled).toBe(true)
  expect(first.summary.units).toHaveLength(1)
  const located = locateCapture(root, capture)
  if (!located.ok) throw new Error(located.reason)
  const journal = join(located.area.root, "coverage-order")
  expect(readdirSync(journal)).toHaveLength(1)
  for (let index = 0; index < 9; index++) await call({ op: "coverage", units: [{ unit: `later-${index}`, assigned: [{ capture, coordinates: ["mode.sh#*"] }] }] })
  const latest = readRunCoverage(root, evidenceId)
  expect(latest.ok && latest.record.coverage_id).not.toBe(first.run.coverage_id)
  const before = readdirSync(journal).length
  const last = await call({ op: "coverage", units, page: first.pages })
  expect(last.run).toEqual(first.run)
  expect(last.summary).toEqual(first.summary)
  expect(last.coverage_id).toBe(first.coverage_id)
  expect(last.settled).toBe(true)
  expect(last.details_complete).toBe(true)
  expect(Object.hasOwn(last, "complete")).toBe(false)
  expect(readdirSync(journal)).toHaveLength(before)
}))

test("a detail-page request without a first-page snapshot cannot settle units", () => withFixture(async ({ capture, root, call }) => {
  const result = await call({ op: "coverage", units: [{ unit: "unsettled", assigned: [{ capture, coordinates: ["#*"] }] }], page: 2 })
  expect(result).toMatchObject({ ok: false, reason: "coverage-record-unavailable" })
  const located = locateCapture(root, capture)
  if (!located.ok) throw new Error(located.reason)
  expect(existsSync(join(located.area.root, "coverage-order"))).toBe(false)
}))

test("the last detail page does not assert delivery for unnamed units", () => withFixture(async ({ capture, call, deliver }) => {
  const intended = Array.from({ length: 14 }, (_, index) => ({ unit: `unit-${index}`, assigned: [{ capture, coordinates: ["mixed.txt#*"] }] }))
  const named = intended.slice(0, 13)
  for (const unit of named) await deliver(unit.unit, unit.assigned[0].coordinates)
  const response = await call({ op: "coverage", units: named })
  expect(response.settled).toBe(true)
  expect(response.details_complete).toBe(true)
  expect(Object.hasOwn(response, "complete")).toBe(false)
  expect(response.totals.units).toBe(13)
  expect(response.summary.units.map((unit: Value) => unit.unit)).toEqual(named.map(unit => unit.unit))
  expect(response.summary.units.some((unit: Value) => unit.unit === intended[13].unit)).toBe(false)
}))

test("a focused settlement keeps per-call gaps but exposes whole-run coverage immediately", () => withFixture(async ({ capture, stagedCapture, root, call, deliver }) => {
  await deliver("plain/std/standards", ["#*"])
  const assigned = [{ capture, coordinates: ["#*"] }]
  if (stagedCapture) {
    assigned.push({ capture: stagedCapture, coordinates: ["#*"] })
    const input = { op: "evidence", capture: stagedCapture, coordinates: ["#*"], unit: "plain/std/standards" }, first = await call({ ...input, page: 1 })
    await Promise.all(Array.from({ length: first.pages - 1 }, (_, index) => call({ ...input, page: index + 2 })))
  }
  await call({ op: "coverage", units: [{ unit: "plain/std/standards", assigned }] })
  await deliver("v3/module/standards", ["mixed.txt#*"])
  const response = await call({ op: "coverage", units: [{ unit: "v3/module/standards", assigned: [{ capture, coordinates: ["mixed.txt#*"] }] }] })
  expect(response.summary.captures[0].uncovered_hunks).toBe(1)
  expect(response.run.captures[0]).toMatchObject({ uncovered_hunks: 0, uncovered_records: 0, limitation: null })
  expect(response.run.captures[0].uncovered_by_reason).toEqual({ "not-covered": 0, "base-side-uncovered": 0, "head-side-uncovered": 0, unavailable: 0, limitation: 0 })
  expect(response.run.captures.every((capture: Value) => capture.uncovered_hunks === 0 && capture.uncovered_records === 0)).toBe(true)
  const stored = readCoverageRecord(root, response.coverage_id)
  if (!stored.ok) throw new Error(stored.reason)
  expect(Object.hasOwn(stored.record, "run")).toBe(false)
  expect(Object.hasOwn(stored.record, "settled")).toBe(false)
  expect(Object.hasOwn(stored.record.captures[0], "uncovered_by_reason")).toBe(false)
}))

test("a missing declared staged manifest does not block primary settlement", () => withFixture(async ({ capture, stagedCapture, evidenceId, root, call, deliver }) => {
  if (!stagedCapture) throw new Error("Secondary capture unavailable")
  const located = locateCapture(root, stagedCapture)
  if (!located.ok) throw new Error(located.reason)
  unlinkSync(join(located.directory, "manifest.json"))
  await deliver("primary", ["#*"])
  const response = await call({ op: "coverage", units: [{ unit: "primary", assigned: [{ capture, coordinates: ["#*"] }] }] })
  expect(response.ok).toBe(true)
  expect(response.summary.units[0].status).toBe("covered")
  expect(response.run.captures[0].covered_hunks).toBe(2)
  expect(response.run.captures[1]).toMatchObject({ view: "staged", covered_hunks: 0, uncovered_hunks: 2 })
  expect(response.run.captures[1].uncovered_by_reason.unavailable).toBeGreaterThan(0)
  const run = readRunCoverage(root, evidenceId)
  if (!run.ok) throw new Error(run.reason)
  expect(response.run).toEqual(expectedRun(run.record))
  const stored = readCoverageRecord(root, response.coverage_id)
  expect(stored.ok).toBe(true)
  rmSync(located.directory, { recursive: true })
  expect((await call({ op: "coverage", units: [{ unit: "primary", assigned: [{ capture, coordinates: ["#*"] }] }, { unit: "secondary", assigned: [{ capture: stagedCapture, coordinates: ["#*"] }] }] })).ok).toBe(true)
}))

test("missing secondary records remain explicitly unavailable rather than disappearing", () => withFixture(async ({ capture, stagedCapture, evidenceId, root, call, deliver }) => {
  if (!stagedCapture) throw new Error("Secondary capture unavailable")
  const located = locateCapture(root, stagedCapture), primary = locateCapture(root, capture)
  if (!located.ok || !primary.ok) throw new Error("Capture unavailable")
  unlinkSync(join(located.area.root, "capture-views", `${evidenceId}.json`))
  rmSync(located.directory, { recursive: true })
  const path = join(primary.directory, "manifest.json"), manifest = JSON.parse(readFileSync(path, "utf8"))
  manifest.gaps.push("The staged capture is unavailable: patch-too-large."); writeFileSync(path, JSON.stringify(manifest))
  await deliver("primary", ["#*"])
  const response = await call({ op: "coverage", units: [{ unit: "primary", assigned: [{ capture, coordinates: ["#*"] }] }] })
  expect(response.ok && response.run.captures.map((capture: Value) => capture.view)).toEqual(["primary", "staged"])
  expect(response.run.captures[1].uncovered_by_reason.unavailable).toBeGreaterThan(0)
  const run = readRunCoverage(root, evidenceId)
  expect(run.ok && run.record.captures.map(capture => capture.view)).toEqual(["primary", "staged"])
}))

test("changed staged metadata fails closed rather than becoming a missing-view fallback", () => withFixture(async ({ capture, stagedCapture, evidenceId, root, call, deliver }) => {
  if (!stagedCapture) throw new Error("Secondary capture unavailable")
  const located = locateCapture(root, stagedCapture)
  if (!located.ok) throw new Error(located.reason)
  const path = join(located.directory, "manifest.json"), manifest = JSON.parse(readFileSync(path, "utf8"))
  manifest.head = "0".repeat(40); writeFileSync(path, JSON.stringify(manifest))
  await deliver("primary", ["#*"])
  expect((await call({ op: "coverage", units: [{ unit: "primary", assigned: [{ capture, coordinates: ["#*"] }] }] })).reason).toBe("coverage-identity-unavailable")
  expect(readRunCoverage(root, evidenceId)).toEqual({ ok: false, reason: "coverage-invalid" })
}))

test("unlabelled and non-detector reads cannot exhaust detector request capacity", () => withFixture(async ({ capture, root, call, deliver }) => {
  for (let index = 1; index <= 270; index++) {
    const coordinates = [`mixed.txt#1:R1-${index}`]
    expect((await call({ op: "evidence", capture, coordinates }, "gatherer", "pr-context-gatherer")).ok).toBe(true)
  }
  const located = locateCapture(root, capture)
  if (!located.ok) throw new Error(located.reason)
  expect(existsSync(join(located.area.root, "delivery"))).toBe(false)
  const legacy = join(located.area.root, "delivery")
  mkdirSync(join(legacy, "requests"), { recursive: true, mode: 0o700 }); mkdirSync(join(legacy, "pages"), { mode: 0o700 })
  for (let index = 0; index < 256; index++) {
    const coordinates = [`mixed.txt#1:R1-${index + 1}`], request = createHash("sha256").update(JSON.stringify(coordinates)).digest("hex")
    writeFileSync(join(legacy, "requests", `${index}.json`), JSON.stringify({ key: request, coordinates }))
    writeFileSync(join(legacy, "pages", `${index}.json`), JSON.stringify({ session: "gatherer", agent: "pr-context-gatherer", unit: null, capture, request, page: 1, pages: 1 }))
  }
  await deliver("detector", ["#*"])
  expect((await call({ op: "coverage", units: [{ unit: "detector", assigned: [{ capture, coordinates: ["#*"] }] }] })).summary.units[0].status).toBe("covered")
  for (let index = 1; index <= 270; index++) {
    const unit = `v3/unit-${Math.floor((index - 1) / 24)}/standards`
    expect((await call({ op: "evidence", capture, coordinates: [`mixed.txt#1:R1-${index}`], unit })).ok).toBe(true)
  }
}), 15_000)

test("repeated two-view capture reuses both handles and changed index content changes identity", async () => {
  const fixture = createLocalState("staged-original-disk")
  try {
    await withLocalEnvironment(fixture.env, async () => {
      const options = { stateDirectory: fixture.repo.root, cwd: fixture.repo.root }, input = { mode: "local" as const, name: "project", runId: "repeat", base: "HEAD" }
      const first = await captureEvidence(input, options), repeat = await captureEvidence(input, options)
      if (!first.ok || !repeat.ok || !first.capture || !first.staged_capture) throw new Error("Capture unavailable")
      expect(repeat.evidence_id).toBe(first.evidence_id)
      expect(repeat.capture).toBe(first.capture)
      expect(repeat.staged_capture).toBe(first.staged_capture)
      const before = readRunCoverage(fixture.repo.root, first.evidence_id)
      expect(before.ok && before.record.captures.map(capture => capture.view)).toEqual(["primary", "staged"])
      writeFileSync(join(fixture.repo.root, "file.txt"), "C\n"); fixture.repo.git(["add", "file.txt"]); writeFileSync(join(fixture.repo.root, "file.txt"), "A\n")
      const changed = await captureEvidence(input, options)
      if (!changed.ok || !changed.capture) throw new Error("Capture unavailable")
      expect(changed.evidence_id).not.toBe(first.evidence_id)
      expect(changed.capture).not.toBe(first.capture)
      expect(changed.staged_capture).not.toBe(first.staged_capture)
      const read = readEvidence({ capture: changed.capture, coordinates: ["#*"], unit: "primary" }, { ...options, agent: "pr-code-reviewer", sessionId: "child" })
      expect(read.ok).toBe(true)
      const run = readRunCoverage(fixture.repo.root, changed.evidence_id)
      expect(run.ok && run.record.captures.map(capture => capture.view)).toEqual(["primary", "staged"])
    })
  } finally { fixture.cleanup() }
})

test.each([257, 1000])("a unit with %s coordinates settles within the call byte budget", count => withFixture(async ({ capture, root, call, deliver }) => {
  const coordinates = Array.from({ length: count }, (_, index) => `mixed.txt#1:R1-${index + 1}`), unit = `coordinates-${count}`
  for (let index = 0; index < coordinates.length; index += 50) await deliver(unit, coordinates.slice(index, index + 50))
  const response = await call({ op: "coverage", units: [{ unit, assigned: [{ capture, coordinates }] }] })
  expect(response.ok).toBe(true)
  expect(response.summary.units[0]).toMatchObject({ status: "covered", assigned: count, covered: count })
  const record = readCoverageRecord(root, response.run.coverage_id)
  expect(record.ok).toBe(true)
}))

test("an oversized call is named and its valid halves still settle", () => withFixture(async ({ capture, call }) => {
  const units = Array.from({ length: 64 }, (_, index) => ({ unit: `part-${index}`, session: "s".repeat(256), assigned: [{ capture, coordinates: Array.from({ length: 50 }, (_, coordinate) => `missing-${coordinate}#*`) }] }))
  expect((await call({ op: "coverage", units })).reason).toBe("coverage-arguments-too-large")
  expect((await call({ op: "coverage", units: units.slice(0, 32) })).settled).toBe(true)
  expect((await call({ op: "coverage", units: units.slice(32) })).settled).toBe(true)
}))

test("sixty-four maximal ASCII labels settle with a complete bounded first page", () => withFixture(async ({ capture, call }) => {
  const units = Array.from({ length: 64 }, (_, index) => ({ unit: "u".repeat(125) + String(index).padStart(3, "0"), session: "s".repeat(253) + String(index).padStart(3, "0"), assigned: [{ capture, coordinates: ["#*"] }] }))
  const response = await call({ op: "coverage", units })
  expect(response.settled).toBe(true)
  expect(response.summary.units).toHaveLength(64)
  expect(response.summary_complete).toBe(true)
  expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(EVIDENCE_RESPONSE_MAX_BYTES)
}))

test("dispatch binding diagnoses a different reader and permits a corrected session", () => withFixture(async ({ capture, call, deliver }) => {
  await deliver("victim", ["mixed.txt#*"], "other-child")
  const assigned = [{ capture, coordinates: ["mixed.txt#*"] }]
  for (const session of ["victim-child", "unknown-child"]) {
    const response = await call({ op: "coverage", units: [{ unit: "victim", session, assigned }] })
    expect(response.summary.units[0]).toMatchObject({ status: "no-delivery", covered: 0, other_sessions: ["other-child"], other_sessions_omitted: 0 })
  }
  const omitted = await call({ op: "coverage", units: [{ unit: "victim", assigned }] }, undefined, undefined, false)
  expect(omitted.summary.units[0].status).toBe("no-delivery")
  const corrected = await call({ op: "coverage", units: [{ unit: "victim", session: "other-child", assigned }] })
  expect(corrected.summary.units[0].status).toBe("covered")
}))

test("unit sessions accept only closed bounded host identifiers", () => withFixture(async ({ capture, call }) => {
  const unit = { unit: "bounded", assigned: [{ capture, coordinates: ["#*"] }] }
  for (const session of ["", "x".repeat(257), "a\nb", "a\u007fb", 12, null]) expect((await call({ op: "coverage", units: [{ ...unit, session }] })).reason).toBe("invalid-input:units")
  expect((await call({ op: "coverage", units: [{ ...unit, session: "child", unexpected: true }] })).reason).toBe("invalid-input:units")
  expect((await call({ op: "coverage", units: [{ ...unit, session: "x".repeat(256) }] })).settled).toBe(true)
}))

test("a detector session can only be credited under its first label", () => withFixture(async ({ capture, call, deliver }) => {
  await Promise.all([deliver("first", ["mixed.txt#*"], "shared-child"), deliver("second", ["mixed.txt#*"], "shared-child")])
  const units = ["first", "second"].map(unit => ({ unit, session: "shared-child", assigned: [{ capture, coordinates: ["mixed.txt#*"] }] }))
  const response = await call({ op: "coverage", units })
  expect(response.summary.units[0].status).toBe("covered")
  expect(response.summary.units[1].status).toBe("no-delivery")
}))

test("concurrent processes cannot credit the same detector session to two labels", () => withFixture(async ({ capture, root, call }) => {
  const module = new URL("../review-evidence-ops.ts", import.meta.url).href
  const children = ["race-left", "race-right"].map(unit => Bun.spawn([process.execPath, "--eval", `import { readEvidence } from ${JSON.stringify(module)}; console.log(JSON.stringify(readEvidence(${JSON.stringify({ capture, coordinates: ["mixed.txt#*"], unit })}, ${JSON.stringify({ stateDirectory: root, agent: "pr-code-reviewer", sessionId: "racing-child" })})))`], { env: process.env, stdout: "pipe", stderr: "pipe" }))
  for (const child of children) {
    const response = JSON.parse(await new Response(child.stdout).text())
    expect(await child.exited).toBe(0)
    expect(response.ok).toBe(true)
  }
  const units = ["race-left", "race-right"].map(unit => ({ unit, session: "racing-child", assigned: [{ capture, coordinates: ["mixed.txt#*"] }] }))
  const response = await call({ op: "coverage", units })
  expect(response.summary.units.map((unit: Value) => unit.status).sort()).toEqual(["covered", "no-delivery"])
}))

test("older deliveries with conflicting labels cannot invent a first-label claim", () => withFixture(async ({ capture, root, call, deliver }) => {
  await deliver("older-first", ["mixed.txt#*"], "older-child")
  await deliver("older-second", ["mixed.txt#*"], "older-child")
  const located = locateCapture(root, capture)
  if (!located.ok) throw new Error(located.reason)
  const delivery = join(located.area.root, "delivery"), pages = join(delivery, "detector-pages")
  rmSync(join(delivery, "session-labels"), { recursive: true })
  for (const name of readdirSync(pages)) {
    const path = join(pages, name), { binding, ...older } = JSON.parse(readFileSync(path, "utf8"))
    writeFileSync(path, JSON.stringify(older))
  }
  const units = ["older-first", "older-second"].map(unit => ({ unit, session: "older-child", assigned: [{ capture, coordinates: ["mixed.txt#*"] }] }))
  const response = await call({ op: "coverage", units })
  expect(response.summary.units.map((unit: Value) => unit.status)).toEqual(["no-delivery", "no-delivery"])
}))

test("an exhausted delivery ledger leaves other recorded units settleable", () => withFixture(async ({ capture, root }) => {
  await withTemporaryDirectory(async directory => {
    const source = new URL("../review-evidence-coverage.ts", import.meta.url).pathname, entry = join(directory, "entry.ts")
    writeFileSync(entry, `export {recordDelivery,coverageEvidence} from ${JSON.stringify(source)}`)
    const build = await Bun.build({ entrypoints: [entry], outdir: join(directory, "build"), target: "bun", plugins: [{ name: "delivery-capacity", setup(builder) {
      builder.onLoad({ filter: /review-evidence-coverage\.ts$/ }, async args => ({ contents: (await Bun.file(args.path).text()).replace("DELIVERY_MAX_RECORDS = 65_536", "DELIVERY_MAX_RECORDS = 2"), loader: "ts" }))
    } }] })
    expect(build.success).toBe(true)
    const limited = await import(join(directory, "build", "entry.js")) as typeof import("../review-evidence-coverage")
    const options = { stateDirectory: root, agent: "pr-code-reviewer" }
    const good = { capture, coordinates: ["mixed.txt#*"], unit: "good" }, affected = { capture, coordinates: ["large.txt#*"], unit: "affected" }
    expect(limited.recordDelivery(good, 1, 1, { ...options, sessionId: "good-child" })).toHaveProperty("receipt")
    expect(limited.recordDelivery(affected, 1, 2, { ...options, sessionId: "affected-child" })).toEqual({})
    expect(limited.recordDelivery(affected, 2, 2, { ...options, sessionId: "affected-child" })).toEqual({ ok: false, reason: "ledger-limit" })
    const response = limited.coverageEvidence({ units: [good, affected].map(({ unit, ...assigned }) => ({ unit, session: `${unit}-child`, assigned: [assigned] })) }, options)
    expect(response.ok).toBe(true)
    if (!response.ok) throw new Error(response.reason)
    expect(response.summary.units.map(unit => unit.status)).toEqual(["covered", "gaps"])
  })
}))

test("a new dispatch label keeps the failed attempt in history without hiding covered scope", () => withFixture(async ({ capture, stagedCapture, root, evidenceId, call, deliver }) => {
  const assigned = [{ capture, coordinates: ["#*"] }]
  if (stagedCapture) assigned.push({ capture: stagedCapture, coordinates: ["#*"] })
  await call({ op: "coverage", units: [{ unit: "attempt", session: "old-child", assigned }] })
  await deliver("attempt#2", ["#*"], "new-child")
  if (stagedCapture) {
    const input = { op: "evidence", capture: stagedCapture, coordinates: ["#*"], unit: "attempt#2" }, first = await call({ ...input, page: 1 }, "new-child")
    await Promise.all(Array.from({ length: first.pages - 1 }, (_, index) => call({ ...input, page: index + 2 }, "new-child")))
  }
  const response = await call({ op: "coverage", units: [{ unit: "attempt#2", session: "new-child", assigned }] })
  expect(response.run.totals).toMatchObject({ units: 2, covered_units: 1, units_without_delivery: 1 })
  expect(response.run.captures.every((capture: Value) => capture.uncovered_hunks === 0 && capture.uncovered_records === 0)).toBe(true)
  const current = readRunCoverage(root, evidenceId), byId = readCoverageRecord(root, response.run.coverage_id)
  expect(byId).toEqual(current)
}))

test("an initially failed staged capture remains declared across readers and recapture", async () => {
  const fixture = createLocalState("staged-original-disk")
  try {
    await withLocalEnvironment(fixture.env, async () => {
      let patches = 0
      const options = { cwd: fixture.repo.root, stateDirectory: fixture.repo.root, gitExec: async (argv: string[], settings: Parameters<GitExec>[1]) => {
        if (argv.includes("--unified=3") && ++patches === 2) return { code: 1, stdout: Buffer.alloc(0), stderr: "unavailable" }
        const result = spawnSync("git", argv, { cwd: settings.cwd, env: settings.env, input: settings.input, timeout: settings.timeoutMs, maxBuffer: settings.maxBytes + 1024 * 1024 })
        return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr.toString() }
      } }
      const input = { mode: "local" as const, name: "project", runId: "failed-stage", base: "HEAD" }, first = await captureEvidence(input, options)
      if (!first.ok || !first.capture || !first.staged_capture) throw new Error("Capture unavailable")
      expect(first.gaps.some(gap => gap.includes("staged capture is unavailable"))).toBe(true)
      const second = await captureEvidence(input, options)
      expect(second.ok && second.capture).toBe(first.capture)
      expect(second.ok && second.staged_capture).toBe(first.staged_capture)
      const executor = createPrExecutor({ ...options, agent: "pr-code-reviewer", sessionId: "primary-child" })
      const evidence = JSON.parse(await executor({ op: "evidence", capture: first.capture, coordinates: ["#*"], unit: "primary" }))
      expect(evidence.ok).toBe(true)
      const response = JSON.parse(await executor({ op: "coverage", units: [{ unit: "primary", session: "primary-child", assigned: [{ capture: first.capture, coordinates: ["#*"] }] }] }))
      expect(response.summary.units[0].status).toBe("covered")
      expect(response.run.captures[1].uncovered_by_reason.unavailable).toBeGreaterThan(0)
      expect(response.summary.captures[1].uncovered_by_reason.unavailable).toBeGreaterThan(0)
      const stored = readCoverageRecord(fixture.repo.root, response.coverage_id)
      expect(stored.ok).toBe(true)
      expect(stored.ok && stored.record.captures[1].uncovered.every(row => row.reason === "unavailable")).toBe(true)
      expect(readCoverageRecord(fixture.repo.root, response.run.coverage_id)).toEqual(readRunCoverage(fixture.repo.root, first.evidence_id))
      const worktree = createWorktreeExecutor(options), acquired = JSON.parse(await worktree({ op: "acquire", runId: input.runId, evidence_id: first.evidence_id, mode: "isolated" }, "corvus-review"))
      expect(acquired.ok).toBe(true)
      expect(JSON.parse(await worktree({ op: "release", runId: input.runId }, "corvus-review")).ok).toBe(true)
    })
  } finally { fixture.cleanup() }
})
